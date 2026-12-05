/**
 * The dx plugin API, version 1.
 *
 * A dx plugin is an Agent Plugins package (https://agent-plugins.org) whose
 * `plugin.json` names a JavaScript entry module under
 * `extensions["dev.dxcode"]`:
 *
 * ```json
 * {
 *   "$schema": "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
 *   "name": "com.acme.guard",
 *   "version": "1.0.0",
 *   "extensions": {
 *     "dev.dxcode": {
 *       "apiVersion": 1,
 *       "entry": "dev.dxcode/index.js",
 *       "permissions": { "hooks": ["tool.call"], "network": ["api.acme.com"] }
 *     }
 *   }
 * }
 * ```
 *
 * The entry module's default export receives a {@link PluginAPI} once per
 * worker start and registers handlers and tools on it:
 *
 * ```js
 * export default function (dx) {
 *   dx.on("tool.call", (event) => {
 *     if (event.tool === "shell_command" && /push\s+--force/.test(String(event.input.command)))
 *       return { action: "reject-and-continue", message: "Force pushes are blocked." };
 *   });
 * }
 * ```
 *
 * Code can also ask a person something above the Thread's composer:
 *
 * ```js
 * dx.on("tool.call", async (event, ctx) => {
 *   if (event.tool !== "shell_command" || !/push\s+--force/.test(String(event.input.command))) return;
 *   const ok = await ctx.ui.confirm({ title: "Force push?", message: String(event.input.command) });
 *   return ok ? { action: "allow" } : { action: "reject-and-continue", message: "The person declined the force push." };
 * });
 * ```
 *
 * With `permissions.shell`, code runs commands in the Thread's Orb, in its
 * checkout:
 *
 * ```js
 * dx.registerTool({
 *   name: "last_commit",
 *   description: "The checkout's last commit subject.",
 *   execute: async (_input, ctx) => (await ctx.$`git log -1 --format=%s`).stdout,
 * });
 * ```
 *
 * With `permissions.threads` `["read", "post"]`, code reads Threads and
 * posts into them as the call's owner, marked as the plugin's:
 *
 * ```js
 * dx.registerCommand({
 *   id: "recap",
 *   title: "Post a recap",
 *   run: async (ctx) => {
 *     const recent = await ctx.thread.messages({ limit: 20, roles: ["assistant"] });
 *     await ctx.thread.note(`Recap: ${recent.length} replies so far.`);
 *   },
 * });
 * ```
 *
 * dx runs the code in an isolated Cloudflare Dynamic Worker with no network,
 * secrets, or storage of its own (and, with `host.orb`, as a process in the
 * Thread's Orb). Everything it may reach comes through the
 * {@link PluginContext} each call receives, and only what `permissions`
 * grants: a capability the plugin did not ask for has no object.
 */

/**
 * The operations' types come from the operation table
 * (`@dxcode/plugin-api`), generated into `operations.generated.ts` as plain
 * TypeScript: `ctx.storage`, `ctx.settings`, `ctx.secrets`, `ctx.tools`,
 * `ctx.ai`, `ctx.views`, `ctx.threads`, `ctx.triggers`, `ctx.notifications`,
 * `ctx.asks`, and `ctx.identity` are its interfaces, and each method's doc
 * comment holds the operation's summary, limits, and arguments. The members
 * with a shape of their own (the Thread handle, `fetch`, `ctx.$`, `ctx.ui`)
 * are written here, and `CustomOperationsMatchTheTable` below ties each to
 * its operation.
 */
import type {
  AgentsRunInput,
  AgentsRunOutput,
  ExecInput,
  ExecOutput,
  FetchInput,
  FilesDeleteInput,
  FilesDeleteManyInput,
  FilesDeleteManyOutput,
  FilesDeleteOutput,
  FilesGetInput,
  FilesGetOutput,
  FilesListInput,
  FilesListOutput,
  FilesPutInput,
  FilesPutManyOutput,
  FilesPutOutput,
  HostCallInput,
  LogInput,
  PluginAccounts,
  PluginAgentRunOptions,
  PluginAgentRunResult,
  PluginAi,
  PluginAsks,
  PluginConfirmOptions,
  PluginConfirmWithFieldsOptions,
  PluginConversations,
  PluginExecOptions,
  PluginFile,
  PluginHookTypes,
  PluginIdentity,
  PluginInputOptions,
  PluginModel,
  PluginNoticeLevel,
  PluginNotifications,
  PluginObjects,
  PluginQuickActionSpec,
  PluginReasoningEffort,
  PluginRefusal,
  PluginSecrets,
  PluginSelectOptions,
  PluginSettings,
  PluginStorage,
  PluginsCallInput,
  PluginThreadOperations,
  PluginTimers,
  PluginTools,
  PluginTriggers,
  PluginViewOperations,
  ShellResult,
  ThreadCreateQuickActionInput,
  ThreadCreateQuickActionOutput,
  ThreadInfo,
  ThreadMessage,
  ThreadMessagesOptions,
  ThreadRemoveQuickActionOutput,
  ThreadsAppendInput,
  ThreadsAppendOutput,
  ThreadsInfoOutput,
  ThreadsMessagesInput,
  ThreadsMessagesOutput,
  UiNotifyInput,
  UiPromptInput,
  UiPromptOutput,
} from "./operations.generated.js";
import { PLUGIN_OPERATION_LIMITS } from "./operations.generated.js";

