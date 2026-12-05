// Generated from @dxcode/plugin-api (packages/plugin-api/src) by
// `pnpm --filter @dxcode/plugin-api generate`. Do not edit: change the
// operation table and run it again. `pnpm lint` fails when this file and the
// table differ.
// biome-ignore-all lint/suspicious/noConfusingVoidType: an operation that returns nothing returns void, as Effect's Schema.Void says.

// ─── Shapes operations share ───

/** Where a person answered: `sender` when the asking plugin answered for them. */
export type AskAnswerChannel = "phone" | "push" | "email" | "web" | "sender";

/**
 * One way to answer an ask. Version 1 offers one: `{ id: "acknowledge", label:
 * "Acknowledge" }`.
 */
export interface AskChoice {
  readonly id: string;
  readonly label: string;
}

/** An ask, as `ctx.asks.get` reads it: what dx holds is the truth. */
export interface AskInfo {
  /** The sender's own id for it, as passed to `send({ ask: { id } })`. */
  readonly id: string;
  readonly threadId: string;
  readonly state: AskState;
  readonly choices: ReadonlyArray<AskChoice>;
  /** When `ask.deadline` fires, if the sender set one (ISO 8601). */
  readonly deadline?: string;
  /** When it expires on its own: 24 hours after it opened. */
  readonly expiresAt: string;
  readonly createdAt: string;
  readonly answer?: {
    readonly userId: string;
    readonly choice: string;
    readonly channel: AskAnswerChannel;
    readonly at: string;
  };
  readonly closedAt?: string;
  /** Who may answer, and every notification the ask sent them. */
  readonly people: ReadonlyArray<{
    readonly userId: string;
    readonly notifications: ReadonlyArray<{
      readonly notificationId: string;
      readonly createdAt: string;
      readonly deliveries: ReadonlyArray<{
        /**
         * `email`, `push`, or a kind a plugin declares, such as `phone` or
         * `slack`.
         */
        readonly channel: string;
        readonly status: "sent" | "failed";
        readonly outcome?: DeliveryOutcome;
        readonly outcomeAt?: string;
      }>;
    }>;
  }>;
}

/**
 * `open` until the first answer (`answered`), the sender closing it
 * (`closed`), or its maximum life of 24 hours passing (`expired`).
 */
export type AskState = "open" | "answered" | "closed" | "expired";

/**
 * How a delivery on a channel ended: `picked_up` (a person picked up),
 * `voicemail` (a machine did), `not_answered` (rang out, busy, rejected), or
 * `failed`. A pickup is not an answer to an ask: pressing a key is.
 * `answered`, the name before asks, still means `picked_up`.
 */
export type DeliveryOutcome =
  | "picked_up"
  | "voicemail"
  | "not_answered"
  | "failed";

export interface NotificationReach {
  readonly userId: string;
  /**
   * Their notification, which `notification.outcome` and `ctx.asks.get` name.
   * Absent for a duplicate.
   */
  readonly notificationId?: string;
  /** They already had this `key`: nothing new was sent. */
  readonly duplicate?: true;
  readonly attempted: ReadonlyArray<{
    /**
     * `email`, `push`, or a kind a plugin declares, such as `phone` or
     * `slack`.
     */
    readonly channel: string;
    readonly status: "sent" | "failed";
  }>;
  /** Channels that could not try, and why: "no phone number", "turned off". */
  readonly notReached: ReadonlyArray<{
    /**
     * `email`, `push`, or a kind a plugin declares, such as `phone` or
     * `slack`.
     */
    readonly channel: string;
    readonly reason: string;
  }>;
}

export interface PluginAgentRunOptions {
  /**
   * How long to wait for its answer, in milliseconds: 10 minutes by default,
   * at most 30. A timeout rejects the call but leaves the Thread running. The
   * calling tool's own time limit stops while it waits.
   */
  readonly timeoutMs?: number;
  /** The new Thread's title. Omitted, dx names it from the message. */
  readonly title?: string;
}

export interface PluginAgentRunResult {
  /** The Thread the agent ran in, a child of the calling Thread. */
  readonly threadId: string;
  /** The agent's final answer. */
  readonly text: string;
}

export interface PluginAiGenerateOptions {
  readonly prompt: string;
  readonly system?: string;
  /** At most 4,096. */
  readonly maxTokens?: number;
  /**
   * The model to ask. Omitted, the Thread's own model. A model the manifest
   * does not list in `permissions.models` rejects.
   */
  readonly model?: PluginModel;
  /** Omitted, low. */
  readonly reasoningEffort?: PluginReasoningEffort;
}

export interface PluginConfirmOptions {
  /** At most 120 characters. */
  readonly title: string;
  /** Plain text under the title, at most 2,000 characters. */
  readonly message?: string;
  /**
   * How long to wait, in seconds: 300 by default, at most 1,800. When nobody
   * answers in time the prompt resolves `null`. The handler's or tool's own
   * time limit stops while a prompt waits.
   */
  readonly timeoutSeconds?: number;
  /** At most 40 characters each. */
  readonly confirmLabel?: string;
  readonly cancelLabel?: string;
  /** Draws the confirm button as a destructive action. */
  readonly destructive?: boolean;
}

export interface PluginConfirmWithFieldsOptions {
  /** At most 120 characters. */
  readonly title: string;
  /** Plain text under the title, at most 2,000 characters. */
  readonly message?: string;
  /**
   * How long to wait, in seconds: 300 by default, at most 1,800. When nobody
   * answers in time the prompt resolves `null`. The handler's or tool's own
   * time limit stops while a prompt waits.
   */
  readonly timeoutSeconds?: number;
  /** At most 40 characters each. */
  readonly confirmLabel?: string;
  readonly cancelLabel?: string;
  /** Draws the confirm button as a destructive action. */
  readonly destructive?: boolean;
  /** Up to 8 values the person may edit before confirming. */
  readonly fields: ReadonlyArray<PluginPromptField>;
}

export interface PluginExecOptions {
  /**
   * A folder in the Thread's checkout, relative to it; the checkout by
   * default. At most 512 characters.
   */
  readonly cwd?: string;
  /** 1,000 to `SHELL_MAX_TIMEOUT_MS`; `SHELL_DEFAULT_TIMEOUT_MS` by default. */
  readonly timeoutMs?: number;
}

export interface PluginFile {
  /** dx's id for the file: `pf_` and 32 hex characters. */
  readonly id: string;
  /** The key the plugin stored it under, unique in its area. */
  readonly key: string;
  /** The file name a download gets. */
  readonly name: string;
  /** Its media type, such as `text/csv`. */
  readonly mediaType: string;
  /** Its size in bytes. */
  readonly bytes: number;
  /** The SHA-256 of its bytes, in hex. */
  readonly sha256: string;
  /**
   * Whose it is: `install`, every person the install runs for; `person`, only
   * the person whose area holds it.
   */
  readonly scope: "install" | "person";
  /** When it was stored, as an ISO time. */
  readonly createdAt: string;
  /**
   * Its address on dx's origin, such as `/v1/plugins/plg_7/files/pf_3a9c…`: a
   * person the install runs for opens it signed in; add `?download=1` to
   * download it.
   */
  readonly url: string;
}

export interface PluginInputOptions {
  /** At most 120 characters. */
  readonly title: string;
  /** Plain text under the title, at most 2,000 characters. */
  readonly message?: string;
  /**
   * How long to wait, in seconds: 300 by default, at most 1,800. When nobody
   * answers in time the prompt resolves `null`. The handler's or tool's own
   * time limit stops while a prompt waits.
   */
  readonly timeoutSeconds?: number;
  readonly placeholder?: string;
  readonly defaultValue?: string;
  readonly multiline?: boolean;
  /**
   * Only the Thread's owner may answer, the field hides what they type, and dx
   * clears the answer once the plugin has read it.
   */
  readonly secret?: boolean;
}

/**
 * A model to run on: a `provider/model` ID as dx's Model Routing names it,
 * such as `anthropic/claude-sonnet-5-5`, or one of dx's modes, `low`,
 * `medium`, `high`, or `ultra`, which run whatever model the owner set for
 * that mode. The manifest's `permissions.models` must list it.
 */
export type PluginModel =
  | "low"
  | "medium"
  | "high"
  | "ultra"
  | `${string}/${string}`;

export type PluginNoticeLevel = "info" | "success" | "warning" | "error";

/** A value the person may edit before confirming. */
export interface PluginPromptField {
  /** The key the edited value comes back under. */
  readonly key: string;
  readonly label: string;
  /** The value shown for editing, at most 4,000 characters. */
  readonly value: string;
  readonly multiline?: boolean;
}

export interface PluginPromptOptions {
  /** At most 120 characters. */
  readonly title: string;
  /** Plain text under the title, at most 2,000 characters. */
  readonly message?: string;
  /**
   * How long to wait, in seconds: 300 by default, at most 1,800. When nobody
   * answers in time the prompt resolves `null`. The handler's or tool's own
   * time limit stops while a prompt waits.
   */
  readonly timeoutSeconds?: number;
}

/**
 * What a quick action button does: send `text` as the person's next message,
 * copy `text`, open an https `url` in a new tab, or run one of this plugin's
 * palette commands by id.
 */
export type PluginQuickActionSpec =
  | {
      readonly label: string;
      readonly action: "send-message" | "copy";
      readonly args: {
        readonly text: string;
      };
    }
  | {
      readonly label: string;
      readonly action: "open-url";
      readonly args: {
        readonly url: string;
      };
    }
  | {
      readonly label: string;
      readonly action: "run-command";
      readonly args: {
        readonly command: string;
      };
    };

/**
 * Reasoning effort, for models that support it. `none` asks for no reasoning;
 * dx sends the nearest level the model supports.
 */
export type PluginReasoningEffort =
  | "none"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

export interface PluginSelectChoice {
  /** What `select` resolves to, at most 200 characters. */
  readonly value: string;
  /** At most 120 characters. */
  readonly label: string;
  /** At most 300 characters. */
  readonly description?: string;
}

export interface PluginSelectOptions {
  /** At most 120 characters. */
  readonly title: string;
  /** Plain text under the title, at most 2,000 characters. */
  readonly message?: string;
  /**
   * How long to wait, in seconds: 300 by default, at most 1,800. When nobody
   * answers in time the prompt resolves `null`. The handler's or tool's own
   * time limit stops while a prompt waits.
   */
  readonly timeoutSeconds?: number;
  /** 1 to 20 choices, each with its own value. */
  readonly options: ReadonlyArray<PluginSelectChoice>;
}

/**
 * A setting's value: text, a number, on or off, a Project's id, or, for a
 * `list`, each place's values by column, such as `{ C0123: { project: "prj_…",
 * connect: false } }`.
 */
export type PluginSettingValue =
  | string
  | number
  | boolean
  | Readonly<
      Record<string, Readonly<Record<string, string | number | boolean>>>
    >;

export interface PluginTimer {
  /** The timer's name. */
  readonly timer: string;
  /** `failed` once dx gave up trying it; it stays until set again or cancelled. */
  readonly state: "pending" | "failed";
  /** When it was due, in milliseconds since 1970. */
  readonly dueAt: number;
  readonly data: unknown;
  /** Tries so far. */
  readonly attempts: number;
  /** Why the last try failed. */
  readonly lastError?: string;
  /** When dx gave up, in milliseconds since 1970; only on a failed timer. */
  readonly failedAt?: number;
}

/** A finished command. It resolves also when the command exits non-zero. */
export interface ShellResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  /** The command ran past its time limit; dx stopped it (exit code 124). */
  readonly timedOut: boolean;
  /**
   * stdout or stderr was longer than `SHELL_OUTPUT_BYTES`. A cut stream also
   * loses its last few KB, so a secret the cut split in half never shows
   * unmasked.
   */
  readonly truncated: boolean;
}

export interface ThreadAssistantMessage {
  readonly role: "assistant";
  readonly id: string;
  readonly createdAt?: string;
  /** Absent while the reply is still streaming. */
  readonly stopReason?: "end_turn" | "tool_use" | "cancelled";
  readonly content: ReadonlyArray<
    | ThreadTextBlock
    | ThreadThinkingBlock
    | ThreadToolUseBlock
    | ThreadToolResultBlock
  >;
}

/** A Thread's details. */
export interface ThreadInfo {
  readonly id: string;
  readonly title: string;
  /** `running` while the agent works. */
  readonly state: "idle" | "running";
  readonly archived: boolean;
  readonly projectId: string;
  readonly parentThreadId: string | null;
  readonly createdAt: string;
  readonly lastActivityAt: string | null;
  /** The caller's access: their own, or a workspace member's share. */
  readonly access: "owner" | "contribute" | "view";
}

/** A message in a Thread. */
export type ThreadMessage = ThreadUserMessage | ThreadAssistantMessage;

/**
 * Who wrote a user message: a person, a plugin (this one or another), another
 * of the owner's Threads, or an automation (a schedule, GitHub subscription,
 * artifact, or webhook).
 */
export type ThreadMessageAuthor =
  | {
      readonly kind: "person";
      readonly userId: string;
      readonly name: string;
    }
  | {
      readonly kind: "plugin";
      readonly pluginId: string;
      readonly name: string;
    }
  | {
      readonly kind: "thread";
      readonly threadId: string;
    }
  | {
      readonly kind: "automation";
      readonly automation: string;
    };

export interface ThreadMessagesOptions {
  /** Where to count from; `end` (the default) reads the latest messages. */
  readonly from?: "start" | "end";
  /** Messages to skip from `from`, at most 1,000. Defaults to 0. */
  readonly offset?: number;
  /** Defaults to 10, at most 20. */
  readonly limit?: number;
  readonly roles?: ReadonlyArray<"user" | "assistant">;
}

/** A text block in a message. */
export interface ThreadTextBlock {
  readonly type: "text";
  readonly text: string;
}

/** The agent's reasoning, when the model shows it. */
export interface ThreadThinkingBlock {
  readonly type: "thinking";
  readonly thinking: string;
}

/**
 * A tool call's result. dx keeps it in the assistant message, right after its
 * `tool_use`. Outputs over 4,000 characters of JSON come as `{ truncated:
 * true, preview }`.
 */
export interface ThreadToolResultBlock {
  readonly type: "tool_result";
  readonly toolUseID: string;
  readonly status: "done" | "error" | "running";
  readonly output?: unknown;
}

/** A tool call the agent made. Inputs over 4,000 characters of JSON are cut. */
export interface ThreadToolUseBlock {
  readonly type: "tool_use";
  readonly id: string;
  readonly name: string;
  readonly input: unknown;
}

export interface ThreadUserMessage {
  readonly role: "user";
  readonly id: string;
  /** ISO 8601. */
  readonly createdAt?: string;
  /** The text, without dx's author tag; each block at most 32,000 characters. */
  readonly content: ReadonlyArray<ThreadTextBlock>;
  readonly author?: ThreadMessageAuthor;
  /** Chat between people, or a plugin's note: recorded without a model call. */
  readonly note?: true;
}

/**
 * `account.link`: a person asked to link their account on a kind this plugin
 * provides on `account`, such as Slack. dx made `linkId` in their signed-in
 * session for this install; complete it with `ctx.accounts.complete({ linkId,
 * externalId, label })` before `expiresAt`, from the trigger the service calls
 * back (then send the browser to the `confirmUrl` it answers) or when the bot
 * gets the code (then name `person.name` to the sender first). Never put the
 * person's dx id anywhere: the plugin does not learn it.
 */
