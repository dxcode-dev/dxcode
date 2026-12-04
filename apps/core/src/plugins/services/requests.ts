import { IssueWorkloadIdentityRequestSchema } from "@dx/api";
import {
  generateThreadTitle,
  pluginThreadGrants,
  WorkloadIdentityUnauthorized,
} from "@dx/domain";
import {
  PLUGIN_OPERATIONS,
  PLUGIN_REFUSAL_STATUS,
  type PluginRefusal,
  pluginOperation,
} from "@dxcode/plugin-api";
import { Effect, type Layer, Option, Result, Schema } from "effect";
import { loadAuthenticationRequirements } from "../../auth/requirements.js";
import type { Bindings } from "../../http/types.js";
import { ownerPrincipal } from "../../threads/owner-principal.js";
import {
  openRefusalText,
  Threads,
  type ThreadsLayer,
  withThreads,
} from "../../threads/threads.js";
import { workloadIdentityBroker } from "../../workload-identity/broker.js";
import { PluginStore } from "../store/store.js";
import type { PluginInstallRecord } from "../worker-host/host.js";
import {
  dispatchPluginOperation,
  programGrants,
} from "../worker-host/operations.js";
import { PluginRefused } from "../worker-host/refusal.js";
import { postPluginThreadMessage } from "../worker-host/thread-access.js";
import {
  actingUserOf,
  loadRunningInstall,
  loadServiceInstall,
  type ServiceInstall,
} from "./installs.js";
import { pluginServiceLogger } from "./log.js";
import { runnablePluginOrb } from "./orb-owner.js";

/**
 * A plugin service's requests to dx (wiki/plugin-platform-direction.md
 * "Plugin services"). The service sends HTTP to `DX_API` with its own
 * `DX_TOKEN`; dxd maps the token to the install and relays the request as
 * `service.request` over its connection. Core acts for that install only,
 * after checking, on every request, that the install still runs, is still
 * placed on this plugin Orb, and that the Orb may still run (its payer
 * still belongs to its workspace). Nothing here reaches a model.
 *
 * Operations: `POST /<operation>` with the operation's input, for each one
 * the operation table serves a program, through Core's one dispatcher
 * (worker-host/operations.ts), answered `{ result }` or a refusal with its
 * HTTP status. The paths below are the same operations, through the same
 * dispatcher, in the form programs were built against, with the codes they
 * answered before, except a post's refusal from Threads.post: it is the
 * operation's refusal, with that refusal's status and its snake_case code
 * (a Thread out of reach is 404 `thread_not_found`), where it was 502 before.
 * The paths' own checks keep their kebab-case codes (`not-opened`). Paths:
 * `/state/<key>` (GET, PUT, DELETE), `/state?prefix=` (GET),
 * `/settings` (GET, the install's settings over their defaults),
 * `/views/<viewId>/state` (POST), `/threads` (POST), `/threads/<id>/messages`
 * (POST), `/id-token` (POST), and `/mcp/servers` (GET, for a program that
 * runs MCP servers: see mcp-servers.ts). Replies are JSON; errors are
 * `{ error: { code, message } }`.
 */

export interface ServiceReply {
  readonly status: number;
  readonly body: unknown;
  /** What the call's audit row records, which Core's dispatcher writes. */
  readonly audit?: Readonly<Record<string, unknown>>;
}

const reply = (status: number, body: unknown = {}): ServiceReply => ({
  status,
  body,
});
const refuse = (status: number, code: string, message: string) =>
  reply(status, { error: { code, message } });

const STATE_KEY_CHARS = PLUGIN_OPERATIONS["storage.set"].limits.keyChars;

/** The install as the worker host's helpers expect it. */
export const installRecord = (
  install: ServiceInstall,
): PluginInstallRecord => ({
  pluginId: install.pluginId,
  name: install.name,
  displayName: install.displayName,
  scope: install.scope,
  targetId: install.targetId,
  version: install.version,
  integrity: install.integrity,
  code: install.code,
  ...(install.installedByUserId === undefined
    ? {}
    : { installedByUserId: install.installedByUserId }),
  ...(install.package === undefined ? {} : { package: install.package }),
});