export type {
  AccountLinkEvent,
  AccountLinkResult,
  AccountsCompleteInput,
  AccountsCompleteOutput,
  AccountUnlinkedEvent,
  AgentEndEvent,
  AgentEndResult,
  AgentStartEvent,
  AgentStartResult,
  AskAnswerChannel,
  AskAnsweredEvent,
  AskChoice,
  AskDeadlineEvent,
  AskExpiredEvent,
  AskInfo,
  AskState,
  ChangesPromptEvent,
  ChangesPromptResult,
  ConversationReplyEvent,
  ConversationReplyResult,
  ConversationsReceiveInput,
  ConversationsReceiveOutput,
  DeliveryOutcome,
  JobRunEvent,
  ListenerEvent,
  NotificationDeliverEvent,
  NotificationDeliverResult,
  NotificationOutcomeEvent,
  NotificationReach,
  NotificationWithdrawEvent,
  PluginAccounts,
  PluginAgentRunOptions,
  PluginAgentRunResult,
  PluginAi,
  PluginAiGenerateOptions,
  PluginAsks,
  PluginConfirmOptions,
  PluginConfirmWithFieldsOptions,
  PluginConversations,
  PluginExecOptions,
  PluginHookTypes,
  PluginIdentity,
  PluginInputOptions,
  PluginModel,
  PluginNoticeLevel,
  PluginNotifications,
  PluginObjects,
  PluginOperationTypes,
  PluginPromptField,
  PluginPromptOptions,
  PluginQuickActionSpec,
  PluginReasoningEffort,
  PluginRefusal,
  PluginSecrets,
  PluginSelectChoice,
  PluginSelectOptions,
  PluginSettings,
  PluginSettingValue,
  PluginStorage,
  PluginThreadOperations,
  PluginTimers,
  PluginTools,
  PluginTriggers,
  PluginViewOperations,
  SessionStartEvent,
  ShellResult,
  ThreadArchiveEvent,
  ThreadAssistantMessage,
  ThreadInfo,
  ThreadMessage,
  ThreadMessageAuthor,
  ThreadMessagesOptions,
  ThreadTextBlock,
  ThreadThinkingBlock,
  ThreadToolResultBlock,
  ThreadToolUseBlock,
  ThreadUserMessage,
  ToolCallEvent,
  ToolCallResult,
  ToolResultEvent,
  ToolResultResult,
  TriggerReceivedEvent,
  TriggerRequestEvent,
  TriggerRequestResult,
} from "./operations.generated.js";
export { PLUGIN_OPERATION_LIMITS } from "./operations.generated.js";

/**
 * What a refused operation rejects with: an `Error` whose `code` says why,
 * from the operation's `refusals` (`PluginOperationTypes`). Any other
 * failure is dx's own, not an outcome to handle.
 *
 * ```js
 * try { await ctx.storage.set("big", value); }
 * catch (error) { if (error.code === "too_large") ctx.log.warn("Too big to keep."); else throw error; }
 * ```
 */
export interface PluginRefusedError extends Error {
  readonly name: "PluginRefused";
  readonly code: PluginRefusal;
}

/** The plugin API version this package describes. */
export const PLUGIN_API_VERSION = 1;

// ─── Events ─────────────────────────────────────────────────────────────────

/** At most this many `agent.end` continuations in a row. */
export const MAX_AGENT_END_CONTINUATIONS = 5;

// ─── Asks ───

// ─── Linked accounts ───

/**
 * An item's icon: `lucide:<name>` (dx's icon set, such as
 * `lucide:smartphone`) or a path to an `.svg` or `.png` under `assets/`.
 * Without one, the item shows the plugin's icon.
 */
export type PluginItemIcon = `lucide:${string}` | `assets/${string}`;

/** The `ctx` a hook's handler gets, by where it runs (`PluginHookTypes`). */
interface PluginHookContexts {
  readonly thread: ThreadPluginContext;
  readonly trigger: TriggerPluginContext;
  readonly background: BackgroundPluginContext;
}

/**
 * Each event's payload, the result its handler may return, and its
 * context, from the hook table (`PluginHookTypes` in operations.generated.ts,
 * where each hook's doc comment says when dx calls it).
 */
export type PluginEvents = {
  readonly [Name in keyof PluginHookTypes]: {
    readonly event: PluginHookTypes[Name]["event"];
    readonly result: PluginHookTypes[Name]["result"];
    readonly context: PluginHookContexts[PluginHookTypes[Name]["context"]];
  };
};

export type PluginEventName = keyof PluginEvents;

/**
 * A handler for one event. It must also be listed in the manifest's
 * `permissions.hooks` (`events` before 2026-12-03); dx sends no other. Each handler has 10
 * seconds; a `trigger.received` handler 25, and a `job.run` or
 * `listener.event` handler the install's call time (5 minutes).
 */
export type PluginEventHandler<E extends PluginEventName> = (
  event: PluginEvents[E]["event"],
  ctx: PluginEvents[E]["context"],
) => PluginEvents[E]["result"] | Promise<PluginEvents[E]["result"]>;

// ─── Tools ──────────────────────────────────────────────────────────────────

/** A JSON Schema object describing a tool's input. */
export interface JsonSchemaObject {
  readonly type: "object";
  readonly properties?: Readonly<Record<string, unknown>>;
  readonly required?: ReadonlyArray<string>;
  readonly [keyword: string]: unknown;
}

/**
 * A tool the agent can call. Its name is what the model sees: lowercase
 * letters, digits, and underscores, starting with a letter, at most 48
 * characters. A name another tool already has is not mounted.
 */
export interface PluginToolDefinition<Input = Record<string, unknown>> {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: JsonSchemaObject;
  /** The icon on the tool's row in the transcript. */
  readonly icon?: PluginItemIcon;
  /**
   * Runs the call. The result reaches the model as text: strings as they
   * are, anything else as JSON. Each call has 5 minutes (60 seconds for a
   * plugin a repository carries).
   */
  readonly execute: (input: Input, ctx: ThreadPluginContext) => unknown;
}

// ─── UI ─────────────────────────────────────────────────────────────────────

/**
 * dx's own UI in the Thread, drawn by dx from what the plugin passes. Needs
 * `permissions.ui`: `prompt` for `confirm`, `input`, and `select`, and
 * `notify` for `notify`. A method the manifest did not grant rejects.
 */
export interface PluginUi {
  /**
   * Asks yes or no. Resolves `true` or `false`, or `null` when nobody
   * answered in time.
   */
  confirm(options: PluginConfirmOptions): Promise<boolean | null>;
  /**
   * Asks yes or no with values to edit. Resolves the edited values by key,
   * `false` when declined, or `null` when nobody answered in time.
   */
  confirm(
    options: PluginConfirmWithFieldsOptions,
  ): Promise<Readonly<Record<string, string>> | false | null>;
  /** Asks for text. Resolves it, or `null` when dismissed or unanswered. */
  input(options: PluginInputOptions): Promise<string | null>;
  /**
   * Asks for one of `options`. Resolves its value, or `null` when dismissed
   * or unanswered.
   */
  select(options: PluginSelectOptions): Promise<string | null>;
  /**
   * Shows a toast to everyone who has the Thread open, and to anyone who
   * opens it within a minute. At most 500 characters, 10 a minute.
   */
  notify(
    message: string,
    options?: { readonly level?: PluginNoticeLevel },
  ): Promise<void>;
}

