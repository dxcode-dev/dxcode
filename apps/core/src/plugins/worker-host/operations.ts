import { pluginThreadGrants, readStatePath } from "@dx/domain";
import {
  DISPATCHER_REFUSALS,
  PLUGIN_REFUSALS,
  type PluginCallGrants,
  type PluginOperationAudit,
  type PluginOperationInput,
  type PluginOperationName,
  type PluginRefusal,
  type PluginRuntime,
  pluginOperation,
} from "@dxcode/plugin-api";
import { Effect, Exit, type Layer, Schema } from "effect";
import type { Bindings } from "../../http/types.js";
import type { ThreadsLayer } from "../../threads/threads.js";
import { insertPluginAudit, type PluginAuditOutcome } from "../audit/audit.js";
import { pluginMcpServerEntries } from "../services/mcp-server-list.js";
import { PluginStore, type PluginStoreShape } from "../store/store.js";
import type { PromptKind } from "../thread-ui/store.js";
import {
  dataViewOf,
  readPluginViewState,
  setPluginViewState,
} from "../views/state.js";
import { Audited, audited } from "./audited.js";
import type { PluginHost, PluginInstallRecord } from "./host.js";
import { PluginRefused, refusalOfCode, refused } from "./refusal.js";

/**
 * Core's one dispatcher for plugin operations (wiki/plugin-api-design.md):
 * every operation in the table (`@dxcode/plugin-api`) reaches dx as
 * `call(name, input)`, from a Dynamic Worker, QuickJS, an Orb process, or a
 * program on a plugin Orb over DX_API. It refuses a name the table does not
 * have and an operation the runtime is not served, decodes a program's
 * input with the operation's schema, checks the call's grant, then runs the
 * operation's binding: the one function in Core that does it. What the
 * binding throws becomes one of the operation's `refusals`, or an internal
 * failure when it is none of them.
 */

/** Who calls, from where, and what it may reach. */
export interface OperationCall {
  readonly runtime: PluginRuntime;
  readonly install: PluginInstallRecord;
  readonly grants: PluginCallGrants;
  readonly db: D1Database;
  readonly bindings: Bindings;
  /**
   * The input came from outside dx as JSON, so the operation's schema
   * decodes it and refuses a field the operation does not take: a
   * program's `POST /<operation>`. DX_API's older paths pass what they read
   * to the functions, which check it as they did.
   */
  readonly strictInput?: boolean;
  /**
   * Keeps work an operation starts alive after its answer, such as a new
   * Thread's first-message delivery.
   */
  readonly waitUntil?: (promise: Promise<unknown>) => void;
  /** The install's storage and settings, built once from the environment. */
  readonly store: Layer.Layer<PluginStore>;
  /** The Threads service, built once where the call entered Core. */
  readonly threads: ThreadsLayer;
  /**
   * The plugin call's own host, for operations that keep state per call
   * (prompts, commands, posts per call); absent for a program.
   */
  readonly host?: PluginHost;
  /** Who the call acts as and where, for its audit row. */
  readonly actor: CallActor;
  /**
   * The Orb host's admission for `exec`: its process runs the command and
   * streams it, once this admits it (hosts/orb/runtime.ts).
   */
  readonly shellAdmit?: (request: unknown) => Promise<unknown>;
}

/** Whom a call acts for, as its audit row records it. */
export interface CallActor {
  /** The person it runs as: the Thread's owner, or the install's person. */
  readonly ownerUserId: string;
  /** The Thread it runs in; absent for a program or a webhook. */
  readonly threadId?: string;
  /** The member whose click started it, when not the owner. */
  readonly actorUserId?: string;
  readonly requestId?: string;
}

/** What one operation answers: its value, or one of its refusals. */
export type OperationAnswer =
  | { readonly value: unknown }
  | {
      readonly refused: PluginRefusal;
      readonly message: string;
      /** How DX_API's paths answered this refusal (refusal.ts). */
      readonly path?: { readonly status: number; readonly code: string };
    };

type Input<Name extends PluginOperationName> = {
  readonly [Field in keyof PluginOperationInput<Name>]?: unknown;
};

type Binding<Name extends PluginOperationName> = (
  call: OperationCall,
  input: Input<Name>,
) => Promise<unknown>;