/** The person a service acts as: the installer of a workspace install. */
const actingUser = actingUserOf;

/**
 * One operation a plugin's own object calls through its `DX` binding
 * (plugins/objects/calls.ts): the install is loaded on every call, so an
 * object of an install that is off, removed, or waiting can change only its
 * own storage, and the call runs through Core's one dispatcher with the
 * runtime `object` and a program's grants, as the install.
 */
export const handleObjectOperation = async (
  context: {
    readonly bindings: Bindings;
    /** Built once where the call enters (objects/calls.ts). */
    readonly threads: ThreadsLayer;
    /** The install store over `bindings.DB`, built where the call enters. */
    readonly store: Layer.Layer<PluginStore> | undefined;
  },
  request: {
    readonly installId: string;
    readonly name: unknown;
    readonly input: unknown;
  },
) => {
  const { bindings, threads, store } = context;
  const db = bindings.DB;
  if (db === undefined || store === undefined)
    return {
      refused: "unavailable",
      message: "dx's database is unavailable.",
    } as const;
  const install = await loadRunningInstall(db, request.installId);
  if (install === undefined)
    return {
      refused: "unavailable",
      message:
        "This plugin no longer runs: it was turned off, removed, or waits for something it needs.",
    } as const;
  const record = installRecord(install);
  return dispatchPluginOperation(
    {
      runtime: "object",
      install: record,
      grants: programGrants(record),
      db,
      bindings,
      store,
      threads,
      actor: { ownerUserId: actingUser(install) ?? install.targetId },
      input: "strict",
    },
    request.name,
    request.input,
  );
};

export const handleServiceRequest = async (
  bindings: Bindings,
  request: {
    readonly orbId: string;
    readonly installId: string;
    readonly method: string;
    readonly path: string;
    readonly body: unknown;
  },
): Promise<ServiceReply> => {
  const db = bindings.DB;
  if (db === undefined)
    return refuse(503, "unavailable", "dx's database is unavailable.");
  // The install, its placement on this Orb, and the Orb's payer, every time.
  const [install, orb, placed] = await Promise.all([
    loadServiceInstall(db, request.installId),
    runnablePluginOrb(db, request.orbId),
    db
      .prepare(
        "SELECT 1 AS placed FROM plugin_service WHERE plugin_id = ? AND orb_id = ?",
      )
      .bind(request.installId, request.orbId)
      .first<{ placed: number }>(),
  ]);
  if (install === undefined || orb === undefined || placed === null) {
    pluginServiceLogger.warn("Plugin service request refused.", {
      event: "plugin_service_request",
      orbId: request.orbId,
      installId: request.installId,
      outcome: "refused",
      reason:
        install === undefined
          ? "install"
          : orb === undefined
            ? "orb"
            : "placement",
    });
    return refuse(
      403,
      "not-installed",
      "This plugin is no longer installed and on here.",
    );
  }
  const url = new URL(request.path, "http://service.invalid");
  const segments = url.pathname.split("/").filter((part) => part !== "");
  const started = Date.now();
  // The Threads service this program request uses, built once.
  const threads = Threads.fromEnv(bindings);
  const result = await route(
    bindings,
    threads,
    db,
    install,
    request,
    url,
    segments,
  );
  pluginServiceLogger.info("Plugin service request.", {
    event: "plugin_service_request",
    orbId: request.orbId,
    installId: install.pluginId,
    plugin: install.name,
    method: request.method,
    route: segments[0] ?? "",
    status: result.status,
    ms: Date.now() - started,
  });
  return result;
};

/** A refusal's HTTP status in the operation form. */
const REFUSAL_STATUS = PLUGIN_REFUSAL_STATUS;

/**
 * How the paths answered a storage refusal before operations had refusals
 * (the install actions and view state keep theirs on the refusal itself).
 */
const PATH_REFUSALS: Partial<
  Readonly<Record<PluginRefusal, { status: number; code: string }>>
> = {
  bad_input: { status: 400, code: "bad-key" },
  too_large: { status: 413, code: "too-large" },
  limit_reached: { status: 413, code: "too-many-keys" },
};

