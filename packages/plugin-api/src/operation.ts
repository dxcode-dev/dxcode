import type { Schema } from "effect";
import type { LimitRefusal, PluginGuardName, PluginLimit } from "./limits.js";
import type { PluginOperationReview } from "./sentences.js";

/**
 * The form of one plugin operation: a call plugin code makes into dx, written
 * once as data (wiki/plugin-api-design.md, "How an operation is defined").
 * Core's dispatcher, the runtime that builds `ctx`, the hosts' allowlists,
 * and the install review read the same definition.
 */

/**
 * Where plugin code runs and calls dx from:
 * - `worker`: the plugin's Cloudflare Dynamic Worker.
 * - `quickjs`: the fallback where a deployment has no Dynamic Worker loader.
 * - `orb`: a process in the Thread's Orb (the manifest's `host.orb` entry).
 * - `program`: a program on a plugin Orb, over HTTP to `DX_API`.
 * - `web`: a plugin's screen in a person's browser, over
 *   `POST /v1/plugins/:installId/calls/:operation` with the person's session
 *   (wiki/plugin-screens-design.md, "How a screen calls dx"). Only the
 *   operations in `WebOperationName` (`operations.ts`) serve it.
 */
export type PluginRuntime =
  | "worker"
  | "quickjs"
  | "orb"
  | "program"
  /** Code inside a plugin's own object, reached through its `DX` binding. */
  | "object"
  | "web";

/**
 * What one call may reach, as dx tells the plugin runtime with the call
 * (`call.grants`). Core computes it from the manifest and where the call
 * runs; the runtime puts an operation on `ctx` only when its grant is true.
 */
export interface PluginCallGrants {
  readonly network: boolean;
  readonly secrets: boolean;
  readonly tools: boolean;
  readonly ai: boolean;
  readonly prompt: boolean;
  readonly notify: boolean;
  readonly quickActions: boolean;
  readonly threads: boolean;
  /** `ctx.$` and `ctx.exec`: commands in the Thread's Orb. */
  readonly shell: boolean;
  /** `permissions.threads` `read`: Thread details and messages. */
  readonly threadRead: boolean;
  /** `permissions.threads` `post`: messages and notes into Threads. */
  readonly threadPost: boolean;
  /** `dx.createAgent(...).run`: only inside a Thread. */
  readonly agents: boolean;
  /** `ctx.plugins.call`, when `permissions.plugins` lists any. */
  readonly plugins?: boolean;
  /** `ctx.events.emit`, when the manifest declares any `events`. */
  readonly events?: boolean;
  /**
   * `ctx.timers`: a personal or workspace install, outside a call that may
   * reach only its storage (wiki/plugin-objects-design.md, "Timers without
   * an object").
   */
  readonly timers?: boolean;
  /**
   * `ctx.objects`: a personal or workspace install whose manifest declares
   * `objects`, on a deployment that runs them (wiki/plugin-objects-design.md).
   */
  readonly objects?: boolean;
  /**
   * `ctx.files`: a personal or workspace install whose manifest asks for
   * `files` (wiki/plugin-files-design.md). How bytes cross, and how many,
   * the call says beside its grants (`files` on the call).
   */
  readonly files?: boolean;
  /**
   * `files.upload` from the install's files route: an install whose
   * manifest sets `files.uploads`, for a person it runs for.
   */
  readonly fileUploads?: boolean;
  /** `ctx.views.set`: the install declares views described as data. */
  readonly viewState?: boolean;
  /**
   * `exports.call` from a screen: the install's active version declares a
   * screen (wiki/plugin-screens-design.md, "How a screen calls dx").
   */
  readonly screens?: boolean;
  // ─── Install actions (one contract with a program's DX_API) ───
  /** `ctx.threads.open`: a personal or workspace install granted `create`. */
  readonly threadOpen?: boolean;
  /** `ctx.threads.post`: into Threads it opened; `create` or `post`. */
  readonly threadPostOwn?: boolean;
  /** `ctx.identity.token`: a personal or workspace install. */
  readonly identity?: boolean;
  /** `ctx.triggers.url`: an install that declares direct triggers. */
  readonly directTriggers?: boolean;
  /** `ctx.notifications.send`: `permissions.notifications`. */
  readonly notificationsSend?: boolean;
  /** `ctx.notifications.outcome`: an install that provides a channel. */
  readonly notificationsOutcome?: boolean;
  /**
   * `ctx.accounts.complete`: an install that provides a channel kind on
   * `account`.
   */
  readonly accounts?: boolean;
  /**
   * `ctx.conversations.receive`: a personal or workspace install that
   * declares a channel kind on `account` with `receive: true`.
   */
  readonly conversations?: boolean;
}