/** At most this many plugin quick actions show in one Thread. */
export const MAX_QUICK_ACTIONS_PER_THREAD =
  PLUGIN_OPERATION_LIMITS["thread.createQuickAction"].perThread;

// ─── Thread access ──────────────────────────────────────────────────────────

/** At most this many messages come back from one `messages()` call. */
export const MAX_THREAD_MESSAGES =
  PLUGIN_OPERATION_LIMITS["threads.messages"].messages;

/** A message a plugin posts; a plain string also works. */
export interface UserMessage {
  readonly type: "user-message";
  readonly content: string;
}

/** dx delivers a message sent while the agent works into its running turn. */
export interface AppendUserMessageOptions {
  /** Accepted for compatibility; dx always steers a working Thread. */
  readonly steer?: boolean;
}

/** Messages a plugin posts in one call, at most. */
export const MAX_THREAD_POSTS_PER_CALL =
  PLUGIN_OPERATION_LIMITS["threads.append"].perCall;
/** Posts a plugin makes into one Thread a minute, at most. */
export const MAX_THREAD_POSTS_PER_MINUTE =
  PLUGIN_OPERATION_LIMITS["threads.append"].perMinute;

/**
 * What a plugin may do with a Thread it reaches. Reads need
 * `permissions.threads` `read`; posts need `post`. Each request runs as the
 * call's owner and reaches only Threads they could open:
 *
 * - a personal install, Threads the installer owns;
 * - a workspace install, the caller's Threads in that workspace's Projects
 *   or their private ones, and Threads members shared with that workspace;
 * - a repository plugin: none, since nobody approved its grants.
 *
 * From a Thread shared with its workspace, a plugin reaches only that
 * Thread, its parent, and its children. Spaces are out of reach. Posting
 * needs Contribute access and an active Thread; a post is at most 30,000
 * characters. In an agent turn that a plugin's message started, a plugin may
 * post only notes, so plugins cannot keep Threads working by answering each
 * other. Every request, allowed or refused, is recorded in the plugin audit.
 */
export interface PluginThreadAccess {
  /** The Thread's details. */
  readonly info?: () => Promise<ThreadInfo>;
  /** The Thread's title. */
  readonly title?: { get(): Promise<string> };
  /** Whether the agent is working. */
  readonly state?: { get(): Promise<ThreadInfo["state"]> };
  /**
   * Reads messages, oldest first within the page. Defaults to the latest
   * 10; combine `offset` and `limit` to page back.
   */
  readonly messages?: (
    options?: ThreadMessagesOptions,
  ) => Promise<ReadonlyArray<ThreadMessage>>;
  /**
   * Posts messages the agent answers, shown as this plugin's, never as the
   * person's.
   */
  readonly append?: (
    messages: ReadonlyArray<UserMessage | string>,
  ) => Promise<void>;
  readonly appendUserMessage?: (
    message: UserMessage | string,
    options?: AppendUserMessageOptions,
  ) => Promise<void>;
  /**
   * Posts a note: shown to everyone in the transcript as this plugin's, with
   * no model call. The agent reads it as background with its next message.
   */
  readonly note?: (text: string) => Promise<void>;
}

/** Another Thread, from `ctx.threads.get(id)`. */
export interface PluginThreadHandle extends PluginThreadAccess {
  readonly id: string;
}

/**
 * Threads beyond the call's own: `create`, `open`, and `post` (the same
 * calls a program makes on DX_API) come from the operation table.
 */
export interface PluginThreads extends PluginThreadOperations {
  /**
   * A handle for a Thread by id; needs `read` or `post`. It checks nothing
   * until you call it: a Thread out of reach rejects then.
   */
  readonly get?: (threadId: string) => PluginThreadHandle;
}

/** The Thread a call runs in. */
export interface PluginThread extends PluginThreadAccess {
  readonly id: string;
  /**
   * Adds a button above the composer, kept until removed or the plugin is
   * uninstalled. Labels are at most 48 characters; a Thread shows at most
   * {@link MAX_QUICK_ACTIONS_PER_THREAD}. Needs `permissions.ui`
   * `quick-action`.
   */
  readonly createQuickAction?: (
    action: PluginQuickActionSpec,
  ) => Promise<{ readonly id: string }>;
  /** Removes one of this plugin's quick actions; false when it was gone. */
  readonly removeQuickAction?: (id: string) => Promise<boolean>;
}

// ─── Commands ───────────────────────────────────────────────────────────────

/** How long a command runs unless `timeoutMs` says otherwise. */
export const SHELL_DEFAULT_TIMEOUT_MS =
  PLUGIN_OPERATION_LIMITS.exec.defaultTimeoutMs;
/** The longest `timeoutMs`; the call's own time limit still applies. */
export const SHELL_MAX_TIMEOUT_MS = PLUGIN_OPERATION_LIMITS.exec.maxTimeoutMs;
/** stdout and stderr each keep at most their first this many bytes. */
export const SHELL_OUTPUT_BYTES = PLUGIN_OPERATION_LIMITS.exec.outputBytes;

/**
 * Runs a shell command in the Thread's Orb, written as a tagged template:
 *
 * ```js
 * const { exitCode, stdout } = await ctx.$`git log -1 --format=%s -- ${path}`;
 * const checks = await ctx.$.with({ timeoutMs: 20_000 })`gh pr checks ${pr} --json name,state`;
 * ```
 *
 * Each interpolated value becomes one quoted shell word, an array one word
 * per item and any other object its JSON, so text from a model or a person
 * can't inject commands. Only `ctx.$.raw(text)` goes in as written. There
 * is no `.nothrow()` or `.quiet()`.
 */
export interface ShellFunction {
  (
    strings: TemplateStringsArray,
    ...values: ReadonlyArray<unknown>
  ): Promise<ShellResult>;
  /** The same runner with a working folder or time limit, added to these. */
  with(options: PluginExecOptions): ShellFunction;
  /** Shell text that goes into the command unquoted, such as `| head -5`. */
  raw(text: string): ShellRawText;
}

/** What `ctx.$.raw` returns; only the runtime makes one. */
export interface ShellRawText {
  readonly text: string;
}

// ─── Context ────────────────────────────────────────────────────────────────

/** The install a call runs for. */
export interface PluginInstall {
  /**
   * A personal install serves one person; a workspace install its members.
   * A repository plugin comes from the Thread's repository and serves the
   * Project's Threads; it gets no secrets.
   */
  readonly scope: "personal" | "workspace" | "repository";
  readonly pluginName: string;
  /** dx's version of the plugin: its declared version plus a content hash. */
  readonly version: string;
}