const text = (value: unknown, fallback?: string) =>
  value === undefined && fallback !== undefined ? fallback : String(value);
const record = (value: unknown) =>
  (value ?? {}) as Readonly<Record<string, unknown>>;

/** The call's host, which only code running inside dx has. */
const hostOf = (call: OperationCall) => {
  if (call.host === undefined)
    throw refused("wrong_context", "This operation runs only inside dx.");
  return call.host;
};

/** Runs one question to the install's storage and settings. */
const store = <A>(
  call: OperationCall,
  question: (
    store: PluginStoreShape,
    owner: { readonly pluginId: string; readonly repository: boolean },
  ) => Effect.Effect<
    A,
    { readonly refusal: PluginRefusal; readonly message: string }
  >,
): Promise<A> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const plugins = yield* PluginStore;
      return yield* question(plugins, {
        pluginId: call.install.pluginId,
        repository: call.install.scope === "repository",
      }).pipe(
        Effect.map((value) => ({ value })),
        Effect.catch((error) => Effect.succeed({ refusal: error })),
      );
    }).pipe(Effect.provide(call.store)),
  ).then((answer) => {
    if ("refusal" in answer)
      throw refused(answer.refusal.refusal, answer.refusal.message);
    return answer.value;
  });

/** The install's key-value storage, which a draft does not have. */
const storage = <A>(
  call: OperationCall,
  question: Parameters<typeof store<A>>[1],
): Promise<A> => {
  // A draft is no install: it keeps its state in its own folder.
  if (call.install.draft !== undefined)
    throw refused(
      "wrong_context",
      "A draft plugin has no ctx.storage: keep its state in a file in its folder, or keep the plugin to use ctx.storage.",
    );
  return store(call, question);
};

/** A program-form reply from dx's install actions, as a value or refusal. */
const fromReply = async <A>(
  reply: Promise<{
    readonly status: number;
    readonly body: unknown;
    readonly audit?: Readonly<Record<string, unknown>>;
  }>,
  read: (body: Record<string, unknown>) => A,
): Promise<A | Audited<A>> => {
  const settled = await reply;
  const body = (settled.body ?? {}) as Record<string, unknown>;
  if (settled.status >= 400) {
    const error = body.error as
      | { readonly code?: unknown; readonly message?: unknown }
      | undefined;
    const code = typeof error?.code === "string" ? error.code : "failed";
    throw refused(
      refusalOfCode(error?.code),
      typeof error?.message === "string" ? error.message : "dx refused it.",
      { status: settled.status, code },
      // The function's own reason, as its rows recorded it.
      { reason: code },
    );
  }
  const value = read(body);
  return settled.audit === undefined
    ? value
    : audited(value, { detail: settled.audit });
};

/** The install a Thread or identity action acts for: never a repository's. */
const actingInstall = async (call: OperationCall) => {
  const requests = await import("../services/requests.js");
  const install = requests.actingInstallOf(call.install);
  if (install === undefined)
    throw refused(
      "wrong_context",
      "A repository's plugin has no install to act for.",
    );
  return { requests, install };
};