export type PluginCallGrant = keyof PluginCallGrants;

/**
 * Why dx refused an operation: one vocabulary for every operation, so a
 * plugin handles `rate_limited` the same way wherever it comes from. Each
 * operation lists the codes it may answer with in `refusals`.
 */
export const PLUGIN_REFUSALS = {
  not_granted:
    "The manifest does not grant the permission, or does not list this host, secret, tool, model, plugin, or wake.",
  wrong_context:
    "The permission is granted, but not where this call runs: a repository's or a draft's plugin, the Orb host, another plugin's call, a turn a plugin started.",
  no_thread: "The operation needs a Thread, and this call runs in none.",
  bad_input: "The input is missing, malformed, or out of range.",
  too_large:
    "A value, prompt, post, command, or answer is over its size limit.",
  limit_reached:
    "A count is full: keys, quick actions, waiting questions, Threads, commands, or posts in one call.",
  rate_limited: "Too many in a window of time; try again later.",
  busy: "Something else holds it for a moment; try again soon.",
  not_found:
    "The named view, trigger, tool, host entry, plugin, export, or list does not exist.",
  thread_not_found:
    "The Thread does not exist or is out of this plugin's reach; dx does not say which.",
  read_only: "The Thread is shared for viewing only.",
  thread_archived: "The Thread is archived.",
  conflict: "An id or key already belongs to something else.",
  denied:
    "A rule outside the manifest refused it: a workspace policy, another plugin's tool.call handler, an attestation the audience needs.",
  too_deep:
    "The call would nest too far: a plugin already in the chain, or an agent's Thread starting another.",
  timed_out: "A deadline passed.",
  unavailable:
    "This deployment lacks it, or something it needs cannot be reached now.",
  failed: "A step dx took for it failed; the message says what dx was told.",
  call_failed:
    "Code dx ran for it threw: another plugin's export, a function in another host, a dx tool. The message carries its error.",
  call_ended: "The plugin's call already returned, so dx no longer serves it.",
} as const;

export type PluginRefusal = keyof typeof PLUGIN_REFUSALS;

/** Every refusal code, for a schema that answers any of them. */
export const PLUGIN_REFUSAL_CODES = Object.keys(
  PLUGIN_REFUSALS,
) as ReadonlyArray<PluginRefusal> as readonly [
  PluginRefusal,
  ...Array<PluginRefusal>,
];

/**
 * A refusal's HTTP status, wherever an operation answers over HTTP: a
 * program's `POST $DX_API/<operation>` and a screen's
 * `POST /v1/plugins/:installId/calls/:operation`.
 */
export const PLUGIN_REFUSAL_STATUS: Readonly<Record<PluginRefusal, number>> = {
  not_granted: 403,
  wrong_context: 403,
  no_thread: 400,
  bad_input: 400,
  too_large: 413,
  limit_reached: 413,
  rate_limited: 429,
  busy: 429,
  not_found: 404,
  thread_not_found: 404,
  read_only: 403,
  thread_archived: 409,
  conflict: 409,
  denied: 403,
  too_deep: 400,
  timed_out: 504,
  unavailable: 503,
  failed: 502,
  call_failed: 502,
  call_ended: 410,
};