/** Who a call runs for. */
export interface PluginCaller {
  /**
   * The person the call acts for: the Thread's owner, the member of a shared
   * Thread whose words or click started it, or the person using a view or a
   * screen. In a call nobody asked for (a schedule, an event, a timer, a
   * webhook, or a response that read no person's words) it names the
   * Thread's owner or the installer, who did not ask.
   */
  readonly userId: string;
  /**
   * What that person may do to this install: `owner` of a personal install
   * (or the Thread's owner, for a repository's plugin), `admin` of a
   * workspace install (they may change it), or `member`. dx reads it only
   * when that one person asked for the call themselves: their click on a
   * view's button or a screen, or a tool call in a response whose every
   * word they wrote, with no schedule or subscription delivering any of
   * it. Every other call is `member`: a response that also read someone
   * else's words or a plugin's post, a schedule's or a subscription's
   * response, a hook, an event, a timer, a trigger, or a channel's message.
   * What a plugin may rely on: `role` is the least the call can be trusted
   * with, never more, so `if (ctx.caller.role !== "admin") throw ...` keeps a
   * save to admins wherever the call comes from; and in a call nobody asked
   * for, `userId` names the Thread's owner, who did not ask.
   */
  readonly role: "owner" | "admin" | "member";
  /**
   * The person's display name and handle (their dx username, without `@`),
   * from their own account, for a call that person asked for themselves
   * (when `role` is read from them); absent otherwise, or when the account
   * has none. Show these to say who pressed a button: a name a screen
   * sends in its input is whatever the browser chose. Example: Log Watch
   * records "acknowledged by @ada" from `handle`.
   */
  readonly name?: string;
  readonly handle?: string;
}

export interface PluginLog {
  info(message: string, data?: Readonly<Record<string, unknown>>): void;
  warn(message: string, data?: Readonly<Record<string, unknown>>): void;
  error(message: string, data?: Readonly<Record<string, unknown>>): void;
}

/**
 * What one call can reach. Only granted capabilities are present: `fetch`
 * needs `permissions.network`, `secrets` needs `permissions.secrets`,
 * `tools` needs `permissions.tools`, and `ai` needs `permissions.ai`
 * (`permissions.models` lists the models it may choose).
 * Storage, settings, and the log are always there; `$` and `exec` (on a
 * Thread's context) need `permissions.shell`. `ai` and `tools` need
 * a Thread, so a trigger's context has neither.
 */
export interface PluginContext {
  readonly install: PluginInstall;
  readonly caller: PluginCaller;
  /**
   * The install's key-value state, kept by dx. A plugin's service reads and
   * writes the same store (`/state` on DX_API), so state survives moving
   * code between the function and a service.
   */
  readonly storage: PluginStorage;
  /**
   * The install's own timers (wiki/plugin-objects-design.md): when one is
   * due, dx sends `timer.fired` to this code, or `POST /timers/<timer>` to a
   * program. They survive turning the install off and on. Present for a
   * personal or workspace install; absent for a repository's or a draft's
   * plugin, and in a call that may reach only its storage (`changes.prompt`).
   */
  readonly timers?: PluginTimers;
  /**
   * The install's own files (wiki/plugin-files-design.md): a folder in dx's
   * file storage that only this install reaches. A person the install runs
   * for opens a file at its `url`. Present when the manifest asks for
   * `files`; absent in a call that may reach only its storage.
   */
  readonly files?: PluginFiles;
  /**
   * The install's own objects (the manifest's `objects`,
   * wiki/plugin-objects-design.md): classes of this code that dx runs as
   * Durable Objects, each instance with its own SQLite. Present for a
   * personal or workspace install whose manifest declares objects.
   */
  readonly objects?: PluginObjects;
  readonly settings: PluginSettings;
  readonly log: PluginLog;
  /** HTTPS requests to the hosts `permissions.network` lists. */
  readonly fetch?: (
    input: string | URL,
    init?: {
      readonly method?: string;
      readonly headers?: Readonly<Record<string, string>>;
      readonly body?: string;
    },
  ) => Promise<Response>;
  /** Present when `permissions.secrets` lists any. */
  readonly secrets?: PluginSecrets;
  /** Present when `permissions.tools` lists any, inside a tool's call. */
  readonly tools?: PluginTools;
  readonly ai?: PluginAi;
  // ─── Hosts ───
  /**
   * Calls a function the plugin's code exposed with `dx.expose` in another
   * host: `ctx.host("orb").call("capture", { seconds: 5 })`. Present when
   * the manifest's `host` names an entry module per host; dx refuses a host
   * the manifest does not name.
   */
  host?(kind: PluginHostKind): {
    call<T = unknown>(fn: string, args?: unknown): Promise<T>;
  };
  /** Other plugins' exports; present when `permissions.plugins` lists any. */
  readonly plugins?: PluginCalls;
  /** Views described as data; present when the manifest declares any. */
  readonly views?: PluginViewState;
  // ─── Install actions ───
  /**
   * The install's cloud identity: an OIDC token whose subject names the
   * install (`dx:wid:v1:[w:<workspace>:]u:<owner>:i:<install>`), for a cloud
   * that trusts dx's issuer. `ttlSeconds` is 60 to 3600 (default 600). The
   * same call a service makes with `POST /id-token`. Present for a personal
   * or workspace install, never a repository's plugin.
   */
  readonly identity?: PluginIdentity;
  /**
   * The URLs of the direct triggers dx made with the install, by their name
   * in the manifest's `triggers`. The URL holds its own credential: keep it
   * out of logs. It changes when someone presses New URL in Settings →
   * Triggers, so read it when it is needed. Present for a personal or
   * workspace install that declares triggers; a draft has none.
   */
  readonly triggers?: PluginTriggers;
  /** Notifying people, and a channel's delivery outcomes. */
  readonly notifications?: PluginNotifications;
  /** The asks it opened: with `permissions.notifications`. */
  readonly asks?: PluginAsks;
  /**
   * Linking people's accounts: present for an install that declares a
   * channel kind on `account`.
   */
  readonly accounts?: PluginAccounts;
  /**
   * Messages from outside conversations: present for an install that
   * declares a channel kind on `account` with `receive: true`.
   */
  readonly conversations?: PluginConversations;
}

/** Where a plugin's code runs; see the manifest's `host`. */
export type PluginHostKind = "worker" | "orb";