/** How the paths that take a body answered one they refused. */
const BAD_BODY = { status: 400, code: "bad-body" } as const;

const route = async (
  bindings: Bindings,
  threads: ThreadsLayer,
  db: D1Database,
  install: ServiceInstall,
  request: { readonly method: string; readonly body: unknown },
  url: URL,
  segments: ReadonlyArray<string>,
): Promise<ServiceReply> => {
  let decoded: Array<string>;
  try {
    decoded = segments.map(decodeURIComponent);
  } catch {
    return refuse(400, "bad-path", `${url.pathname} is not a valid path.`);
  }
  const [head, second, third] = decoded;
  const record = installRecord(install);
  // Every operation runs through Core's one dispatcher, as a program's.
  const call = {
    runtime: "program",
    install: record,
    grants: programGrants(record),
    db,
    bindings,
    store: PluginStore.layer(db),
    threads,
    // As the paths' own rows always recorded a program's call.
    actor: { ownerUserId: actingUser(install) ?? install.targetId },
  } as const;
  // The operation form: POST /<operation> with the operation's input.
  const operation = head === undefined ? undefined : pluginOperation(head);
  if (
    operation !== undefined &&
    second === undefined &&
    (operation.runtimes as ReadonlyArray<string>).includes("program")
  ) {
    if (request.method !== "POST")
      return refuse(405, "method", `Call ${operation.name} with POST.`);
    const answer = await dispatchPluginOperation(
      { ...call, input: "strict" },
      operation.name,
      request.body ?? {},
    );
    return "refused" in answer
      ? refuse(REFUSAL_STATUS[answer.refused], answer.refused, answer.message)
      : reply(200, answer.value === undefined ? {} : { result: answer.value });
  }
  // The paths programs were built against, as the same operations.
  const body = (request.body ?? {}) as Record<string, unknown>;
  // The operation's schema checks the input first, as for every call; a
  // refusal answers with the code the path always gave input it refused.
  const run = async (
    name: string,
    input: Record<string, unknown>,
    answered: (value: unknown) => ServiceReply,
    badBody?: { readonly status: number; readonly code: string },
    /** The code a path gave a refused field, by field. */
    badField?: Readonly<Record<string, string>>,
    /**
     * The code a path gave a field over its length, by field, at 400: the
     * schema now refuses it `too_large`, and the path keeps its answer.
     */
    longField?: Readonly<Record<string, string>>,
  ): Promise<ServiceReply> => {
    const answer = await dispatchPluginOperation(call, name, input);
    if (!("refused" in answer)) return answered(answer.value);
    const fieldCode =
      answer.field === undefined
        ? undefined
        : answer.refused === "bad_input"
          ? badField?.[answer.field]
          : answer.refused === "too_large"
            ? longField?.[answer.field]
            : undefined;
    const path = answer.path ??
      (fieldCode === undefined
        ? undefined
        : { status: 400, code: fieldCode }) ??
      (answer.refused === "bad_input" ? badBody : undefined) ??
      PATH_REFUSALS[answer.refused] ?? {
        status: REFUSAL_STATUS[answer.refused],
        code: answer.refused.replaceAll("_", "-"),
      };
    return refuse(path.status, path.code, answer.message);
  };
  switch (head) {
    case "state": {
      if (second === undefined) {
        if (request.method !== "GET")
          return refuse(405, "method", "List state with GET.");
        return run(
          "storage.list",
          { prefix: url.searchParams.get("prefix") ?? "" },
          (keys) => reply(200, { keys }),
        );
      }
      if (second.length > STATE_KEY_CHARS)
        return refuse(
          400,
          "bad-key",
          `A state key is 1 to ${STATE_KEY_CHARS} characters.`,
        );
      if (request.method === "GET")
        return run("storage.get", { key: second }, (value) =>
          value === undefined
            ? refuse(404, "not-found", `No state is stored under ${second}.`)
            : reply(200, { value }),
        );
      if (request.method === "DELETE")
        return run("storage.delete", { key: second }, () => reply(200));
      if (request.method !== "PUT")
        return refuse(405, "method", "Use GET, PUT, or DELETE on a state key.");
      if (!("value" in body))
        return refuse(400, "bad-body", 'Send { "value": … }.');
      return run("storage.set", { key: second, value: body.value }, () =>
        reply(200),
      );
    }
    case "views":
      if (
        request.method !== "POST" ||
        second === undefined ||
        third !== "state"
      )
        break;
      if (typeof body.path !== "string" || !("value" in body))
        return refuse(400, "bad-body", 'Send { "path": "…", "value": … }.');
      return run(
        "views.set",
        { viewId: second, path: body.path, value: body.value },
        (version) => reply(200, { version }),
      );
    case "threads":
      if (request.method !== "POST") break;
      if (second === undefined)
        return run(
          "threads.open",
          body,
          (opened) => reply(200, opened),
          BAD_BODY,
          { key: "bad-key", title: "bad-title", projectId: "bad-project" },
          { prompt: "too-long", key: "bad-key", title: "bad-title" },
        );
      if (third === "messages")
        return run(
          "threads.post",
          { threadId: second, text: body.text, wake: body.wake === true },
          () => reply(200),
          BAD_BODY,
          undefined,
          { text: "too-long" },
        );
      break;
    case "settings":
      if (request.method !== "GET" || second !== undefined) break;
      return run("settings.get", {}, (values) => reply(200, { values }));
    case "id-token":
      if (request.method !== "POST") break;
      return run(
        "identity.token",
        {
          audience: body.audience,
          // Absent or null, as the path always took it.
          ...(body.ttlSeconds === undefined || body.ttlSeconds === null
            ? {}
            : { ttlSeconds: body.ttlSeconds }),
        },
        (token) => reply(200, token),
        BAD_BODY,
      );
    case "mcp":
      if (
        request.method !== "GET" ||
        second !== "servers" ||
        third !== undefined ||
        install.code.service?.mcp === undefined
      )
        break;
      return run("mcp.servers", {}, (servers) => reply(200, servers));
  }
  return refuse(
    404,
    "not-found",
    `dx has no ${request.method} ${url.pathname}.`,
  );
};

