import { RpcTarget } from "cloudflare:workers";
import {
  channelReceives,
  EnvironmentVariableName,
  EnvironmentVariableRepository,
  generateThreadTitle,
  PLUGIN_HOST_KINDS,
  type PluginBundleCode,
  type PluginCodeUiGrant,
  type PluginHostKind,
  type PluginIconSet,
  pluginHostKinds,
  pluginSecretSource,
  pluginThreadGrants,
  type UserId,
} from "@dx/domain";
import type { PluginAuditAction } from "@dxcode/plugin-api";
import {
  limitRefusal,
  PLUGIN_OPERATIONS,
  type PluginCallGrants,
} from "@dxcode/plugin-api";
import { D1Client } from "@effect/sql-d1";
import { getLogger } from "@logtape/logtape";
import { Effect, Layer, Option, Result, Schema } from "effect";
import type { ExecutionWorkspacesShape } from "../../execution/execution.js";
import type { Bindings } from "../../http/types.js";
import type { LinkedAccounts } from "../../notifications/notifications.js";
import { egressFetch } from "../../off-cloudflare/egress.js";
import {
  decryptEnvironmentVariable,
  loadConfigEncryptionKeyring,
} from "../../settings/environment-variables/encryption.js";
import { EnvironmentVariableRepositoryD1 } from "../../settings/environment-variables/repository-d1.js";
import {
  liveCatalogLoaded,
  loadLiveCatalog,
} from "../../settings/model-routing/live-catalog.js";
import type { InstallManager } from "../../settings/plugins/bundles/access.js";
import { redactTriggerCapabilities } from "../../settings/triggers/direct.js";
import { readCallingThread } from "../../threads/calling-thread.js";
import { ownerPrincipal } from "../../threads/owner-principal.js";
import {
  openRefusalText,
  Threads,
  type ThreadsLayer,
  withThreads,
} from "../../threads/threads.js";
import {
  modelGranted,
  pluginAgentDefinitionOf,
  REASONING_EFFORTS,
  type ReasoningEffort,
  runsOnClaudePlan,
  selectionForModel,
  startAgentThread,
  waitForAgentAnswer,
} from "../agents/agents.js";
import { insertPluginAudit } from "../audit/audit.js";
import { callFileForm, type FileForm } from "../files/form.js";
import { pluginCallLimitMs } from "../limits.js";
import {
  deleteInstallSecret,
  pluginSecretsAllowed,
  putInstallSecret,
  readInstallSecret,
} from "../secrets/install-secrets.js";
import { PluginStore } from "../store/store.js";
import {
  deleteQuickAction,
  expirePrompt,
  insertNotice,
  insertPrompt,
  insertQuickAction,
  invalidatePluginUi,
  noticeOf,
  type PromptKind,
  promptAnswerOf,
  promptPollDelay,
  promptSeconds,
  promptSpecOf,
  quickActionOf,
  takePromptAnswer,
  waitForPromptAnswer,
} from "../thread-ui/thread-ui.js";
import { callPlugin } from "../views/plugin-calls.js";
import { type Audited, audited } from "./audited.js";
import type { PluginCallerRole } from "./caller-role.js";
import {
  dispatchPluginOperation,
  type RateAdmissionPoints,
} from "./operations.js";
import {
  PluginRefused,
  passOn,
  plainRefusalOfCode,
  refusalOfHostReason,
  refusalOfModelCode,
  refusalOfThreadAccess,
  refused,
  refusedThreadOpen,
} from "./refusal.js";
import {
  openThreadWorkspace,
  type PluginShellGate,
  type PluginShellRunner,
  pluginShellRunner,
} from "./shell.js";
import {
  postPluginThreadMessage,
  reachThread,
  readPluginThreadMessages,
  THREAD_POST_MAX_CHARS,
  ThreadAccessRefused,
  threadInfoOf,
  threadMessagesOptionsOf,
} from "./thread-access.js";
import { pluginHostKind } from "./worker.js";

/**
 * The dx side of one plugin call: an RPC target the plugin's Dynamic Worker
 * receives with the call and calls back into for every capability. It acts
 * for one install, one Thread, and the Thread's owner, checks each request
 * against the install's granted permissions, and is closed when the call
 * returns, so a stub the plugin keeps reaches nothing.
 */

const logger = getLogger(["dx", "plugins", "worker-host"]);

// Limits, from the operation table.
const limits = {
  fetch: PLUGIN_OPERATIONS.fetch.limits,
  ai: PLUGIN_OPERATIONS["ai.generate"].limits,
  create: PLUGIN_OPERATIONS["threads.create"].limits,
  agents: PLUGIN_OPERATIONS["agents.run"].limits,
};
/**
 * `agent.run`'s audit action, from the table: the run's refusals and its
 * answer (`step: "answer"`) write their rows under it.
 */
const AGENT_RUN_AUDIT = PLUGIN_OPERATIONS["agents.run"].audit.action;
export const FETCH_RESPONSE_BYTES = limits.fetch.responseBytes;
export const FETCH_TIMEOUT_MS = limits.fetch.timeoutMs;
export const AI_MAX_TOKENS = limits.ai.maxTokens;
const AI_TIMEOUT_MS = limits.ai.timeoutMs;

/** How long `threads.create` waits for a new Thread's first message. */
const CREATE_THREAD_SETTLE_MS = 15_000;

/** The install a call runs for, as resolution recorded it. */
export interface PluginInstallRecord {
  readonly pluginId: string;
  readonly name: string;
  readonly displayName: string;
  readonly scope: "personal" | "workspace" | "repository";
  /**
   * The user (personal) or workspace (workspace) that installed it, or the
   * Project whose repository carries it (repository).
   */
  readonly targetId: string;
  readonly version: string;
  readonly integrity: string;
  readonly code: PluginBundleCode;
  /** The plugin's icon files by hash, for its UI and author tags. */
  readonly iconSet?: PluginIconSet;
  /** Who installed it; a workspace install's schedules and listeners run as them. */
  readonly installedByUserId?: string;
  // ─── The Orb host ───
  /**
   * The plugin's own files, kept for the Orb: dxd lays them out as
   * `PLUGIN_ROOT` for the Orb host. Read with the install, no extra query.
   */
  readonly package?: { readonly sha256: string; readonly size: number };
  // ─── Draft plugins ───
  /**
   * A draft loaded with `dxd plugin load`: its code runs from `folder` in
   * the Orb of the one Thread that loaded it, and nowhere else.
   */
  readonly draft?: { readonly folder: string; readonly threadId: string };
}

/** What the plugin's runtime is told about a call. */
export interface PluginCallInfo {
  readonly install: {
    readonly scope: "personal" | "workspace" | "repository";
    readonly pluginName: string;
    readonly version: string;
  };
  /**
   * `ctx.caller`: the person the call acts for and what they may do to the
   * install. `role` is filled where the call enters (`withHost`), from the
   * person only when they asked for the call (`personActed`), else
   * `member`.
   */
  readonly caller: {
    readonly userId: string;
    readonly role?: PluginCallerRole;
    /** The person's name and handle from their account, for their own click. */
    readonly name?: string;
    readonly handle?: string;
  };
  /**
   * Wall-clock time each tool call, command, or host call gets
   * (`pluginCallLimitMs`).
   */
  readonly callMs?: number;
  /** The Thread the call runs in; absent for a webhook trigger. */
  readonly threadId?: string;
  /** What the call may reach; the runtime builds `ctx` from it. */
  readonly grants: PluginCallGrants;
  // ─── Hosts ───
  /**
   * The hosts `ctx.host(kind)` may reach; absent when the manifest uses the
   * plain `host: "worker"` form, so `ctx.host` is too.
   */
  readonly hosts?: ReadonlyArray<PluginHostKind>;
  /** The plugin whose `ctx.plugins.call` this export call serves. */
  readonly calledBy?: string;
  /**
   * `ctx.files`: how bytes cross this call and how many, beside the grant
   * `files` (wiki/plugin-files-design.md, "Where it works"). A stream in a
   * Dynamic Worker; base64 in QuickJS and on an Orb, which says so itself.
   */
  readonly files?: FileForm;
}

