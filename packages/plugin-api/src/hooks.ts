import { Schema } from "effect";
import type { PluginHookName } from "./hook-names.js";
import {
  AskAnswerChannel,
  AskChoice,
  DeliveryOutcome,
  described,
  Json,
  optional,
  ThreadMessageAuthor,
} from "./schemas.js";

/**
 * Every hook: a call dx makes into a plugin's code and the plugin answers
 * (wiki/plugin-api-design.md, rule 5: "A hook is an operation dx calls and
 * a plugin implements, defined in the same form"). The manifest's event
 * list, the runtime's dispatch, each handler's time limit, the SDK's
 * `PluginEvents`, and the install review's sentence come from here.
 */

/** Where a hook's handler runs, and so what its `ctx` holds. */
export type PluginHookContext = "thread" | "trigger" | "background";

/**
 * How long one handler has:
 * - `handler`: 10 seconds, inside a Thread's turn.
 * - `call`: the whole call's limit, as a schedule's run is.
 * - `trigger`: 25 seconds, for a caller waiting outside dx.
 */
export type PluginHookTimeout = "handler" | "call" | "trigger";

export interface PluginHookSpec<
  Payload extends Schema.Top = Schema.Top,
  Result extends Schema.Top = Schema.Top,
> {
  /** One sentence for the reference: when dx calls it. */
  readonly summary: string;
  readonly since: number;
  readonly stability: "experimental" | "stable";
  /** What dx sends the handler. */
  readonly payload: Payload;
  /** What the handler may answer. */
  readonly result: Result;
  readonly context: PluginHookContext;
  readonly timeout: PluginHookTimeout;
  /**
   * The first handler that answers answers the caller; dx asks no other.
   * Otherwise every handler runs, in order.
   */
  readonly firstAnswers?: true;
  /** The install review's sentence for a manifest that handles it. */
  readonly review: string;
  /**
   * Another line of the install review already says it (the plugin's
   * notifications or channel), so the review shows no line of its own.
   */
  readonly reviewedWith?: "notifications" | "channel";
}

export const defineHook = <
  const Payload extends Schema.Top,
  const Result extends Schema.Top,
  const Spec extends PluginHookSpec<Payload, Result>,
>(
  spec: Spec & { readonly payload: Payload; readonly result: Result },
): Spec => spec;

const experimental = { since: 1, stability: "experimental" } as const;
const Struct = Schema.Struct;
const Str = Schema.String;
const Num = Schema.Number;
const Bool = Schema.Boolean;
const Nothing = Schema.Undefined;
const named = <S extends Schema.Top>(
  identifier: string,
  schema: S,
  description?: string,
) =>
  schema.annotate({
    identifier,
    ...(description === undefined ? {} : { description }),
  }) as S["Rebuild"];

const threadId = { threadId: Str };
const Input = Schema.Record(Str, Json);