export interface AccountLinkEvent {
  readonly linkId: string;
  readonly kind: string;
  /**
   * Who pressed Connect, as dx shows them. A bot that takes a code names them
   * to the sender before it completes.
   */
  readonly person: {
    readonly name: string;
  };
  /**
   * Settings: where to send the person when the sign-in fails or they cancel
   * it. After a sign-in that succeeded, send them to `confirmUrl` from
   * `ctx.accounts.complete` instead.
   */
  readonly returnUrl: string;
  readonly expiresAt: string;
}

/**
 * How the person links: open `redirect` (https) to sign in to the service, or
 * send `code` as `instructions` say, such as "Send this code to @dx in Slack".
 * Settings shows the code and the instructions.
 */
export type AccountLinkResult =
  | {
      readonly redirect: string;
    }
  | {
      readonly code: string;
      readonly instructions: string;
    };

/** `account.unlinked`: the identity the person linked, now removed. */
export interface AccountUnlinkedEvent {
  readonly kind: string;
  readonly externalId: string;
}

/** The agent is about to stop: it answered and called no more tools. */
export interface AgentEndEvent {
  readonly threadId: string;
  /** Every tool call the response made, in order. */
  readonly toolCalls: ReadonlyArray<{
    readonly tool: string;
    readonly isError: boolean;
  }>;
  /**
   * How many times plugins kept this response going in a row. dx stops
   * honouring `continue` after `MAX_AGENT_END_CONTINUATIONS`.
   */
  readonly continuations: number;
}

/**
 * What an `agent.end` handler may return: `continue` sends `message` to the
 * agent and the response keeps going.
 */
export type AgentEndResult =
  | {
      readonly action: "continue";
      readonly message: string;
    }
  | undefined;

/** The agent starts work on a delivered message. */
export interface AgentStartEvent {
  readonly threadId: string;
  /** The delivered message's text, when it has text. */
  readonly message: string;
  /**
   * Who sent it: a person, a plugin (this one's own posts included), another
   * Thread, or an automation.
   */
  readonly author?: ThreadMessageAuthor;
}

/**
 * What an `agent.start` handler may return: `context` reaches the model as a
 * note ahead of its first answer.
 */
export type AgentStartResult =
  | {
      readonly context: string;
    }
  | undefined;

/** `ask.answered`: a person answered one of this install's asks. */
export interface AskAnsweredEvent {
  readonly ask: string;
  readonly threadId: string;
  readonly userId: string;
  readonly choice: string;
  readonly channel: AskAnswerChannel;
  readonly at: string;
}

/** `ask.deadline`: the deadline the sender set passed with no answer. */
export interface AskDeadlineEvent {
  readonly ask: string;
  readonly threadId: string;
  readonly deadline: string;
}

/** `ask.expired`: the ask reached its maximum life with no answer. */
export interface AskExpiredEvent {
  readonly ask: string;
  readonly threadId: string;
  readonly expiresAt: string;
}

/**
 * The Changes pane asks for its main action's prompt: the project's Ship
 * Behavior (`action`) and its prompt. A rewritten prompt is shown to the
 * person, with the plugins that changed it, before they send it as their own
 * message. The handler's context has no model calls, UI, network, secrets, dx
 * tools, or Threads, and every plugin shares one 8-second deadline.
 */
export interface ChangesPromptEvent {
  readonly threadId: string;
  /** The project's Ship Behavior, such as "ship" or "push". */
  readonly action: string;
  /** The branch the work goes to, when dx knows it. */
  readonly baseBranch?: string;
  /** The prompt so far: dx's, or the previous plugin's. */
  readonly prompt: string;
}

/**
 * What a `changes.prompt` handler may return: `prompt` replaces the prompt (at
 * most 10,000 characters). Plugins run in order, each seeing the last one's
 * prompt; a plugin that fails or runs out of time is skipped.
 */
export type ChangesPromptResult =
  | {
      readonly prompt: string;
    }
  | undefined;

export interface ConversationPlace {
  readonly id: string;
  /** What Settings shows, such as `#infra`; cut at 80 characters. */
  readonly name: string;
  /** Only invited people see it, such as a private channel. */
  readonly private?: boolean;
}

export interface ConversationPlacesEvent {
  /** The kind whose places Settings lists. */
  readonly kind: string;
}

/**
 * The places the plugin knows for the kind, at most 500: those its service
 * lists, or those it has seen when the service cannot list them.
 */
export interface ConversationPlacesResult {
  readonly places: ReadonlyArray<ConversationPlace>;
}

/**
 * `conversation.reply`: a turn that a message from one of this install's
 * conversations woke or joined settled in its bound Thread (a turn woken only
 * in dx, by a schedule, or by another Thread sends nothing; a turn woken in dx
 * that a message from the conversation joined replies there: Arjun typed in dx
 * and Priya wrote in Slack before the turn ended; the one final answer is
 * posted to Slack), or a message from the conversation could not be delivered.
 * One post per turn, its final answer only: never a tool call, its output, a
 * file, reasoning, or text the agent wrote between tool calls. dx sends it at
 * least once, until the handler accepts it or 60 minutes passed.
 */
export interface ConversationReplyEvent {
  /** The kind the conversation came in on. */
  readonly kind: string;
  /** The outside conversation, as `conversations.receive` named it. */
  readonly conversation: string;
  readonly threadId: string;
  /**
   * Names this reply, starting with its Thread: `<threadId>:<message id>` for
   * the agent's reply message, `<threadId>:turn:<id>` for a turn that ended
   * with none, or `<threadId>:message:<key>` for a message dx could not
   * deliver. The same id again is the same reply: post it once. Messages that
   * joined a running turn share its reply.
   */
  readonly replyId: string;
  /**
   * `completed`: the agent answered. `failed`: the turn failed, or dx could
   * not deliver a message it accepted from the conversation. `aborted`:
   * someone stopped the turn.
   */
  readonly outcome: "completed" | "failed" | "aborted";
  /**
   * Why it failed, for `failed` only: `turn_failed`, the agent's turn failed;
   * `thread_not_opened`, the message would start a Thread that could not open;
   * `message_not_posted`, the Thread refused the message (its sender may not
   * write in it, or it is closed); `message_expired`, dx could not deliver the
   * message in time.
   */
  readonly reason?:
    | "turn_failed"
    | "thread_not_opened"
    | "message_not_posted"
    | "message_expired";
  /**
   * The agent's final answer as Markdown (the text after its last tool call,
   * nothing before it), at most 100,000 characters, or for `failed` a fixed
   * sentence for its `reason`.
   */
  readonly text: string;
  /**
   * The reply's short plain form, as dx's notifications show it: at most 280
   * characters.
   */
  readonly excerpt: string;
  /** The Thread in dx. */
  readonly link: string;
}

/**
 * Whether the plugin posted the reply. `accepted: false` asks dx to send it
 * again later.
 */
export interface ConversationReplyResult {
  readonly accepted: boolean;
}

/** `job.run`: one occurrence of a manifest schedule. */
export interface JobRunEvent {
  /** The schedule's `name` in the manifest. */
  readonly name: string;
  /** When this occurrence was due (ISO 8601); a late run keeps it. */
  readonly scheduledAt: string;
}

/** `listener.event`: one message a listener's URL sent. */
export interface ListenerEvent {
  /** The listener's `name` in the manifest. */
  readonly name: string;
  /**
   * A WebSocket text message or an event's `data`, parsed as JSON when it is
   * JSON.
   */
  readonly data: unknown;
}

/**
 * One notification for a channel the plugin provides. dx decided who gets it,
 * from their choices and the urgency, and hands over one address. The address
 * is personal data: never log it. Accept once the medium took it (a call was
 * placed), and report how it ended with `ctx.notifications.outcome({
 * deliveryId, outcome })`.
 */
export interface NotificationDeliverEvent {
  readonly deliveryId: string;
  /** The channel kind this plugin declared, such as `phone` or `slack`. */
  readonly kind: string;
  /**
   * The address: an E.164 number for `phone`, such as `+15550100`; for a kind
   * on `account`, the outside identity the person linked through this plugin.
   */
  readonly to: string;
  /**
   * Only urgent notifications reach `phone`. A kind on `account` carries every
   * topic the person turned on for it.
   */
  readonly urgent: boolean;
  /** A test the person asked for in Settings: no outcome to report. */
  readonly test?: true;
  /**
   * The notification carries an open ask: offer its choices in order, and
   * report the one the person picks with `ctx.notifications.respond`. A phone
   * call says "press 1 to acknowledge" for the first.
   */
  readonly ask?: {
    readonly choices: ReadonlyArray<AskChoice>;
  };
  readonly message: {
    /** "Database timeouts jumped". */
    readonly headline: string;
    /** The Thread's title. */
    readonly title: string;
    /** What happened, as plain text: what a call speaks. */
    readonly body: string;
  };
  /** Opens the Thread. */
  readonly link: string;
}

/**
 * Whether the medium took the delivery. `error` is a short code such as
 * `invalid_number`, letters, digits, and underscores.
 */
export type NotificationDeliverResult =
  | {
      readonly accepted: true;
    }
  | {
      readonly accepted: false;
      readonly error?: string;
    };

/** `notification.outcome`: how a delivery of one of its asks ended. */
export interface NotificationOutcomeEvent {
  readonly ask: string;
  readonly notificationId: string;
  readonly userId: string;
  /** `email`, `push`, or a declared kind such as `phone`. */
  readonly channel: string;
  readonly outcome: DeliveryOutcome;
  readonly at: string;
}

/**
 * `notification.withdraw`, for a channel: the delivery's ask was answered,
 * closed, or expired, so stop asking, such as hanging up a call still ringing.
 * Nothing to report back.
 */
export interface NotificationWithdrawEvent {
  readonly deliveryId: string;
  /** The channel kind the delivery went out on. */
  readonly kind: string;
  readonly reason: "answered" | "closed" | "expired";
}

/** Once per Thread, before the agent first starts work in it. */
export interface SessionStartEvent {
  readonly threadId: string;
}

/** The Thread that was archived or restored. */
export interface ThreadArchiveEvent {
  readonly threadId: string;
}

/** `timer.fired`: one of the install's own timers is due. */
export interface TimerFiredEvent {
  /** The timer's name, as `timers.set` gave it. */
  readonly timer: string;
  /** The `data` `timers.set` gave it. */
  readonly data: unknown;
  /** When it was due, in milliseconds since 1970. */
  readonly dueAt: number;
  /**
   * It runs more than 60 seconds after it was due: the install was off or
   * waiting, or earlier tries failed.
   */
  readonly late: boolean;
  /** This try's number, from 1. */
  readonly attempt: number;
}

/** A tool call the agent is about to make, before it runs. */
export interface ToolCallEvent {
  readonly threadId: string;
  /** The tool's name as the model sees it, such as `shell_command`. */
  readonly tool: string;
  readonly callId: string;
  readonly input: Readonly<Record<string, unknown>>;
  /**
   * The plugin whose code made the call with `ctx.$` or `ctx.exec`, when the
   * agent did not. Such a call is always `shell_command` and its `input` is `{
   * command, workdir }`, with `workdir` absolute as the agent's is.
   */
  readonly plugin?: string;
}

/**
 * What a `tool.call` handler may return. Nothing, or `allow`, lets the call
 * run. `reject-and-continue` skips it and tells the agent `message`. `modify`
 * runs it with a new input. `synthesize` skips it and returns `output` as its
 * result. The first handler that does not allow wins. A `tool.call` handler
 * that throws or times out rejects the call.
 */
export type ToolCallResult =
  | {
      readonly action: "allow";
    }
  | {
      readonly action: "reject-and-continue";
      readonly message: string;
    }
  | {
      readonly action: "modify";
      readonly input: Readonly<Record<string, unknown>>;
    }
  | {
      readonly action: "synthesize";
      readonly output: unknown;
    }
  | undefined;

/** A tool call finished. */
export interface ToolResultEvent {
  readonly threadId: string;
  readonly tool: string;
  readonly callId: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly status: "done" | "error";
  /** The result, when the call succeeded. */
  readonly output?: unknown;
  /** The failure message, when it failed. */
  readonly error?: string;
}

/** What a `tool.result` handler may return: `modify` replaces the result. */
export type ToolResultResult =
  | {
      readonly action: "modify";
      readonly output: unknown;
    }
  | undefined;

/**
 * A webhook delivery to a trigger someone created for this plugin (Settings →
 * Triggers). It runs before any Thread exists, as the trigger's owner: the
 * handler gets no `ctx.thread`, and starts Threads with `ctx.threads` when the
 * manifest grants `permissions.threads`. A handler that throws fails the
 * delivery.
 */
export interface TriggerReceivedEvent {
  readonly trigger: {
    readonly id: string;
  };
  /**
   * The delivery's `data`. Senders POST `{ "event": "trigger.received",
   * "data": … }` to the trigger's URL with `x-dx-timestamp`, `x-dx-event-id`,
   * and `x-dx-idempotency-key` headers.
   */
  readonly data: unknown;
  /** The sender's event ID, or one dx assigned. */
  readonly eventId: string;
  readonly deliveryId: string;
  readonly idempotencyKey: string;
  /** 1 for the first attempt. */
  readonly attempt: number;
}

/**
 * A request to one of the plugin's direct triggers (the manifest's
 * `triggers`), as the caller sent it. dx made the trigger with the install;
 * the code reads its URL with `ctx.triggers.url(name)`. No Thread exists: the
 * handler runs as the person who installed the plugin, within 25 seconds. The
 * first handler that returns a reply answers the caller; none is a 404. Bodies
 * are text.
 */
export interface TriggerRequestEvent {
  /** The trigger's ID and its name in the manifest. */
  readonly trigger: {
    readonly id: string;
    readonly name: string;
  };
  readonly method: "GET" | "POST";
  /**
   * The public URL the caller used, without the query string: what a sender's
   * signature usually covers. For a sender that signs the whole URL, rebuild
   * it as `${url}?${query}` when `query` is not empty.
   */
  readonly url: string;
  /** What follows the trigger's URL, such as `/answer/c_1`; `/` for none. */
  readonly path: string;
  /** The query string, without its `?`; empty when there is none. */
  readonly query: string;
  /**
   * `accept`, `content-type`, `user-agent`, and the headers the manifest lists
   * for this trigger, lowercase. Never `authorization` or cookies.
   */
  readonly headers: Readonly<Record<string, string>>;
  /** The body as text, at most 64 KiB; empty for a GET. */
  readonly body: string;
}

/**
 * The answer to a direct trigger's caller. dx keeps `allow`, `cache-control`,
 * `content-type`, and `retry-after` from `headers`, and adds its own sandbox,
 * `nosniff`, and `no-referrer` headers to every reply. One redirect is
 * allowed: `status` 302 or 303 with `location` exactly a `confirmUrl` from
 * `ctx.accounts.complete` (dx's own account-link confirm page), sent with
 * `cache-control: no-store`; any other `location`, or that one with another
 * status, makes the reply a bad one (a 502 to the caller, no redirect). A
 * `body` that is not a string is sent as JSON. `status` defaults to 200.
 */
export type TriggerRequestResult =
  | {
      readonly status?: number;
      readonly headers?: Readonly<Record<string, string>>;
      readonly body?: unknown;
    }
  | undefined;

// ─── Each operation's input and output ───

/** What `log` takes. */
export interface LogInput {
  readonly level: "info" | "warn" | "error";
  readonly message: string;
  readonly data: unknown;
}
/** What `log` returns. */
export type LogOutput = void;

/** What `storage.get` takes. */
export interface StorageGetInput {
  readonly key: string;
}
/** What `storage.get` returns. */
export type StorageGetOutput = unknown | undefined;