export interface PluginHostDependencies {
  readonly db: D1Database;
  readonly bindings: Bindings;
  /**
   * The Threads service of the request or agent turn that made the call.
   * A call that is its own entry into Core (an event, a trigger, a
   * schedule) has none, and the call builds one (`hostThreads`).
   */
  readonly threads?: ThreadsLayer;
  /**
   * Linked accounts (`LinkedAccounts`) of the request or agent turn that
   * made the call, built where it entered Core; `withHost` builds one for
   * a call that is its own entry (a trigger, an event, a schedule).
   */
  readonly accounts?: Layer.Layer<LinkedAccounts>;
  /**
   * The Thread workspaces a plugin's commands run in, built once for the
   * call where it enters (`withHost`), at its first command.
   */
  readonly executionWorkspaces?: () => Promise<ExecutionWorkspacesShape>;
  readonly install: PluginInstallRecord;
  /** The Thread the call runs in; absent for a webhook trigger. */
  readonly threadId?: string;
  readonly ownerUserId: string;
  /**
   * The person whose click started the call, when it was not the owner: a
   * member of a shared Thread. It is `ctx.caller`, and every audit row the
   * call writes records it as `actorUserId`.
   */
  readonly actorUserId?: string;
  /**
   * The person the call acts for asked for it alone: their click on a
   * view's call button or a screen's `exports.call`, or a plugin tool call
   * in a response whose every word they wrote, with no automation
   * delivering any of it (`soleAuthor`). Only then does `ctx.caller.role`
   * read what that person may do to the install; any other call (a
   * response nobody wrote or that read anyone else's words, a hook, an
   * event, a trigger, a schedule, a channel's message) has `member`, so a
   * check for `admin` never passes for a call no admin asked for alone.
   */
  readonly personActed?: true;
  /**
   * Proof that the person who caused the call may change the install (a
   * workspace admin, or a personal install's owner), which only the plugin
   * settings authorization builds. A hook the table marks
   * `causedBy: "manager"` runs only with it.
   */
  readonly causedByManager?: InstallManager;
  /** Runs one of this Thread's dx tools; absent where no tool call is in reach. */
  readonly callTool?: (
    name: string,
    input: Readonly<Record<string, unknown>>,
  ) => Promise<unknown>;
  /**
   * The call serves an agent turn that a plugin's posted message started.
   * Its posts may not wake an agent again, so plugins cannot keep Threads
   * working by answering each other's, or their own, posts.
   */
  readonly turnStartedByPlugin?: boolean;
  /**
   * Told when a prompt starts and stops waiting on a person, so the call's
   * time limits pause meanwhile.
   */
  readonly humanWait?: { start(): void; end(): void };
  /**
   * Checks the plugin's commands against the Thread's other plugins'
   * `tool.call` handlers. Without it the call runs no commands: dx runs
   * them only where it can check them.
   */
  readonly shellGate?: PluginShellGate;
  // ─── Hosts ───
  /** The request that started the call, for log lines. */
  readonly requestId?: string;
  /**
   * The webhook delivery this call serves. A retried delivery keeps it, so
   * `threads.create` derives its Thread IDs from it and a retry finds the
   * Threads an earlier attempt started instead of starting them again. Only
   * the delivery's own plugin gets it, never a plugin it calls.
   */
  readonly deliveryId?: string;
  /** The workspace billed for the install's Orb host. */
  readonly workspaceId?: string;
  /** The host running this call; `worker` when absent. */
  readonly currentHost?: PluginHostKind;
  // ─── Plugin-to-plugin calls ───
  /** The plugins whose calls led here, outermost first. */
  readonly callChain?: ReadonlyArray<string>;
  /**
   * The plugins whose emits led to this call, outermost first: set for an
   * event's handler, and kept through its `plugins.call`, so an emit inside
   * an export joins the same chain (wiki/plugin-events-design.md, "Loops").
   */
  readonly eventChain?: ReadonlyArray<string>;
  /** The plugin whose `ctx.plugins.call` this call serves. */
  readonly calledBy?: string;
  /** What is left of this call's time limit; set by the worker host. */
  readonly remainingMs?: () => number;
  /**
   * The installs a `ctx.plugins.call` may reach, when the caller already
   * resolved them; otherwise one D1 read when the plugin first calls.
   */
  readonly peers?: () => Promise<ReadonlyArray<PluginInstallRecord>>;
  /**
   * The Thread is archived and the plugin runs there as `live`: no posts,
   * prompts, agents, or Orb commands.
   */
  readonly archivedLive?: boolean;
  /**
   * Keeps work a call starts alive after its response, such as a new
   * Thread's first-message delivery. Without one, `threads.create` waits for
   * that work itself: a promise nobody holds is cancelled when the request
   * ends, and the first message would wait for the minute sweep.
   */
  readonly waitUntil?: (promise: Promise<unknown>) => void;
  /**
   * The install's storage and settings (`PluginStore`), its layer built
   * where the call's dependencies are, from the environment's D1.
   */
  readonly store?: Layer.Layer<PluginStore>;
  /**
   * The call serves a hook the table marks `storageOnly`, such as
   * `changes.prompt`, which a GET runs: every grant is off, and the
   * dispatcher runs only operations the table marks `storageOnly`.
   * `dispatchPluginEvent` sets it from the hook.
   */
  readonly storageOnly?: boolean;
}

/** No grant: a `storageOnly` call's. */
const NO_GRANTS: PluginCallGrants = {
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
};

/**
 * The Threads service a plugin call uses: its caller's, or one for it.
 * With no request to keep follow-up work alive, `collect` keeps it, for
 * the call to wait on.
 */
export const hostThreads = (
  dependencies: PluginHostDependencies,
  collect?: (promise: Promise<unknown>) => void,
) =>
  dependencies.threads ??
  Threads.fromEnv(dependencies.bindings, {
    ...((dependencies.waitUntil ?? collect) === undefined
      ? {}
      : {
          waitUntil: (dependencies.waitUntil ?? collect) as (
            promise: Promise<unknown>,
          ) => void,
        }),
  });

/** The time one call gets: the install's (`pluginCallLimitMs`). */
export const pluginCallMs = (
  dependencies: Pick<PluginHostDependencies, "install">,
  _fallback?: number,
): number => pluginCallLimitMs(dependencies.install.scope);

export const pluginCallInfo = (
  dependencies: PluginHostDependencies,
): PluginCallInfo => {
  const info = grantedCallInfo(dependencies);
  if (dependencies.storageOnly !== true) return info;
  // Nothing beyond its own storage and settings, so no other host either.
  const { hosts: _hosts, ...rest } = info;
  return { ...rest, grants: NO_GRANTS };
};

/** What the manifest grants the call, where it runs. */
const grantedCallInfo = (
  dependencies: PluginHostDependencies,
): PluginCallInfo => {
  const { permissions } = dependencies.install.code;
  const ui = new Set(permissions.ui ?? []);
  const threads = new Set(pluginThreadGrants(permissions.threads));
  return {
    install: {
      scope: dependencies.install.scope,
      pluginName: dependencies.install.name,
      version: dependencies.install.version,
    },
    caller: { userId: dependencies.actorUserId ?? dependencies.ownerUserId },
    callMs: pluginCallMs(dependencies),
    ...(dependencies.threadId === undefined
      ? {}
      : { threadId: dependencies.threadId }),
    ...(permissions.files === undefined
      ? {}
      : {
          files: callFileForm(
            dependencies.bindings,
            pluginHostKind(dependencies.bindings) === "quickjs"
              ? "quickjs"
              : "worker",
          ),
        }),
    grants: {
      network: permissions.network.length > 0,
      secrets: permissions.secrets.length > 0,
      tools:
        permissions.tools.length > 0 && dependencies.callTool !== undefined,
      ai: permissions.ai && dependencies.threadId !== undefined,
      // A call another plugin made cannot wait on a person: its time is
      // the caller's, which keeps running.
      prompt:
        ui.has("prompt") &&
        dependencies.threadId !== undefined &&
        dependencies.calledBy === undefined &&
        dependencies.archivedLive !== true,
      notify: ui.has("notify") && dependencies.threadId !== undefined,
      quickActions:
        ui.has("quick-action") && dependencies.threadId !== undefined,
      // Only a webhook delivery may start Threads: inside a Thread a plugin
      // that starts Threads would run again in each one it starts.
      threads: threads.has("create") && dependencies.threadId === undefined,
      threadRead: threads.has("read"),
      threadPost: threads.has("post") && dependencies.archivedLive !== true,
      agents:
        permissions.agents === true &&
        dependencies.threadId !== undefined &&
        dependencies.archivedLive !== true &&
        dependencies.install.scope !== "repository",
      // A webhook delivery has no Thread, so no Orb to run commands in.
      shell:
        permissions.shell === true &&
        dependencies.threadId !== undefined &&
        dependencies.shellGate !== undefined &&
        dependencies.archivedLive !== true,
      plugins: (permissions.plugins ?? []).length > 0,
      // Declaring an event is the grant to emit it; a repository's or a
      // draft's plugin is refused `wrong_context` when it does.
      events: (dependencies.install.code.events ?? []).length > 0,
      // Its own timers: a personal or workspace install whose manifest
      // lists `timer.fired`, the only way an install timer is heard, or
      // declares objects, whose timers fire their class's `onTimer`; never
      // a repository's or a draft's, which nobody installed for anyone.
      timers:
        dependencies.install.scope !== "repository" &&
        dependencies.install.draft === undefined &&
        (permissions.hooks.includes("timer.fired") ||
          (dependencies.install.code.objects ?? []).length > 0),
      // Its own objects: a personal or workspace install that declares any.
      objects:
        dependencies.install.scope !== "repository" &&
        dependencies.install.draft === undefined &&
        (dependencies.install.code.objects ?? []).length > 0,
      viewState:
        (dependencies.install.code.dataViews?.length ?? 0) > 0 &&
        dependencies.install.scope !== "repository",
      // ─── Install actions ───
      // What a service does over DX_API, for function code: a personal or
      // workspace install, never a repository's plugin, which nobody
      // installed.
      threadOpen:
        dependencies.install.scope !== "repository" &&
        threads.has("create") &&
        dependencies.archivedLive !== true,
      threadPostOwn:
        dependencies.install.scope !== "repository" &&
        (threads.has("create") || threads.has("post")) &&
        dependencies.archivedLive !== true,
      identity: dependencies.install.scope !== "repository",
      // Its own files: an install whose manifest asks for them. A draft's
      // or a repository's call is refused `wrong_context` by the binding.
      files: permissions.files !== undefined,
      directTriggers:
        dependencies.install.scope !== "repository" &&
        dependencies.install.draft === undefined &&
        (dependencies.install.code.triggers?.length ?? 0) > 0,
      // People are notified by an install someone made: never a
      // repository's plugin, which nobody installed.
      notificationsSend:
        dependencies.install.scope !== "repository" &&
        permissions.notifications === true,
      notificationsOutcome:
        dependencies.install.scope !== "repository" &&
        dependencies.install.draft === undefined &&
        (dependencies.install.code.channels?.length ?? 0) > 0,
      accounts:
        dependencies.install.scope !== "repository" &&
        dependencies.install.draft === undefined &&
        (dependencies.install.code.channels ?? []).some(
          (channel) => channel.address === "account",
        ),
      // Messages from outside conversations, as the people who linked
      // their senders through this install: never a repository's plugin or
      // a draft, which nobody's links went through.
      conversations:
        dependencies.install.scope !== "repository" &&
        dependencies.install.draft === undefined &&
        (dependencies.install.code.channels ?? []).some(channelReceives),
    },
    // ─── Hosts ───
    ...(dependencies.install.code.hosts === undefined
      ? {}
      : {
          hosts: pluginHostKinds(dependencies.install.code).filter(
            (kind) => kind !== (dependencies.currentHost ?? "worker"),
          ),
        }),
    ...(dependencies.calledBy === undefined
      ? {}
      : { calledBy: dependencies.calledBy }),
  };
};