// ─── Threads ───────────────────────────────────────────────────────────────

/** The Thread ID an open with `key` after `previous` uses: retries agree. */
const keyedThreadId = async (
  pluginId: string,
  key: string,
  previous: string | null,
) => {
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(
        `plugin-thread-key:${pluginId}:${key}:${previous ?? ""}`,
      ),
    ),
  ).slice(0, 16);
  digest[6] = ((digest[6] ?? 0) & 0x0f) | 0x40;
  digest[8] = ((digest[8] ?? 0) & 0x3f) | 0x80;
  const hex = [...digest].map((byte) => byte.toString(16).padStart(2, "0"));
  return `thr_${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-${hex
    .slice(6, 8)
    .join("")}-${hex.slice(8, 10).join("")}-${hex.slice(10).join("")}`;
};

const threadUrl = async (bindings: Bindings, threadId: string) => {
  const origin = await Effect.runPromise(
    loadAuthenticationRequirements(bindings),
  )
    .then((requirements) => new URL(requirements.authUrl).origin)
    .catch(() => "");
  return `${origin}/threads/${threadId}`;
};

/**
 * Opens a Thread as the install's person (a workspace install's installer),
 * in a Project when given. With a `key`, the Thread already open for that
 * key (active: not archived or deleted) is returned instead
 * (`created: false`), so repeated incidents open one Thread. Two opens at
 * once derive the same Thread ID from the key and the Thread it replaces,
 * so they create one Thread.
 */