/** What `storage.set` takes. */
export interface StorageSetInput {
  /** 1 to 256 characters. */
  readonly key: string;
  /** Any JSON value. */
  readonly value: unknown;
}
/** What `storage.set` returns. */
export type StorageSetOutput = void;

/** What `storage.delete` takes. */
export interface StorageDeleteInput {
  readonly key: string;
}
/** What `storage.delete` returns. */
export type StorageDeleteOutput = void;

/** What `storage.list` takes. */
export interface StorageListInput {
  /** Every key when empty. */
  readonly prefix: string;
}
/** What `storage.list` returns. */
export type StorageListOutput = ReadonlyArray<string>;

/** What `files.put` takes. */
export interface FilesPutInput {
  /**
   * The file's key in the install's folder, compared as given: `Export` and
   * `export` are two keys. The same key with the same bytes again stores
   * nothing. At most 200 characters.
   */
  readonly key: string;
  /**
   * The file name a download gets, such as `incidents-2026-12-05.csv`; no
   * control characters, `/`, or `\`. At most 255 characters.
   */
  readonly name: string;
  /**
   * Its media type, `type/subtype` in lowercase with no parameters, such as
   * `text/csv`; dx refuses any other form. At most 127 characters.
   */
  readonly mediaType: string;
  /**
   * The bytes, as a `ReadableStream`, in function code; the SDK makes it from
   * what the plugin passes.
   */
  readonly content?: unknown;
  /** The bytes in base64, in a program or QuickJS. */
  readonly contentBase64?: string;
  /** The bytes' length, with `content`. */
  readonly bytes?: number;
  /** The SHA-256 of the bytes, in hex. */
  readonly sha256?: string;
  /**
   * Whose files: `install`, the default, every person the install runs for;
   * `person`, the area of the person who asked for this call themselves (their
   * own message to the agent, a button they pressed, or their upload), which
   * only they open, refused `wrong_context` in a call no person made or in an
   * install that does not run for them. `thread` comes later.
   */
  readonly scope?: "install" | "person" | "thread";
}
/** What `files.put` returns. */
export type FilesPutOutput = {
  readonly file: PluginFile;
  /** The key already held these bytes; nothing was stored. */
  readonly repeated: boolean;
};

/** What `files.get` takes. */
export interface FilesGetInput {
  /** dx's id for the file, `pf_…`. */
  readonly id?: string;
  /** The key it was stored under, compared as given. At most 200 characters. */
  readonly key?: string;
  /**
   * Whose files: `install`, the default, every person the install runs for;
   * `person`, the area of the person who asked for this call themselves (their
   * own message to the agent, a button they pressed, or their upload), which
   * only they open, refused `wrong_context` in a call no person made or in an
   * install that does not run for them. `thread` comes later.
   */
  readonly scope?: "install" | "person" | "thread";
}
/** What `files.get` returns. */
export type FilesGetOutput = {
  readonly file: PluginFile;
  /** The bytes, as a `ReadableStream`, in function code. */
  readonly content?: unknown;
  /** The bytes in base64, in a program or QuickJS. */
  readonly contentBase64?: string;
};

/** What `files.list` takes. */
export interface FilesListInput {
  /**
   * Only keys that start with this text, compared as given; `%` and `_` are
   * ordinary characters. At most 200 characters.
   */
  readonly prefix?: string;
  /** The `cursor` of the page before. */
  readonly cursor?: string;
  /** Files a page holds, 1 to 1,000; 100 when left out. */
  readonly limit?: number;
  /**
   * Whose files: `install`, the default, every person the install runs for;
   * `person`, the area of the person who asked for this call themselves (their
   * own message to the agent, a button they pressed, or their upload), which
   * only they open, refused `wrong_context` in a call no person made or in an
   * install that does not run for them. `thread` comes later.
   */
  readonly scope?: "install" | "person" | "thread";
}
/** What `files.list` returns. */
export type FilesListOutput = {
  readonly files: ReadonlyArray<PluginFile>;
  /** Present when more files follow. */
  readonly cursor?: string;
  readonly usage: {
    /** Bytes the folder holds. */
    readonly bytes: number;
    /** Files the folder holds. */
    readonly files: number;
  };
};

/** What `files.delete` takes. */
export interface FilesDeleteInput {
  /** dx's id for the file, `pf_…`. */
  readonly id?: string;
  /** The key it was stored under, compared as given. At most 200 characters. */
  readonly key?: string;
  /**
   * Whose files: `install`, the default, every person the install runs for;
   * `person`, the area of the person who asked for this call themselves (their
   * own message to the agent, a button they pressed, or their upload), which
   * only they open, refused `wrong_context` in a call no person made or in an
   * install that does not run for them. `thread` comes later.
   */
  readonly scope?: "install" | "person" | "thread";
}
/** What `files.delete` returns. */
export type FilesDeleteOutput = {
  readonly deleted: boolean;
};

/** What `files.putMany` takes. */
export interface FilesPutManyInput {
  readonly files: ReadonlyArray<{
    /**
     * The file's key in the install's folder, compared as given: `Export` and
     * `export` are two keys. The same key with the same bytes again stores
     * nothing. At most 200 characters.
     */
    readonly key: string;
    /**
     * The file name a download gets, such as `incidents-2026-12-05.csv`; no
     * control characters, `/`, or `\`. At most 255 characters.
     */
    readonly name: string;
    /**
     * Its media type, `type/subtype` in lowercase with no parameters, such as
     * `text/csv`; dx refuses any other form. At most 127 characters.
     */
    readonly mediaType: string;
    /**
     * The bytes, as a `ReadableStream`, in function code; the SDK makes it
     * from what the plugin passes.
     */
    readonly content?: unknown;
    /** The bytes in base64, in a program or QuickJS. */
    readonly contentBase64?: string;
    /** The bytes' length, with `content`. */
    readonly bytes?: number;
    /** The SHA-256 of the bytes, in hex. */
    readonly sha256?: string;
    /**
     * Whose files: `install`, the default, every person the install runs for;
     * `person`, the area of the person who asked for this call themselves
     * (their own message to the agent, a button they pressed, or their
     * upload), which only they open, refused `wrong_context` in a call no
     * person made or in an install that does not run for them. `thread` comes
     * later.
     */
    readonly scope?: "install" | "person" | "thread";
  }>;
}
/** What `files.putMany` returns. */
export type FilesPutManyOutput = {
  readonly results: ReadonlyArray<
    | {
        readonly key: string;
        readonly file: PluginFile;
        readonly repeated: boolean;
      }
    | {
        readonly key: string;
        readonly refused: {
          readonly code: string;
          readonly message: string;
        };
      }
  >;
};

/** What `files.deleteMany` takes. */
export interface FilesDeleteManyInput {
  readonly ids?: ReadonlyArray<string>;
  readonly keys?: ReadonlyArray<string>;
  /** At most 200 characters. */
  readonly prefix?: string;
  /** The `cursor` of the call before, with `prefix`. */
  readonly cursor?: string;
  /**
   * Whose files: `install`, the default, every person the install runs for;
   * `person`, the area of the person who asked for this call themselves (their
   * own message to the agent, a button they pressed, or their upload), which
   * only they open, refused `wrong_context` in a call no person made or in an
   * install that does not run for them. `thread` comes later.
   */
  readonly scope?: "install" | "person" | "thread";
}
/** What `files.deleteMany` returns. */
export type FilesDeleteManyOutput = {
  /** The keys deleted. */
  readonly deleted: ReadonlyArray<string>;
  /** Keys or ids with no file. */
  readonly missing: ReadonlyArray<string>;
  /** With `prefix`: more files match. */
  readonly cursor?: string;
};

/** What `files.upload` takes. */
export interface FilesUploadInput {
  /**
   * The file's key in the install's folder, compared as given: `Export` and
   * `export` are two keys. The same key with the same bytes again stores
   * nothing. At most 200 characters.
   */
  readonly key: string;
  /**
   * The file name a download gets, such as `incidents-2026-12-05.csv`; no
   * control characters, `/`, or `\`. At most 255 characters.
   */
  readonly name: string;
  /**
   * Its media type, `type/subtype` in lowercase with no parameters, such as
   * `text/csv`; dx refuses any other form. At most 127 characters.
   */
  readonly mediaType: string;
  /**
   * The bytes, as a `ReadableStream`, in function code; the SDK makes it from
   * what the plugin passes.
   */
  readonly content?: unknown;
  /** The bytes in base64, in a program or QuickJS. */
  readonly contentBase64?: string;
  /** The bytes' length, with `content`. */
  readonly bytes?: number;
  /** The SHA-256 of the bytes, in hex. */
  readonly sha256?: string;
  /**
   * Whose files: `install`, the default, every person the install runs for;
   * `person`, the area of the person who asked for this call themselves (their
   * own message to the agent, a button they pressed, or their upload), which
   * only they open, refused `wrong_context` in a call no person made or in an
   * install that does not run for them. `thread` comes later.
   */
  readonly scope?: "install" | "person" | "thread";
  /** The person uploading; the route sets it. */
  readonly uploadedBy: string;
}
/** What `files.upload` returns. */
export type FilesUploadOutput = {
  readonly file: PluginFile;
  /** The key already held these bytes; nothing was stored. */
  readonly repeated: boolean;
};

/** What `timers.set` takes. */
export interface TimersSetInput {
  /**
   * The timer's name, its key within the install, such as `escalate.inc_9`. At
   * most 64 characters.
   */
  readonly timer: string;
  /**
   * When it is due, in milliseconds since 1970 (`Date.now()` plus a delay). A
   * time already past fires at once.
   */
  readonly at: number;
  /** Handed back in `timer.fired`, as JSON; at most 4,096 bytes. */
  readonly data: unknown;
  /**
   * One of the install's objects, as the manifest names it, such as
   * `Incident`: the timer is that instance's, and fires its class's `onTimer`.
   * Left out, the timer is the install's own (`timer.fired`). Inside an
   * object, dx fills in the object and instance. At most 64 characters.
   */
  readonly object?: string;
  /**
   * The object's instance, such as `inc_9`; with `object` only. Its first
   * timer creates it. At most 128 characters.
   */
  readonly name?: string;
}
/** What `timers.set` returns. */
export type TimersSetOutput = {
  /** A timer of this name was pending and is replaced. */
  readonly replaced: boolean;
};

/** What `timers.cancel` takes. */
export interface TimersCancelInput {
  /** The timer's name. At most 64 characters. */
  readonly timer: string;
  /**
   * One of the install's objects, as the manifest names it, such as
   * `Incident`: the timer is that instance's, and fires its class's `onTimer`.
   * Left out, the timer is the install's own (`timer.fired`). Inside an
   * object, dx fills in the object and instance. At most 64 characters.
   */
  readonly object?: string;
  /**
   * The object's instance, such as `inc_9`; with `object` only. Its first
   * timer creates it. At most 128 characters.
   */
  readonly name?: string;
}
/** What `timers.cancel` returns. */
export type TimersCancelOutput = {
  /** A timer of this name existed and is gone. */
  readonly cancelled: boolean;
};

/** What `timers.list` takes. */
export interface TimersListInput {
  /** Only timers in this state; both when left out. */
  readonly state?: "pending" | "failed";
  /**
   * One of the install's objects, as the manifest names it, such as
   * `Incident`: the timer is that instance's, and fires its class's `onTimer`.
   * Left out, the timer is the install's own (`timer.fired`). Inside an
   * object, dx fills in the object and instance. At most 64 characters.
   */
  readonly object?: string;
  /**
   * The object's instance, such as `inc_9`; with `object` only. Its first
   * timer creates it. At most 128 characters.
   */
  readonly name?: string;
}
/** What `timers.list` returns. */
export type TimersListOutput = {
  /** Earliest due first; at most 512. */
  readonly timers: ReadonlyArray<PluginTimer>;
  /** How many timers match, though only the first are listed. */
  readonly total: number;
};

/** What `objects.call` takes. */
export interface ObjectsCallInput {
  /**
   * The object class, as the manifest names it, such as `Room`. At most 64
   * characters.
   */
  readonly object: string;
  /**
   * The instance, such as a Thread id; its first call creates it. At most 128
   * characters.
   */
  readonly name: string;
  /** A method the object lists in the manifest. At most 64 characters. */
  readonly method: string;
  /** The method's arguments, as JSON; at most 65,536 bytes. */
  readonly args: unknown;
}
/** What `objects.call` returns. */
export type ObjectsCallOutput = unknown;

/** What `objects.list` takes. */
export interface ObjectsListInput {
  /** The object class. At most 64 characters. */
  readonly object: string;
  /** Only instances whose name starts with this. */
  readonly prefix?: string;
  /** From the previous page's `cursor`. */
  readonly cursor?: string;
}
/** What `objects.list` returns. */
export type ObjectsListOutput = {
  /** By name; at most 100 a page. */
  readonly instances: ReadonlyArray<{
    readonly name: string;
    readonly createdAt: string;
  }>;
  /** Present when there are more. */
  readonly cursor?: string;
};

/** What `objects.delete` takes. */
export interface ObjectsDeleteInput {
  /** The object class. At most 64 characters. */
  readonly object: string;
  /** The instance. At most 128 characters. */
  readonly name: string;
}
/** What `objects.delete` returns. */
export type ObjectsDeleteOutput = {
  /** The instance existed and is gone. */
  readonly deleted: boolean;
};

/** What `settings.get` takes. */
export type SettingsGetInput = Record<string, never>;
/** What `settings.get` returns. */
export type SettingsGetOutput = Readonly<Record<string, PluginSettingValue>>;

/** What `fetch` takes. */
export interface FetchInput {
  /** An absolute https:// URL on port 443. */
  readonly url: string;
  readonly init: {
    readonly method?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: string;
  };
}
/** What `fetch` returns. */
export type FetchOutput = {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
};

/** What `secrets.get` takes. */
export interface SecretsGetInput {
  readonly name: string;
}
/** What `secrets.get` returns. */
export type SecretsGetOutput = string | undefined;

/** What `secrets.set` takes. */
export interface SecretsSetInput {
  readonly name: string;
  /** At most 8,192 characters. */
  readonly value: string;
}
/** What `secrets.set` returns. */
export type SecretsSetOutput = void;

/** What `secrets.delete` takes. */
export interface SecretsDeleteInput {
  readonly name: string;
}
/** What `secrets.delete` returns. */
export type SecretsDeleteOutput = void;

/** What `tools.call` takes. */
export interface ToolsCallInput {
  readonly name: string;
  readonly input: Readonly<Record<string, unknown>>;
}
/** What `tools.call` returns. */
export type ToolsCallOutput = unknown;

/** What `ai.generate` takes. */
export type AiGenerateInput = PluginAiGenerateOptions;
/** What `ai.generate` returns. */
export type AiGenerateOutput = string;

/** What `views.set` takes. */
export interface ViewsSetInput {
  readonly viewId: string;
  /**
   * Dot keys and list indexes, such as `rows.0.status`; `""` is the whole
   * state.
   */
  readonly path: string;
  readonly value: unknown;
}
/** What `views.set` returns. */
export type ViewsSetOutput = number;

/** What `views.get` takes. */
export interface ViewsGetInput {
  readonly viewId: string;
  readonly path: string;
}
/** What `views.get` returns. */
export type ViewsGetOutput = unknown;

/** What `exports.call` takes. */
export interface ExportsCallInput {
  /** The export's name, as the manifest's `exports` lists it. */
  readonly fn: string;
  readonly args?: unknown;
}
/** What `exports.call` returns. */
export type ExportsCallOutput = unknown;