/**
 * The name of a function a plugin exports (`exports` in the manifest), as
 * `exports.call`'s `fn` takes it: a lowercase letter, then letters, digits,
 * and `_`, at most 48 characters. The manifest, a view's `call` action, and
 * the operation table read this one pattern.
 */
export const PLUGIN_EXPORT_NAME = /^[a-z][A-Za-z0-9_]{0,47}$/;

/**
 * A refusal that is not for a limit. `limit_reached` and `too_large` are
 * built only by `limitRefusal` (`limits.ts`), which writes the limit's
 * number into the sentence: code that refuses for a limit carries that
 * `LimitRefusal`, never the bare code with a sentence of its own.
 */
export type PlainRefusal = Exclude<PluginRefusal, LimitRefusal["refusal"]>;

/**
 * What Core's dispatcher itself may answer for any operation, besides the
 * operation's own `refusals`: no such operation where the code runs
 * (`not_found`), and a call that already returned (`call_ended`).
 */
export const DISPATCHER_REFUSALS = ["not_found", "call_ended"] as const;

/**
 * A manifest permission an install review names in one sentence; see
 * `PLUGIN_PERMISSION_REVIEW`. The keys are the install review's own keys,
 * stable across versions.
 */
export type PluginReviewPermission =
  | "network"
  | "secrets"
  | "tools"
  | "ai"
  | "agents"
  | "threads:create"
  | "threads:read"
  | "threads:post"
  | "shell"
  | "notifications"
  | "ui:prompt"
  | "ui:notify"
  | "ui:quick-action"
  | "plugins"
  | "events"
  | "files"
  | "files:uploads";

/**
 * One positional argument of the `ctx` method, and how it fills the input.
 * The runtime turns the plugin's value into JSON the same way for every
 * operation:
 * - `string`: `String(value)`, or `default` when the value is undefined and
 *   the argument has one.
 * - `number`: `Number(value)`; undefined stays undefined.
 * - `json`: a JSON copy of the value, or `default` when there is none.
 * - `fields`: the value is an object whose fields are input fields, such as
 *   the options of `ctx.threads.open({ prompt, key })`. The arguments
 *   before it keep their own fields.
 */
export type PluginOperationArgument<Field extends string = string> =
  | {
      readonly name: Field;
      readonly as: "string" | "number" | "json";
      readonly default?: string | null | Readonly<Record<string, never>>;
    }
  | { readonly name: string; readonly as: "fields" };

/**
 * How the runtime gives the operation to plugin code:
 * - `derived`: `ctx.<namespace>.<method>(...args)`, built from this
 *   definition alone, present when `grant` is.
 * - `custom`: a `ctx` member with a shape of its own (a Thread handle,
 *   `fetch` returning a `Response`, `ctx.$`), written in the runtime.
 * - `none`: not on `ctx`; only a program or a screen reaches it, over HTTP.
 */
export type PluginOperationForm = "derived" | "custom" | "none";

/**
 * The plugin audit's row for a call (`plugin_audit`): Core's dispatcher
 * writes one per call when it ends, `success`, `rejected` (a refusal), or
 * `failed` (dx failed it), with what the call reached as its target.
 */
export interface PluginOperationAudit {
  /** The row's action, such as `thread.post`; the input may choose it. */
  readonly action:
    | string
    | ((input: Readonly<Record<string, unknown>>) => string);
  /**
   * The input field naming what the call reached, or how to name it. A
   * Thread operation that names none reached the calling Thread.
   */
  readonly target?:
    | string
    | ((input: Readonly<Record<string, unknown>>) => string | undefined);
  /**
   * Rows the operation's own function writes instead, and why: `all`
   * when a row records more than the call can tell the dispatcher.
   */
  readonly writtenByFunction?: {
    readonly rows: "all";
    readonly why: string;
  };
}