/**
 * The context of a schedule's `job.run` or a listener's `listener.event`:
 * no Thread, as the install's person (a workspace install's installer).
 * `ctx.threads.open` and `ctx.threads.post` reach Threads from here.
 */
export interface BackgroundPluginContext extends PluginContext {
  /** Present when `permissions.threads` grants any. */
  readonly threads?: PluginThreads;
}

// ─── The Orb host ───
/**
 * In the Orb host (the manifest's `host.orb` entry), the plugin runs as a
 * Node process in the Thread's own Orb, with the Thread's rights there, the
 * manifest's `binaries` on its PATH, and Node's own modules (`node:http`,
 * `node:child_process`) available. The process lives while a call runs,
 * and about a minute after. Plugin secrets
 * stay with the Worker code: `ctx.secrets` is refused there.
 *
 * There, `ctx.$` returns an {@link OrbShellRun}: dx admits each command
 * first with the same checks (`permissions.shell`, the Thread's
 * `tool.call` plugins, an audit row), then the process runs it itself and
 * streams its output, without the Worker host's 128 KB and 60 s caps: 60
 * seconds by default, up to 5 minutes with `timeoutMs`, keeping the first
 * 1 MiB of each stream. Output is not masked: the process
 * already runs with the Thread's environment.
 *
 *     for await (const { stream, text } of ctx.$`adb logcat -d`) ctx.log.info(text);
 */
export interface OrbShellRun
  extends Promise<ShellResult>,
    AsyncIterable<{
      readonly stream: "stdout" | "stderr";
      readonly text: string;
    }> {
  /** Ends the command and everything it started. */
  kill(): void;
}

/** The context of a call made inside a Thread: every event but triggers. */
export interface ThreadPluginContext extends PluginContext {
  readonly thread: PluginThread;
  /** Present when `permissions.ui` grants `prompt` or `notify`. */
  readonly ui?: PluginUi;
  /**
   * Shell commands in the Thread's Orb, in its checkout, as the Thread's
   * own commands run: with its environment, secrets, Git credentials, and
   * network, and with its secrets masked in the output. Needs
   * `permissions.shell`. Before each runs, the Thread's other plugins'
   * `tool.call` handlers see it as a `shell_command` call with `plugin` set
   * (and the whole command line, so don't put a secret in it) and may
   * reject it. `cwd` is where the command starts; the Orb, not the folder,
   * is the boundary. Limits count per plugin call. dx audits every command.
   *
   * Absent in a `tool.call` handler while it checks another plugin's
   * command, and in a webhook's context: a delivery has no Thread, so no
   * Orb. Start a Thread with `ctx.threads.create` and run them there.
   */
  readonly $?: ShellFunction;
  /** `ctx.$` for a command line you already built, quoted yourself. */
  readonly exec?: (
    command: string,
    options?: PluginExecOptions,
  ) => Promise<ShellResult>;
  /** Other Threads, with `get`; present when `permissions.threads` grants `read` or `post`. */
  readonly threads?: PluginThreads;
}

/** The context of a webhook delivery: no Thread exists yet. */
export interface TriggerPluginContext extends PluginContext {
  /**
   * Threads as the trigger's owner: `create` with `permissions.threads`
   * `create`, `get` with `read` or `post`.
   */
  readonly threads?: PluginThreads;
}

// ─── Agents ─────────────────────────────────────────────────────────────────

/**
 * Which tools an agent gets, by name as the model sees them. `all` (the
 * default) is every tool a Thread of its owner has: dx's tools, the
 * workspace's shell and file tools, and installed plugins' tools. A list
 * keeps only those names; `exclude` drops names after that. A name ending in
 * `*` matches every name with that start, such as `mcp_*`.
 */
export type PluginAgentTools =
  | "all"
  | ReadonlyArray<string>
  | {
      readonly include?: ReadonlyArray<string> | "all";
      readonly exclude?: ReadonlyArray<string>;
    };

/** How a Thread running the agent is labelled. */
export interface PluginAgentDisplay {
  /** At most 24 characters. */
  readonly label: string;
  /** A hex RGB color such as `#7c3aed`. */
  readonly color?: string;
}

/**
 * An agent the plugin defines. It runs as a dx
 * Thread: the agent's instructions join dx's own system prompt, its tools
 * filter what the model sees, and its model is the Thread's model, on the
 * owner's model connections and limits.
 */
export interface PluginAgentConfig {
  /**
   * 1 to 24 lowercase letters, digits, and hyphens, starting with a letter.
   * It names the agent in its Threads and in dx's audit.
   */
  readonly name: string;
  /**
   * What the agent does, written for the main agent deciding whether to
   * delegate to it. At most 300 characters.
   */
  readonly description?: string;
  /** Appended to dx's system prompt. At most 16,000 characters. */
  readonly instructions: string;
  /**
   * The model it runs on; the manifest's `permissions.models` must list it.
   * Omitted, the Thread that starts it decides, as a child Thread inherits
   * its parent's mode.
   */
  readonly model?: PluginModel;
  /** For a `provider/model` model. Omitted, the model's default. */
  readonly reasoningEffort?: PluginReasoningEffort;
  readonly tools?: PluginAgentTools;
  readonly display?: PluginAgentDisplay;
}

/** A plugin agent, frozen as dx validated it. */
export interface PluginAgentDefinition extends PluginAgentConfig {
  readonly kind: "agent-definition";
}

/** What `dx.createAgent` returns. Needs `permissions.agents`. */
export interface PluginAgent {
  readonly definition: PluginAgentDefinition;
  /**
   * Starts a child Thread of the calling Thread that runs this agent on
   * `message`, waits for its turn to finish, and resolves its answer. Only
   * inside a Thread (a tool, command, or event handler).
   */
  run(
    message: string,
    options?: PluginAgentRunOptions,
  ): Promise<PluginAgentRunResult>;
}

/**
 * An agent mode: dx lists it beside its own
 * modes, the main agent can start a Thread in it (`create_thread` with
 * `agent_mode: "plugin:<plugin name>/<key>"`), and so can people. Declare
 * each mode in the manifest's `agentModes` with the same `key`, so dx can
 * show it before running the code; a key the manifest does not declare
 * throws.
 */
export interface PluginAgentModeDefinition {
  readonly key: string;
  readonly agent: PluginAgentDefinition;
}

// ─── Registration ───────────────────────────────────────────────────────────