export const SessionStartEvent = named(
  "SessionStartEvent",
  Struct(threadId),
  "Once per Thread, before the agent first starts work in it.",
);
export const AgentStartEvent = named(
  "AgentStartEvent",
  Struct({
    ...threadId,
    message: described(Str, "The delivered message's text, when it has text."),
    author: optional(
      ThreadMessageAuthor,
      "Who sent it: a person, a plugin (this one's own posts included), another Thread, or an automation.",
    ),
  }),
  "The agent starts work on a delivered message.",
);
export const AgentStartResult = named(
  "AgentStartResult",
  Schema.UndefinedOr(Struct({ context: Str })),
  "What an `agent.start` handler may return: `context` reaches the model as a note ahead of its first answer.",
);
export const AgentEndEvent = named(
  "AgentEndEvent",
  Struct({
    ...threadId,
    toolCalls: described(
      Schema.Array(Struct({ tool: Str, isError: Bool })),
      "Every tool call the response made, in order.",
    ),
    continuations: described(
      Num,
      "How many times plugins kept this response going in a row. dx stops honouring `continue` after `MAX_AGENT_END_CONTINUATIONS`.",
    ),
  }),
  "The agent is about to stop: it answered and called no more tools.",
);
export const AgentEndResult = named(
  "AgentEndResult",
  Schema.UndefinedOr(
    Struct({ action: Schema.Literal("continue"), message: Str }),
  ),
  "What an `agent.end` handler may return: `continue` sends `message` to the agent and the response keeps going.",
);
export const ToolCallEvent = named(
  "ToolCallEvent",
  Struct({
    ...threadId,
    tool: described(
      Str,
      "The tool's name as the model sees it, such as `shell_command`.",
    ),
    callId: Str,
    input: Input,
    plugin: optional(
      Str,
      "The plugin whose code made the call with `ctx.$` or `ctx.exec`, when the agent did not. Such a call is always `shell_command` and its `input` is `{ command, workdir }`, with `workdir` absolute as the agent's is.",
    ),
  }),
  "A tool call the agent is about to make, before it runs.",
);
export const ToolCallResult = named(
  "ToolCallResult",
  Schema.UndefinedOr(
    Schema.Union([
      Struct({ action: Schema.Literal("allow") }),
      Struct({ action: Schema.Literal("reject-and-continue"), message: Str }),
      Struct({ action: Schema.Literal("modify"), input: Input }),
      Struct({ action: Schema.Literal("synthesize"), output: Json }),
    ]),
  ),
  "What a `tool.call` handler may return. Nothing, or `allow`, lets the call run. `reject-and-continue` skips it and tells the agent `message`. `modify` runs it with a new input. `synthesize` skips it and returns `output` as its result. The first handler that does not allow wins. A `tool.call` handler that throws or times out rejects the call.",
);
export const ToolResultEvent = named(
  "ToolResultEvent",
  Struct({
    ...threadId,
    tool: Str,
    callId: Str,
    input: Input,
    status: Schema.Literals(["done", "error"]),
    output: optional(Json, "The result, when the call succeeded."),
    error: optional(Str, "The failure message, when it failed."),
  }),
  "A tool call finished.",
);
export const ToolResultResult = named(
  "ToolResultResult",
  Schema.UndefinedOr(
    Struct({ action: Schema.Literal("modify"), output: Json }),
  ),
  "What a `tool.result` handler may return: `modify` replaces the result.",
);
export const TriggerReceivedEvent = named(
  "TriggerReceivedEvent",
  Struct({
    trigger: Struct({ id: Str }),
    data: described(
      Json,
      'The delivery\'s `data`. Senders POST `{ "event": "trigger.received", "data": … }` to the trigger\'s URL with `x-dx-timestamp`, `x-dx-event-id`, and `x-dx-idempotency-key` headers.',
    ),
    eventId: described(Str, "The sender's event ID, or one dx assigned."),
    deliveryId: Str,
    idempotencyKey: Str,
    attempt: described(Num, "1 for the first attempt."),
  }),
  "A webhook delivery to a trigger someone created for this plugin (Settings → Triggers). It runs before any Thread exists, as the trigger's owner: the handler gets no `ctx.thread`, and starts Threads with `ctx.threads` when the manifest grants `permissions.threads`. A handler that throws fails the delivery.",
);
export const TriggerRequestEvent = named(
  "TriggerRequestEvent",
  Struct({
    trigger: described(
      Struct({ id: Str, name: Str }),
      "The trigger's ID and its name in the manifest.",
    ),
    method: Schema.Literals(["GET", "POST"]),
    url: described(
      Str,
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the doc shows the template a plugin writes.
      "The public URL the caller used, without the query string: what a sender's signature usually covers. For a sender that signs the whole URL, rebuild it as `${url}?${query}` when `query` is not empty.",
    ),
    path: described(
      Str,
      "What follows the trigger's URL, such as `/answer/c_1`; `/` for none.",
    ),
    query: described(
      Str,
      "The query string, without its `?`; empty when there is none.",
    ),
    headers: described(
      Schema.Record(Str, Str),
      "`accept`, `content-type`, `user-agent`, and the headers the manifest lists for this trigger, lowercase. Never `authorization` or cookies.",
    ),
    body: described(Str, "The body as text, at most 64 KiB; empty for a GET."),
  }),
  "A request to one of the plugin's direct triggers (the manifest's `triggers`), as the caller sent it. dx made the trigger with the install; the code reads its URL with `ctx.triggers.url(name)`. No Thread exists: the handler runs as the person who installed the plugin, within 25 seconds. The first handler that returns a reply answers the caller; none is a 404. Bodies are text.",
);
export const TriggerRequestResult = named(
  "TriggerRequestResult",
  Schema.UndefinedOr(
    Struct({
      status: optional(Num),
      headers: optional(Schema.Record(Str, Str)),
      body: optional(Json),
    }),
  ),
  "The answer to a direct trigger's caller. dx keeps `allow`, `cache-control`, `content-type`, and `retry-after` from `headers`, and adds its own sandbox, `nosniff`, and `no-referrer` headers to every reply. A `body` that is not a string is sent as JSON. `status` defaults to 200.",
);
export const NotificationDeliverEvent = named(
  "NotificationDeliverEvent",
  Struct({
    deliveryId: Str,
    kind: described(
      Str,
      "The channel kind this plugin declared, such as `phone` or `slack`.",
    ),
    to: described(
      Str,
      "The address: an E.164 number for `phone`, such as `+15550100`; for a kind on `account`, the outside identity the person linked through this plugin.",
    ),
    urgent: described(
      Bool,
      "Only urgent notifications reach `phone`. A kind on `account` carries every topic the person turned on for it.",
    ),
    test: optional(
      Schema.Literal(true),
      "A test the person asked for in Settings: no outcome to report.",
    ),
    ask: optional(
      Struct({ choices: Schema.Array(AskChoice) }),
      'The notification carries an open ask: offer its choices in order, and report the one the person picks with `ctx.notifications.respond`. A phone call says "press 1 to acknowledge" for the first.',
    ),
    message: Struct({
      headline: described(Str, '"Database timeouts jumped".'),
      title: described(Str, "The Thread's title."),
      body: described(Str, "What happened, as plain text: what a call speaks."),
    }),
    link: described(Str, "Opens the Thread."),
  }),
  "One notification for a channel the plugin provides. dx decided who gets it, from their choices and the urgency, and hands over one address. The address is personal data: never log it. Accept once the medium took it (a call was placed), and report how it ended with `ctx.notifications.outcome({ deliveryId, outcome })`.",
);
export const NotificationDeliverResult = named(
  "NotificationDeliverResult",
  Schema.Union([
    Struct({ accepted: Schema.Literal(true) }),
    Struct({ accepted: Schema.Literal(false), error: optional(Str) }),
  ]),
  "Whether the medium took the delivery. `error` is a short code such as `invalid_number`, letters, digits, and underscores.",
);
export const NotificationWithdrawEvent = named(
  "NotificationWithdrawEvent",
  Struct({
    deliveryId: Str,
    kind: described(Str, "The channel kind the delivery went out on."),
    reason: Schema.Literals(["answered", "closed", "expired"]),
  }),
  "`notification.withdraw`, for a channel: the delivery's ask was answered, closed, or expired, so stop asking, such as hanging up a call still ringing. Nothing to report back.",
);
export const AccountLinkEvent = named(
  "AccountLinkEvent",
  Struct({
    linkId: Str,
    kind: Str,
    person: described(
      Struct({ name: Str }),
      "Who pressed Connect, as dx shows them.",
    ),
    returnUrl: described(
      Str,
      "Where to send the person when they are done: Settings.",
    ),
    expiresAt: Str,
  }),
  "`account.link`: a person asked to link their account on a kind this plugin provides on `account`, such as Slack. dx made `linkId` in their signed-in session for this install; complete it with `ctx.accounts.complete({ linkId, externalId, label })` before `expiresAt`, from the trigger the service calls back or when the bot gets the code. Never put the person's dx id anywhere: the plugin does not learn it.",
);
export const AccountLinkResult = named(
  "AccountLinkResult",
  Schema.Union([
    Struct({ redirect: Str }),
    Struct({ code: Str, instructions: Str }),
  ]),
  'How the person links: open `redirect` (https) to sign in to the service, or send `code` as `instructions` say, such as "Send this code to @dx in Slack". Settings shows the code and the instructions.',
);
export const AccountUnlinkedEvent = named(
  "AccountUnlinkedEvent",
  Struct({ kind: Str, externalId: Str }),
  "`account.unlinked`: the identity the person linked, now removed.",
);
export const AskAnsweredEvent = named(
  "AskAnsweredEvent",
  Struct({
    ask: Str,
    ...threadId,
    userId: Str,
    choice: Str,
    channel: AskAnswerChannel,
    at: Str,
  }),
  "`ask.answered`: a person answered one of this install's asks.",
);
export const AskDeadlineEvent = named(
  "AskDeadlineEvent",
  Struct({ ask: Str, ...threadId, deadline: Str }),
  "`ask.deadline`: the deadline the sender set passed with no answer.",
);
export const AskExpiredEvent = named(
  "AskExpiredEvent",
  Struct({ ask: Str, ...threadId, expiresAt: Str }),
  "`ask.expired`: the ask reached its maximum life with no answer.",
);
export const NotificationOutcomeEvent = named(
  "NotificationOutcomeEvent",
  Struct({
    ask: Str,
    notificationId: Str,
    userId: Str,
    channel: described(
      Str,
      "`email`, `push`, or a declared kind such as `phone`.",
    ),
    outcome: DeliveryOutcome,
    at: Str,
  }),
  "`notification.outcome`: how a delivery of one of its asks ended.",
);
export const ChangesPromptEvent = named(
  "ChangesPromptEvent",
  Struct({
    ...threadId,
    action: described(
      Str,
      'The project\'s Ship Behavior, such as "ship" or "push".',
    ),
    baseBranch: optional(Str, "The branch the work goes to, when dx knows it."),
    prompt: described(
      Str,
      "The prompt so far: dx's, or the previous plugin's.",
    ),
  }),
  "The Changes pane asks for its main action's prompt: the project's Ship Behavior (`action`) and its prompt. A rewritten prompt is shown to the person, with the plugins that changed it, before they send it as their own message. The handler's context has no model calls, UI, network, secrets, dx tools, or Threads, and every plugin shares one 8-second deadline.",
);
export const ChangesPromptResult = named(
  "ChangesPromptResult",
  Schema.UndefinedOr(Struct({ prompt: Str })),
  "What a `changes.prompt` handler may return: `prompt` replaces the prompt (at most 10,000 characters). Plugins run in order, each seeing the last one's prompt; a plugin that fails or runs out of time is skipped.",
);
export const ThreadArchiveEvent = named(
  "ThreadArchiveEvent",
  Struct(threadId),
  "The Thread that was archived or restored.",
);
export const JobRunEvent = named(
  "JobRunEvent",
  Struct({
    name: described(Str, "The schedule's `name` in the manifest."),
    scheduledAt: described(
      Str,
      "When this occurrence was due (ISO 8601); a late run keeps it.",
    ),
  }),
  "`job.run`: one occurrence of a manifest schedule.",
);
export const ListenerEvent = named(
  "ListenerEvent",
  Struct({
    name: described(Str, "The listener's `name` in the manifest."),
    data: described(
      Json,
      "A WebSocket text message or an event's `data`, parsed as JSON when it is JSON.",
    ),
  }),
  "`listener.event`: one message a listener's URL sent.",
);