/** What `threads.create` takes. */
export interface ThreadsCreateInput {
  /** At most 32,000 characters. */
  readonly prompt: string;
  /** A dx Project ID. */
  readonly projectId?: string;
  /** At most 200 characters. */
  readonly title?: string;
  /**
   * The id of one of this plugin's views whose `show` includes `app`: it draws
   * the new Thread's main area. Set only at creation.
   */
  readonly type?: string;
}
/** What `threads.create` returns. */
export type ThreadsCreateOutput = {
  readonly threadId: string;
};

/** What `threads.open` takes. */
export interface ThreadsOpenInput {
  /** At most 32,000 characters. */
  readonly prompt: string;
  /** Not empty. At most 200 characters. */
  readonly key?: string;
  /** At most 200 characters. */
  readonly title?: string;
  readonly projectId?: string;
}
/** What `threads.open` returns. */
export type ThreadsOpenOutput = {
  readonly threadId: string;
  readonly url: string;
  readonly created: boolean;
};

/** What `threads.post` takes. */
export interface ThreadsPostInput {
  readonly threadId: string;
  /** At most 30,000 characters. */
  readonly text: string;
  /** Starts the agent; needs the `post` grant. */
  readonly wake?: boolean;
}
/** What `threads.post` returns. */
export type ThreadsPostOutput = void;

/** What `threads.info` takes. */
export interface ThreadsInfoInput {
  /** The Thread, by id; absent for the Thread the call runs in. */
  readonly threadId?: string;
}
/** What `threads.info` returns. */
export type ThreadsInfoOutput = ThreadInfo;

/** What `threads.messages` takes. */
export interface ThreadsMessagesInput {
  /** The Thread, by id; absent for the Thread the call runs in. */
  readonly threadId?: string;
  readonly options: ThreadMessagesOptions;
}
/** What `threads.messages` returns. */
export type ThreadsMessagesOutput = ReadonlyArray<ThreadMessage>;

/** What `threads.append` takes. */
export interface ThreadsAppendInput {
  /** The Thread, by id; absent for the Thread the call runs in. */
  readonly threadId?: string;
  readonly text: string;
  /** A note, with no model call. */
  readonly note: boolean;
}
/** What `threads.append` returns. */
export type ThreadsAppendOutput = void;

/** What `thread.createQuickAction` takes. */
export interface ThreadCreateQuickActionInput {
  readonly action: PluginQuickActionSpec;
}
/** What `thread.createQuickAction` returns. */
export type ThreadCreateQuickActionOutput = string;

/** What `thread.removeQuickAction` takes. */
export interface ThreadRemoveQuickActionInput {
  readonly id: string;
}
/** What `thread.removeQuickAction` returns. */
export type ThreadRemoveQuickActionOutput = boolean;

/** What `ui.prompt` takes. */
export interface UiPromptInput {
  readonly kind: "confirm" | "input" | "select";
  readonly options:
    | PluginConfirmOptions
    | PluginConfirmWithFieldsOptions
    | PluginInputOptions
    | PluginSelectOptions;
}
/** What `ui.prompt` returns. */
export type UiPromptOutput =
  | boolean
  | string
  | Readonly<Record<string, string>>
  | null;

/** What `ui.notify` takes. */
export interface UiNotifyInput {
  readonly message: string;
  readonly level: PluginNoticeLevel;
}
/** What `ui.notify` returns. */
export type UiNotifyOutput = void;

/** What `exec` takes. */
export interface ExecInput {
  readonly command: string;
  /**
   * A folder in the Thread's checkout, relative to it; the checkout by
   * default. At most 512 characters.
   */
  readonly cwd?: string;
  /** 1,000 to `SHELL_MAX_TIMEOUT_MS`; `SHELL_DEFAULT_TIMEOUT_MS` by default. */
  readonly timeoutMs?: number;
}
/** What `exec` returns. */
export type ExecOutput = ShellResult;

/** What `host.call` takes. */
export interface HostCallInput {
  readonly kind: string;
  /**
   * The name of a function the host exposes: a JavaScript identifier of at
   * most 64 characters.
   */
  readonly fn: string;
  readonly args: unknown;
}
/** What `host.call` returns. */
export type HostCallOutput = unknown;

/** What `plugins.call` takes. */
export interface PluginsCallInput {
  readonly plugin: string;
  readonly fn: string;
  readonly args: unknown;
  readonly budgetMs?: number;
}
/** What `plugins.call` returns. */
export type PluginsCallOutput = unknown;

/** What `events.emit` takes. */
export interface EventsEmitInput {
  /**
   * An event the manifest declares under `events`, such as `alert.raised`. At
   * most 64 characters.
   */
  readonly name: string;
  /**
   * What happened, as JSON that fits the event's declared `schema`; at most
   * 16,384 bytes.
   */
  readonly data: unknown;
  /**
   * Names this occurrence, unique for the event's name, such as
   * `raised.<issue>`: a retry with the same key sends nothing new. At most 200
   * characters.
   */
  readonly key: string;
}
/** What `events.emit` returns. */
export type EventsEmitOutput = {
  /** The event's id, which each subscriber receives as `event.id`. */
  readonly eventId: string;
  /**
   * An event of this name with this key was emitted before; nothing new was
   * sent.
   */
  readonly repeated: boolean;
  /**
   * How many installs of this workspace or person subscribe and will hear it;
   * 0 for a repeat.
   */
  readonly subscribers: number;
};

/** What `agents.run` takes. */
export interface AgentsRunInput {
  readonly definition: unknown;
  readonly message: string;
  readonly options: PluginAgentRunOptions;
}
/** What `agents.run` returns. */
export type AgentsRunOutput = PluginAgentRunResult;

/** What `triggers.url` takes. */
export interface TriggersUrlInput {
  readonly name: string;
}
/** What `triggers.url` returns. */
export type TriggersUrlOutput = string;

/** What `notifications.send` takes. */
export interface NotificationsSendInput {
  /** At most 128 characters. */
  readonly threadId: string;
  /** User ids or `@handles`, at most 20; a personal install may leave it out. */
  readonly to?: ReadonlyArray<string>;
  /** At most 100 characters. */
  readonly subject: string;
  /** At most 300 characters. */
  readonly message: string;
  readonly urgent?: boolean;
  readonly key?: string;
  /**
   * Asks the people to acknowledge, on every channel: the first answer wins
   * and stops the rest. Every page of one incident passes the same `id`; each
   * adds its people. `deadline` (ISO 8601) fires `ask.deadline` once if nobody
   * answered by then.
   */
  readonly ask?: {
    /** At most 128 characters. */
    readonly id: string;
    readonly deadline?: string;
  };
}
/** What `notifications.send` returns. */
export type NotificationsSendOutput = {
  readonly recipients: ReadonlyArray<NotificationReach>;
  /** Whom it could not notify at all: not a member, cannot open it. */
  readonly refused: ReadonlyArray<{
    readonly to: string;
    readonly reason: string;
  }>;
  /** The ask, when `ask` was passed. */
  readonly ask?: {
    readonly id: string;
    readonly state: AskState;
  };
};

/** What `notifications.outcome` takes. */
export interface NotificationsOutcomeInput {
  readonly deliveryId: string;
  /** `answered`, the name before asks, still means `picked_up`. */
  readonly outcome: DeliveryOutcome | "answered";
}
/** What `notifications.outcome` returns. */
export type NotificationsOutcomeOutput = {
  readonly recorded: boolean;
};

/** What `notifications.respond` takes. */
export interface NotificationsRespondInput {
  readonly deliveryId: string;
  /**
   * A choice id from the delivery's `ask.choices`: at most 32 lowercase
   * letters, digits, and underscores.
   */
  readonly choice: string;
}
/** What `notifications.respond` returns. */
export type NotificationsRespondOutput = {
  readonly answered: boolean;
  readonly state: AskState | null;
};

/** What `asks.get` takes. */
export interface AsksGetInput {
  /** At most 128 characters. */
  readonly id: string;
}
/** What `asks.get` returns. */
export type AsksGetOutput = AskInfo | null;

/** What `asks.update` takes. */
export interface AsksUpdateInput {
  /** At most 128 characters. */
  readonly id: string;
  readonly deadline: string | null;
}
/** What `asks.update` returns. */
export type AsksUpdateOutput = AskInfo | null;

/** What `asks.answer` takes. */
export interface AsksAnswerInput {
  /** At most 128 characters. */
  readonly id: string;
  readonly choice?: string;
  readonly userId?: string;
}
/** What `asks.answer` returns. */
export type AsksAnswerOutput = {
  readonly answered: boolean;
  readonly ask: AskInfo | null;
};

/** What `asks.close` takes. */
export interface AsksCloseInput {
  /** At most 128 characters. */
  readonly id: string;
}
/** What `asks.close` returns. */
export type AsksCloseOutput = AskInfo | null;

/** What `accounts.complete` takes. */
export interface AccountsCompleteInput {
  /** From `account.link`, as dx gave it. */
  readonly linkId: string;
  /** 1 to 256 characters. */
  readonly externalId: string;
  /**
   * What Settings and the confirm screen show for the account, up to 128
   * characters: `@arjun in Acme`.
   */
  readonly label?: string;
}
/** What `accounts.complete` returns. */
export type AccountsCompleteOutput =
  | {
      readonly linked: true;
      readonly kind: string;
    }
  | {
      readonly linked: false;
      /**
       * After a sign-in page: the dx page to send the browser to, where the person
       * confirms. Shown once; called again with the same identity before it is
       * shown, a new URL replaces it.
       */
      readonly confirmUrl: string;
    }
  | {
      readonly linked: false;
      /**
       * `link_not_found`: no open link by that id for this install, or its confirm
       * page was already shown. `link_expired`: the person took longer than 15
       * minutes; they press Connect again. `account_taken`: another person already
       * linked that identity for the kind. `code_not_allowed`: the link was made
       * by a code for a kind this install receives messages on (`receive: true`);
       * dx takes a code only for a kind that only sends, because the bot can name
       * the dx account only by a display name its owner edits.
       */
      readonly refused:
        | "link_not_found"
        | "link_expired"
        | "account_taken"
        | "code_not_allowed";
    };

/** What `conversations.receive` takes. */
export interface ConversationsReceiveInput {
  /** A kind this install declares with `receive: true`, such as `slack`. */
  readonly kind: string;
  /**
   * The outside conversation, such as `T1:C9:1733130000.000100` (team,
   * channel, thread). At most 256 characters.
   */
  readonly conversation: string;
  /**
   * The sender's outside identity, formed exactly as when they linked it:
   * `T1:U42`. At most 256 characters.
   */
  readonly from: string;
  /** Markdown. At most 30,000 characters. */
  readonly text: string;
  /**
   * Names this outside message, not the event that carried it, and is unique
   * across everything this install receives, not only within one conversation:
   * include the team and channel, such as `T1:C9:1733130000.000200`. dx keeps
   * a key for 7 days after it received the message; the same key again within
   * them is `repeated`, and after them it is a new message. At most 200
   * characters.
   */
  readonly key: string;
  /**
   * The message asks for dx, such as an @dx mention. Only a message with
   * `start` opens a Thread.
   */
  readonly start?: boolean;
  /**
   * Where the conversation is: `direct`, a message to the plugin's bot, whose
   * Thread opens shared with no one; `channel`, a conversation several people
   * see, whose Thread a workspace install shares with its workspace for
   * Contribute. Either way, whoever holds Contribute on the Thread, as its
   * owner may share it in dx, writes into it as themselves.
   */
  readonly place: "direct" | "channel";
  /** At most 128 characters. */
  readonly projectId?: string;
  /** At most 64 characters. */
  readonly projectName?: string;
}
/** What `conversations.receive` returns. */
export type ConversationsReceiveOutput =
  | {
      readonly threadId: string;
      readonly url: string;
      /** This message opened the Thread. */
      readonly created: boolean;
      /** dx accepted a message with this key before; nothing new was posted. */
      readonly repeated: boolean;
    }
  | {
      /**
       * dx kept the message for the conversation's Thread, which is still opening
       * and shared with no one yet, so it does not name the Thread. When the
       * Thread opens, the message is posted if its sender may post there
       * (Contribute), and dropped if not: the plugin hears that only once dx
       * reports outcomes of messages.
       */
      readonly accepted: "pending";
      /** dx kept a message with this key before; nothing new was kept. */
      readonly repeated: boolean;
    }
  | {
      /**
       * No `start` and no Thread bound to the conversation. The key is not
       * recorded, so the same message with `start` still opens one.
       */
      readonly ignored: "not_bound";
    }
  | {
      readonly declined: "sender_not_linked";
      /**
       * Where the sender links their account in dx (Settings → Integrations &
       * MCP); the same for everyone, since dx does not know who they are.
       */
      readonly linkUrl: string;
    }
  | {
      /**
       * The bound Thread is archived or deleted, or the install no longer runs for
       * its owner.
       */
      readonly declined: "thread_closed";
      readonly url: string;
    }
  | {
      /** The sender may not post into the bound Thread. */
      readonly declined: "sender_not_allowed";
    }
  | {
      /**
       * `projectId` is not a Project of the install's workspace (a workspace
       * install) or the sender's own personal Project (a personal install).
       * Nothing was opened.
       */
      readonly declined: "project_not_reachable";
    }
  | {
      /**
       * No Project the install reaches and the sender may open a Thread in is
       * named `projectName`, or has a name containing it. Nothing was opened.
       */
      readonly declined: "project_not_found";
      /** Always empty. */
      readonly matches: ReadonlyArray<string>;
    }
  | {
      /**
       * No Project is named `projectName` exactly, and several have a name
       * containing it. Nothing was opened; the sender names one of `matches`.
       */
      readonly declined: "project_ambiguous";
      /** The names that contain `projectName`, in order, at most 10 of them. */
      readonly matches: ReadonlyArray<string>;
    };

/** What `identity.token` takes. */
export interface IdentityTokenInput {
  readonly audience: string;
  /** 60 to 3600; 600 by default. */
  readonly ttlSeconds?: number;
}
/** What `identity.token` returns. */
export type IdentityTokenOutput = {
  readonly token: string;
  /** Epoch seconds, as dx's other identity tokens say it. */
  readonly expiresAt: number;
};

/** What `mcp.servers` takes. */
export type McpServersInput = Record<string, never>;
/** What `mcp.servers` returns. */
export type McpServersOutput = {
  readonly servers: ReadonlyArray<unknown>;
};

/**
 * Why dx refused an operation. A refused call rejects with an `Error`
 * whose `name` is `PluginRefused` and whose `code` is one of these;
 * each operation lists the ones it may answer with. A program gets the same
 * code in `{ error: { code, message } }`.
 */
export type PluginRefusal =
  /** The manifest does not grant the permission, or does not list this host, secret, tool, model, plugin, or wake. */
  | "not_granted"
  /** The permission is granted, but not where this call runs: a repository's or a draft's plugin, the Orb host, another plugin's call, a turn a plugin started. */
  | "wrong_context"
  /** The operation needs a Thread, and this call runs in none. */
  | "no_thread"
  /** The input is missing, malformed, or out of range. */
  | "bad_input"
  /** A value, prompt, post, command, or answer is over its size limit. */
  | "too_large"
  /** A count is full: keys, quick actions, waiting questions, Threads, commands, or posts in one call. */
  | "limit_reached"
  /** Too many in a window of time; try again later. */
  | "rate_limited"
  /** Something else holds it for a moment; try again soon. */
  | "busy"
  /** The named view, trigger, tool, host entry, plugin, export, or list does not exist. */
  | "not_found"
  /** The Thread does not exist or is out of this plugin's reach; dx does not say which. */
  | "thread_not_found"
  /** The Thread is shared for viewing only. */
  | "read_only"
  /** The Thread is archived. */
  | "thread_archived"
  /** An id or key already belongs to something else. */
  | "conflict"
  /** A rule outside the manifest refused it: a workspace policy, another plugin's tool.call handler, an attestation the audience needs. */
  | "denied"
  /** The call would nest too far: a plugin already in the chain, or an agent's Thread starting another. */
  | "too_deep"
  /** A deadline passed. */
  | "timed_out"
  /** This deployment lacks it, or something it needs cannot be reached now. */
  | "unavailable"
  /** A step dx took for it failed; the message says what dx was told. */
  | "failed"
  /** Code dx ran for it threw: another plugin's export, a function in another host, a dx tool. The message carries its error. */
  | "call_failed"
  /** The plugin's call already returned, so dx no longer serves it. */
  | "call_ended";

