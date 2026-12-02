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
   * default.
   */
  readonly cwd?: string;
  /** 1,000 to `SHELL_MAX_TIMEOUT_MS`; `SHELL_DEFAULT_TIMEOUT_MS` by default. */
  readonly timeoutMs?: number;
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

export type PluginSettingValue = string | number | boolean;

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

/** What `threads.create` takes. */
export interface ThreadsCreateInput {
  readonly prompt: string;
  readonly projectId?: string;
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
  readonly prompt: string;
  /** 1 to 200 characters. */
  readonly key?: string;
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
   * default.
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
  readonly threadId: string;
  /** User ids or `@handles`; a personal install may leave it out. */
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
  readonly outcome: DeliveryOutcome;
}
/** What `notifications.outcome` returns. */
export type NotificationsOutcomeOutput = {
  readonly recorded: boolean;
};

/** What `notifications.respond` takes. */
export interface NotificationsRespondInput {
  readonly deliveryId: string;
  /** A choice id from the delivery's `ask.choices`. */
  readonly choice: string;
}
/** What `notifications.respond` returns. */
export type NotificationsRespondOutput = {
  readonly answered: boolean;
  readonly state: AskState | null;
};

/** What `asks.get` takes. */
export interface AsksGetInput {
  readonly id: string;
}
/** What `asks.get` returns. */
export type AsksGetOutput = AskInfo | null;

/** What `asks.update` takes. */
export interface AsksUpdateInput {
  readonly id: string;
  readonly deadline: string | null;
}
/** What `asks.update` returns. */
export type AsksUpdateOutput = AskInfo | null;