/** Every hook, in the manifest's order (`PLUGIN_HOOK_NAMES`). */
export const PLUGIN_HOOKS = {
  "session.start": defineHook({
    ...experimental,
    summary: "Once per Thread, before the agent first starts work in it.",
    payload: SessionStartEvent,
    result: Nothing,
    context: "thread",
    timeout: "handler",
    review: "Runs when a Thread starts",
  }),
  "agent.start": defineHook({
    ...experimental,
    summary: "The agent starts work on a delivered message.",
    payload: AgentStartEvent,
    result: AgentStartResult,
    context: "thread",
    timeout: "handler",
    review: "Runs before each agent turn",
  }),
  "agent.end": defineHook({
    ...experimental,
    summary:
      "The agent is about to stop: it answered and called no more tools.",
    payload: AgentEndEvent,
    result: AgentEndResult,
    context: "thread",
    timeout: "handler",
    review: "Runs after each agent turn",
  }),
  "tool.call": defineHook({
    ...experimental,
    summary: "A tool call the agent is about to make, before it runs.",
    payload: ToolCallEvent,
    result: ToolCallResult,
    context: "thread",
    timeout: "handler",
    review: "Sees each tool call before it runs, and can stop it",
  }),
  "tool.result": defineHook({
    ...experimental,
    summary: "A tool call finished.",
    payload: ToolResultEvent,
    result: ToolResultResult,
    context: "thread",
    timeout: "handler",
    review: "Sees what each tool call returns",
  }),
  "trigger.received": defineHook({
    ...experimental,
    summary: "A webhook delivery to a trigger someone created for this plugin.",
    payload: TriggerReceivedEvent,
    result: Nothing,
    context: "trigger",
    timeout: "trigger",
    review: "Runs when one of its web addresses receives a request",
  }),
  "changes.prompt": defineHook({
    ...experimental,
    summary: "The Changes pane asks for its main action's prompt.",
    payload: ChangesPromptEvent,
    result: ChangesPromptResult,
    context: "thread",
    timeout: "handler",
    review: "Can change the prompt Changes sends to the agent",
  }),
  "thread.archived": defineHook({
    ...experimental,
    summary:
      "The Thread was archived: clean up, such as stopping a device. Sent once, 10 seconds, no Orb; the agent is stopped and prompts still waiting were cancelled.",
    payload: ThreadArchiveEvent,
    result: Nothing,
    context: "thread",
    timeout: "handler",
    review: "Runs when a Thread is archived",
  }),
  "thread.unarchived": defineHook({
    ...experimental,
    summary: "The Thread was restored from the archive. Sent once, 10 seconds.",
    payload: ThreadArchiveEvent,
    result: Nothing,
    context: "thread",
    timeout: "handler",
    review: "Runs when a Thread is restored",
  }),
  "job.run": defineHook({
    ...experimental,
    summary:
      "One run of a manifest schedule, for a plugin with no `service` (with one, the service gets `POST /jobs/<name>`). Runs as the install's person with 5 minutes; no Thread, no Orb.",
    payload: JobRunEvent,
    result: Nothing,
    context: "background",
    timeout: "call",
    review: "Runs on its schedules",
  }),
  "listener.event": defineHook({
    ...experimental,
    summary:
      "One message on a manifest listener's `url` (a `wss://` WebSocket or an `https://` event stream), which dx keeps open. Messages of one listener arrive one at a time, in order; at most 100 wait, the oldest go first. Each has 5 minutes, as the install's person; no Thread, no Orb.",
    payload: ListenerEvent,
    result: Nothing,
    context: "background",
    timeout: "call",
    review: "Hears each message its listeners receive",
  }),
  "trigger.request": defineHook({
    ...experimental,
    summary: "A request to one of the plugin's direct triggers.",
    payload: TriggerRequestEvent,
    result: TriggerRequestResult,
    context: "trigger",
    timeout: "trigger",
    firstAnswers: true,
    review: "Answers requests to its URLs on the internet",
  }),
  "notification.deliver": defineHook({
    ...experimental,
    summary:
      "One notification to deliver on the channel the plugin provides (the manifest's `channels`). No Thread runs it: it runs as the install's person within 25 seconds.",
    payload: NotificationDeliverEvent,
    result: NotificationDeliverResult,
    context: "trigger",
    timeout: "trigger",
    firstAnswers: true,
    review: "Delivers dx's notifications on the channels it provides",
  }),
  "notification.withdraw": defineHook({
    ...experimental,
    summary: "For a channel it provides: stop asking on one delivery.",
    payload: NotificationWithdrawEvent,
    result: Nothing,
    context: "trigger",
    timeout: "trigger",
    review:
      "Stops a delivery on its channel once nobody needs an answer from it",
    reviewedWith: "channel",
  }),
  "account.link": defineHook({
    ...experimental,
    summary:
      "For a kind it provides on `account`: a person pressed Connect in Settings. Answer within 20 seconds where to send them to sign in, or a code to send the plugin's bot. Then call `ctx.accounts.complete` once the service says who they are.",
    payload: AccountLinkEvent,
    result: AccountLinkResult,
    context: "trigger",
    timeout: "trigger",
    firstAnswers: true,
    review: "Signs people in to link their account on its channel",
    reviewedWith: "channel",
  }),
  "account.unlinked": defineHook({
    ...experimental,
    summary: "A person removed the account they linked: forget what it kept.",
    payload: AccountUnlinkedEvent,
    result: Nothing,
    context: "trigger",
    timeout: "trigger",
    review: "Hears when someone removes the account they linked",
    reviewedWith: "channel",
  }),
  "ask.answered": defineHook({
    ...experimental,
    summary:
      "One of its asks was answered. Runs as the install's person, no Thread.",
    payload: AskAnsweredEvent,
    result: Nothing,
    context: "background",
    timeout: "call",
    review: "Hears when someone acknowledges one of its alerts",
    reviewedWith: "notifications",
  }),
  "ask.deadline": defineHook({
    ...experimental,
    summary: "One of its asks passed the deadline it set, unanswered.",
    payload: AskDeadlineEvent,
    result: Nothing,
    context: "background",
    timeout: "call",
    review: "Hears when nobody acknowledged one of its alerts in time",
    reviewedWith: "notifications",
  }),
  "ask.expired": defineHook({
    ...experimental,
    summary: "One of its asks expired, unanswered.",
    payload: AskExpiredEvent,
    result: Nothing,
    context: "background",
    timeout: "call",
    review: "Hears when one of its alerts was never acknowledged",
    reviewedWith: "notifications",
  }),
  "notification.outcome": defineHook({
    ...experimental,
    summary: "A channel reported how a delivery of one of its asks ended.",
    payload: NotificationOutcomeEvent,
    result: Nothing,
    context: "background",
    timeout: "call",
    review: "Hears how each call or message about its alerts ended",
    reviewedWith: "notifications",
  }),
} as const satisfies { readonly [Name in PluginHookName]: PluginHookSpec };

export type PluginHooks = typeof PLUGIN_HOOKS;

/** Fails to compile when `PLUGIN_HOOKS` defines a hook `hook-names.ts` lacks. */
type NoUnnamedHook<Unnamed extends never> = Unnamed;
export type PluginHooksNamed = NoUnnamedHook<
  Exclude<keyof PluginHooks, PluginHookName>
>;

/** The hook of a name, or undefined when dx has none. */
export const pluginHook = (
  name: unknown,
): (PluginHookSpec & { readonly name: PluginHookName }) | undefined =>
  typeof name === "string" && Object.hasOwn(PLUGIN_HOOKS, name)
    ? {
        ...PLUGIN_HOOKS[name as PluginHookName],
        name: name as PluginHookName,
      }
    : undefined;