/** Every operation, by its name: what it takes, returns, and may refuse. */
export interface PluginOperationTypes {
  readonly log: {
    readonly input: LogInput;
    readonly output: LogOutput;
    readonly refusals: "call_ended" | "not_found";
  };
  readonly "storage.get": {
    readonly input: StorageGetInput;
    readonly output: StorageGetOutput;
    readonly refusals:
      | "bad_input"
      | "wrong_context"
      | "call_ended"
      | "not_found";
  };
  readonly "storage.set": {
    readonly input: StorageSetInput;
    readonly output: StorageSetOutput;
    readonly refusals:
      | "wrong_context"
      | "bad_input"
      | "too_large"
      | "limit_reached"
      | "call_ended"
      | "not_found";
  };
  readonly "storage.delete": {
    readonly input: StorageDeleteInput;
    readonly output: StorageDeleteOutput;
    readonly refusals:
      | "bad_input"
      | "wrong_context"
      | "call_ended"
      | "not_found";
  };
  readonly "storage.list": {
    readonly input: StorageListInput;
    readonly output: StorageListOutput;
    readonly refusals:
      | "bad_input"
      | "wrong_context"
      | "call_ended"
      | "not_found";
  };
  readonly "files.put": {
    readonly input: FilesPutInput;
    readonly output: FilesPutOutput;
    readonly refusals:
      | "not_granted"
      | "wrong_context"
      | "bad_input"
      | "too_large"
      | "limit_reached"
      | "conflict"
      | "busy"
      | "rate_limited"
      | "unavailable"
      | "call_ended"
      | "not_found";
  };
  readonly "files.get": {
    readonly input: FilesGetInput;
    readonly output: FilesGetOutput;
    readonly refusals:
      | "not_granted"
      | "wrong_context"
      | "bad_input"
      | "not_found"
      | "too_large"
      | "unavailable"
      | "call_ended";
  };
  readonly "files.list": {
    readonly input: FilesListInput;
    readonly output: FilesListOutput;
    readonly refusals:
      | "not_granted"
      | "wrong_context"
      | "bad_input"
      | "call_ended"
      | "not_found";
  };
  readonly "files.delete": {
    readonly input: FilesDeleteInput;
    readonly output: FilesDeleteOutput;
    readonly refusals:
      | "not_granted"
      | "wrong_context"
      | "bad_input"
      | "unavailable"
      | "call_ended"
      | "not_found";
  };
  readonly "files.putMany": {
    readonly input: FilesPutManyInput;
    readonly output: FilesPutManyOutput;
    readonly refusals:
      | "not_granted"
      | "wrong_context"
      | "bad_input"
      | "too_large"
      | "rate_limited"
      | "unavailable"
      | "call_ended"
      | "not_found";
  };
  readonly "files.deleteMany": {
    readonly input: FilesDeleteManyInput;
    readonly output: FilesDeleteManyOutput;
    readonly refusals:
      | "not_granted"
      | "wrong_context"
      | "bad_input"
      | "unavailable"
      | "call_ended"
      | "not_found";
  };
  readonly "files.upload": {
    readonly input: FilesUploadInput;
    readonly output: FilesUploadOutput;
    readonly refusals:
      | "not_granted"
      | "wrong_context"
      | "bad_input"
      | "too_large"
      | "limit_reached"
      | "conflict"
      | "busy"
      | "rate_limited"
      | "unavailable"
      | "call_ended"
      | "not_found";
  };
  readonly "timers.set": {
    readonly input: TimersSetInput;
    readonly output: TimersSetOutput;
    readonly refusals:
      | "not_granted"
      | "wrong_context"
      | "bad_input"
      | "too_large"
      | "limit_reached"
      | "not_found"
      | "rate_limited"
      | "unavailable"
      | "call_ended";
  };
  readonly "timers.cancel": {
    readonly input: TimersCancelInput;
    readonly output: TimersCancelOutput;
    readonly refusals:
      | "not_granted"
      | "wrong_context"
      | "bad_input"
      | "not_found"
      | "unavailable"
      | "call_ended";
  };
  readonly "timers.list": {
    readonly input: TimersListInput;
    readonly output: TimersListOutput;
    readonly refusals:
      | "not_granted"
      | "wrong_context"
      | "bad_input"
      | "not_found"
      | "unavailable"
      | "call_ended";
  };
  readonly "objects.call": {
    readonly input: ObjectsCallInput;
    readonly output: ObjectsCallOutput;
    readonly refusals:
      | "not_granted"
      | "wrong_context"
      | "bad_input"
      | "too_large"
      | "limit_reached"
      | "not_found"
      | "thread_not_found"
      | "read_only"
      | "busy"
      | "rate_limited"
      | "call_failed"
      | "timed_out"
      | "unavailable"
      | "call_ended";
  };
  readonly "objects.list": {
    readonly input: ObjectsListInput;
    readonly output: ObjectsListOutput;
    readonly refusals:
      | "not_granted"
      | "wrong_context"
      | "bad_input"
      | "not_found"
      | "unavailable"
      | "call_ended";
  };
  readonly "objects.delete": {
    readonly input: ObjectsDeleteInput;
    readonly output: ObjectsDeleteOutput;
    readonly refusals:
      | "not_granted"
      | "wrong_context"
      | "bad_input"
      | "not_found"
      | "unavailable"
      | "call_ended";
  };
  readonly "settings.get": {
    readonly input: SettingsGetInput;
    readonly output: SettingsGetOutput;
    readonly refusals: "bad_input" | "call_ended" | "not_found";
  };
  readonly fetch: {
    readonly input: FetchInput;
    readonly output: FetchOutput;
    readonly refusals:
      | "wrong_context"
      | "not_granted"
      | "bad_input"
      | "too_large"
      | "timed_out"
      | "denied"
      | "unavailable"
      | "failed"
      | "call_ended"
      | "not_found";
  };
  readonly "secrets.get": {
    readonly input: SecretsGetInput;
    readonly output: SecretsGetOutput;
    readonly refusals:
      | "not_granted"
      | "wrong_context"
      | "denied"
      | "call_ended"
      | "not_found";
  };
  readonly "secrets.set": {
    readonly input: SecretsSetInput;
    readonly output: SecretsSetOutput;
    readonly refusals:
      | "not_granted"
      | "wrong_context"
      | "denied"
      | "bad_input"
      | "too_large"
      | "call_ended"
      | "not_found";
  };
  readonly "secrets.delete": {
    readonly input: SecretsDeleteInput;
    readonly output: SecretsDeleteOutput;
    readonly refusals:
      | "not_granted"
      | "wrong_context"
      | "denied"
      | "call_ended"
      | "not_found";
  };
  readonly "tools.call": {
    readonly input: ToolsCallInput;
    readonly output: ToolsCallOutput;
    readonly refusals:
      | "not_granted"
      | "wrong_context"
      | "not_found"
      | "limit_reached"
      | "call_failed"
      | "call_ended";
  };
  readonly "ai.generate": {
    readonly input: AiGenerateInput;
    readonly output: AiGenerateOutput;
    readonly refusals:
      | "not_granted"
      | "wrong_context"
      | "no_thread"
      | "bad_input"
      | "thread_not_found"
      | "timed_out"
      | "busy"
      | "unavailable"
      | "failed"
      | "call_ended"
      | "not_found";
  };
  readonly "views.set": {
    readonly input: ViewsSetInput;
    readonly output: ViewsSetOutput;
    readonly refusals:
      | "not_granted"
      | "wrong_context"
      | "not_found"
      | "bad_input"
      | "too_large"
      | "busy"
      | "unavailable"
      | "call_ended";
  };
  readonly "views.get": {
    readonly input: ViewsGetInput;
    readonly output: ViewsGetOutput;
    readonly refusals:
      | "wrong_context"
      | "not_granted"
      | "not_found"
      | "call_ended"
      | "bad_input"
      | "too_large";
  };
  readonly "exports.call": {
    readonly input: ExportsCallInput;
    readonly output: ExportsCallOutput;
    readonly refusals:
      | "not_granted"
      | "wrong_context"
      | "bad_input"
      | "too_large"
      | "not_found"
      | "rate_limited"
      | "call_failed"
      | "call_ended";
  };
  readonly "threads.create": {
    readonly input: ThreadsCreateInput;
    readonly output: ThreadsCreateOutput;
    readonly refusals:
      | "not_granted"
      | "wrong_context"
      | "not_found"
      | "bad_input"
      | "too_large"
      | "limit_reached"
      | "conflict"
      | "rate_limited"
      | "denied"
      | "unavailable"
      | "failed"
      | "call_ended";
  };
  readonly "threads.open": {
    readonly input: ThreadsOpenInput;
    readonly output: ThreadsOpenOutput;
    readonly refusals:
      | "not_granted"
      | "wrong_context"
      | "bad_input"
      | "too_large"
      | "rate_limited"
      | "conflict"
      | "unavailable"
      | "failed"
      | "call_ended"
      | "not_found";
  };
  readonly "threads.post": {
    readonly input: ThreadsPostInput;
    readonly output: ThreadsPostOutput;
    readonly refusals:
      | "wrong_context"
      | "not_granted"
      | "bad_input"
      | "too_large"
      | "thread_not_found"
      | "read_only"
      | "thread_archived"
      | "unavailable"
      | "failed"
      | "call_ended"
      | "not_found";
  };
  readonly "threads.info": {
    readonly input: ThreadsInfoInput;
    readonly output: ThreadsInfoOutput;
    readonly refusals:
      | "wrong_context"
      | "not_granted"
      | "no_thread"
      | "bad_input"
      | "thread_not_found"
      | "call_ended"
      | "not_found";
  };
  readonly "threads.messages": {
    readonly input: ThreadsMessagesInput;
    readonly output: ThreadsMessagesOutput;
    readonly refusals:
      | "wrong_context"
      | "not_granted"
      | "no_thread"
      | "bad_input"
      | "thread_not_found"
      | "busy"
      | "unavailable"
      | "call_ended"
      | "not_found";
  };
  readonly "threads.append": {
    readonly input: ThreadsAppendInput;
    readonly output: ThreadsAppendOutput;
    readonly refusals:
      | "not_granted"
      | "wrong_context"
      | "no_thread"
      | "bad_input"
      | "too_large"
      | "limit_reached"
      | "thread_not_found"
      | "read_only"
      | "thread_archived"
      | "rate_limited"
      | "failed"
      | "call_ended"
      | "unavailable"
      | "not_found";
  };
  readonly "thread.createQuickAction": {
    readonly input: ThreadCreateQuickActionInput;
    readonly output: ThreadCreateQuickActionOutput;
    readonly refusals:
      | "wrong_context"
      | "not_granted"
      | "no_thread"
      | "bad_input"
      | "limit_reached"
      | "call_ended"
      | "not_found";
  };
  readonly "thread.removeQuickAction": {
    readonly input: ThreadRemoveQuickActionInput;
    readonly output: ThreadRemoveQuickActionOutput;
    readonly refusals:
      | "wrong_context"
      | "not_granted"
      | "no_thread"
      | "call_ended"
      | "not_found";
  };
  readonly "ui.prompt": {
    readonly input: UiPromptInput;
    readonly output: UiPromptOutput;
    readonly refusals:
      | "not_granted"
      | "wrong_context"
      | "no_thread"
      | "thread_archived"
      | "bad_input"
      | "busy"
      | "limit_reached"
      | "call_ended"
      | "not_found";
  };
  readonly "ui.notify": {
    readonly input: UiNotifyInput;
    readonly output: UiNotifyOutput;
    readonly refusals:
      | "wrong_context"
      | "not_granted"
      | "no_thread"
      | "bad_input"
      | "rate_limited"
      | "call_ended"
      | "not_found";
  };
  readonly exec: {
    readonly input: ExecInput;
    readonly output: ExecOutput;
    readonly refusals:
      | "not_granted"
      | "wrong_context"
      | "no_thread"
      | "thread_archived"
      | "bad_input"
      | "too_large"
      | "limit_reached"
      | "denied"
      | "unavailable"
      | "failed"
      | "call_ended"
      | "not_found";
  };
  readonly "host.call": {
    readonly input: HostCallInput;
    readonly output: HostCallOutput;
    readonly refusals:
      | "not_granted"
      | "wrong_context"
      | "no_thread"
      | "bad_input"
      | "not_found"
      | "busy"
      | "unavailable"
      | "call_failed"
      | "failed"
      | "call_ended";
  };
  readonly "plugins.call": {
    readonly input: PluginsCallInput;
    readonly output: PluginsCallOutput;
    readonly refusals:
      | "wrong_context"
      | "not_granted"
      | "bad_input"
      | "too_deep"
      | "not_found"
      | "timed_out"
      | "call_failed"
      | "call_ended";
  };
  readonly "events.emit": {
    readonly input: EventsEmitInput;
    readonly output: EventsEmitOutput;
    readonly refusals:
      | "not_granted"
      | "wrong_context"
      | "bad_input"
      | "too_large"
      | "too_deep"
      | "rate_limited"
      | "unavailable"
      | "call_ended"
      | "not_found";
  };
  readonly "agents.run": {
    readonly input: AgentsRunInput;
    readonly output: AgentsRunOutput;
    readonly refusals:
      | "not_granted"
      | "wrong_context"
      | "no_thread"
      | "thread_archived"
      | "bad_input"
      | "too_large"
      | "thread_not_found"
      | "too_deep"
      | "timed_out"
      | "unavailable"
      | "failed"
      | "call_ended"
      | "not_found";
  };
  readonly "triggers.url": {
    readonly input: TriggersUrlInput;
    readonly output: TriggersUrlOutput;
    readonly refusals:
      | "wrong_context"
      | "not_granted"
      | "not_found"
      | "unavailable"
      | "call_ended";
  };
  readonly "notifications.send": {
    readonly input: NotificationsSendInput;
    readonly output: NotificationsSendOutput;
    readonly refusals:
      | "wrong_context"
      | "not_granted"
      | "bad_input"
      | "too_large"
      | "thread_not_found"
      | "conflict"
      | "failed"
      | "call_ended"
      | "not_found";
  };
  readonly "notifications.outcome": {
    readonly input: NotificationsOutcomeInput;
    readonly output: NotificationsOutcomeOutput;
    readonly refusals:
      | "wrong_context"
      | "not_granted"
      | "bad_input"
      | "call_ended"
      | "not_found";
  };
  readonly "notifications.respond": {
    readonly input: NotificationsRespondInput;
    readonly output: NotificationsRespondOutput;
    readonly refusals:
      | "wrong_context"
      | "not_granted"
      | "bad_input"
      | "call_ended"
      | "not_found";
  };
  readonly "asks.get": {
    readonly input: AsksGetInput;
    readonly output: AsksGetOutput;
    readonly refusals:
      | "wrong_context"
      | "not_granted"
      | "bad_input"
      | "call_ended"
      | "not_found";
  };
  readonly "asks.update": {
    readonly input: AsksUpdateInput;
    readonly output: AsksUpdateOutput;
    readonly refusals:
      | "wrong_context"
      | "not_granted"
      | "bad_input"
      | "call_ended"
      | "not_found";
  };
  readonly "asks.answer": {
    readonly input: AsksAnswerInput;
    readonly output: AsksAnswerOutput;
    readonly refusals:
      | "wrong_context"
      | "not_granted"
      | "bad_input"
      | "call_ended"
      | "not_found";
  };
  readonly "asks.close": {
    readonly input: AsksCloseInput;
    readonly output: AsksCloseOutput;
    readonly refusals:
      | "wrong_context"
      | "not_granted"
      | "bad_input"
      | "call_ended"
      | "not_found";
  };
  readonly "accounts.complete": {
    readonly input: AccountsCompleteInput;
    readonly output: AccountsCompleteOutput;
    readonly refusals:
      | "wrong_context"
      | "not_granted"
      | "bad_input"
      | "call_ended"
      | "not_found";
  };
  readonly "conversations.receive": {
    readonly input: ConversationsReceiveInput;
    readonly output: ConversationsReceiveOutput;
    readonly refusals:
      | "not_granted"
      | "wrong_context"
      | "bad_input"
      | "too_large"
      | "limit_reached"
      | "rate_limited"
      | "unavailable"
      | "failed"
      | "call_ended"
      | "not_found";
  };
  readonly "identity.token": {
    readonly input: IdentityTokenInput;
    readonly output: IdentityTokenOutput;
    readonly refusals:
      | "not_granted"
      | "wrong_context"
      | "bad_input"
      | "denied"
      | "unavailable"
      | "call_ended"
      | "not_found";
  };
  readonly "mcp.servers": {
    readonly input: McpServersInput;
    readonly output: McpServersOutput;
    readonly refusals:
      | "wrong_context"
      | "bad_input"
      | "not_found"
      | "call_ended";
  };
}