export const openInstallThread = async (
  /** The Threads service of the call that opens it. */
  threads: ThreadsLayer,
  bindings: Bindings,
  db: D1Database,
  install: ServiceInstall,
  body: Record<string, unknown>,
  /**
   * The dispatcher's admission against the install's opens an hour: the
   * refusal's text when they are spent.
   */
  admit: () => Promise<string | undefined>,
): Promise<ServiceReply> => {
  // Core's dispatcher checked the grant (permissions.threads "create").
  const owner = actingUser(install);
  if (owner === undefined)
    return refuse(403, "no-owner", "No person installed this plugin.");
  const { key, title, prompt, projectId } = body;
  if (typeof prompt !== "string" || prompt.trim() === "")
    return refuse(400, "bad-body", "Opening a Thread needs a prompt.");
  // Core's dispatcher checked the input against the operation's schema,
  // lengths included, and left optional fields out rather than null.
  if (key === "") return refuse(400, "bad-key", "A key is not empty.");
  if (
    projectId !== undefined &&
    (typeof projectId !== "string" ||
      !/^prj_[A-Za-z0-9_-]{1,64}$/.test(projectId))
  )
    return refuse(400, "bad-project", "projectId must be a dx Project ID.");
  let previous: string | null = null;
  if (typeof key === "string") {
    const open = await db
      .prepare(
        `SELECT pk.thread_id, threads.lifecycle_state FROM plugin_thread_key AS pk
           LEFT JOIN threads ON threads.id = pk.thread_id
          WHERE pk.plugin_id = ? AND pk.key = ?`,
      )
      .bind(install.pluginId, key)
      .first<{ thread_id: string; lifecycle_state: string | null }>();
    if (open?.lifecycle_state === "active")
      return {
        ...reply(200, {
          threadId: open.thread_id,
          url: await threadUrl(bindings, open.thread_id),
          created: false,
        }),
        audit: { key, created: false },
      };
    previous = open?.thread_id ?? null;
  }
  // Only now does it start a Thread: counted against the install's opens
  // an hour, which the dispatcher gives back when none was created.
  const spent = await admit();
  if (spent !== undefined) return refuse(429, "rate-limited", spent);
  const threadId =
    typeof key === "string"
      ? await keyedThreadId(install.pluginId, key, previous)
      : `thr_${crypto.randomUUID()}`;
  const existing = await db
    .prepare("SELECT owner_user_id FROM threads WHERE id = ?")
    .bind(threadId)
    .first<{ owner_user_id: string }>();
  let created = false;
  if (existing === null) {
    const failure = await withThreads(threads, (service) =>
      service
        .open({
          actor: ownerPrincipal(owner),
          // A program's text, not the person's own word.
          attribution: { automation: "external" },
          threadId,
          ...(projectId === undefined ? {} : { projectId }),
          ...(typeof title === "string"
            ? { title: generateThreadTitle(title), keepTitle: true }
            : {}),
          message: {
            text: `${prompt}\n\n(Opened by the ${install.displayName} plugin.)`,
          },
        })
        .pipe(Effect.result),
    ).then((opened) =>
      Result.isFailure(opened)
        ? openRefusalText(opened.failure)
        : opened.success.thread.id === threadId
          ? undefined
          : "HTTP 201",
    );
    if (failure !== undefined) {
      // Another open made it first.
      const raced = await db
        .prepare("SELECT owner_user_id FROM threads WHERE id = ?")
        .bind(threadId)
        .first<{ owner_user_id: string }>();
      if (raced?.owner_user_id !== owner)
        return refuse(
          502,
          "failed",
          `dx could not open the Thread (${failure}).`,
        );
    } else created = true;
  } else if (existing.owner_user_id !== owner)
    return refuse(409, "conflict", "dx could not open the Thread.");
  if (typeof key === "string")
    await db
      .prepare(
        `INSERT INTO plugin_thread_key (plugin_id, key, thread_id, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (plugin_id, key) DO UPDATE SET
           thread_id = excluded.thread_id, created_at = excluded.created_at`,
      )
      .bind(install.pluginId, key, threadId, new Date().toISOString())
      .run();
  return {
    ...reply(200, {
      threadId,
      url: await threadUrl(bindings, threadId),
      created,
    }),
    audit: { ...(typeof key === "string" ? { key } : {}), created },
  };
};

/**
 * Posts into a Thread this install opened, as a note (no model call) or,
 * with `wake: true` and the `post` grant, a message the agent answers.
 */