/** Whether a host name is one `network` grants: exact, or `*.` subdomains. */
export const hostGranted = (
  network: ReadonlyArray<string>,
  hostname: string,
): boolean => {
  const host = hostname.toLowerCase();
  return network.some((granted) =>
    granted.startsWith("*.")
      ? host.endsWith(granted.slice(1)) && host.length > granted.length - 1
      : host === granted,
  );
};

export class PluginHost extends RpcTarget {
  #open = true;
  readonly #ended = new AbortController();
  #threadsCreated = 0;
  readonly #dependencies: PluginHostDependencies;
  #callThreads: ThreadsLayer | undefined;
  /** Follow-up work this call's own service started, with no request to keep it. */
  readonly #outliving: Array<Promise<unknown>> = [];

  /**
   * The Threads service this call uses: its caller's, or one built once
   * for the call when it entered Core on its own (an event, a trigger, a
   * schedule).
   */
  #threads() {
    this.#callThreads ??= hostThreads(this.#dependencies, (promise) => {
      this.#outliving.push(promise);
    });
    return this.#callThreads;
  }

  constructor(dependencies: PluginHostDependencies) {
    super();
    this.#dependencies = dependencies;
  }

  /**
   * The event chain this call runs in, for `events.emit`'s binding. Static,
   * so the plugin's side of the RPC never sees it.
   */
  static eventChainOf(host: PluginHost): ReadonlyArray<string> {
    return host.#dependencies.eventChain ?? [];
  }

  #shell: PluginShellRunner | undefined;

  /** Prompts this call is waiting on, expired if the call ends first. */
  readonly #waiting = new Set<string>();
  /** Set from the moment a prompt is asked until it resolves. */
  #asking = false;

  /**
   * Every operation the plugin's code calls, by its name in the operation
   * table (`@dxcode/plugin-api`): Core's one dispatcher (operations.ts).
   */
  async call(
    name: unknown,
    input: unknown,
    from?: unknown,
    /** The Orb host's: admits a command its process runs and streams. */
    orb?: { readonly shellAdmit: (request: unknown) => Promise<unknown> },
  ) {
    if (!this.#open)
      return {
        refused: "call_ended",
        message: "This plugin call has ended; dx no longer serves it.",
      } as const;
    const dependencies = this.#check();
    return dispatchPluginOperation(
      {
        // QuickJS and the Orb host say where the code runs; a Dynamic
        // Worker sends two arguments.
        runtime: from === "quickjs" || from === "orb" ? from : "worker",
        install: dependencies.install,
        grants: pluginCallInfo(dependencies).grants,
        ...(dependencies.storageOnly === true ? { storageOnly: true } : {}),
        db: dependencies.db,
        bindings: dependencies.bindings,
        store: dependencies.store ?? PluginStore.layer(dependencies.db),
        threads: this.#threads(),
        ...(dependencies.accounts === undefined
          ? {}
          : { accounts: dependencies.accounts }),
        ...(dependencies.waitUntil === undefined
          ? {}
          : { waitUntil: dependencies.waitUntil }),
        host: this,
        ...(orb === undefined ? {} : { shellAdmit: orb.shellAdmit }),
        actor: {
          ownerUserId: dependencies.ownerUserId,
          ...(dependencies.threadId === undefined
            ? {}
            : { threadId: dependencies.threadId }),
          ...(dependencies.actorUserId === undefined
            ? {}
            : { actorUserId: dependencies.actorUserId }),
          // Only a person's own ask lends a call their person (agent.ts).
          ...(dependencies.personActed === true ? { personActed: true } : {}),
          ...(dependencies.requestId === undefined
            ? {}
            : { requestId: dependencies.requestId }),
        },
      },
      name,
      input,
    );
  }

  /** Ends the call: every later request from the plugin fails. */
  close() {
    this.#open = false;
    this.#ended.abort(new Error("The plugin call ended."));
    this.#shell?.stop();
    if (this.#waiting.size === 0) return;
    const { db, bindings, threadId } = this.#dependencies;
    if (threadId === undefined) return;
    const ids = [...this.#waiting];
    this.#waiting.clear();
    void Promise.all(ids.map((id) => expirePrompt(db, id)))
      .then(() => invalidatePluginUi(bindings, threadId))
      .catch(() => undefined);
  }

  #check() {
    if (!this.#open)
      throw refused(
        "call_ended",
        "This plugin call has ended; dx no longer serves it.",
      );
    return this.#dependencies;
  }

  async log(level: string, message: string, data: unknown) {
    const dependencies = this.#check();
    const { install, threadId } = dependencies;
    // A plugin that provides a channel is handed people's phone numbers;
    // none reaches a log, whatever it writes.
    const { receivesAddresses, redactNumbers } = await import(
      "../../notifications/notifications.js"
    );
    const personal = receivesAddresses(install.code)
      ? redactNumbers
      : <A>(value: A) => value;
    const properties = {
      event: "plugin_log",
      pluginId: install.pluginId,
      plugin: install.name,
      version: install.version,
      requestId: dependencies.requestId,
      threadId,
      // A direct trigger hands the code its own URL; its capability never
      // reaches a log, whatever the plugin writes.
      data: personal(redactTriggerCapabilities(data)),
    };
    const text = `Plugin ${install.name}: ${personal(redactTriggerCapabilities(message)).slice(0, 2_000)}`;
    if (level === "error") logger.error(text, properties);
    else if (level === "warn") logger.warn(text, properties);
    else logger.info(text, properties);
  }

  async fetch(
    url: string,
    init: {
      readonly method?: string;
      readonly headers?: Readonly<Record<string, string>>;
      readonly body?: string;
    },
  ) {
    const { install } = this.#check();
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      throw refused("bad_input", "fetch needs an absolute https:// URL.");
    }
    if (target.protocol !== "https:" || target.port !== "")
      throw refused(
        "bad_input",
        "Plugins reach only https:// URLs on port 443.",
      );
    if (target.username !== "" || target.password !== "")
      throw refused("bad_input", "A fetch URL must not hold user info.");
    const network = install.code.permissions.network;
    if (!hostGranted(network, target.hostname))
      throw refused(
        "not_granted",
        `${install.name} may not reach ${target.hostname}; its manifest grants ${network.join(", ") || "no hosts"}.`,
      );
    const method = (init.method ?? "GET").toUpperCase();
    const response = await egressFetch(target, {
      method,
      headers: init.headers ?? {},
      ...(init.body === undefined || method === "GET" || method === "HEAD"
        ? {}
        : { body: init.body }),
      // A redirect could leave the granted hosts.
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const tooLarge = () =>
      new Error(
        `The response is larger than ${FETCH_RESPONSE_BYTES.toLocaleString("en-US")} bytes.`,
      );
    if (
      Number(response.headers.get("content-length") ?? 0) > FETCH_RESPONSE_BYTES
    ) {
      await response.body?.cancel();
      throw tooLarge();
    }
    const chunks: Array<Uint8Array> = [];
    let total = 0;
    const reader = response.body?.getReader();
    while (reader !== undefined) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > FETCH_RESPONSE_BYTES) {
        await reader.cancel();
        throw tooLarge();
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const headers: Record<string, string> = {};
    for (const [name, value] of response.headers)
      if (name !== "set-cookie") headers[name] = value;
    return {
      status: response.status,
      headers,
      body: new TextDecoder().decode(bytes),
    };
  }

  async secret(name: string) {
    const { install, db, bindings } = this.#check();
    if (!install.code.permissions.secrets.includes(name))
      throw refused(
        "not_granted",
        `${install.name} was not granted the secret ${name}.`,
      );
    // Nobody installed a repository plugin, so no scope's secrets are its.
    if (install.scope === "repository")
      throw refused(
        "wrong_context",
        "Plugins from a repository get no secrets.",
      );
    // A personal install's secret is a personal override: a workspace the
    // owner belongs to may turn those off, the install's own included.
    if (!(await pluginSecretsAllowed(db, install)))
      throw refused(
        "denied",
        "Your workspace does not allow personal secrets for plugins, so dx did not read it.",
      );
    // A name the install holds itself is read from its own secrets and
    // nowhere else: no workspace, personal, or Project secret stands in.
    const source = pluginSecretSource(install.code.permissions, name);
    if (source !== undefined) {
      if (install.draft !== undefined) return undefined;
      const keyring = await Effect.runPromise(
        loadConfigEncryptionKeyring(bindings),
      );
      return readInstallSecret(db, keyring, {
        pluginId: install.pluginId,
        name,
        source,
      });
    }
    const decodedName = Schema.decodeUnknownOption(EnvironmentVariableName)(
      name,
    );
    if (Option.isNone(decodedName)) return undefined;
    const own =
      install.scope === "personal"
        ? ({ scope: "personal", id: install.targetId } as const)
        : ({ scope: "workspace", id: install.targetId } as const);
    // In a Thread, the Thread's Project secret is the fallback: the
    // Thread's commands already receive it. The install's own scope comes
    // first, so a Project's creator cannot shadow a workspace plugin's
    // secret, and the Project is read only when the own scope has none.
    const { threadId } = this.#check();
    const projectOf = async () =>
      threadId === undefined
        ? undefined
        : ((
            await db
              .prepare("SELECT project_id FROM threads WHERE id = ? LIMIT 1")
              .bind(threadId)
              .first<{ project_id: string }>()
          )?.project_id ?? undefined);
    const projectTarget = Effect.promise(projectOf).pipe(
      Effect.map((id) =>
        id === undefined ? undefined : ({ scope: "project", id } as const),
      ),
    );
    return Effect.runPromise(
      Effect.gen(function* () {
        const variables = yield* EnvironmentVariableRepository;
        const usable = (
          candidate: Option.Option<{ kind: string; enabled: boolean }>,
        ) =>
          Option.isSome(candidate) &&
          candidate.value.kind === "secret" &&
          candidate.value.enabled;
        let found = yield* variables.findByName(
          own as never,
          decodedName.value,
        );
        if (!usable(found)) {
          const project = yield* projectTarget;
          if (project !== undefined)
            found = yield* variables.findByName(
              project as never,
              decodedName.value,
            );
        }
        if (
          Option.isNone(found) ||
          found.value.kind !== "secret" ||
          !found.value.enabled
        )
          return undefined;
        const keyring = yield* loadConfigEncryptionKeyring(bindings);
        return yield* decryptEnvironmentVariable(
          keyring,
          {
            id: found.value.id,
            target: found.value.target,
            name: found.value.name,
            kind: found.value.kind,
          },
          found.value.envelope,
        );
      }).pipe(
        Effect.provide(
          EnvironmentVariableRepositoryD1(db).pipe(
            Layer.provide(D1Client.layer({ db })),
          ),
        ),
      ),
    );
  }

  /**
   * The install's own secret `name`, which the manifest marks
   * `from: "install"`: stored encrypted with the install, never in Secrets &
   * Env Vars, so no Thread's commands receive it.
   */
  async setSecret(name: string, value: string) {
    const { install, db, bindings } = await this.#writableSecret(name);
    const keyring = await Effect.runPromise(
      loadConfigEncryptionKeyring(bindings),
    );
    await putInstallSecret(
      db,
      keyring,
      { pluginId: install.pluginId, name, source: "install" },
      value,
      { now: new Date().toISOString() },
    );
  }

  /** Deletes the install's own secret `name`; nothing when none is stored. */
  async deleteSecret(name: string) {
    const { install, db } = await this.#writableSecret(name);
    await deleteInstallSecret(db, { pluginId: install.pluginId, name });
  }

  /** The call's dependencies when its code may write the secret `name`. */
  async #writableSecret(name: string) {
    const dependencies = this.#check();
    const { install } = dependencies;
    if (
      !install.code.permissions.secrets.includes(name) ||
      pluginSecretSource(install.code.permissions, name) !== "install"
    )
      throw refused(
        "not_granted",
        `${install.name} may write only secrets its manifest marks { name, from: "install" }; ${name} is not one.`,
      );
    // A repository's or a draft's plugin has no install row to hold it.
    if (install.scope === "repository" || install.draft !== undefined)
      throw refused(
        "wrong_context",
        "Only an installed plugin holds secrets of its own.",
      );
    // A secret it may not read, it may not write either.
    if (!(await pluginSecretsAllowed(dependencies.db, install)))
      throw refused(
        "denied",
        "Your workspace does not allow personal secrets for plugins, so dx did not store it.",
      );
    return dependencies;
  }

  async callTool(name: string, input: Readonly<Record<string, unknown>>) {
    const { install, callTool } = this.#check();
    if (!install.code.permissions.tools.includes(name))
      throw refused(
        "not_granted",
        `${install.name} was not granted the tool ${name}.`,
      );
    if (callTool === undefined)
      throw refused(
        "wrong_context",
        "dx tools are in reach only while a tool call runs.",
      );
    return callTool(name, input);
  }

  /**
   * Refuses what a `live` plugin may not do in an archived Thread. The
   * in-isolate grants hide these too, but a QuickJS guest reaches the host
   * directly, so the host checks again.
   */
  #notArchivedLive(what: string) {
    const dependencies = this.#check();
    if (dependencies.archivedLive === true)
      throw refused(
        "thread_archived",
        `The Thread is archived; plugins may not ${what} in it.`,
      );
    return dependencies;
  }

  #ui(grant: PluginCodeUiGrant) {
    const dependencies = this.#check();
    if (!(dependencies.install.code.permissions.ui ?? []).includes(grant))
      throw refused(
        "not_granted",
        `${dependencies.install.name} was not granted the ${grant} UI permission.`,
      );
    const { threadId } = dependencies;
    if (threadId === undefined)
      throw refused(
        "no_thread",
        "Plugin UI shows in a Thread; this call has none.",
      );
    return { ...dependencies, threadId };
  }

  /**
   * Shows a confirm, input, or select above the Thread's composer and waits
   * for a person's answer. Resolves null when nobody answers in time.
   */
  async uiPrompt(kind: PromptKind, options: unknown) {
    this.#ui("prompt");
    this.#notArchivedLive("ask questions");
    // dx's own cards (change, secret) are never a plugin's to show.
    if (kind !== "confirm" && kind !== "input" && kind !== "select")
      throw refused(
        "bad_input",
        "A plugin asks with confirm, input, or select.",
      );
    // One question at a time per call, so a call cannot keep its time limits
    // paused with prompts it never awaits.
    if (this.#asking)
      throw refused(
        "busy",
        "A plugin call asks one question at a time: await the last one before asking another.",
      );
    this.#asking = true;
    try {
      return await this.#ask(kind, options);
    } finally {
      this.#asking = false;
    }
  }

  async #ask(kind: PromptKind, options: unknown) {
    const { db, bindings, install, threadId, humanWait } = this.#ui("prompt");
    const spec = promptSpecOf(kind, options);
    const seconds = promptSeconds(
      typeof options === "object" && options !== null
        ? (options as { timeoutSeconds?: unknown }).timeoutSeconds
        : undefined,
    );
    const id = await insertPrompt(db, {
      threadId,
      pluginId: install.pluginId,
      pluginName: install.displayName,
      kind,
      spec,
      ownerOnly: "secret" in spec && spec.secret === true,
      seconds,
    });
    this.#waiting.add(id);
    humanWait?.start();
    try {
      await invalidatePluginUi(bindings, threadId);
      const started = Date.now();
      const deadline = started + seconds * 1_000;
      while (this.#open && Date.now() < deadline) {
        await waitForPromptAnswer(id, promptPollDelay(Date.now() - started));
        // A call that ended while waiting must not take the answer.
        if (!this.#open) break;
        const state = await takePromptAnswer(db, id);
        if (state.status === "answered") {
          this.#waiting.delete(id);
          await invalidatePluginUi(bindings, threadId);
          return promptAnswerOf(kind, spec, state.answer);
        }
        if (state.status === "gone") {
          this.#waiting.delete(id);
          return null;
        }
      }
      this.#waiting.delete(id);
      if (await expirePrompt(db, id))
        await invalidatePluginUi(bindings, threadId);
      return null;
    } finally {
      humanWait?.end();
    }
  }

  /** A toast for everyone who has the Thread open. */
  async uiNotify(
    message: unknown,
    level: unknown,
    admission: RateAdmissionPoints,
  ) {
    const { db, bindings, install, threadId } = this.#ui("notify");
    const notice = noticeOf(message, level);
    // The Thread's notices a minute, counted once the notice is known good.
    const spent = await admission.windows();
    if (spent !== undefined) throw refused("rate_limited", spent);
    await insertNotice(db, {
      threadId,
      pluginId: install.pluginId,
      pluginName: install.displayName,
      ...notice,
    });
    await invalidatePluginUi(bindings, threadId);
  }

  async createQuickAction(options: unknown) {
    const { db, bindings, install, threadId } = this.#ui("quick-action");
    const action = quickActionOf(options);
    const id = await insertQuickAction(db, {
      threadId,
      pluginId: install.pluginId,
      pluginName: install.displayName,
      ...action,
    });
    await invalidatePluginUi(bindings, threadId);
    return id;
  }

  /**
   * Calls another plugin's exported function for `ctx.plugins.call`;
   * dx checks the grant and both installs, and audits it.
   */
  async pluginCall(
    plugin: unknown,
    fn: unknown,
    args: unknown,
    budgetMs?: unknown,
  ) {
    const dependencies = this.#check();
    if (typeof plugin !== "string" || typeof fn !== "string")
      throw refused(
        "bad_input",
        "ctx.plugins.call takes a plugin name and a function name.",
      );
    return callPlugin(
      dependencies,
      plugin,
      fn,
      args,
      typeof budgetMs === "number" && Number.isFinite(budgetMs)
        ? budgetMs
        : undefined,
    );
  }

  async removeQuickAction(id: unknown) {
    const { db, bindings, install, threadId } = this.#ui("quick-action");
    if (typeof id !== "string") return false;
    const removed = await deleteQuickAction(db, {
      threadId,
      pluginId: install.pluginId,
      id,
    });
    if (removed) await invalidatePluginUi(bindings, threadId);
    return removed;
  }

  /**
   * One audit row for `agents.run`, whose rows its own code writes (the
   * table's `audit.writtenByFunction`): the start's refusals here, the
   * start in `startAgentThread`, and the answer.
   */
  #audit(
    action: PluginAuditAction,
    outcome: "success" | "rejected" | "failed",
    detail: Record<string, unknown>,
    target?: string,
  ) {
    const { db, install, threadId, ownerUserId, actorUserId } =
      this.#dependencies;
    return insertPluginAudit(db, {
      ...(actorUserId === undefined ? {} : { actorUserId }),
      pluginId: install.pluginId,
      pluginName: install.name,
      pluginVersion: install.version,
      scope: install.scope,
      ownerUserId,
      ...(threadId === undefined ? {} : { threadId }),
      action,
      ...(target === undefined ? {} : { target }),
      outcome,
      detail,
    });
  }

  async generate(options: {
    readonly prompt?: unknown;
    readonly system?: unknown;
    readonly maxTokens?: unknown;
    readonly model?: unknown;
    readonly reasoningEffort?: unknown;
  }) {
    const { install, db, bindings, threadId } = this.#check();
    const refuse = (reason: string, message: string) => {
      throw refused(
        reason === "claude plan" ? "wrong_context" : "not_granted",
        message,
        undefined,
        {
          reason,
          ...(typeof options.model === "string"
            ? { model: options.model }
            : {}),
        },
      );
    };
    if (!install.code.permissions.ai)
      return refuse(
        "not granted ai",
        `${install.name} was not granted model calls.`,
      );
    if (typeof options.prompt !== "string" || options.prompt.trim() === "")
      throw refused("bad_input", "ai.generate needs a prompt.");
    if (options.model !== undefined) {
      if (typeof options.model !== "string")
        throw refused("bad_input", "ai.generate's model is text.");
      if (!modelGranted(install.code, options.model))
        return refuse(
          "model not granted",
          `${install.name} may not choose the model ${options.model}: the plugin's permissions.models does not list it.`,
        );
      if (runsOnClaudePlan(options.model))
        return refuse(
          "claude plan",
          "A Claude Pro/Max plan model runs only through Claude Code, not for a plugin's own model calls. Choose an API model.",
        );
    }
    if (
      options.reasoningEffort !== undefined &&
      !(REASONING_EFFORTS as ReadonlyArray<unknown>).includes(
        options.reasoningEffort,
      )
    )
      throw refused(
        "bad_input",
        `ai.generate's reasoningEffort is one of ${REASONING_EFFORTS.join(", ")}.`,
      );
    const coordinator = bindings.BYOK_CREDENTIAL_COORDINATOR;
    if (coordinator === undefined)
      throw refused(
        "unavailable",
        "This deployment has no model routing for plugins.",
      );
    if (threadId === undefined)
      throw refused("no_thread", "ai.generate runs only inside a Thread.");
    const thread = await readCallingThread(db, threadId);
    const effort = options.reasoningEffort as ReasoningEffort | undefined;
    const selection =
      typeof options.model === "string"
        ? selectionForModel(options.model, effort)
        : thread.selection;
    const maxTokens =
      typeof options.maxTokens === "number" && options.maxTokens > 0
        ? Math.min(Math.floor(options.maxTokens), AI_MAX_TOKENS)
        : limits.ai.defaultMaxTokens;
    const started = Date.now();
    const response = await coordinator
      .get(coordinator.idFromName(`byok-${threadId}`))
      .fetch("https://dx-byok.invalid/complete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          threadId,
          ownerUserId: thread.ownerUserId,
          selection,
          // A plugin's call is its own completion, recorded in the usage
          // ledger against this Thread; it never joins a title's.
          plugin: { id: install.pluginId, name: install.name },
          ...(effort === undefined ? {} : { reasoning: effort }),
          systemPrompt:
            typeof options.system === "string" && options.system.trim() !== ""
              ? options.system
              : `You answer requests from the ${install.displayName} plugin inside dx. Reply with the answer only.`,
          message: options.prompt,
          maxTokens,
        }),
        signal: AbortSignal.timeout(AI_TIMEOUT_MS),
      })
      .catch((error: unknown) => {
        if (
          (error as { readonly name?: unknown } | null)?.name === "TimeoutError"
        )
          throw refused(
            "timed_out",
            `The model did not answer within ${AI_TIMEOUT_MS / 1_000} seconds.`,
          );
        throw error;
      });
    const body = await response
      .json<{ text?: string; code?: string; message?: string }>()
      .catch(() => ({}) as { text?: string; code?: string; message?: string });
    const model = typeof options.model === "string" ? options.model : "thread";
    if (response.ok && typeof body.text === "string")
      return audited(body.text, {
        detail: {
          model,
          ...(effort === undefined ? {} : { reasoningEffort: effort }),
          durationMs: Date.now() - started,
        },
      });
    const code = body.code ?? `HTTP_${response.status}`;
    throw refused(
      refusalOfModelCode(code),
      `The model call failed (${code}${body.message === undefined ? "" : `: ${body.message}`}).`,
      undefined,
      { model, code },
    );
  }

  /**
   * Runs a plugin agent as a child Thread of this call's Thread and waits
   * for its answer. The call's time limits stop while it waits.
   */
  async runAgent(
    definition: unknown,
    message: unknown,
    options: { readonly timeoutMs?: unknown; readonly title?: unknown } = {},
  ) {
    const dependencies = this.#notArchivedLive("run agents");
    const { install, db, bindings, threadId, ownerUserId } = dependencies;
    if (threadId === undefined)
      throw refused("no_thread", "agent.run runs only inside a Thread.");
    if (
      install.code.permissions.agents !== true ||
      install.scope === "repository"
    ) {
      await this.#audit(AGENT_RUN_AUDIT, "rejected", {
        reason:
          install.scope === "repository"
            ? "repository plugin"
            : "not granted agents",
      });
      throw refused(
        "not_granted",
        `${install.name} was not granted running agents (permissions.agents).`,
      );
    }
    if (typeof message !== "string" || message.trim() === "")
      throw refused("bad_input", "agent.run needs a message.");
    if (message.length > limits.agents.messageChars)
      throw refused(
        limitRefusal(
          "too_large",
          limits.agents.messageChars,
          (most) => `agent.run's message is at most ${most} characters.`,
        ),
      );
    if (
      options.title !== undefined &&
      (typeof options.title !== "string" ||
        options.title.length > limits.agents.titleChars)
    )
      throw refused(
        "bad_input",
        `agent.run's title is text of at most ${limits.agents.titleChars} characters.`,
      );
    const timeoutMs =
      typeof options.timeoutMs === "number" && options.timeoutMs > 0
        ? Math.min(Math.floor(options.timeoutMs), limits.agents.maxTimeoutMs)
        : limits.agents.defaultTimeoutMs;
    let agent: ReturnType<typeof pluginAgentDefinitionOf>;
    try {
      agent = pluginAgentDefinitionOf(install.code, definition);
    } catch (error) {
      await this.#audit(AGENT_RUN_AUDIT, "rejected", {
        reason: error instanceof Error ? error.message.slice(0, 300) : "",
      });
      throw error;
    }
    const caller = await readCallingThread(db, threadId);
    if (caller.ownerUserId !== ownerUserId)
      throw refused("thread_not_found", "This Thread is unavailable.");
    const started = await startAgentThread({
      bindings,
      threads: this.#threads(),
      db,
      install,
      ownerUserId,
      ...(this.#dependencies.actorUserId === undefined
        ? {}
        : { actorUserId: this.#dependencies.actorUserId }),
      // Keeps the first message's delivery alive past this call.
      ...(this.#dependencies.waitUntil === undefined
        ? {}
        : { waitUntil: this.#dependencies.waitUntil }),
      definition: agent,
      prompt: message,
      // Named for the agent and its request: a run started here has no
      // execution context for dx to generate a title in.
      title:
        typeof options.title === "string"
          ? options.title
          : `${agent.display?.label ?? agent.name}: ${
              message.trim().split("\n")[0]?.slice(0, 80) ?? ""
            }`,
      parent: {
        threadId,
        ...(caller.projectless ? {} : { projectId: caller.projectId }),
        selection: caller.selection,
      },
      startedBy: "plugin",
    });
    if (started.submissionId === undefined)
      throw refused(
        "failed",
        `The agent's Thread ${started.threadId} started without a first turn.`,
      );
    dependencies.humanWait?.start();
    try {
      const text = await waitForAgentAnswer({
        bindings,
        threads: this.#threads(),
        db,
        ownerUserId,
        threadId: started.threadId,
        submissionId: started.submissionId,
        timeoutMs,
        // The call ending stops the wait; the agent's Thread keeps running.
        signal: this.#ended.signal,
      });
      await this.#audit(
        AGENT_RUN_AUDIT,
        "success",
        { step: "answer", agent: agent.name, characters: text.length },
        started.threadId,
      );
      return { threadId: started.threadId, text };
    } catch (error) {
      await this.#audit(
        AGENT_RUN_AUDIT,
        "failed",
        {
          step: "answer",
          agent: agent.name,
          reason: error instanceof Error ? error.message.slice(0, 300) : "",
        },
        started.threadId,
      );
      throw error;
    } finally {
      dependencies.humanWait?.end();
    }
  }

  async createThread(options: {
    readonly prompt?: unknown;
    readonly projectId?: unknown;
    readonly title?: unknown;
    /** One of this plugin's own views that shows as an app, by id. */
    readonly type?: unknown;
  }) {
    const { install, ownerUserId } = this.#check();
    if (
      options.type !== undefined &&
      (typeof options.type !== "string" ||
        !(install.code.dataViews ?? []).some(
          ({ id, show }) => id === options.type && show.includes("app"),
        ))
    )
      throw refused(
        "not_found",
        `${install.name} has no view ${String(options.type)} that shows as an app; a plugin starts Threads only of its own app views.`,
      );
    // As the route checks: a Thread type never comes from a repository's
    // own plugin.
    if (options.type !== undefined && install.scope === "repository")
      throw refused(
        "wrong_context",
        `${install.name} is carried by a repository, so it cannot start Threads of its own type.`,
      );
    if (
      !pluginThreadGrants(install.code.permissions.threads).includes("create")
    )
      throw refused(
        "not_granted",
        `${install.name} was not granted starting Threads.`,
      );
    if (this.#dependencies.threadId !== undefined)
      throw refused(
        "wrong_context",
        "threads.create runs only for a webhook trigger.",
      );
    // The prompt's and title's lengths and the projectId's shape are in
    // the operation's input schema, which Core's dispatcher checked.
    if (typeof options.prompt !== "string" || options.prompt.trim() === "")
      throw refused("bad_input", "threads.create needs a prompt.");
    this.#threadsCreated += 1;
    if (this.#threadsCreated > limits.create.perDelivery)
      throw refused(
        limitRefusal(
          "limit_reached",
          limits.create.perDelivery,
          (most) => `A plugin call may start at most ${most} Threads.`,
        ),
      );
    // A webhook delivery's Threads have IDs its retries derive again: a
    // retry finds the Thread an earlier attempt started and returns it. The
    // ID hashes in this install, so only its own delivery made it. A
    // plugin's Thread is written with its first message pending in one
    // batch, and the sweep delivers one the request did not, so a row found
    // here has started or will; a deleted one stays deleted.
    const threadId =
      this.#dependencies.deliveryId === undefined
        ? `thr_${crypto.randomUUID()}`
        : await deliveryThreadId(
            this.#dependencies.deliveryId,
            install.pluginId,
            this.#threadsCreated,
          );
    if (this.#dependencies.deliveryId !== undefined) {
      const earlier = await this.#dependencies.db
        .prepare("SELECT owner_user_id FROM threads WHERE id = ?1")
        .bind(threadId)
        .first<string>("owner_user_id");
      if (earlier === ownerUserId) return { threadId };
      if (earlier !== null)
        throw refused("conflict", "dx could not start the Thread (HTTP 409).");
    }
    // The Thread resolves its model against the runtime catalog. A screen's
    // call skips the middleware that loads it (app.ts), as may any call
    // that is its own entry into Core, so an isolate that has not read it
    // reads it here; a loaded one adds no statement.
    if (!liveCatalogLoaded()) await loadLiveCatalog(this.#dependencies.db);
    // A call with no request to keep work alive (a queued trigger, an
    // event) keeps the open's follow-up work, the first message's delivery,
    // in `#outliving`, and waits for it below.
    const threads = this.#threads();
    // A webhook's text, not the owner's: tools that act only on the
    // owner's own word (manage_dx) refuse it.
    const opened = await withThreads(threads, (service) =>
      service
        .open({
          actor: ownerPrincipal(ownerUserId),
          attribution: { automation: "external" },
          threadId,
          ...(options.projectId === undefined
            ? {}
            : { projectId: options.projectId as string }),
          // Shortened as a Thread title is, so a long one never fails creation.
          ...(options.title === undefined
            ? {}
            : {
                title: generateThreadTitle(options.title as string),
                keepTitle: true,
              }),
          ...(typeof options.type === "string"
            ? { pluginThreadType: `${install.name}/${options.type}` }
            : {}),
          message: {
            text: `${options.prompt}\n\n(Started by the ${install.displayName} plugin.)`,
          },
        })
        .pipe(Effect.result),
    );
    if (Result.isFailure(opened))
      throw refusedThreadOpen(
        opened.failure._tag,
        `dx could not start the Thread (${openRefusalText(opened.failure)}).`,
      );
    // The first message's delivery runs after the response; with no request
    // to keep it alive, wait for it here, at most as long as a delivery takes.
    const outliving = this.#outliving.splice(0);
    if (outliving.length > 0)
      await Promise.race([
        Promise.allSettled(outliving),
        new Promise((resolve) => setTimeout(resolve, CREATE_THREAD_SETTLE_MS)),
      ]);
    const created = { id: opened.success.thread.id };
    return { threadId: created.id };
  }

  /**
   * Runs one shell command in the Thread's Orb (`ctx.$`, `ctx.exec`) and
   * resolves its exit code and output, also when it exits non-zero.
   */
  async exec(request: unknown) {
    const dependencies = this.#notArchivedLive("run commands");
    const { install, threadId, shellGate } = dependencies;
    if (install.code.permissions.shell !== true)
      throw refused(
        "not_granted",
        `${install.name} was not granted running commands.`,
      );
    if (threadId === undefined)
      throw refused(
        "no_thread",
        "Commands run in a Thread's Orb, and a webhook delivery has no Thread. Start one with ctx.threads.create and run them there.",
      );
    if (shellGate === undefined)
      throw refused(
        "wrong_context",
        "dx runs a plugin's commands only where it can check them against the Thread's tool.call plugins, and this call is not one of those.",
      );
    const { executionWorkspaces } = dependencies;
    this.#shell ??= pluginShellRunner({
      db: dependencies.db,
      ...(executionWorkspaces === undefined
        ? {}
        : {
            openWorkspace: (id: string) =>
              openThreadWorkspace(executionWorkspaces, id),
          }),
      install,
      threadId,
      ownerUserId: dependencies.ownerUserId,
      ...(dependencies.actorUserId === undefined
        ? {}
        : { actorUserId: dependencies.actorUserId }),
      gate: shellGate,
      isOpen: () => this.#open,
    });
    return this.#shell.run(request);
  }

  // ─── Threads: read and post (permissions.threads read, post) ────────────

  #threadGrant(grant: "read" | "post") {
    const dependencies = this.#check();
    if (
      !pluginThreadGrants(
        dependencies.install.code.permissions.threads,
      ).includes(grant)
    )
      throw new ThreadAccessRefused(
        grant === "read"
          ? `${dependencies.install.name} was not granted reading Threads.`
          : `${dependencies.install.name} was not granted posting into Threads.`,
        "not_granted",
      );
    return dependencies;
  }

  /**
   * Runs one Thread action. `target` is the Thread the plugin named, or the
   * calling Thread. The dispatcher writes the call's audit row: a value
   * with its detail, or the refusal, keeping why the Thread functions
   * refused it.
   */
  async #threadAction<T>(
    targetId: unknown,
    run: (target: string | undefined) => Promise<{
      value: T;
      detail?: Record<string, unknown>;
    }>,
  ): Promise<T | Audited<T>> {
    const { threadId } = this.#check();
    const target =
      targetId === undefined || targetId === null ? threadId : targetId;
    try {
      const { value, detail } = await run(
        typeof target === "string" ? target : undefined,
      );
      return detail === undefined ? value : audited(value, { detail });
    } catch (error) {
      // The plugin gets the refusal, never the class behind it.
      if (error instanceof ThreadAccessRefused)
        throw refused(
          refusalOfThreadAccess(error.reason),
          error.message,
          undefined,
          { reason: error.reason },
        );
      if (error instanceof PluginRefused) throw error;
      throw error instanceof Error
        ? passOn(
            plainRefusalOfCode(
              (error as Error & { readonly code?: unknown }).code,
            ),
            error.message,
            undefined,
            { reason: error.message.slice(0, 300) },
          )
        : refused("failed", "dx could not do it.");
    }
  }

  #reach(target: string | undefined, need: "read" | "post") {
    const { db, install, ownerUserId, threadId } = this.#check();
    if (target === undefined)
      throw new ThreadAccessRefused(
        "This call runs in no Thread: name one with ctx.threads.get(id).",
        "no_thread",
      );
    return reachThread(
      db,
      {
        install,
        ownerUserId,
        ...(threadId === undefined ? {} : { callingThreadId: threadId }),
      },
      target,
      need,
    );
  }

  /** A Thread's details: `ctx.thread.info()` or a handle's. */
  async threadInfo(targetId?: unknown) {
    return this.#threadAction(targetId, async (target) => {
      this.#threadGrant("read");
      return { value: threadInfoOf(await this.#reach(target, "read")) };
    });
  }

  /** A page of a Thread's messages: at most 20. */
  async threadMessages(targetId: unknown, options: unknown) {
    return this.#threadAction(targetId, async (target) => {
      this.#threadGrant("read");
      let checked: ReturnType<typeof threadMessagesOptionsOf>;
      try {
        checked = threadMessagesOptionsOf(options);
      } catch (error) {
        throw new ThreadAccessRefused(
          error instanceof Error ? error.message : "Invalid options.",
          "invalid_options",
        );
      }
      const reach = await this.#reach(target, "read");
      const messages = await readPluginThreadMessages(
        this.#threads(),
        this.#check().ownerUserId,
        reach.id,
        checked,
      );
      return {
        value: messages,
        detail: {
          from: checked.from,
          offset: checked.offset,
          limit: checked.limit,
          returned: messages.length,
        },
      };
    });
  }

  /**
   * Posts into a Thread as the caller, marked as the plugin's: a message the
   * agent answers, or a note (`note`) recorded without a model call.
   */
  async threadPost(
    targetId: unknown,
    body: unknown,
    note: unknown,
    admission: RateAdmissionPoints,
  ) {
    const asNote = note === true;
    return this.#threadAction(targetId, async (target) => {
      const dependencies = this.#threadGrant("post");
      if (dependencies.archivedLive === true)
        throw new ThreadAccessRefused(
          "The Thread is archived; plugins may not post from it.",
          "archived",
        );
      const { install, ownerUserId } = dependencies;
      if (typeof body !== "string" || body.trim() === "")
        throw new ThreadAccessRefused("A post needs text.", "invalid_body");
      if (body.length > THREAD_POST_MAX_CHARS)
        throw refused(
          limitRefusal(
            "too_large",
            THREAD_POST_MAX_CHARS,
            (most) => `A post is at most ${most} characters.`,
          ),
          undefined,
          { reason: "too_long" },
        );
      if (!asNote && dependencies.turnStartedByPlugin === true)
        throw new ThreadAccessRefused(
          "A plugin's message started this turn, so plugins may post only notes now: a message would wake an agent again.",
          "plugin_turn",
        );
      // Counted before any wait, so posts sent at once share the limit.
      const full = admission.inCall();
      if (full !== undefined)
        throw refused(full, undefined, { reason: "call_limit" });
      const reach = await this.#reach(target, "post");
      // The Thread's posts a minute, counted once the post is known good.
      const spent = await admission.windows();
      if (spent !== undefined)
        throw new ThreadAccessRefused(spent, "rate_limit");
      const posted = await postPluginThreadMessage(this.#threads(), {
        ownerUserId,
        threadId: reach.id,
        install,
        body,
        note: asNote,
        idempotencyKey: `plugin_${install.pluginId}_${crypto.randomUUID()}`,
      });
      return {
        value: { submissionId: posted.submissionId },
        detail: { chars: body.length },
      };
    });
  }

  // ─── Hosts ───
  /**
   * `ctx.host(kind).call(fn, args)`: runs a function the install's code
   * exposed in another host, with this same capability object's inputs.
   * Refused, and logged, when the manifest names no such host.
   */
  async hostCall(kind: unknown, fn: unknown, args: unknown) {
    const dependencies = this.#check();
    const { install } = dependencies;
    const from = dependencies.currentHost ?? "worker";
    const started = Date.now();
    const { logPluginHostCall, pluginHostRefusal, pluginHostRuntime } =
      await import("../hosts/index.js");
    const host = (PLUGIN_HOST_KINDS as ReadonlyArray<unknown>).includes(kind)
      ? (kind as PluginHostKind)
      : undefined;
    const log = (outcome: string, detail?: string) =>
      logPluginHostCall({
        requestId: dependencies.requestId,
        installId: install.pluginId,
        host: host ?? "unknown",
        from,
        call: "host-call",
        outcome,
        ms: Date.now() - started,
        threadId: dependencies.threadId,
        detail,
      });
    if (host === undefined) {
      log("not-declared", `unknown host ${String(kind).slice(0, 32)}`);
      throw refused(
        "bad_input",
        `dx has no host named ${String(kind).slice(0, 32)}.`,
      );
    }
    // The function name's shape and length are in the operation's input
    // schema, which Core's dispatcher checked.
    if (typeof fn !== "string") {
      log("failed", "bad function name");
      throw refused(
        "bad_input",
        "ctx.host(kind).call takes the name of an exposed function.",
      );
    }
    // A host calling itself would start a fresh call, and limit, each time.
    if (host === from) {
      log("failed", "a host cannot call itself");
      throw refused(
        "wrong_context",
        `This code already runs in the ${host} host; call the function directly.`,
      );
    }
    const refusal = pluginHostRefusal(install.code, host);
    if (refusal !== undefined) {
      log(refusal.reason);
      throw refused(refusalOfHostReason(refusal.reason), refusal.message);
    }
    const runtime = pluginHostRuntime(host, {
      dependencies: {
        ...dependencies,
        currentHost: host,
      },
    });
    if (runtime === undefined) {
      log("unavailable");
      throw refused(
        "unavailable",
        `This deployment does not run the ${host} host.`,
      );
    }
    // The other host enforces its own limit; this call's limit pauses
    // meanwhile, still bounded by withHost's ceiling.
    dependencies.humanWait?.start();
    const outcome = await Effect.runPromise(
      runtime
        .invoke(
          {
            installId: install.pluginId,
            integrity: install.integrity,
            ...(dependencies.threadId === undefined
              ? {}
              : { threadId: dependencies.threadId }),
            workspaceId: dependencies.workspaceId ?? "",
          },
          { kind: "host-call", fn, args, from },
        )
        .pipe(
          Effect.map((value) => ({ ok: true as const, value })),
          Effect.catchTag("PluginHostError", (error) =>
            Effect.succeed({ ok: false as const, error }),
          ),
        ),
    ).finally(() => dependencies.humanWait?.end());
    if (outcome.ok) {
      log("ok");
      return outcome.value;
    }
    log(outcome.error.reason, outcome.error.message.slice(0, 300));
    throw refused(
      refusalOfHostReason(outcome.error.reason),
      outcome.error.message,
    );
  }

  /**
   * `ctx.triggers.url(name)`: the URL of a direct trigger dx made with the
   * install, derived from its row (settings/triggers/direct.ts).
   */
  async triggerUrl(name: unknown) {
    const dependencies = this.#check();
    const { install } = dependencies;
    if (pluginCallInfo(dependencies).grants.directTriggers !== true)
      throw refused(
        "not_granted",
        "ctx.triggers runs for a personal or workspace install that declares triggers.",
      );
    const declared = (install.code.triggers ?? []).some(
      (trigger) => trigger.name === name,
    );
    if (!declared)
      throw refused(
        "not_found",
        `${install.name} declares no trigger named ${JSON.stringify(name)}; its manifest's triggers list ${(install.code.triggers ?? []).map((trigger) => trigger.name).join(", ")}.`,
      );
    const { directTriggerUrl } = await import(
      "../../settings/triggers/direct.js"
    );
    const url = await directTriggerUrl(
      dependencies.bindings,
      dependencies.db,
      install.pluginId,
      String(name),
    );
    if (url === undefined)
      throw refused(
        "unavailable",
        `dx has no URL for ${install.name}'s ${String(name)} trigger: this deployment has no public address, or the trigger was not made. Update the plugin to make it.`,
      );
    return url;
  }

  /**
   * `ctx.notifications.send({ threadId, to, subject, message, urgent, key })`:
   * an alert about a Thread to people this install may reach
   * (notifications/plugin-send.ts). Returns how each was reached.
   */
  async notificationsSend(options: unknown) {
    const dependencies = this.#check();
    const { install } = dependencies;
    if (
      pluginCallInfo(dependencies).grants.notificationsSend !== true ||
      install.scope === "repository"
    )
      throw refused(
        "not_granted",
        "ctx.notifications.send runs for a personal or workspace install whose manifest sets permissions.notifications.",
      );
    const { readPluginSendInput, sendPluginNotification } = await import(
      "../../notifications/notifications.js"
    );
    return sendPluginNotification(
      dependencies.bindings,
      dependencies.db,
      {
        pluginId: install.pluginId,
        displayName: install.displayName,
        scope: install.scope,
        targetId: install.targetId,
      },
      readPluginSendInput(options),
    );
  }

  /**
   * `ctx.notifications.outcome({ deliveryId, outcome })`: what happened to a
   * delivery this install accepted on its channel. Only that install may
   * say, and only once; a test delivery records nothing.
   */
  async notificationsOutcome(options: unknown) {
    const dependencies = this.#check();
    if (pluginCallInfo(dependencies).grants.notificationsOutcome !== true)
      throw refused(
        "not_granted",
        "ctx.notifications.outcome runs for an install that provides a channel.",
      );
    const input = (options ?? {}) as Record<string, unknown>;
    const { readDeliveryOutcome, recordDeliveryOutcome } = await import(
      "../../notifications/notifications.js"
    );
    const outcome = readDeliveryOutcome(input.outcome);
    if (outcome === undefined)
      throw refused(
        "bad_input",
        'outcome is "picked_up", "voicemail", "not_answered", or "failed".',
      );
    const deliveryId = input.deliveryId;
    if (
      typeof deliveryId !== "string" ||
      !/^ntf_[0-9a-f]{32}$/.test(deliveryId)
    )
      return { recorded: false };
    const recorded = await recordDeliveryOutcome(dependencies.db, {
      pluginId: dependencies.install.pluginId,
      deliveryId,
      outcome,
    });
    // The ask's sender hears how its page ended, after this call answers.
    if (recorded) {
      const { reportOutcomeToSender } = await import("../../asks/asks.js");
      await this.#defer(
        reportOutcomeToSender(dependencies.bindings, deliveryId),
      );
    }
    return { recorded };
  }

  /**
   * `ctx.accounts.complete({ linkId, externalId, label })`: the outside
   * service confirmed who the person is who pressed Connect. Only the
   * install dx asked may complete the link.
   */
  async accountsComplete(options: unknown) {
    const dependencies = this.#check();
    if (pluginCallInfo(dependencies).grants.accounts !== true)
      throw refused(
        "not_granted",
        "ctx.accounts.complete runs for an install that provides a channel on accounts.",
      );
    const input = Schema.decodeUnknownOption(
      PLUGIN_OPERATIONS["accounts.complete"].input,
    )(options);
    if (Option.isNone(input))
      throw refused(
        "bad_input",
        "ctx.accounts.complete takes { linkId, externalId, label? } as strings.",
      );
    // Handed in by the call's entry (withHost builds it for one that has
    // none), never built here per call.
    if (dependencies.accounts === undefined)
      throw new Error("This plugin call has no linked accounts.");
    const { askLinkedAccounts } = await import(
      "../../notifications/notifications.js"
    );
    return askLinkedAccounts(dependencies.accounts, (accounts) =>
      accounts.complete({
        pluginId: dependencies.install.pluginId,
        ...input.value,
      }),
    );
  }

  /**
   * Runs follow-up work after the call when it can outlive it, else waits:
   * a promise nobody holds is cancelled when the request ends.
   */
  async #defer(work: Promise<unknown>) {
    const quiet = work.catch(() => undefined);
    const waitUntil = this.#dependencies.waitUntil;
    if (waitUntil === undefined) await quiet;
    else waitUntil(quiet);
  }

  /** The `Defer` the asks module takes, from this call's `waitUntil`. */
  #askDefer() {
    const waitUntil = this.#dependencies.waitUntil;
    return waitUntil === undefined
      ? undefined
      : (work: Promise<unknown>) => waitUntil(work);
  }

  /**
   * `ctx.notifications.respond({ deliveryId, choice })`: the person one of
   * this install's deliveries reached picked a choice on its channel, such
   * as pressing 1. dx answers the delivery's ask for them if it may.
   */
  async notificationsRespond(options: unknown) {
    const dependencies = this.#check();
    if (pluginCallInfo(dependencies).grants.notificationsOutcome !== true)
      throw refused(
        "not_granted",
        "ctx.notifications.respond runs for an install that provides a channel.",
      );
    const input = (options ?? {}) as Record<string, unknown>;
    const deliveryId = input.deliveryId;
    const choice = input.choice;
    // The choice id's shape and length are in the operation's input schema,
    // which Core's dispatcher checked.
    if (typeof choice !== "string")
      throw refused(
        "bad_input",
        "choice is a choice id from the delivery's ask.",
      );
    if (
      typeof deliveryId !== "string" ||
      !/^ntf_[0-9a-f]{32}$/.test(deliveryId)
    )
      return { answered: false, state: null };
    const { pluginDelivery } = await import(
      "../../notifications/notifications.js"
    );
    const delivery = await pluginDelivery(
      dependencies.db,
      dependencies.install.pluginId,
      deliveryId,
    );
    if (delivery === null || delivery.ask_id === null)
      return { answered: false, state: null };
    const { answerAsk } = await import("../../asks/asks.js");
    const { answered, ask } = await answerAsk(
      dependencies.bindings,
      {
        askId: delivery.ask_id,
        userId: delivery.user_id,
        choice,
        channel: delivery.channel === "phone" ? "phone" : "sender",
      },
      this.#askDefer(),
    );
    return { answered, state: ask?.state ?? null };
  }

  /** The ask this install opened under `id`, or null. */
  async #senderAsk(id: unknown) {
    const dependencies = this.#check();
    if (pluginCallInfo(dependencies).grants.notificationsSend !== true)
      throw refused(
        "not_granted",
        "ctx.asks runs for a personal or workspace install whose manifest sets permissions.notifications.",
      );
    // Its length is in the operations' input schema, which the dispatcher
    // checked.
    if (typeof id !== "string" || !/^[\w.:-]+$/.test(id))
      throw refused("bad_input", "An ask id is letters, digits, and . _ : -.");
    const { readSenderAsk } = await import("../../asks/store.js");
    return readSenderAsk(
      dependencies.db,
      { type: "plugin", id: dependencies.install.pluginId },
      id,
    );
  }

  /** `ctx.asks.get(id)`. */
  async asksGet(id: unknown) {
    const ask = await this.#senderAsk(id);
    if (ask === null) return null;
    const { askInfo } = await import("../../asks/asks.js");
    return askInfo(this.#check().db, ask);
  }

  /** `ctx.asks.update(id, { deadline })`. */
  async asksUpdate(id: unknown, options: unknown) {
    const ask = await this.#senderAsk(id);
    if (ask === null) return null;
    const raw = ((options ?? {}) as Record<string, unknown>).deadline;
    const at = typeof raw === "string" ? Date.parse(raw) : Number.NaN;
    if (raw !== null && Number.isNaN(at))
      throw refused(
        "bad_input",
        "deadline is a date and time, such as 2026-12-01T10:10:00Z, or null.",
      );
    const { askInfo, updateAskDeadline } = await import("../../asks/asks.js");
    const { db } = this.#check();
    const updated = await updateAskDeadline(
      db,
      ask,
      raw === null ? null : new Date(at).toISOString(),
    );
    return updated === null ? null : askInfo(db, updated);
  }

  /**
   * `ctx.asks.answer(id, { choice, userId })`: for a person the ask names,
   * by default the person who pressed the plugin's own button.
   */
  async asksAnswer(id: unknown, options: unknown) {
    const ask = await this.#senderAsk(id);
    const dependencies = this.#check();
    if (ask === null) return { answered: false, ask: null };
    const input = (options ?? {}) as Record<string, unknown>;
    const choice = input.choice ?? "acknowledge";
    const userId =
      input.userId ?? dependencies.actorUserId ?? dependencies.ownerUserId;
    if (typeof choice !== "string" || typeof userId !== "string")
      throw refused("bad_input", "choice and userId are text.");
    const { answerAsk, askInfo } = await import("../../asks/asks.js");
    const result = await answerAsk(
      dependencies.bindings,
      { askId: ask.id, userId: userId as UserId, choice, channel: "sender" },
      this.#askDefer(),
    );
    return {
      answered: result.answered,
      ask:
        result.ask === null ? null : await askInfo(dependencies.db, result.ask),
    };
  }

  /** `ctx.asks.close(id)`: stop asking everywhere. */
  async asksClose(id: unknown) {
    const ask = await this.#senderAsk(id);
    if (ask === null) return null;
    const dependencies = this.#check();
    const { askInfo, closeAsk } = await import("../../asks/asks.js");
    const closed = await closeAsk(
      dependencies.bindings,
      ask.id,
      this.#askDefer(),
    );
    return closed === null ? null : askInfo(dependencies.db, closed);
  }
}