/**
 * A command in dx's command palette while a Thread with the plugin is open,
 * for the owner and Contribute members. `run` gets the context of that
 * Thread and has 5 minutes (60 s for a repository's plugin), not counting
 * time its prompts wait.
 */
export interface PluginCommandDefinition {
  /** 1 to 48 lowercase letters, digits, and hyphens, starting with a letter. */
  readonly id: string;
  /** At most 80 characters. */
  readonly title: string;
  /** At most 200 characters. */
  readonly description?: string;
  /** The icon on the command's palette row. */
  readonly icon?: PluginItemIcon;
  readonly run: (ctx: ThreadPluginContext) => unknown;
}

/**
 * Turns text in the Thread's transcript into links. `url` is an https
 * template where `$0` is the whole match and `$1`…`$9` its groups.
 *
 * ```js
 * dx.registerLinkPattern({ pattern: /\bACME-(\d+)\b/, url: "https://acme.example/issues/$1" });
 * ```
 */
export interface PluginLinkPatternDefinition {
  /** A regular expression of at most 200 characters; `g` is implied. */
  readonly pattern: RegExp | string;
  /** `i`, `m`, `s`, or `u`, when `pattern` is a string. */
  readonly flags?: string;
  readonly url: string;
  /** Shown when hovering the link, at most 120 characters. */
  readonly title?: string;
}

// ─── Views and plugin calls ────────────────────────────────────────────

/** A chain of plugin calls (A calls B calls C) is at most this deep. */
export const MAX_PLUGIN_CALL_DEPTH =
  PLUGIN_OPERATION_LIMITS["plugins.call"].depth;

/** Why dx refused a `ctx.plugins.call`; each refusal is audited. */
export type PluginCallRefusedCode =
  /** `permissions.plugins` does not list the callee. */
  | "not-permitted"
  /** The callee is not installed, or is off, for this call's owner. */
  | "not-installed"
  /** The callee's manifest `exports` does not list the function. */
  | "not-exported"
  /** The call would loop back to a plugin already in the chain, or pass the depth limit. */
  | "cycle";

/**
 * What a refused `ctx.plugins.call` rejects with. Across the isolate
 * boundary it arrives as an `Error` whose `name` is `PluginCallRefused` and
 * whose message starts with `[<code>]`.
 */
export interface PluginCallRefused extends Error {
  readonly name: "PluginCallRefused";
  readonly code: PluginCallRefusedCode;
}

/**
 * Calls another plugin's exported function through dx. Needs the callee in
 * `permissions.plugins` and both plugins installed for the call's owner.
 * The callee runs with its own
 * permissions, settings, and secrets, never the caller's, and its time
 * counts against this call's own limit. dx audits every call.
 */
export interface PluginCalls {
  call<T = unknown>(plugin: string, fn: string, args?: unknown): Promise<T>;
}

/**
 * The state of the plugin's views described as data (the list form of the
 * manifest's `views`). dx draws each view from its JSON file and this state,
 * and every open browser updates when it changes. Paths are dot keys and
 * list indexes: `stats.errors`, `rows.0.status`; `""` is the whole state.
 * A view's state is at most 512 KB of JSON.
 */
export interface PluginViewState extends PluginViewOperations {
  /**
   * What a tool returns, or spreads into its result, to show the view as a
   * card under the tool call: `return { ...summary, ...ctx.views.card("dashboard") }`.
   */
  card(viewId: string): {
    readonly _meta: { readonly "dev.dxcode/view": string };
  };
}

/** What an exported function learns about who called it. */
export interface PluginExportCaller {
  /** The calling plugin's name. */
  readonly plugin: string;
}

/** A function `dx.expose` publishes; the manifest's `exports` lists its name. */
export type PluginExportHandler = (
  args: unknown,
  ctx: PluginContext & { readonly calledBy?: PluginExportCaller },
) => unknown;

/**
 * An event another plugin emitted with `ctx.events.emit`, as a subscriber
 * receives it (wiki/plugin-events-design.md).
 */
export interface PluginEmittedEvent<Data = unknown> {
  /** The same for every try of this event: act once per id. */
  readonly id: string;
  /** The plugin that emitted it, such as `log-watch`. */
  readonly emitter: string;
  /** Its name in the emitter's manifest, such as `alert.raised`. */
  readonly name: string;
  /** The key the emitter gave it. */
  readonly key: string;
  readonly emittedAt: string;
  /** JSON that fits the schema the emitter declares for it. */
  readonly data: Data;
}

/** What the entry module's default export receives. */
export interface PluginAPI {
  readonly apiVersion: typeof PLUGIN_API_VERSION;
  /**
   * Handles an event. Several handlers for one event run in order; plugins
   * run workspace installs first, then personal, then repository plugins,
   * then by name.
   */
  on<E extends PluginEventName>(event: E, handler: PluginEventHandler<E>): void;
  /**
   * Hears an event another plugin of the same workspace or person emits, as
   * the manifest's `subscribes` names it: `dx.on("log-watch:alert.raised",
   * handler)`. It may arrive more than once and in any order: act once per
   * `event.id`. The handler runs as this plugin, with no Thread.
   */
  /**
   * `thread.archived` and `thread.unarchived` are dx's events since step 5:
   * a handler under the bare name hears `dx:thread.archived`, with the
   * Thread's id at the top as the hook gave it, in the Thread as its owner.
   * It may arrive more than once. List it in `subscribes`.
   */
  on(
    event: "thread.archived" | "thread.unarchived",
    handler: (
      event: PluginEmittedEvent<{ readonly threadId: string }> & {
        readonly threadId: string;
      },
      ctx: PluginContext,
    ) => void | Promise<void>,
  ): void;
  on(
    event: `${string}:${string}`,
    handler: (
      event: PluginEmittedEvent,
      ctx: PluginContext,
    ) => void | Promise<void>,
  ): void;
  registerTool<Input = Record<string, unknown>>(
    tool: PluginToolDefinition<Input>,
  ): void;
  /** Adds a command palette entry; at most 16 per plugin. */
  registerCommand(command: PluginCommandDefinition): void;
  /** Links matching transcript text; at most 16 per plugin. */
  registerLinkPattern(link: PluginLinkPatternDefinition): void;
  /**
   * Defines an agent its code can run with `run`, or register as a mode.
   * Needs `permissions.agents`; call it while the plugin starts.
   */
  createAgent(config: PluginAgentConfig): PluginAgent;
  /** Lists an agent as a mode the manifest's `agentModes` declares. */
  registerAgentMode(mode: PluginAgentModeDefinition): void;
  // ─── Hosts and plugin calls ───
  /**
   * Names functions other hosts of this plugin may call with
   * `ctx.host(kind).call(name, args)`, and other plugins may call with
   * `ctx.plugins.call` when the manifest's `exports` lists the name.
   * Arguments and results are JSON. Call it while the plugin starts.
   */
  expose(handlers: Readonly<Record<string, PluginExportHandler>>): void;
}