/** What `asks.answer` takes. */
export interface AsksAnswerInput {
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
   * What Settings shows for the account, up to 128 characters: `@arjun in
   * Acme`.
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
       * `link_not_found`: no open link by that id for this install.
       * `link_expired`: the person took longer than 15 minutes; they press Connect
       * again. `account_taken`: another person already linked that identity for
       * the kind.
       */
      readonly refused: "link_not_found" | "link_expired" | "account_taken";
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
  readonly "settings.get": {
    readonly input: SettingsGetInput;
    readonly output: SettingsGetOutput;
    readonly refusals: "bad_input" | "call_ended" | "not_found";
  };
  readonly fetch: {
    readonly input: FetchInput;
    readonly output: FetchOutput;
    readonly refusals:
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
    readonly refusals: "not_granted" | "not_found" | "call_ended";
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
    readonly refusals: "not_granted" | "no_thread" | "call_ended" | "not_found";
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
      | "not_granted"
      | "too_deep"
      | "not_found"
      | "timed_out"
      | "call_failed"
      | "call_ended";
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
      | "not_granted"
      | "not_found"
      | "unavailable"
      | "call_ended";
  };
  readonly "notifications.send": {
    readonly input: NotificationsSendInput;
    readonly output: NotificationsSendOutput;
    readonly refusals:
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
    readonly refusals: "not_granted" | "bad_input" | "call_ended" | "not_found";
  };
  readonly "notifications.respond": {
    readonly input: NotificationsRespondInput;
    readonly output: NotificationsRespondOutput;
    readonly refusals: "not_granted" | "bad_input" | "call_ended" | "not_found";
  };
  readonly "asks.get": {
    readonly input: AsksGetInput;
    readonly output: AsksGetOutput;
    readonly refusals: "not_granted" | "bad_input" | "call_ended" | "not_found";
  };
  readonly "asks.update": {
    readonly input: AsksUpdateInput;
    readonly output: AsksUpdateOutput;
    readonly refusals: "not_granted" | "bad_input" | "call_ended" | "not_found";
  };
  readonly "asks.answer": {
    readonly input: AsksAnswerInput;
    readonly output: AsksAnswerOutput;
    readonly refusals: "not_granted" | "bad_input" | "call_ended" | "not_found";
  };
  readonly "asks.close": {
    readonly input: AsksCloseInput;
    readonly output: AsksCloseOutput;
    readonly refusals: "not_granted" | "bad_input" | "call_ended" | "not_found";
  };
  readonly "accounts.complete": {
    readonly input: AccountsCompleteInput;
    readonly output: AccountsCompleteOutput;
    readonly refusals: "not_granted" | "bad_input" | "call_ended" | "not_found";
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
    readonly refusals: "bad_input" | "not_found" | "call_ended";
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
  | "settings.get"
  | "views.set"
  | "threads.open"
  | "threads.post"
  | "identity.token"
  | "mcp.servers";

/** Every operation's limits, by its name. */
export const PLUGIN_OPERATION_LIMITS = {
  "storage.set": { keys: 1000, keyChars: 256, valueBytes: 65536 },
  "storage.list": { keys: 1000 },
  fetch: { responseBytes: 1048576, timeoutMs: 15000 },
  "ai.generate": { maxTokens: 4096 },
  "views.set": { stateBytes: 524288 },
  "threads.create": { perDelivery: 5 },
  "threads.open": { perHour: 20, keyChars: 200, promptChars: 32000 },
  "threads.post": { textChars: 30000 },
  "threads.messages": { messages: 20 },
  "threads.append": { perCall: 5, perMinute: 10, textChars: 30000 },
  "thread.createQuickAction": { perThread: 5, labelChars: 48 },
  "ui.notify": { perMinute: 10, messageChars: 500 },
  exec: { defaultTimeoutMs: 30000, maxTimeoutMs: 60000, outputBytes: 131072 },
  "plugins.call": { depth: 3 },
} as const;

// ─── ctx, from each derived operation ───

/** `ctx.storage`. */
export interface PluginStorage {
  /**
   * `storage.get`: Reads one key of the install's key-value storage; undefined
   * when unset. A program's DX_API reads the same store.
   * Refusals: `bad_input`, `wrong_context`, `call_ended`, `not_found`.
   */
  get<T = unknown>(key: string): Promise<T | undefined>;
  /**
   * `storage.set`: Writes one key of the install's storage. Last write wins.
   *
   * Limits: keys 1,000, keyChars 256, valueBytes 65,536.
   * Refusals: `wrong_context`, `bad_input`, `too_large`, `limit_reached`,
   * `call_ended`, `not_found`.
   *
   * @param key 1 to 256 characters.
   * @param value Any JSON value.
   */
  set(key: string, value?: unknown): Promise<void>;
  /**
   * `storage.delete`: Deletes one key of the install's storage.
   * Refusals: `bad_input`, `wrong_context`, `call_ended`, `not_found`.
   */
  delete(key: string): Promise<void>;
  /**
   * `storage.list`: Lists the keys that start with a prefix, in order.
   *
   * Limits: keys 1,000.
   * Refusals: `bad_input`, `wrong_context`, `call_ended`, `not_found`.
   *
   * @param prefix Every key when empty.
   */
  list(prefix?: string): Promise<ReadonlyArray<string>>;
}

/** `ctx.settings`. */
export interface PluginSettings {
  /**
   * `settings.get`: The install's settings, with each declared default filled
   * in.
   * Refusals: `bad_input`, `call_ended`, `not_found`.
   */
  get(): Promise<Readonly<Record<string, PluginSettingValue>>>;
}

/** `ctx.secrets`. */
export interface PluginSecrets {
  /**
   * `secrets.get`: A secret the manifest's permissions.secrets lists, or
   * undefined when none is set. An Orb process gets one only for a draft.
   * Refusals: `not_granted`, `wrong_context`, `denied`, `call_ended`,
   * `not_found`.
   */
  get(name: string): Promise<string | undefined>;
}

/** `ctx.tools`. */
export interface PluginTools {
  /**
   * `tools.call`: Calls a dx tool the manifest's permissions.tools lists. Tool
   * policy still applies.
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
   * Limits: maxTokens 4,096.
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
   * Refusals: `not_granted`, `wrong_context`, `not_found`, `bad_input`,
   * `too_large`, `busy`, `unavailable`, `call_ended`.
   *
   * @param path Dot keys and list indexes, such as `rows.0.status`; `""` is
   * the whole state.
   */
  set(viewId: string, path: string, value: unknown): Promise<number>;
  /**
   * `views.get`: A declared view's state, or the value at a path in it.
   * Refusals: `not_granted`, `not_found`, `call_ended`.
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
   * Limits: perDelivery 5.
   * Refusals: `not_granted`, `wrong_context`, `not_found`, `bad_input`,
   * `too_large`, `limit_reached`, `conflict`, `rate_limited`, `denied`,
   * `unavailable`, `failed`, `call_ended`.
   */
  create?(options: {
    readonly prompt: string;
    readonly projectId?: string;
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
   * Limits: perHour 20, keyChars 200, promptChars 32,000.
   * Refusals: `not_granted`, `wrong_context`, `bad_input`, `too_large`,
   * `rate_limited`, `conflict`, `unavailable`, `failed`, `call_ended`,
   * `not_found`.
   */
  open?(options: {
    readonly prompt: string;
    /** 1 to 200 characters. */
    readonly key?: string;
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
   * Refusals: `not_granted`, `bad_input`, `too_large`, `thread_not_found`,
   * `read_only`, `thread_archived`, `unavailable`, `failed`, `call_ended`,
   * `not_found`.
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

/** `ctx.triggers`. */
export interface PluginTriggers {
  /**
   * `triggers.url`: The URL of a direct trigger dx made with the install, by
   * its name in the manifest's `triggers`. The URL holds its own credential:
   * keep it out of logs. It changes when someone presses New URL in Settings →
   * Triggers, so read it when it is needed.
   * Refusals: `not_granted`, `not_found`, `unavailable`, `call_ended`.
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
   * Refusals: `not_granted`, `bad_input`, `too_large`, `thread_not_found`,
   * `conflict`, `failed`, `call_ended`, `not_found`.
   */
  send?(options: {
    readonly threadId: string;
    /** User ids or `@handles`; a personal install may leave it out. */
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
   * Refusals: `not_granted`, `bad_input`, `call_ended`, `not_found`.
   */
  outcome?(options: {
    readonly deliveryId: string;
    readonly outcome: DeliveryOutcome;
  }): Promise<{
    readonly recorded: boolean;
  }>;
  /**
   * `notifications.respond`: The person a delivery reached picked one of its
   * ask's choices on this channel, such as pressing 1 on a call. dx decides
   * whether it answers the ask: it must still be open and the person may still
   * answer.
   * Refusals: `not_granted`, `bad_input`, `call_ended`, `not_found`.
   */
  respond?(options: {
    readonly deliveryId: string;
    /** A choice id from the delivery's `ask.choices`. */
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
   * Refusals: `not_granted`, `bad_input`, `call_ended`, `not_found`.
   */
  get(id: string): Promise<AskInfo | null>;
  /**
   * `asks.update`: Moves an ask's deadline (ISO 8601), or clears it with null.
   * Refusals: `not_granted`, `bad_input`, `call_ended`, `not_found`.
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
   * Refusals: `not_granted`, `bad_input`, `call_ended`, `not_found`.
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
   * Refusals: `not_granted`, `bad_input`, `call_ended`, `not_found`.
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
   * Slack user; it is the `to` of each delivery. The same link again does
   * nothing new.
   * Refusals: `not_granted`, `bad_input`, `call_ended`, `not_found`.
   */
  complete(options: {
    /** From `account.link`, as dx gave it. */
    readonly linkId: string;
    /** 1 to 256 characters. */
    readonly externalId: string;
    /**
     * What Settings shows for the account, up to 128 characters: `@arjun in
     * Acme`.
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
         * `link_not_found`: no open link by that id for this install.
         * `link_expired`: the person took longer than 15 minutes; they press
         * Connect again. `account_taken`: another person already linked that
         * identity for the kind.
         */
        readonly refused: "link_not_found" | "link_expired" | "account_taken";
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