/**
 * The operations a program on a plugin Orb calls, as `POST $DX_API/<name>`
 * with the operation's input.
 */
export type PluginProgramOperation =
  | "storage.get"
  | "storage.set"
  | "storage.delete"
  | "storage.list"
  | "files.put"
  | "files.get"
  | "files.list"
  | "files.delete"
  | "files.putMany"
  | "files.deleteMany"
  | "timers.set"
  | "timers.cancel"
  | "timers.list"
  | "objects.call"
  | "objects.list"
  | "objects.delete"
  | "settings.get"
  | "views.set"
  | "threads.open"
  | "threads.post"
  | "events.emit"
  | "identity.token"
  | "mcp.servers";

/**
 * Every hook dx calls in a plugin's code, by its name: what the handler
 * receives, what it may answer, and where it runs (its `ctx`).
 */
export interface PluginHookTypes {
  /** Once per Thread, before the agent first starts work in it. */
  readonly "session.start": {
    readonly event: SessionStartEvent;
    readonly result: undefined;
    readonly context: "thread";
  };
  /** The agent starts work on a delivered message. */
  readonly "agent.start": {
    readonly event: AgentStartEvent;
    readonly result: AgentStartResult;
    readonly context: "thread";
  };
  /** The agent is about to stop: it answered and called no more tools. */
  readonly "agent.end": {
    readonly event: AgentEndEvent;
    readonly result: AgentEndResult;
    readonly context: "thread";
  };
  /** A tool call the agent is about to make, before it runs. */
  readonly "tool.call": {
    readonly event: ToolCallEvent;
    readonly result: ToolCallResult;
    readonly context: "thread";
  };
  /** A tool call finished. */
  readonly "tool.result": {
    readonly event: ToolResultEvent;
    readonly result: ToolResultResult;
    readonly context: "thread";
  };
  /** A webhook delivery to a trigger someone created for this plugin. */
  readonly "trigger.received": {
    readonly event: TriggerReceivedEvent;
    readonly result: undefined;
    readonly context: "trigger";
  };
  /** The Changes pane asks for its main action's prompt. */
  readonly "changes.prompt": {
    readonly event: ChangesPromptEvent;
    readonly result: ChangesPromptResult;
    readonly context: "thread";
  };
  /**
   * One run of a manifest schedule, for a plugin with no `service` (with one,
   * the service gets `POST /jobs/<name>`). Runs as the install's person with 5
   * minutes; no Thread, no Orb.
   */
  readonly "job.run": {
    readonly event: JobRunEvent;
    readonly result: undefined;
    readonly context: "background";
  };
  /**
   * One of the install's own timers is due (`timers.set`), for a plugin with
   * no `service` (with one, the service gets `POST /timers/<timer>`). At least
   * once: a throw or a timeout tries it again later, and after the
   * deployment's give-up time it is kept as `failed`. Runs as the install's
   * person, with an install's call time; no Thread, no Orb.
   */
  readonly "timer.fired": {
    readonly event: TimerFiredEvent;
    readonly result: undefined;
    readonly context: "background";
  };
  /**
   * One message on a manifest listener's `url` (a `wss://` WebSocket or an
   * `https://` event stream), which dx keeps open. Messages of one listener
   * arrive one at a time, in order; at most 100 wait, the oldest go first.
   * Each has 5 minutes, as the install's person; no Thread, no Orb.
   */
  readonly "listener.event": {
    readonly event: ListenerEvent;
    readonly result: undefined;
    readonly context: "background";
  };
  /** A request to one of the plugin's direct triggers. */
  readonly "trigger.request": {
    readonly event: TriggerRequestEvent;
    readonly result: TriggerRequestResult;
    readonly context: "trigger";
  };
  /**
   * One notification to deliver on the channel the plugin provides (the
   * manifest's `channels`). No Thread runs it: it runs as the install's person
   * within 25 seconds.
   */
  readonly "notification.deliver": {
    readonly event: NotificationDeliverEvent;
    readonly result: NotificationDeliverResult;
    readonly context: "trigger";
  };
  /** For a channel it provides: stop asking on one delivery. */
  readonly "notification.withdraw": {
    readonly event: NotificationWithdrawEvent;
    readonly result: undefined;
    readonly context: "trigger";
  };
  /**
   * For a kind it provides on `account`: a person pressed Connect in Settings.
   * Answer within 20 seconds where to send them to sign in, or, for a kind
   * without `receive: true`, a code to send the plugin's bot. Then call
   * `ctx.accounts.complete` once the service says who they are; after a
   * sign-in, send the browser to the `confirmUrl` it answers, where the person
   * confirms in dx.
   */
  readonly "account.link": {
    readonly event: AccountLinkEvent;
    readonly result: AccountLinkResult;
    readonly context: "trigger";
  };
  /** A person removed the account they linked: forget what it kept. */
  readonly "account.unlinked": {
    readonly event: AccountUnlinkedEvent;
    readonly result: undefined;
    readonly context: "trigger";
  };
  /**
   * For a kind that takes replies (`receive: true`, `updates: ["reply"]`): the
   * agent settled a turn that a message from one of this install's
   * conversations woke or joined (Arjun typed in dx and Priya wrote in Slack
   * before the turn ended; the one final answer is posted to Slack), or dx
   * could not deliver a message from one. It carries the turn's final answer
   * only, one post per turn: never a tool call, its output, a file, reasoning,
   * or text between tool calls. Post `text` or `excerpt` and `link` where the
   * people are, and answer `accepted: true`; dx tries again later until it
   * does, for up to 60 minutes. The same reply can arrive more than once (a
   * handler that answered late is tried again): post each `replyId` once and
   * drop a repeat.
   */
  readonly "conversation.reply": {
    readonly event: ConversationReplyEvent;
    readonly result: ConversationReplyResult;
    readonly context: "trigger";
  };
  /**
   * For a kind that takes messages (`receive: true`), when a setting of type
   * `list` names it in `places`: Settings is listing the kind's places, such
   * as the channels the bot is in, so an admin can set each one up. Answer the
   * places the plugin knows; dx draws one row per place with the setting's
   * columns and saves the values as the setting. Runs as the install's person,
   * with no Thread.
   */
  readonly "conversation.places": {
    readonly event: ConversationPlacesEvent;
    readonly result: ConversationPlacesResult;
    readonly context: "trigger";
  };
  /** One of its asks was answered. Runs as the install's person, no Thread. */
  readonly "ask.answered": {
    readonly event: AskAnsweredEvent;
    readonly result: undefined;
    readonly context: "background";
  };
  /** One of its asks passed the deadline it set, unanswered. */
  readonly "ask.deadline": {
    readonly event: AskDeadlineEvent;
    readonly result: undefined;
    readonly context: "background";
  };
  /** One of its asks expired, unanswered. */
  readonly "ask.expired": {
    readonly event: AskExpiredEvent;
    readonly result: undefined;
    readonly context: "background";
  };
  /** A channel reported how a delivery of one of its asks ended. */
  readonly "notification.outcome": {
    readonly event: NotificationOutcomeEvent;
    readonly result: undefined;
    readonly context: "background";
  };
}

/** Every operation's limits, by its name. */
export const PLUGIN_OPERATION_LIMITS = {
  "storage.set": { keys: 1000, keyChars: 256, valueBytes: 65536 },
  "storage.list": { keys: 1000 },
  "files.put": {
    perHour: 3600,
    keyChars: 200,
    nameChars: 255,
    mediaTypeChars: 127,
    inlineBytes: 524288,
    loaderBytes: 6291456,
    writingMinutes: 15,
  },
  "files.get": { keyChars: 200 },
  "files.list": { files: 1000, defaultFiles: 100, keyChars: 200 },
  "files.delete": { keyChars: 200 },
  "files.putMany": { perCall: 100, perHour: 3600 },
  "files.deleteMany": { perCall: 1000, keyChars: 200 },
  "files.upload": { perHour: 600, putsPerHour: 3600 },
  "timers.set": {
    perHour: 600,
    timerChars: 64,
    dataBytes: 4096,
    maxBackoffMinutes: 15,
    perAlarm: 10,
    parkedCheckMinutes: 60,
    lateSeconds: 60,
  },
  "timers.list": { timers: 512 },
  "objects.call": {
    nameChars: 64,
    instanceChars: 128,
    methodChars: 64,
    argsBytes: 65536,
    answerBytes: 65536,
    declared: 8,
    methodsPerObject: 32,
    webInputBytes: 66560,
  },
  "objects.list": { instances: 100 },
  "settings.get": {
    textChars: 1024,
    valueJsonBytes: 2048,
    listJsonBytes: 131072,
    listColumns: 6,
    projectChoices: 500,
  },
  fetch: { responseBytes: 1048576, timeoutMs: 15000 },
  "secrets.set": { valueChars: 8192 },
  "tools.call": { perCall: 32 },
  "ai.generate": { maxTokens: 4096, defaultMaxTokens: 1024, timeoutMs: 60000 },
  "views.set": { stateBytes: 524288 },
  "views.get": { webInputBytes: 65536 },
  "exports.call": { webInputBytes: 65536 },
  "threads.create": { perDelivery: 5, promptChars: 32000, titleChars: 200 },
  "threads.open": {
    perHour: 20,
    keyChars: 200,
    promptChars: 32000,
    titleChars: 200,
  },
  "threads.post": { textChars: 30000 },
  "threads.messages": {
    messages: 20,
    defaultMessages: 10,
    maxOffset: 1000,
    textChars: 32000,
    toolJsonChars: 4000,
  },
  "threads.append": { perCall: 5, perMinute: 10, textChars: 30000 },
  "thread.createQuickAction": { perThread: 5, labelChars: 48 },
  "ui.prompt": { waiting: 8, defaultSeconds: 300, maxSeconds: 1800 },
  "ui.notify": { perMinute: 10, messageChars: 500 },
  exec: {
    minTimeoutMs: 1000,
    defaultTimeoutMs: 30000,
    maxTimeoutMs: 60000,
    outputBytes: 131072,
    commandBytes: 16384,
    runsPerCall: 32,
    concurrentPerCall: 4,
    orbDefaultTimeoutMs: 60000,
    orbMaxTimeoutMs: 300000,
    orbOutputBytes: 1048576,
    cwdChars: 512,
  },
  "plugins.call": { depth: 3 },
  "events.emit": {
    perHour: 600,
    nameChars: 64,
    keyChars: 200,
    dataBytes: 16384,
    depth: 3,
    keyDays: 7,
    maxBackoffMinutes: 15,
    giveUpMinutes: 60,
    inFlightPerSubscriber: 4,
    perSweep: 50,
    declared: 32,
    subscriptions: 32,
  },
  "agents.run": {
    messageChars: 32000,
    titleChars: 200,
    defaultTimeoutMs: 600000,
    maxTimeoutMs: 1800000,
  },
  "notifications.send": {
    people: 20,
    subjectChars: 100,
    messageChars: 300,
    keyChars: 128,
    threadIdChars: 128,
    personChars: 128,
    askIdChars: 128,
  },
  "asks.get": { idChars: 128 },
  "asks.update": { idChars: 128 },
  "asks.answer": { idChars: 128 },
  "asks.close": { idChars: 128 },
  "accounts.complete": { linkMinutes: 15 },
  "conversations.receive": {
    startsPerHour: 20,
    messagesPerMinute: 30,
    installPerHour: 600,
    textChars: 30000,
    keyChars: 200,
    conversationChars: 256,
    fromChars: 256,
    projectIdChars: 128,
    projectNameChars: 64,
    projectMatches: 10,
    threadsPerConversation: 64,
    keyDays: 7,
  },
} as const;

// ─── ctx, from each derived operation ───

/** `ctx.storage`. */
export interface PluginStorage {
  /**
   * `storage.get`: Reads one key of the install's key-value storage; undefined
   * when unset. A program's DX_API reads the same store.
   * Every install may do this, so the install review does not list it: "Keeps
   * its own data in dx".
   * Refusals: `bad_input`, `wrong_context`, `call_ended`, `not_found`.
   */
  get<T = unknown>(key: string): Promise<T | undefined>;
  /**
   * `storage.set`: Writes one key of the install's storage. Last write wins.
   *
   * Limits: keys 1,000, keyChars 256, valueBytes 65,536.
   * Every install may do this, so the install review does not list it: "Keeps
   * its own data in dx".
   * Refusals: `wrong_context`, `bad_input`, `too_large`, `limit_reached`,
   * `call_ended`, `not_found`.
   *
   * @param key 1 to 256 characters.
   * @param value Any JSON value.
   */
  set(key: string, value?: unknown): Promise<void>;
  /**
   * `storage.delete`: Deletes one key of the install's storage.
   * Every install may do this, so the install review does not list it: "Keeps
   * its own data in dx".
   * Refusals: `bad_input`, `wrong_context`, `call_ended`, `not_found`.
   */
  delete(key: string): Promise<void>;
  /**
   * `storage.list`: Lists the keys that start with a prefix, in order.
   *
   * Limits: keys 1,000.
   * Every install may do this, so the install review does not list it: "Keeps
   * its own data in dx".
   * Refusals: `bad_input`, `wrong_context`, `call_ended`, `not_found`.
   *
   * @param prefix Every key when empty.
   */
  list(prefix?: string): Promise<ReadonlyArray<string>>;
}