/** The shape of a plugin's entry module. */
export type PluginEntry = (dx: PluginAPI) => void | Promise<void>;

/** Types a plugin's default export: `export default definePlugin((dx) => …)`. */
export const definePlugin = (entry: PluginEntry): PluginEntry => entry;

// ─── Objects ────────────────────────────────────────────────────────────────

/** What a method of a plugin object is told about its call. */
export interface PluginObjectCall {
  /** The object, as the manifest names it, such as `Room`. */
  readonly object: string;
  /** The instance: the `name` the call gave, such as a Thread id. */
  readonly name: string;
  /** Who called: `server` for the plugin's own code, `screen` for a person's screen. */
  readonly via: "server" | "screen";
  /** A screen's viewer; the install acts, never them. */
  readonly caller?: PluginObjectCaller;
}

/**
 * `this.dx` inside a plugin object: what its code may ask dx, as the
 * install. Every call checks that the install still runs, so an object of
 * an install that was turned off or removed can change only its own storage.
 * An object cannot call objects or emit events yet: those come with a call
 * depth that stops an object calling itself without end.
 */
export interface PluginObjectApi {
  readonly settings: Pick<PluginSettings, "get">;
  readonly threads: Required<Pick<PluginThreadOperations, "open" | "post">>;
  /**
   * This instance's own timers: dx fills in the object and instance. When
   * one is due, dx calls the class's `onTimer`, at least once; a timer that
   * keeps failing is kept as `failed` for `list`, never dropped.
   */
  readonly timers: PluginObjectTimers;
  /**
   * The sockets people hold open to this instance, which dx's host keeps:
   * inside a socket event, a method dx called, or onTimer.
   */
  readonly sockets: PluginObjectSockets;
}

/** Who holds a socket: a person in dx. */
export interface PluginObjectCaller {
  readonly ref: string;
  readonly name: string;
  readonly handle?: string;
}

/** One person's socket to an instance, as the class's `onSocket*` get it. */
export interface PluginObjectSocket {
  readonly id: string;
  readonly caller: PluginObjectCaller;
  /** The Thread it was opened for, when there is one. */
  readonly thread: string | null;
  send(data: string | ArrayBuffer): Promise<boolean>;
  close(code?: number, reason?: string): Promise<boolean>;
}

/** `this.dx.sockets` in a plugin object. */
export interface PluginObjectSockets {
  list(): Promise<
    ReadonlyArray<{
      readonly id: string;
      readonly caller: PluginObjectCaller;
      readonly thread: string | null;
    }>
  >;
  send(id: string, data: string | ArrayBuffer): Promise<boolean>;
  /** Sends to every socket but `except`; answers how many it reached. */
  broadcast(
    data: string | ArrayBuffer,
    options?: { readonly except?: string },
  ): Promise<number>;
}

/** A timer operation's options, without the instance dx fills in. */
type OwnInstance<Options> = Omit<NonNullable<Options>, "object" | "name">;

/**
 * `this.dx.timers` in a plugin object: `ctx.timers` from the operation
 * table, for this instance only, so `object` and `name` are dx's to fill.
 */
export interface PluginObjectTimers {
  set(
    options: OwnInstance<Parameters<PluginTimers["set"]>[0]>,
  ): ReturnType<PluginTimers["set"]>;
  cancel(
    options: OwnInstance<Parameters<PluginTimers["cancel"]>[0]>,
  ): ReturnType<PluginTimers["cancel"]>;
  list(
    options?: OwnInstance<Parameters<PluginTimers["list"]>[0]>,
  ): ReturnType<PluginTimers["list"]>;
}

/** What a plugin object's `onTimer` is handed for a due timer. */
export interface PluginObjectTimer {
  readonly timer: string;
  readonly data: unknown;
  /** When it was due, in milliseconds since 1970. */
  readonly dueAt: number;
  /** More than a minute after `dueAt`, such as after the install was off. */
  readonly late: boolean;
  /** Which try this is, from 1. */
  readonly attempt: number;
}

/** An instance's own storage: Cloudflare's SQLite-backed Durable Object storage. */
export interface PluginObjectStorage {
  readonly sql: {
    exec<Row extends Record<string, unknown> = Record<string, unknown>>(
      query: string,
      ...bindings: ReadonlyArray<unknown>
    ): Iterable<Row> & {
      toArray(): Array<Row>;
      one(): Row;
      readonly rowsRead: number;
      readonly rowsWritten: number;
    };
    readonly databaseSize: number;
  };
  get<T = unknown>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
  transactionSync<T>(run: () => T): T;
}

/**
 * The base class of a plugin's object (the manifest's `objects`): dx runs
 * each instance as a Durable Object with its own SQLite, loads the install's
 * current code into it, and calls only the methods the manifest lists, each
 * as `method(args, call)`. dx provides this class when it loads the code;
 * the package's own throws if constructed anywhere else.
 *
 * ```ts
 * export class Room extends PluginObject {
 *   join(args: { user: string }) {
 *     this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS member (user TEXT PRIMARY KEY)");
 *     this.ctx.storage.sql.exec("INSERT OR IGNORE INTO member VALUES (?)", args.user);
 *     return { members: this.ctx.storage.sql.exec("SELECT user FROM member").toArray().length };
 *   }
 * }
 * ```
 */
export abstract class PluginObject {
  protected declare readonly ctx: {
    readonly storage: PluginObjectStorage;
    blockConcurrencyWhile<T>(run: () => Promise<T>): Promise<T>;
  };
  protected declare readonly dx: PluginObjectApi;
  /** A due timer this instance set; dx calls it at least once. */
  onTimer?(timer: PluginObjectTimer): unknown;
  /** A person opened a socket to this instance; throwing refuses it. */
  onSocketOpen?(socket: PluginObjectSocket): unknown;
  /** A frame from one of this instance's sockets. */
  onSocketMessage?(
    socket: PluginObjectSocket,
    data: string | ArrayBuffer,
  ): unknown;
  onSocketClose?(
    socket: PluginObjectSocket,
    code: number,
    reason: string,
    wasClean: boolean,
  ): unknown;
  onSocketError?(socket: PluginObjectSocket, message: string): unknown;
  constructor(_ctx: unknown, _env: unknown) {
    // dx's own PluginObject replaces this one when it loads the code.
    throw new Error(
      "PluginObject runs only inside dx, which provides it when it loads a plugin's objects.",
    );
  }
}