/**
 * A budget that Core's dispatcher counts for an operation: at most `max`
 * admitted calls in any `windowMs` (a sliding window) per subject, or, with
 * `by: "call"`, in one call of the plugin's code. The dispatcher admits a
 * call after its grant check and before its binding: the budgets of one
 * call first, in memory and before any wait, then the windows, in one
 * statement, so calls at once cannot all pass. It gives the call back when
 * the binding refuses or throws, or when `keep` says the answer used none
 * of it. Operations that name the same `rate` share one budget.
 */
export type PluginOperationRate = PluginOperationRateFields &
  (
    | {
        /**
         * The most calls admitted: a `perMinute` or `perHour` limit from
         * `limits.ts` over `windowMs`, or a `perCall` limit with
         * `by: "call"`.
         */
        readonly max: PluginLimit;
        readonly guard?: undefined;
      }
    | {
        /**
         * A guard whose number is the most calls admitted, for a budget
         * that guards against a mistake rather than bounding a platform
         * limit: the dispatcher admits against `guard(name)`, the default
         * in `PLUGIN_GUARDS` or the operator's number in
         * `DX_PLUGIN_GUARDS`. Example: `exports.call`'s `screen-calls`,
         * `web.callsPerMinute`.
         */
        readonly guard: PluginGuardName;
        readonly max?: undefined;
      }
  );

/** A rate with its number, as the dispatcher admits it. */
export type PluginCountedRate = PluginOperationRateFields & {
  readonly max: PluginLimit;
};

interface PluginOperationRateFields {
  /** The budget's name, such as `thread-posts`; shared by name. */
  readonly rate: string;
  /** The window; absent for a budget of one call. */
  readonly windowMs?: number;
  /**
   * Whom the budget is per: one call of the plugin's code (refused with
   * `limit_reached`), the install, the person the call acts for within the
   * install (`person`: a screen's viewer), the Thread the call runs in, or the
   * value of one of the operation's input fields (the calling Thread when
   * the field is absent and `orCallingThread`). `generate` fails a field
   * the operation's input does not have.
   */
  readonly by:
    | "call"
    | "install"
    | "person"
    | "callingThread"
    | { readonly field: string; readonly orCallingThread?: true };
  /**
   * The call counts toward the budget but is never refused by it: an
   * operation whose calls share another operation's budget without a limit
   * of their own.
   */
  readonly countOnly?: true;
  /**
   * Counts only a call whose input this says uses the budget, such as
   * `conversations.receive` with `start`; other calls pass it by.
   */
  readonly when?: (input: Readonly<Record<string, unknown>>) => boolean;
  /**
   * Counts only calls from these runtimes; calls from others pass it by.
   * Example: `objects.call` serves a Worker and a screen, and only a
   * screen's call (`["web"]`) spends `screen-calls`.
   */
  readonly runtimes?: ReadonlyArray<PluginRuntime>;
  /**
   * A call that fails or is refused after it was admitted still spends the
   * budget, instead of giving it back: for a budget against a loop whose
   * every try costs, such as a screen retrying an export that throws (each
   * try runs the function and writes its audit row).
   */
  readonly spentOnFailure?: true;
  /** Counts only an answer this says used the budget; others give it back. */
  readonly keep?: (output: unknown) => boolean;
  /**
   * The binding admits the call itself, through the dispatcher's
   * `admitInCall` (a budget of one call, synchronously) and `admitRates`
   * (windows), at the point it starts using the budget: after its own
   * checks, so a call they refuse is refused for that reason and holds no
   * count, and after the checks that answer for free, such as a Thread
   * already open for a key. The dispatcher fails an answer `keep` counts
   * that was never admitted.
   */
  readonly admittedBy?: "binding";
  /**
   * What a refused plugin reads, with `max` written in: the dispatcher
   * builds the refusal from the limit (`limitRefusal`), so the sentence
   * states the table's number. Example:
   * `(most) => \`A plugin call posts at most ${most} times.\``.
   */
  readonly refusal: (most: string) => string;
}