/** `ctx.timers`. */
export interface PluginTimers {
  /**
   * `timers.set`: Sets a timer of the install, or of one of its objects'
   * instances with `object` and `name`: when `at` passes, dx sends
   * `timer.fired` to the function code, or `POST /timers/<timer>` to its
   * program, or calls the object class's `onTimer`, at least once. Setting a
   * timer again replaces it. A timer that fails keeps being tried, then is
   * kept as `failed` for `timers.list`, never dropped. Timers survive turning
   * the install off and on; removing it deletes them. How many it may hold,
   * how far ahead, and when a failing one is given up are the deployment's
   * guards (`DX_PLUGIN_GUARDS`).
   *
   * Limits: perHour 600, timerChars 64, dataBytes 4,096, maxBackoffMinutes 15,
   * perAlarm 10, parkedCheckMinutes 60, lateSeconds 60.
   * Every install may do this, so the install review does not list it: "Sets
   * its own timers".
   * Refusals: `not_granted`, `wrong_context`, `bad_input`, `too_large`,
   * `limit_reached`, `not_found`, `rate_limited`, `unavailable`, `call_ended`.
   */
  set(options: {
    /**
     * The timer's name, its key within the install, such as `escalate.inc_9`.
     * At most 64 characters.
     */
    readonly timer: string;
    /**
     * When it is due, in milliseconds since 1970 (`Date.now()` plus a delay).
     * A time already past fires at once.
     */
    readonly at: number;
    /** Handed back in `timer.fired`, as JSON; at most 4,096 bytes. */
    readonly data: unknown;
    /**
     * One of the install's objects, as the manifest names it, such as
     * `Incident`: the timer is that instance's, and fires its class's
     * `onTimer`. Left out, the timer is the install's own (`timer.fired`).
     * Inside an object, dx fills in the object and instance. At most 64
     * characters.
     */
    readonly object?: string;
    /**
     * The object's instance, such as `inc_9`; with `object` only. Its first
     * timer creates it. At most 128 characters.
     */
    readonly name?: string;
  }): Promise<{
    /** A timer of this name was pending and is replaced. */
    readonly replaced: boolean;
  }>;
  /**
   * `timers.cancel`: Cancels a timer of the install, or of an object's
   * instance with `object` and `name`, pending or failed. Cancelling one that
   * does not exist does nothing.
   * Every install may do this, so the install review does not list it: "Sets
   * its own timers".
   * Refusals: `not_granted`, `wrong_context`, `bad_input`, `not_found`,
   * `unavailable`, `call_ended`.
   */
  cancel(options: {
    /** The timer's name. At most 64 characters. */
    readonly timer: string;
    /**
     * One of the install's objects, as the manifest names it, such as
     * `Incident`: the timer is that instance's, and fires its class's
     * `onTimer`. Left out, the timer is the install's own (`timer.fired`).
     * Inside an object, dx fills in the object and instance. At most 64
     * characters.
     */
    readonly object?: string;
    /**
     * The object's instance, such as `inc_9`; with `object` only. Its first
     * timer creates it. At most 128 characters.
     */
    readonly name?: string;
  }): Promise<{
    /** A timer of this name existed and is gone. */
    readonly cancelled: boolean;
  }>;
  /**
   * `timers.list`: The install's timers, or an object instance's with `object`
   * and `name`, earliest due first: pending ones, and failed ones with their
   * last error, with how many match.
   *
   * Limits: timers 512.
   * Every install may do this, so the install review does not list it: "Sets
   * its own timers".
   * Refusals: `not_granted`, `wrong_context`, `bad_input`, `not_found`,
   * `unavailable`, `call_ended`.
   */
  list(options?: {
    /** Only timers in this state; both when left out. */
    readonly state?: "pending" | "failed";
    /**
     * One of the install's objects, as the manifest names it, such as
     * `Incident`: the timer is that instance's, and fires its class's
     * `onTimer`. Left out, the timer is the install's own (`timer.fired`).
     * Inside an object, dx fills in the object and instance. At most 64
     * characters.
     */
    readonly object?: string;
    /**
     * The object's instance, such as `inc_9`; with `object` only. Its first
     * timer creates it. At most 128 characters.
     */
    readonly name?: string;
  }): Promise<{
    /** Earliest due first; at most 512. */
    readonly timers: ReadonlyArray<PluginTimer>;
    /** How many timers match, though only the first are listed. */
    readonly total: number;
  }>;
}

/** `ctx.objects`. */
export interface PluginObjects {
  /**
   * `objects.call`: Calls a method of one of the install's own objects (the
   * manifest's `objects`): a class of the plugin's code that dx runs as a
   * Durable Object with its own SQLite, one instance per `name`, created by
   * its first call. Only methods the object lists, with input that fits their
   * schemas. Reaches only this install's objects.
   *
   * Limits: nameChars 64, instanceChars 128, methodChars 64, argsBytes 65,536,
   * answerBytes 65,536, declared 8, methodsPerObject 32, webInputBytes 66,560.
   * Every install may do this, so the install review does not list it: "Keeps
   * its own data in objects dx runs for it".
   * Refusals: `not_granted`, `wrong_context`, `bad_input`, `too_large`,
   * `limit_reached`, `not_found`, `thread_not_found`, `read_only`, `busy`,
   * `rate_limited`, `call_failed`, `timed_out`, `unavailable`, `call_ended`.
   */
  call<T = unknown>(options: {
    /**
     * The object class, as the manifest names it, such as `Room`. At most 64
     * characters.
     */
    readonly object: string;
    /**
     * The instance, such as a Thread id; its first call creates it. At most
     * 128 characters.
     */
    readonly name: string;
    /** A method the object lists in the manifest. At most 64 characters. */
    readonly method: string;
    /** The method's arguments, as JSON; at most 65,536 bytes. */
    readonly args: unknown;
  }): Promise<T>;
  /**
   * `objects.list`: Lists the instances of one of the install's objects: names
   * and when each was created, a page at a time.
   *
   * Limits: instances 100.
   * Every install may do this, so the install review does not list it: "Keeps
   * its own data in objects dx runs for it".
   * Refusals: `not_granted`, `wrong_context`, `bad_input`, `not_found`,
   * `unavailable`, `call_ended`.
   */
  list(options: {
    /** The object class. At most 64 characters. */
    readonly object: string;
    /** Only instances whose name starts with this. */
    readonly prefix?: string;
    /** From the previous page's `cursor`. */
    readonly cursor?: string;
  }): Promise<{
    /** By name; at most 100 a page. */
    readonly instances: ReadonlyArray<{
      readonly name: string;
      readonly createdAt: string;
    }>;
    /** Present when there are more. */
    readonly cursor?: string;
  }>;
  /**
   * `objects.delete`: Deletes one instance of one of the install's objects:
   * its SQLite database, its timers, and its record. Deleting one that does
   * not exist does nothing.
   * Every install may do this, so the install review does not list it: "Keeps
   * its own data in objects dx runs for it".
   * Refusals: `not_granted`, `wrong_context`, `bad_input`, `not_found`,
   * `unavailable`, `call_ended`.
   */
  delete(options: {
    /** The object class. At most 64 characters. */
    readonly object: string;
    /** The instance. At most 128 characters. */
    readonly name: string;
  }): Promise<{
    /** The instance existed and is gone. */
    readonly deleted: boolean;
  }>;
}

/** `ctx.settings`. */
export interface PluginSettings {
  /**
   * `settings.get`: The install's settings, with each declared default filled
   * in.
   *
   * Limits: textChars 1,024, valueJsonBytes 2,048, listJsonBytes 131,072,
   * listColumns 6, projectChoices 500.
   * Every install may do this, so the install review does not list it: "Reads
   * the settings you give it".
   * Refusals: `bad_input`, `call_ended`, `not_found`.
   */
  get(): Promise<Readonly<Record<string, PluginSettingValue>>>;
}

/** `ctx.secrets`. */
export interface PluginSecrets {
  /**
   * `secrets.get`: A secret the manifest's permissions.secrets lists, or
   * undefined when none is set. A name marked { name, from: "install" |
   * "admin" } is read from the install's own secrets and nowhere else. An Orb
   * process gets one only for a draft.
   * Install review, when the manifest grants `secrets`: "Uses your secret
   * API_TOKEN".
   * Refusals: `not_granted`, `wrong_context`, `denied`, `call_ended`,
   * `not_found`.
   */
  get(name: string): Promise<string | undefined>;
  /**
   * `secrets.set`: Stores the install's own secret: a name the manifest's
   * permissions.secrets marks { name, from: "install" }. dx keeps it encrypted
   * with the install, apart from Secrets & Env Vars, so no Thread's commands
   * receive it; secrets.get reads it back.
   *
   * Limits: valueChars 8,192.
   * Install review, when the manifest grants `secrets`: "Uses your secret
   * API_TOKEN".
   * Refusals: `not_granted`, `wrong_context`, `denied`, `bad_input`,
   * `too_large`, `call_ended`, `not_found`.
   *
   * @param value At most 8,192 characters.
   */
  set(name: string, value: string): Promise<void>;
  /**
   * `secrets.delete`: Deletes the install's own secret, a name marked { name,
   * from: "install" }; nothing when none is stored.
   * Install review, when the manifest grants `secrets`: "Uses your secret
   * API_TOKEN".
   * Refusals: `not_granted`, `wrong_context`, `denied`, `call_ended`,
   * `not_found`.
   */
  delete(name: string): Promise<void>;
}

/** `ctx.tools`. */
export interface PluginTools {
  /**
   * `tools.call`: Calls a dx tool the manifest's permissions.tools lists. Tool
   * policy still applies.
   *
   * Limits: perCall 32.
   * Install review, when the manifest grants `tools`: "Uses dx's web_search
   * tools".
   * Refusals: `not_granted`, `wrong_context`, `not_found`, `limit_reached`,
   * `call_failed`, `call_ended`.
   */
  call<T = unknown>(
    name: string,
    input?: Readonly<Record<string, unknown>>,
  ): Promise<T>;
}

/** `ctx.ai`. */
export interface PluginAi {
  /**
   * `ai.generate`: Asks the Thread's model, or a model permissions.models
   * lists, on the owner's model connections, as their Threads' own calls are.
   * A Claude Pro/Max plan serves only Claude Code, so a plugin cannot call a
   * `claude-code/...` model here.
   *
   * Limits: maxTokens 4,096, defaultMaxTokens 1,024, timeoutMs 60,000.
   * Install review, when the manifest grants `ai`: "Asks the Thread's model
   * questions".
   * Refusals: `not_granted`, `wrong_context`, `no_thread`, `bad_input`,
   * `thread_not_found`, `timed_out`, `busy`, `unavailable`, `failed`,
   * `call_ended`, `not_found`.
   */
  generate(options: PluginAiGenerateOptions): Promise<string>;
}

/** `ctx.views`. */
export interface PluginViewOperations {
  /**
   * `views.set`: Sets the value at a path in a declared view's state; open
   * browsers redraw. Resolves the state's new version.
   *
   * Limits: stateBytes 524,288.
   * Every install may do this, so the install review does not list it:
   * "Updates the views it declares".
   * Refusals: `not_granted`, `wrong_context`, `not_found`, `bad_input`,
   * `too_large`, `busy`, `unavailable`, `call_ended`.
   *
   * @param path Dot keys and list indexes, such as `rows.0.status`; `""` is
   * the whole state.
   */
  set(viewId: string, path: string, value: unknown): Promise<number>;
  /**
   * `views.get`: A declared view's state, or the value at a path in it.
   *
   * Limits: webInputBytes 65,536.
   * Every install may do this, so the install review does not list it:
   * "Updates the views it declares".
   * Refusals: `wrong_context`, `not_granted`, `not_found`, `call_ended`,
   * `bad_input`, `too_large`.
   */
  get<T = unknown>(viewId: string, path?: string): Promise<T>;
}

/** `ctx.threads`. */
export interface PluginThreadOperations {
  /**
   * `threads.create`: Starts a Thread as the trigger's owner, at most five per
   * delivery. Only a call outside any Thread, such as a webhook delivery, may
   * start Threads.
   *
   * Limits: perDelivery 5, promptChars 32,000, titleChars 200.
   * Install review, when the manifest grants `threads:create`: "Starts Threads
   * as you".
   * Refusals: `not_granted`, `wrong_context`, `not_found`, `bad_input`,
   * `too_large`, `limit_reached`, `conflict`, `rate_limited`, `denied`,
   * `unavailable`, `failed`, `call_ended`.
   */
  create?(options: {
    /** At most 32,000 characters. */
    readonly prompt: string;
    /** A dx Project ID. */
    readonly projectId?: string;
    /** At most 200 characters. */
    readonly title?: string;
    /**
     * The id of one of this plugin's views whose `show` includes `app`: it
     * draws the new Thread's main area. Set only at creation.
     */
    readonly type?: string;
  }): Promise<{
    readonly threadId: string;
  }>;
  /**
   * `threads.open`: Opens a Thread as the install's person (a workspace
   * install's installer), from any call. With `key`, the Thread already open
   * for that key comes back with `created: false`, so repeated incidents open
   * one Thread.
   *
   * Limits: perHour 20, keyChars 200, promptChars 32,000, titleChars 200.
   * Install review, when the manifest grants `threads:create`: "Starts Threads
   * as you".
   * Refusals: `not_granted`, `wrong_context`, `bad_input`, `too_large`,
   * `rate_limited`, `conflict`, `unavailable`, `failed`, `call_ended`,
   * `not_found`.
   */
  open?(options: {
    /** At most 32,000 characters. */
    readonly prompt: string;
    /** Not empty. At most 200 characters. */
    readonly key?: string;
    /** At most 200 characters. */
    readonly title?: string;
    readonly projectId?: string;
  }): Promise<{
    readonly threadId: string;
    readonly url: string;
    readonly created: boolean;
  }>;
  /**
   * `threads.post`: Posts into an open Thread this install opened with `open`:
   * a note (no model call) by default, or with `wake: true` and the `post`
   * grant, a message the agent answers.
   *
   * Limits: textChars 30,000.
   * Install review, when the manifest grants `threads:post`: "Posts messages
   * into Threads".
   * Refusals: `wrong_context`, `not_granted`, `bad_input`, `too_large`,
   * `thread_not_found`, `read_only`, `thread_archived`, `unavailable`,
   * `failed`, `call_ended`, `not_found`.
   *
   * @param text At most 30,000 characters.
   */
  post?(
    threadId: string,
    text: string,
    options?: {
      /** Starts the agent; needs the `post` grant. */
      readonly wake?: boolean;
    },
  ): Promise<void>;
}

/** `ctx.events`. */
export interface PluginEvents {
  /**
   * `events.emit`: Tells the other plugins of this install's owner that
   * something happened: an event the manifest declares under `events`, with
   * `data` that fits its `schema`. dx keeps it in an outbox and answers at
   * once; each install of the same workspace (a workspace install) or the same
   * person (a personal install) that lists `<plugin>:<name>` in `subscribes`
   * hears it later, at least once, in no set order, as itself. The same `key`
   * again within 7 days is `repeated` and reaches no one. An emit inside a
   * handler of another event joins that event's chain: a plugin already in it,
   * or a chain of 3, is refused `too_deep`.
   *
   * Limits: perHour 600, nameChars 64, keyChars 200, dataBytes 16,384, depth
   * 3, keyDays 7, maxBackoffMinutes 15, giveUpMinutes 60,
   * inFlightPerSubscriber 4, perSweep 50, declared 32, subscriptions 32.
   * Install review, when the manifest grants `events`: "Tells your other
   * plugins when ".
   * Refusals: `not_granted`, `wrong_context`, `bad_input`, `too_large`,
   * `too_deep`, `rate_limited`, `unavailable`, `call_ended`, `not_found`.
   */
  emit(options: {
    /**
     * An event the manifest declares under `events`, such as `alert.raised`.
     * At most 64 characters.
     */
    readonly name: string;
    /**
     * What happened, as JSON that fits the event's declared `schema`; at most
     * 16,384 bytes.
     */
    readonly data: unknown;
    /**
     * Names this occurrence, unique for the event's name, such as
     * `raised.<issue>`: a retry with the same key sends nothing new. At most
     * 200 characters.
     */
    readonly key: string;
  }): Promise<{
    /** The event's id, which each subscriber receives as `event.id`. */
    readonly eventId: string;
    /**
     * An event of this name with this key was emitted before; nothing new was
     * sent.
     */
    readonly repeated: boolean;
    /**
     * How many installs of this workspace or person subscribe and will hear
     * it; 0 for a repeat.
     */
    readonly subscribers: number;
  }>;
}