// ─── Tied to the operation table ────────────────────────────────────────────

/** True when A and B are assignable both ways. */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Holds<Check extends true> = Check;
type Defined<T> = Exclude<T, undefined>;

/** A file's bytes, as `ctx.files.put` takes them. */
export type PluginFileContent = Uint8Array | ArrayBuffer | Blob | string;

/** What `ctx.files.put`, and each entry of `putMany`, takes. */
export type PluginFilePut = Omit<
  FilesPutInput,
  "content" | "contentBase64" | "bytes" | "sha256"
> & {
  /** The bytes; the SDK sends them as a stream or base64, as the call takes. */
  readonly content: PluginFileContent;
};

/** A file read with `ctx.files.get`. */
export interface PluginFileRead {
  readonly file: PluginFile;
  /**
   * The bytes: a `ReadableStream` in a Dynamic Worker; a `Uint8Array` where
   * they cross as base64 (QuickJS, an Orb host). Read them once, or use
   * `bytes()` or `text()`.
   */
  readonly content: ReadableStream<Uint8Array> | Uint8Array;
  bytes(): Promise<Uint8Array>;
  text(): Promise<string>;
}

/**
 * `ctx.files`: the install's own files. Each refuses as its operation in
 * the table says; a file larger than the call carries is refused
 * `too_large` before it is sent.
 */
export interface PluginFiles {
  put(options: PluginFilePut): Promise<FilesPutOutput>;
  get(options: FilesGetInput): Promise<PluginFileRead>;
  list(options?: FilesListInput): Promise<FilesListOutput>;
  delete(options: FilesDeleteInput): Promise<FilesDeleteOutput>;
  putMany(options: {
    readonly files: ReadonlyArray<PluginFilePut>;
  }): Promise<FilesPutManyOutput>;
  deleteMany(options: FilesDeleteManyInput): Promise<FilesDeleteManyOutput>;
}

/**
 * The members written here by hand, each checked against its operation in
 * the table: this type fails to compile when one drifts.
 */
export type CustomOperationsMatchTheTable = [
  // ctx.files: what each method answers is its operation's output.
  Holds<Same<Awaited<ReturnType<PluginFiles["put"]>>, FilesPutOutput>>,
  Holds<Same<Awaited<ReturnType<PluginFiles["list"]>>, FilesListOutput>>,
  Holds<Same<Parameters<PluginFiles["get"]>[0], FilesGetInput>>,
  Holds<Same<PluginFileRead["file"], FilesGetOutput["file"]>>,
  Holds<
    Same<
      Omit<PluginFilePut, "content">,
      Omit<FilesPutInput, "content" | "contentBase64" | "bytes" | "sha256">
    >
  >,
  // ctx.log
  Holds<Same<"info" | "warn" | "error", LogInput["level"]>>,
  // ctx.fetch: the request it sends; its answer becomes a Response.
  Holds<
    Same<
      Defined<Parameters<Defined<PluginContext["fetch"]>>[1]>,
      FetchInput["init"]
    >
  >,
  Holds<
    FetchInput["url"] extends Parameters<Defined<PluginContext["fetch"]>>[0]
      ? true
      : false
  >,
  // The Thread handle
  Holds<
    Same<
      Awaited<ReturnType<Defined<PluginThreadAccess["info"]>>>,
      ThreadsInfoOutput
    >
  >,
  Holds<
    Same<
      Defined<Parameters<Defined<PluginThreadAccess["messages"]>>[0]>,
      ThreadsMessagesInput["options"]
    >
  >,
  Holds<
    Same<
      Awaited<ReturnType<Defined<PluginThreadAccess["messages"]>>>,
      ThreadsMessagesOutput
    >
  >,
  Holds<
    Same<
      Parameters<Defined<PluginThreadAccess["note"]>>[0],
      ThreadsAppendInput["text"]
    >
  >,
  Holds<
    Same<
      Awaited<ReturnType<Defined<PluginThreadAccess["note"]>>>,
      ThreadsAppendOutput
    >
  >,
  Holds<
    Same<
      Parameters<Defined<PluginThread["createQuickAction"]>>[0],
      ThreadCreateQuickActionInput["action"]
    >
  >,
  Holds<
    Same<
      Awaited<ReturnType<Defined<PluginThread["createQuickAction"]>>>["id"],
      ThreadCreateQuickActionOutput
    >
  >,
  Holds<
    Same<
      Awaited<ReturnType<Defined<PluginThread["removeQuickAction"]>>>,
      ThreadRemoveQuickActionOutput
    >
  >,
  // ctx.$ and ctx.exec
  Holds<Same<Awaited<ReturnType<ShellFunction>>, ExecOutput>>,
  Holds<Same<PluginExecOptions & { readonly command: string }, ExecInput>>,
  // ctx.ui
  Holds<
    Same<
      | PluginConfirmOptions
      | PluginConfirmWithFieldsOptions
      | PluginInputOptions
      | PluginSelectOptions,
      UiPromptInput["options"]
    >
  >,
  Holds<
      | Awaited<ReturnType<PluginUi["confirm"]>>
      | Awaited<ReturnType<PluginUi["input"]>>
      | Awaited<ReturnType<PluginUi["select"]>> extends UiPromptOutput
      ? true
      : false
  >,
  Holds<
    Same<
      Defined<Defined<Parameters<PluginUi["notify"]>[1]>["level"]>,
      UiNotifyInput["level"]
    >
  >,
  // ctx.host(kind).call and ctx.plugins.call
  Holds<
    Same<
      Parameters<ReturnType<Defined<PluginContext["host"]>>["call"]>[0],
      HostCallInput["fn"]
    >
  >,
  Holds<Same<Parameters<PluginCalls["call"]>[0], PluginsCallInput["plugin"]>>,
  // agent.run
  Holds<
    Same<Defined<Parameters<PluginAgent["run"]>[1]>, AgentsRunInput["options"]>
  >,
  Holds<Same<Awaited<ReturnType<PluginAgent["run"]>>, AgentsRunOutput>>,
];