export interface PluginOperationSpec<
  Input extends Schema.Top = Schema.Top,
  Output extends Schema.Top = Schema.Top,
> {
  /** One sentence for the reference: what it does. */
  readonly summary: string;
  /** The plugin API version that added it. */
  readonly since: number;
  /**
   * `experimental` until the owner says "no breaking changes"; a `stable`
   * operation only gains optional fields.
   */
  readonly stability: "experimental" | "stable";
  readonly form: PluginOperationForm;
  /**
   * The JSON it takes. Its type is the SDK's, and dx decodes a program's
   * request with it.
   */
  readonly input: Input;
  /** What it returns. */
  readonly output: Output;
  /** The `ctx` method's arguments, in order, each one input field. */
  readonly args: ReadonlyArray<
    PluginOperationArgument<
      unknown extends Input["Type"] ? string : keyof Input["Type"] & string
    >
  >;
  /** The call grant that puts it on `ctx`; dx refuses the call without it. */
  readonly grant?: PluginCallGrant;
  /** The manifest permission whose review sentence covers it. */
  readonly permission?: PluginReviewPermission;
  /**
   * What it lets the plugin do, as the install review says it. The review
   * shows it once for each permission the manifest grants; the operations
   * under one permission share it.
   */
  readonly review: PluginOperationReview;
  /** Where dx serves it. */
  readonly runtimes: ReadonlyArray<PluginRuntime>;
  /**
   * It waits on a person or another agent, so a host's own time limit for
   * the plugin's code pauses meanwhile.
   */
  readonly waitsOnPeople?: true;
  /**
   * Its limits, by name, from `limits.ts`, where every limit's number is
   * written once. Core reads them here; the SDK states them.
   */
  readonly limits?: Readonly<Record<string, number>>;
  /**
   * Its budgets over time, which Core's dispatcher counts; each `max` is a
   * `perMinute` or `perHour` limit from `limits.ts`.
   */
  readonly rates?: ReadonlyArray<PluginOperationRate>;
  /**
   * A storage-only hook's handler may call it: it reaches only the
   * install's own storage, settings, or log. dx refuses every operation
   * without it to such a handler, with `wrong_context`, so each of those
   * lists that refusal (`generate-sdk.ts` checks).
   */
  readonly storageOnly?: true;
  /**
   * dx shows its input to the agent or to people: a Thread, a card, a
   * view, a notification. Core masks anything shaped like a trigger
   * capability in it first, since the code may hold its own trigger URLs
   * (`triggers.url`), and only the owner's card shows one.
   */
  readonly shown?: true;
  /** Its row in the plugin audit; an operation without one writes none. */
  readonly audit?: PluginOperationAudit;
  /**
   * The closed list of reasons dx may refuse it, each a code from
   * {@link PLUGIN_REFUSALS}. Any other failure is `internal`: a bug, not an
   * outcome a plugin handles.
   */
  readonly refusals: ReadonlyArray<PluginRefusal>;
}

/**
 * Defines one operation. Its input and output are Effect schemas: one
 * definition gives the SDK's types and the check dx runs on a program's
 * request.
 *
 * ```ts
 * defineOperation({
 *   summary: "Reads one key of the install's storage.",
 *   since: 1,
 *   stability: "experimental",
 *   form: "derived",
 *   input: Schema.Struct({ key: Schema.String }),
 *   output: Schema.Unknown,
 *   args: [{ name: "key", as: "string" }],
 *   runtimes: ["worker", "quickjs", "orb", "program"],
 * })
 * ```
 */
export const defineOperation = <
  const Input extends Schema.Top,
  const Output extends Schema.Top,
  const Spec extends PluginOperationSpec<Input, Output>,
>(
  spec: Spec & { readonly input: Input; readonly output: Output },
): Spec => spec;