export const postInstallThread = async (
  /** The Threads service of the call that posts. */
  threads: ThreadsLayer,
  db: D1Database,
  install: ServiceInstall,
  threadId: string,
  body: Record<string, unknown>,
): Promise<ServiceReply> => {
  // Core's dispatcher checked the grant ("create" or "post"); waking the
  // agent, which this input asks for, needs "post".
  const grants = pluginThreadGrants(install.code.permissions.threads);
  const wake = body.wake === true;
  if (wake && !grants.includes("post"))
    return refuse(
      403,
      "not-granted",
      `${install.displayName} may add notes to its Threads but not wake the agent (permissions.threads: ["post"]).`,
    );
  const owner = actingUser(install);
  const text = body.text;
  if (typeof text !== "string" || text.trim() === "")
    return refuse(400, "bad-body", "A post needs text.");
  // A service posts only into Threads it opened and that are still open.
  const opened = await db
    .prepare(
      `SELECT 1 AS opened FROM plugin_thread_key AS pk
         JOIN threads ON threads.id = pk.thread_id
        WHERE pk.plugin_id = ? AND pk.thread_id = ?
          AND threads.lifecycle_state = 'active'`,
    )
    .bind(install.pluginId, threadId)
    .first<{ opened: number }>();
  if (opened === null || owner === undefined) {
    return refuse(
      403,
      "not-opened",
      "A plugin posts only into open Threads it opened with a key.",
    );
  }
  try {
    await postPluginThreadMessage(threads, {
      ownerUserId: owner,
      threadId,
      install: installRecord(install),
      body: text,
      note: !wake,
      idempotencyKey: `service:${crypto.randomUUID()}`,
    });
  } catch (cause) {
    // Threads.post's refusal, as the plugin refusal it maps to and that
    // refusal's status.
    if (cause instanceof PluginRefused)
      return refuse(REFUSAL_STATUS[cause.code], cause.code, cause.message);
    return refuse(
      502,
      "failed",
      cause instanceof Error ? cause.message : "dx could not post.",
    );
  }
  return { ...reply(200), audit: { chars: text.length } };
};

// ─── Cloud identity ────────────────────────────────────────────────────────

export const issueInstallToken = async (
  bindings: Bindings,
  _db: D1Database,
  install: ServiceInstall,
  body: Record<string, unknown>,
  runtime: "service" | "function" = "service",
): Promise<ServiceReply> => {
  const request = Schema.decodeUnknownOption(
    IssueWorkloadIdentityRequestSchema,
  )(body);
  if (Option.isNone(request))
    return refuse(
      400,
      "bad-body",
      'Send { "audience": "…", "ttlSeconds": 60 to 3600 }.',
    );
  try {
    const issued = await workloadIdentityBroker.issueForInstall(bindings, {
      ...request.value,
      install: {
        pluginId: install.pluginId,
        name: install.name,
        scope: install.scope,
        targetId: install.targetId,
      },
      runtime,
    });
    return {
      ...reply(200, { token: issued.token, expiresAt: issued.expiresAt }),
      audit: { subject: issued.subject, expiresAt: issued.expiresAt, runtime },
    };
  } catch (cause) {
    return cause instanceof WorkloadIdentityUnauthorized
      ? refuse(403, "denied", "This audience needs an attested Orb.")
      : refuse(
          503,
          "unavailable",
          "This deployment does not issue cloud identity tokens.",
        );
  }
};

/**
 * The same actions for function code (the Worker and durable function
 * tiers): one contract for both runtimes, so a plugin that moves between
 * them keeps its state, its Thread keys, and its identity. A repository's
 * plugin gets none of them; nobody installed it.
 */
export const actingInstallOf = (
  record: PluginInstallRecord,
): ServiceInstall | undefined =>
  record.scope === "repository"
    ? undefined
    : {
        pluginId: record.pluginId,
        name: record.name,
        displayName: record.displayName,
        scope: record.scope,
        targetId: record.targetId,
        version: record.version,
        integrity: record.integrity,
        code: record.code,
        installedByUserId: record.installedByUserId,
        package: record.package,
      };