/** `ctx.triggers`. */
export interface PluginTriggers {
  /**
   * `triggers.url`: The URL of a direct trigger dx made with the install, by
   * its name in the manifest's `triggers`. The URL holds its own credential:
   * keep it out of logs. It changes when someone presses New URL in Settings →
   * Triggers, so read it when it is needed.
   * Every install may do this, so the install review does not list it: "Reads
   * the URLs dx made for its triggers".
   * Refusals: `wrong_context`, `not_granted`, `not_found`, `unavailable`,
   * `call_ended`.
   */
  url(name: string): Promise<string>;
}

/** `ctx.notifications`. */
export interface PluginNotifications {
  /**
   * `notifications.send`: Alerts people about a Thread through dx, as each of
   * them chose: a workspace install reaches its workspace's members about its
   * workspace's Threads, a personal install only its person. `urgent` may ring
   * a confirmed phone. The same `key` again notifies nobody twice.
   *
   * Limits: people 20, subjectChars 100, messageChars 300, keyChars 128,
   * threadIdChars 128, personChars 128, askIdChars 128.
   * Install review, when the manifest grants `notifications`: "Notifies people
   * about Threads, and may ask them to acknowledge an alert by phone, push,
   * email, or in dx: your workspace's members for a workspace install, you for
   * your own".
   * Refusals: `wrong_context`, `not_granted`, `bad_input`, `too_large`,
   * `thread_not_found`, `conflict`, `failed`, `call_ended`, `not_found`.
   */
  send?(options: {
    /** At most 128 characters. */
    readonly threadId: string;
    /** User ids or `@handles`, at most 20; a personal install may leave it out. */
    readonly to?: ReadonlyArray<string>;
    /** At most 100 characters. */
    readonly subject: string;
    /** At most 300 characters. */
    readonly message: string;
    readonly urgent?: boolean;
    readonly key?: string;
    /**
     * Asks the people to acknowledge, on every channel: the first answer wins
     * and stops the rest. Every page of one incident passes the same `id`;
     * each adds its people. `deadline` (ISO 8601) fires `ask.deadline` once if
     * nobody answered by then.
     */
    readonly ask?: {
      /** At most 128 characters. */
      readonly id: string;
      readonly deadline?: string;
    };
  }): Promise<{
    readonly recipients: ReadonlyArray<NotificationReach>;
    /** Whom it could not notify at all: not a member, cannot open it. */
    readonly refused: ReadonlyArray<{
      readonly to: string;
      readonly reason: string;
    }>;
    /** The ask, when `ask` was passed. */
    readonly ask?: {
      readonly id: string;
      readonly state: AskState;
    };
  }>;
  /**
   * `notifications.outcome`: What happened to a delivery on a channel this
   * plugin provides; once each.
   * Every install may do this, so the install review does not list it:
   * "Reports how each delivery on its channel ended".
   * Refusals: `wrong_context`, `not_granted`, `bad_input`, `call_ended`,
   * `not_found`.
   */
  outcome?(options: {
    readonly deliveryId: string;
    /** `answered`, the name before asks, still means `picked_up`. */
    readonly outcome: DeliveryOutcome | "answered";
  }): Promise<{
    readonly recorded: boolean;
  }>;
  /**
   * `notifications.respond`: The person a delivery reached picked one of its
   * ask's choices on this channel, such as pressing 1 on a call. dx decides
   * whether it answers the ask: it must still be open and the person may still
   * answer.
   * Every install may do this, so the install review does not list it:
   * "Reports how each delivery on its channel ended".
   * Refusals: `wrong_context`, `not_granted`, `bad_input`, `call_ended`,
   * `not_found`.
   */
  respond?(options: {
    readonly deliveryId: string;
    /**
     * A choice id from the delivery's `ask.choices`: at most 32 lowercase
     * letters, digits, and underscores.
     */
    readonly choice: string;
  }): Promise<{
    readonly answered: boolean;
    readonly state: AskState | null;
  }>;
}

/** `ctx.asks`. */
export interface PluginAsks {
  /**
   * `asks.get`: The ask, or null when this install opened none by that id.
   *
   * Limits: idChars 128.
   * Install review, when the manifest grants `notifications`: "Notifies people
   * about Threads, and may ask them to acknowledge an alert by phone, push,
   * email, or in dx: your workspace's members for a workspace install, you for
   * your own".
   * Refusals: `wrong_context`, `not_granted`, `bad_input`, `call_ended`,
   * `not_found`.
   *
   * @param id At most 128 characters.
   */
  get(id: string): Promise<AskInfo | null>;
  /**
   * `asks.update`: Moves an ask's deadline (ISO 8601), or clears it with null.
   *
   * Limits: idChars 128.
   * Install review, when the manifest grants `notifications`: "Notifies people
   * about Threads, and may ask them to acknowledge an alert by phone, push,
   * email, or in dx: your workspace's members for a workspace install, you for
   * your own".
   * Refusals: `wrong_context`, `not_granted`, `bad_input`, `call_ended`,
   * `not_found`.
   *
   * @param id At most 128 characters.
   */
  update(
    id: string,
    options: {
      readonly deadline: string | null;
    },
  ): Promise<AskInfo | null>;
  /**
   * `asks.answer`: Answers for a person the ask names: `userId` defaults to
   * `ctx.caller`, the person who pressed the plugin's own button. `answered`
   * is false when it was no longer open or they may not answer.
   *
   * Limits: idChars 128.
   * Install review, when the manifest grants `notifications`: "Notifies people
   * about Threads, and may ask them to acknowledge an alert by phone, push,
   * email, or in dx: your workspace's members for a workspace install, you for
   * your own".
   * Refusals: `wrong_context`, `not_granted`, `bad_input`, `call_ended`,
   * `not_found`.
   *
   * @param id At most 128 characters.
   */
  answer(
    id: string,
    options?: {
      readonly choice?: string;
      readonly userId?: string;
    },
  ): Promise<{
    readonly answered: boolean;
    readonly ask: AskInfo | null;
  }>;
  /**
   * `asks.close`: Stops asking everywhere: the incident is resolved.
   *
   * Limits: idChars 128.
   * Install review, when the manifest grants `notifications`: "Notifies people
   * about Threads, and may ask them to acknowledge an alert by phone, push,
   * email, or in dx: your workspace's members for a workspace install, you for
   * your own".
   * Refusals: `wrong_context`, `not_granted`, `bad_input`, `call_ended`,
   * `not_found`.
   *
   * @param id At most 128 characters.
   */
  close(id: string): Promise<AskInfo | null>;
}

/** `ctx.accounts`. */
export interface PluginAccounts {
  /**
   * `accounts.complete`: Completes a link a person started in Settings with
   * Connect, which reached the plugin as `account.link`: the outside service
   * confirmed who they are. dx made `linkId` in that person's signed-in
   * session for this install, so only they can be linked by it. `externalId`
   * is their identity on the service, unique per kind, such as `T1:U42` for a
   * Slack user; it is the `to` of each delivery. After a sign-in page
   * (`account.link` answered `redirect`), dx does not link yet: it answers
   * `confirmUrl`, and the plugin redirects the browser that finished the
   * sign-in there: the trigger answers `{ status: 302, headers: { location:
   * confirmUrl } }`, the one redirect a trigger's reply may carry. dx links
   * only when that is the browser that pressed Connect, signed in to dx as the
   * person who did, and they press Confirm on a screen naming both accounts;
   * otherwise whoever forwards their sign-in URL would link whoever opens it.
   * After a code (`account.link` answered `{ code, instructions }`), allowed
   * only for a kind that only sends (not `receive: true`), there is no browser
   * round trip and dx links at once, so the bot's message to the sender must
   * name the dx account being linked (`person.name` from `account.link`), such
   * as `This links your Slack to Cara Diaz in dx. Reply yes to link it.`, and
   * complete only after they agree: the sender is the only one who can tell a
   * code someone forwarded them. The same call again does nothing new.
   *
   * Limits: linkMinutes 15.
   * Every install may do this, so the install review does not list it: "Links
   * the accounts people connect on its channel".
   * Refusals: `wrong_context`, `not_granted`, `bad_input`, `call_ended`,
   * `not_found`.
   */
  complete(options: {
    /** From `account.link`, as dx gave it. */
    readonly linkId: string;
    /** 1 to 256 characters. */
    readonly externalId: string;
    /**
     * What Settings and the confirm screen show for the account, up to 128
     * characters: `@arjun in Acme`.
     */
    readonly label?: string;
  }): Promise<
    | {
        readonly linked: true;
        readonly kind: string;
      }
    | {
        readonly linked: false;
        /**
         * After a sign-in page: the dx page to send the browser to, where the
         * person confirms. Shown once; called again with the same identity before
         * it is shown, a new URL replaces it.
         */
        readonly confirmUrl: string;
      }
    | {
        readonly linked: false;
        /**
         * `link_not_found`: no open link by that id for this install, or its
         * confirm page was already shown. `link_expired`: the person took longer
         * than 15 minutes; they press Connect again. `account_taken`: another
         * person already linked that identity for the kind. `code_not_allowed`:
         * the link was made by a code for a kind this install receives messages on
         * (`receive: true`); dx takes a code only for a kind that only sends,
         * because the bot can name the dx account only by a display name its owner
         * edits.
         */
        readonly refused:
          | "link_not_found"
          | "link_expired"
          | "account_taken"
          | "code_not_allowed";
      }
  >;
}

/** `ctx.conversations`. */
export interface PluginConversations {
  /**
   * `conversations.receive`: A message in an outside conversation, on a kind
   * this install declares with `receive: true`. dx finds the person who linked
   * `from` through this install. With `start` and no Thread bound to the
   * conversation yet, it opens a Thread that person owns; otherwise the
   * message goes into the bound Thread as its sender. dx records the message
   * before it answers and delivers it after, so the same `key` again is
   * `repeated` and posts nothing new. A key names one message for the whole
   * install, and dx keeps it 7 days after receiving the message. A message
   * without `start` in a conversation with no Thread is `ignored`, and its key
   * is not recorded.
   *
   * Limits: startsPerHour 20, messagesPerMinute 30, installPerHour 600,
   * textChars 30,000, keyChars 200, conversationChars 256, fromChars 256,
   * projectIdChars 128, projectNameChars 64, projectMatches 10,
   * threadsPerConversation 64, keyDays 7.
   * Every install may do this, so the install review does not list it: "Starts
   * Threads for people who linked their account when they ask for dx there,
   * and posts their messages into those Threads as them".
   * Refusals: `not_granted`, `wrong_context`, `bad_input`, `too_large`,
   * `limit_reached`, `rate_limited`, `unavailable`, `failed`, `call_ended`,
   * `not_found`.
   */
  receive(options: {
    /** A kind this install declares with `receive: true`, such as `slack`. */
    readonly kind: string;
    /**
     * The outside conversation, such as `T1:C9:1733130000.000100` (team,
     * channel, thread). At most 256 characters.
     */
    readonly conversation: string;
    /**
     * The sender's outside identity, formed exactly as when they linked it:
     * `T1:U42`. At most 256 characters.
     */
    readonly from: string;
    /** Markdown. At most 30,000 characters. */
    readonly text: string;
    /**
     * Names this outside message, not the event that carried it, and is unique
     * across everything this install receives, not only within one
     * conversation: include the team and channel, such as
     * `T1:C9:1733130000.000200`. dx keeps a key for 7 days after it received
     * the message; the same key again within them is `repeated`, and after
     * them it is a new message. At most 200 characters.
     */
    readonly key: string;
    /**
     * The message asks for dx, such as an @dx mention. Only a message with
     * `start` opens a Thread.
     */
    readonly start?: boolean;
    /**
     * Where the conversation is: `direct`, a message to the plugin's bot,
     * whose Thread opens shared with no one; `channel`, a conversation several
     * people see, whose Thread a workspace install shares with its workspace
     * for Contribute. Either way, whoever holds Contribute on the Thread, as
     * its owner may share it in dx, writes into it as themselves.
     */
    readonly place: "direct" | "channel";
    /** At most 128 characters. */
    readonly projectId?: string;
    /** At most 64 characters. */
    readonly projectName?: string;
  }): Promise<
    | {
        readonly threadId: string;
        readonly url: string;
        /** This message opened the Thread. */
        readonly created: boolean;
        /** dx accepted a message with this key before; nothing new was posted. */
        readonly repeated: boolean;
      }
    | {
        /**
         * dx kept the message for the conversation's Thread, which is still
         * opening and shared with no one yet, so it does not name the Thread. When
         * the Thread opens, the message is posted if its sender may post there
         * (Contribute), and dropped if not: the plugin hears that only once dx
         * reports outcomes of messages.
         */
        readonly accepted: "pending";
        /** dx kept a message with this key before; nothing new was kept. */
        readonly repeated: boolean;
      }
    | {
        /**
         * No `start` and no Thread bound to the conversation. The key is not
         * recorded, so the same message with `start` still opens one.
         */
        readonly ignored: "not_bound";
      }
    | {
        readonly declined: "sender_not_linked";
        /**
         * Where the sender links their account in dx (Settings → Integrations &
         * MCP); the same for everyone, since dx does not know who they are.
         */
        readonly linkUrl: string;
      }
    | {
        /**
         * The bound Thread is archived or deleted, or the install no longer runs
         * for its owner.
         */
        readonly declined: "thread_closed";
        readonly url: string;
      }
    | {
        /** The sender may not post into the bound Thread. */
        readonly declined: "sender_not_allowed";
      }
    | {
        /**
         * `projectId` is not a Project of the install's workspace (a workspace
         * install) or the sender's own personal Project (a personal install).
         * Nothing was opened.
         */
        readonly declined: "project_not_reachable";
      }
    | {
        /**
         * No Project the install reaches and the sender may open a Thread in is
         * named `projectName`, or has a name containing it. Nothing was opened.
         */
        readonly declined: "project_not_found";
        /** Always empty. */
        readonly matches: ReadonlyArray<string>;
      }
    | {
        /**
         * No Project is named `projectName` exactly, and several have a name
         * containing it. Nothing was opened; the sender names one of `matches`.
         */
        readonly declined: "project_ambiguous";
        /** The names that contain `projectName`, in order, at most 10 of them. */
        readonly matches: ReadonlyArray<string>;
      }
  >;
}

/** `ctx.identity`. */
export interface PluginIdentity {
  /**
   * `identity.token`: The install's cloud identity: an OIDC token whose
   * subject names the install
   * (`dx:wid:v1:[w:<workspace>:]u:<owner>:i:<install>`), for a cloud that
   * trusts dx's issuer.
   * Every install may do this, so the install review does not list it: "Gets a
   * cloud identity token that names this install".
   * Refusals: `not_granted`, `wrong_context`, `bad_input`, `denied`,
   * `unavailable`, `call_ended`, `not_found`.
   *
   * @param ttlSeconds 60 to 3600; 600 by default.
   */
  token(
    audience: string,
    ttlSeconds?: number,
  ): Promise<{
    readonly token: string;
    /** Epoch seconds, as dx's other identity tokens say it. */
    readonly expiresAt: number;
  }>;
}