/**
 * A webhook delivery's Thread ID: the same for every attempt of the delivery,
 * for the plugin's nth `threads.create`, as a version 4 `thr_` UUID.
 */
const deliveryThreadId = async (
  deliveryId: string,
  pluginId: string,
  index: number,
) => {
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(
        `plugin-thread:${deliveryId}:${pluginId}:${index}`,
      ),
    ),
  ).slice(0, 16);
  digest[6] = ((digest[6] ?? 0) & 0x0f) | 0x40;
  digest[8] = ((digest[8] ?? 0) & 0x3f) | 0x80;
  const hex = [...digest]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `thr_${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

/**
 * What plugin code is handed for one call: its one door into dx,
 * `call(name, input)`, which Core's dispatcher checks against the
 * operation's input schema and the call's grants. Plugin code shares its
 * runtime's isolate, so it is never handed the `PluginHost` itself, whose
 * other methods would let it skip that check.
 */
export class PluginCalls extends RpcTarget {
  readonly #host: PluginHost;
  constructor(host: PluginHost) {
    super();
    this.#host = host;
  }
  /** QuickJS says it runs there; a Dynamic Worker sends two arguments. */
  call(name: unknown, input: unknown, from?: unknown) {
    return this.#host.call(name, input, from === "quickjs" ? from : undefined);
  }
}