/** Each operation's one function in Core. A missing one fails to compile. */
const BINDINGS: { readonly [Name in PluginOperationName]: Binding<Name> } = {
  log: (call, { level, message, data }) =>
    hostOf(call).log(text(level), text(message), data ?? {}),
  "storage.get": (call, { key }) =>
    storage(call, (plugins, owner) => plugins.get(owner, text(key))),
  "storage.set": (call, { key, value }) =>
    storage(call, (plugins, owner) =>
      plugins.set(owner, text(key), value ?? null),
    ),
  "storage.delete": (call, { key }) =>
    storage(call, (plugins, owner) => plugins.delete(owner, text(key))),
  "storage.list": (call, { prefix }) =>
    storage(call, (plugins, owner) => plugins.list(owner, text(prefix, ""))),
  "settings.get": (call) =>
    store(call, (plugins) =>
      plugins.settings({
        pluginId: call.install.pluginId,
        settings: call.install.code.settings,
      }),
    ),
  fetch: (call, { url, init }) =>
    hostOf(call).fetch(
      text(url),
      record(init) as Parameters<PluginHost["fetch"]>[1],
    ),
  "secrets.get": (call, { name }) => hostOf(call).secret(text(name)),
  "tools.call": (call, { name, input }) =>
    hostOf(call).callTool(text(name), record(input)),
  "ai.generate": (call, input) =>
    hostOf(call).generate(input as Parameters<PluginHost["generate"]>[0]),
  "views.set": async (call, { viewId, path, value }) => {
    const { install, bindings } = call;
    if (install.scope === "repository")
      throw refused(
        "wrong_context",
        "A plugin a repository carries has no views.",
      );
    const write = {
      install,
      viewId: text(viewId),
      path: text(path, ""),
      value,
    };
    // A draft keeps its views' state with it, in its Thread's object.
    const result = await (install.draft !== undefined
      ? (await import("../drafts/views.js")).setDraftViewState(bindings, write)
      : setPluginViewState(bindings, write));
    if (!result.ok)
      throw refused(refusalOfCode(result.code), result.message, {
        status:
          result.code === "unknown-view"
            ? 404
            : result.code === "too-large"
              ? 413
              : result.code === "busy"
                ? 429
                : 400,
        code: result.code,
      });
    return result.version;
  },
  "views.get": async (call, { viewId, path }) => {
    const { install, db, bindings } = call;
    const id = text(viewId);
    if (install.scope === "repository" || dataViewOf(install, id) === undefined)
      throw refused(
        "not_found",
        `${install.name} has no view ${JSON.stringify(id)}; declare each in the manifest's views.`,
      );
    const stored =
      install.draft !== undefined
        ? await (await import("../drafts/views.js")).readDraftViewState(
            bindings,
            install.draft.threadId,
            install.name,
            id,
          )
        : await readPluginViewState(db, install.pluginId, id);
    const state = stored?.state ?? null;
    const at = text(path, "");
    return at === "" ? state : (readStatePath(state, at) ?? null);
  },
  "threads.create": (call, input) => hostOf(call).createThread(input),
  "threads.open": async (call, input) => {
    const { requests, install } = await actingInstall(call);
    return fromReply(
      requests.openInstallThread(
        call.threads,
        call.bindings,
        call.db,
        install,
        { ...input },
      ),
      (body) => ({
        threadId: String(body.threadId),
        url: String(body.url),
        created: body.created === true,
      }),
    );
  },
  "threads.post": async (call, { threadId, text: body, wake }) => {
    const { requests, install } = await actingInstall(call);
    return fromReply(
      requests.postInstallThread(
        call.threads,
        call.db,
        install,
        text(threadId),
        { text: body, wake: wake === true },
      ),
      () => undefined,
    );
  },
  "threads.info": (call, { threadId }) => hostOf(call).threadInfo(threadId),
  "threads.messages": (call, { threadId, options }) =>
    hostOf(call).threadMessages(threadId, record(options)),
  "threads.append": (call, { threadId, text: body, note }) =>
    hostOf(call).threadPost(threadId, body, note),
  "thread.createQuickAction": (call, { action }) =>
    hostOf(call).createQuickAction(record(action)),
  "thread.removeQuickAction": (call, { id }) =>
    hostOf(call).removeQuickAction(text(id)),
  "ui.prompt": (call, { kind, options }) =>
    hostOf(call).uiPrompt(kind as PromptKind, record(options)),
  "ui.notify": (call, { message, level }) =>
    hostOf(call).uiNotify(text(message), level ?? "info"),
  exec: (call, { command, cwd, timeoutMs }) => {
    // On the Orb host the process runs the command and streams it; dx
    // admits it here, with the Worker host's checks.
    if (call.runtime === "orb") {
      if (call.shellAdmit === undefined)
        throw refused(
          "wrong_context",
          "Commands on the Orb host run only through ctx.$.",
        );
      return call.shellAdmit({ command, cwd, timeoutMs });
    }
    return hostOf(call).exec({
      command: text(command),
      ...(cwd === undefined ? {} : { cwd }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
  },
  "host.call": (call, { kind, fn, args }) =>
    hostOf(call).hostCall(text(kind), text(fn), args ?? null),
  "plugins.call": (call, { plugin, fn, args, budgetMs }) =>
    hostOf(call).pluginCall(text(plugin), text(fn), args ?? null, budgetMs),
  "agents.run": (call, { definition, message, options }) =>
    hostOf(call).runAgent(definition, text(message), record(options)),
  "triggers.url": (call, { name }) => hostOf(call).triggerUrl(text(name)),
  "notifications.send": (call, input) => hostOf(call).notificationsSend(input),
  "notifications.outcome": (call, input) =>
    hostOf(call).notificationsOutcome(input),
  "notifications.respond": (call, input) =>
    hostOf(call).notificationsRespond(input),
  "asks.get": (call, { id }) => hostOf(call).asksGet(text(id)),
  "asks.update": (call, { id, ...options }) =>
    hostOf(call).asksUpdate(text(id), options),
  "asks.answer": (call, { id, ...options }) =>
    hostOf(call).asksAnswer(text(id), options),
  "asks.close": (call, { id }) => hostOf(call).asksClose(text(id)),
  "accounts.complete": (call, input) => hostOf(call).accountsComplete(input),
  "identity.token": async (call, { audience, ttlSeconds }) => {
    const { requests, install } = await actingInstall(call);
    return fromReply(
      requests.issueInstallToken(
        call.bindings,
        call.db,
        install,
        {
          audience,
          ...(ttlSeconds === undefined || ttlSeconds === null
            ? {}
            : { ttlSeconds }),
        },
        call.runtime === "program" ? "service" : "function",
      ),
      (body) => ({
        token: String(body.token),
        expiresAt: Number(body.expiresAt),
      }),
    );
  },
  "mcp.servers": async (call) => {
    if (call.install.code.service?.mcp === undefined)
      throw refused("not_found", "This plugin's program runs no MCP servers.");
    return {
      servers: await pluginMcpServerEntries(call.db, call.install.pluginId),
    };
  },
};

/**
 * The grants of a program on a plugin Orb: what its install was granted,
 * outside any Thread. A program is always a personal or workspace install.
 */
export const programGrants = (
  install: PluginInstallRecord,
): PluginCallGrants => {
  // A program's own install actions, from its manifest as code inside dx
  // has them (host.ts, pluginCallInfo): never a repository's plugin, which
  // nobody installed.
  const threads = new Set(pluginThreadGrants(install.code.permissions.threads));
  const installed = install.scope !== "repository";
  return {
    network: false,
    secrets: false,
    tools: false,
    ai: false,
    prompt: false,
    notify: false,
    quickActions: false,
    threads: false,
    shell: false,
    threadRead: false,
    threadPost: false,
    agents: false,
    // A view the manifest does not declare is not_found, as the paths said.
    viewState: true,
    threadOpen: installed && threads.has("create"),
    threadPostOwn: installed && (threads.has("create") || threads.has("post")),
    identity: installed,
  };
};

const isRefusal = (code: unknown): code is PluginRefusal =>
  typeof code === "string" && Object.hasOwn(PLUGIN_REFUSALS, code);

/** What a binding threw, as the refusal it names: its own or its helper's. */
const refusalOf = (error: unknown) => {
  if (error instanceof PluginRefused) return error.code;
  const named = (error as { readonly refusal?: unknown } | null)?.refusal;
  return isRefusal(named) ? named : undefined;
};

/** Runs one operation for `call`, answering its value or a refusal. */
export const dispatchPluginOperation = async (
  call: OperationCall,
  name: unknown,
  input: unknown,
): Promise<OperationAnswer> => {
  const operation = pluginOperation(name);
  if (
    operation === undefined ||
    !(operation.runtimes as ReadonlyArray<PluginRuntime>).includes(call.runtime)
  )
    return {
      refused: "not_found",
      message: `dx has no plugin operation ${typeof name === "string" ? JSON.stringify(name) : String(name)} here.`,
    };
  let fields: unknown =
    typeof input === "object" && input !== null && !Array.isArray(input)
      ? input
      : {};
  // A program's JSON comes from outside dx: its schema checks it first, and
  // a field the operation does not take is refused, not dropped.
  if (call.strictInput === true) {
    const decoded = Schema.decodeUnknownExit(
      operation.input as Schema.Codec<unknown>,
      { onExcessProperty: "error" },
    )(input ?? {});
    if (Exit.isFailure(decoded)) {
      await auditRow(call, operation, record(fields)).refused("bad_input");
      return {
        refused: "bad_input",
        message: `${operation.name} takes other input: ${String(decoded.cause).slice(0, 500)}`,
      };
    }
    fields = decoded.value;
  }
  const row = auditRow(call, operation, record(fields));
  if (operation.grant !== undefined && call.grants[operation.grant] !== true) {
    const message = `${call.install.name} was not granted ${operation.name}.`;
    await row.refused("not_granted");
    return { refused: "not_granted", message };
  }
  const binding = BINDINGS[operation.name] as Binding<PluginOperationName>;
  try {
    const answered = await binding(call, fields as Input<PluginOperationName>);
    if (answered instanceof Audited) {
      await row.succeeded(answered.detail, answered.target);
      return { value: answered.value };
    }
    await row.succeeded();
    return { value: answered };
  } catch (error) {
    const code = refusalOf(error);
    const message = error instanceof Error ? error.message : String(error);
    if (
      code !== undefined &&
      ((operation.refusals as ReadonlyArray<PluginRefusal>).includes(code) ||
        (DISPATCHER_REFUSALS as ReadonlyArray<PluginRefusal>).includes(code))
    ) {
      await row.refused(
        code,
        error instanceof PluginRefused ? error.audit : undefined,
      );
      return {
        refused: code,
        message,
        ...(error instanceof PluginRefused && error.path !== undefined
          ? { path: error.path }
          : {}),
      };
    }
    // Not one of the operation's refusals: a bug, passed on as it is.
    await row.failed(message);
    throw error;
  }
};

/** Refusals that say dx failed the call, not that it refused the plugin. */
const DX_FAILED: ReadonlySet<PluginRefusal> = new Set([
  "failed",
  "call_failed",
  "unavailable",
  "timed_out",
]);

/**
 * The call's row in the plugin audit, as its operation's `audit` in the
 * table says: written here when the call ends, except the rows the table
 * says the operation's own function writes. An operation with no `audit`
 * writes none. A row that cannot be written is logged, never thrown.
 */
const auditRow = (
  call: OperationCall,
  operation: NonNullable<ReturnType<typeof pluginOperation>>,
  input: Readonly<Record<string, unknown>>,
) => {
  const audit = operation.audit as PluginOperationAudit | undefined;
  const byFunction = audit?.writtenByFunction?.rows;
  const write = async (
    outcome: PluginAuditOutcome,
    detail: Readonly<Record<string, unknown>> | undefined,
    reached?: string,
  ) => {
    if (audit === undefined || byFunction === "all") return;
    if (outcome === "success" && byFunction === "success") return;
    const named =
      typeof audit.target === "function"
        ? audit.target(input)
        : typeof audit.target === "string"
          ? input[audit.target]
          : undefined;
    // A Thread operation that names no Thread reached the calling one.
    const target =
      reached ??
      (typeof named === "string" && named !== ""
        ? named
        : audit.target === "threadId"
          ? call.actor.threadId
          : undefined);
    await insertPluginAudit(call.db, {
      ...(call.actor.actorUserId === undefined
        ? {}
        : { actorUserId: call.actor.actorUserId }),
      ...(call.actor.requestId === undefined
        ? {}
        : { requestId: call.actor.requestId }),
      pluginId: call.install.pluginId,
      pluginName: call.install.name,
      pluginVersion: call.install.version,
      scope: call.install.scope,
      ownerUserId: call.actor.ownerUserId,
      ...(call.actor.threadId === undefined
        ? {}
        : { threadId: call.actor.threadId }),
      action:
        typeof audit.action === "function" ? audit.action(input) : audit.action,
      ...(target === undefined ? {} : { target: target.slice(0, 256) }),
      outcome,
      ...(detail === undefined ? {} : { detail }),
    }).catch(() => undefined);
  };
  return {
    succeeded: (detail?: Readonly<Record<string, unknown>>, target?: string) =>
      write("success", detail, target),
    refused: (
      code: PluginRefusal,
      detail?: Readonly<Record<string, unknown>>,
    ) =>
      write(DX_FAILED.has(code) ? "failed" : "rejected", {
        ...detail,
        refusal: code,
      }),
    failed: (message: string) =>
      write("failed", { reason: message.slice(0, 300) }),
  };
};
