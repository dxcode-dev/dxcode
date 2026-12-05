import { Schema } from "effect";
import { limitRefusal, PLUGIN_LIMITS, type PluginLimit } from "./limits.js";

/**
 * The data shapes operations share, as Effect schemas. A schema with an
 * `identifier` is one named type in the SDK (`operations.generated.ts`), so
 * `ThreadInfo` stays `ThreadInfo` for plugin authors; each `description`
 * becomes the field's doc comment there.
 */

/** A field with a doc comment. */
export const described = <S extends Schema.Top>(
  schema: S,
  description: string,
) => schema.annotate({ description }) as S["Rebuild"];

/** An optional field, with a doc comment when given. */
export const optional = <S extends Schema.Top>(
  schema: S,
  description?: string,
) =>
  Schema.optional(
    description === undefined
      ? schema
      : (schema.annotate({ description }) as S["Rebuild"]),
  );

/**
 * Text of at most `max` characters: Core's dispatcher refuses a longer one
 * before dx acts on it, and the doc comment says so. `max` is a limit from
 * `PLUGIN_LIMITS`, so its refusal (`too_large`) states the table's number.
 */
export const textOfAtMost = (max: PluginLimit, description?: string) =>
  // Described before the check: a description given after it would land on
  // the check, where the SDK's generator does not read it. Core's
  // dispatcher answers a longer text with the limit's refusal the check
  // carries (`dx/refusal`), built from the table.
  described(
    Schema.String,
    `${description === undefined ? "" : `${description} `}At most ${max.toLocaleString("en-US")} characters.`,
  ).check(
    Schema.isMaxLength(max, {
      "dx/refusal": limitRefusal(
        "too_large",
        max,
        (most) => `At most ${most} characters.`,
      ),
    } as never),
  );

/**
 * Text that matches `pattern`, a whole-string regular expression whose
 * quantifiers carry any length limit; Core's dispatcher refuses the rest
 * `bad_input` before dx acts on it.
 */
export const textMatching = (pattern: RegExp, description: string) =>
  described(Schema.String, description).check(Schema.isPattern(pattern));

const named = <S extends Schema.Top>(
  identifier: string,
  schema: S,
  description?: string,
) =>
  schema.annotate({
    identifier,
    ...(description === undefined ? {} : { description }),
  }) as S["Rebuild"];

export const Json = Schema.Unknown;

// ─── Settings ───
const PluginSettingCell = Schema.Union([
  Schema.String,
  Schema.Number,
  Schema.Boolean,
]);
export const PluginSettingValue = named(
  "PluginSettingValue",
  Schema.Union([
    PluginSettingCell,
    Schema.Record(
      Schema.String,
      Schema.Record(Schema.String, PluginSettingCell),
    ),
  ]),
  "A setting's value: text, a number, on or off, a Project's id, or, for a `list`, each place's values by column, such as `{ C0123: { project: \"prj_…\", connect: false } }`.",
);

// ─── Models ───
export const PluginModel = named(
  "PluginModel",
  Schema.Union([
    Schema.Literals(["low", "medium", "high", "ultra"]),
    Schema.TemplateLiteral([Schema.String, "/", Schema.String]),
  ]),
  "A model to run on: a `provider/model` ID as dx's Model Routing names it, such as `anthropic/claude-sonnet-5-5`, or one of dx's modes, `low`, `medium`, `high`, or `ultra`, which run whatever model the owner set for that mode. The manifest's `permissions.models` must list it.",
);

export const PluginReasoningEffort = named(
  "PluginReasoningEffort",
  Schema.Literals(["none", "minimal", "low", "medium", "high", "xhigh", "max"]),
  "Reasoning effort, for models that support it. `none` asks for no reasoning; dx sends the nearest level the model supports.",
);

export const PluginAiGenerateOptions = named(
  "PluginAiGenerateOptions",
  Schema.Struct({
    prompt: Schema.String,
    system: optional(Schema.String),
    maxTokens: optional(Schema.Number, "At most 4,096."),
    model: optional(
      PluginModel,
      "The model to ask. Omitted, the Thread's own model. A model the manifest does not list in `permissions.models` rejects.",
    ),
    reasoningEffort: optional(PluginReasoningEffort, "Omitted, low."),
  }),
);

// ─── Threads ───
// ─── Timers ───
/** One of the install's timers, as `timers.list` reads it. */
export const PluginTimer = named(
  "PluginTimer",
  Schema.Struct({
    timer: described(Schema.String, "The timer's name."),
    state: described(
      Schema.Literals(["pending", "failed"]),
      "`failed` once dx gave up trying it; it stays until set again or cancelled.",
    ),
    dueAt: described(
      Schema.Number,
      "When it was due, in milliseconds since 1970.",
    ),
    data: Json,
    attempts: described(Schema.Number, "Tries so far."),
    lastError: optional(Schema.String, "Why the last try failed."),
    failedAt: optional(
      Schema.Number,
      "When dx gave up, in milliseconds since 1970; only on a failed timer.",
    ),
  }),
);

// ─── Files ───
/** One of the install's files (wiki/plugin-files-design.md). */
export const PluginFile = named(
  "PluginFile",
  Schema.Struct({
    id: described(
      Schema.String,
      "dx's id for the file: `pf_` and 32 hex characters.",
    ),
    key: described(
      Schema.String,
      "The key the plugin stored it under, unique in its area.",
    ),
    name: described(Schema.String, "The file name a download gets."),
    mediaType: described(Schema.String, "Its media type, such as `text/csv`."),
    bytes: described(Schema.Number, "Its size in bytes."),
    sha256: described(Schema.String, "The SHA-256 of its bytes, in hex."),
    scope: described(
      Schema.Literals(["install", "person"]),
      "Whose it is: `install`, every person the install runs for; `person`, only the person whose area holds it.",
    ),
    createdAt: described(Schema.String, "When it was stored, as an ISO time."),
    url: described(
      Schema.String,
      "Its address on dx's origin, such as `/v1/plugins/plg_7/files/pf_3a9c…`: a person the install runs for opens it signed in; add `?download=1` to download it.",
    ),
  }),
);

export const ThreadInfo = named(
  "ThreadInfo",
  Schema.Struct({
    id: Schema.String,
    title: Schema.String,
    state: described(
      Schema.Literals(["idle", "running"]),
      "`running` while the agent works.",
    ),
    archived: Schema.Boolean,
    projectId: Schema.String,
    parentThreadId: Schema.NullOr(Schema.String),
    createdAt: Schema.String,
    lastActivityAt: Schema.NullOr(Schema.String),
    access: described(
      Schema.Literals(["owner", "contribute", "view"]),
      "The caller's access: their own, or a workspace member's share.",
    ),
  }),
  "A Thread's details.",
);

export const ThreadTextBlock = named(
  "ThreadTextBlock",
  Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
  "A text block in a message.",
);
export const ThreadThinkingBlock = named(
  "ThreadThinkingBlock",
  Schema.Struct({ type: Schema.Literal("thinking"), thinking: Schema.String }),
  "The agent's reasoning, when the model shows it.",
);
export const ThreadToolUseBlock = named(
  "ThreadToolUseBlock",
  Schema.Struct({
    type: Schema.Literal("tool_use"),
    id: Schema.String,
    name: Schema.String,
    input: Json,
  }),
  "A tool call the agent made. Inputs over 4,000 characters of JSON are cut.",
);
export const ThreadToolResultBlock = named(
  "ThreadToolResultBlock",
  Schema.Struct({
    type: Schema.Literal("tool_result"),
    toolUseID: Schema.String,
    status: Schema.Literals(["done", "error", "running"]),
    output: optional(Json),
  }),
  "A tool call's result. dx keeps it in the assistant message, right after its `tool_use`. Outputs over 4,000 characters of JSON come as `{ truncated: true, preview }`.",
);
export const ThreadMessageAuthor = named(
  "ThreadMessageAuthor",
  Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("person"),
      userId: Schema.String,
      name: Schema.String,
    }),
    Schema.Struct({
      kind: Schema.Literal("plugin"),
      pluginId: Schema.String,
      name: Schema.String,
    }),
    Schema.Struct({ kind: Schema.Literal("thread"), threadId: Schema.String }),
    Schema.Struct({
      kind: Schema.Literal("automation"),
      automation: Schema.String,
    }),
  ]),
  "Who wrote a user message: a person, a plugin (this one or another), another of the owner's Threads, or an automation (a schedule, GitHub subscription, artifact, or webhook).",
);
export const ThreadUserMessage = named(
  "ThreadUserMessage",
  Schema.Struct({
    role: Schema.Literal("user"),
    id: Schema.String,
    createdAt: optional(Schema.String, "ISO 8601."),
    content: described(
      Schema.Array(ThreadTextBlock),
      "The text, without dx's author tag; each block at most 32,000 characters.",
    ),
    author: optional(ThreadMessageAuthor),
    note: optional(
      Schema.Literal(true),
      "Chat between people, or a plugin's note: recorded without a model call.",
    ),
  }),
);
export const ThreadAssistantMessage = named(
  "ThreadAssistantMessage",
  Schema.Struct({
    role: Schema.Literal("assistant"),
    id: Schema.String,
    createdAt: optional(Schema.String),
    stopReason: optional(
      Schema.Literals(["end_turn", "tool_use", "cancelled"]),
      "Absent while the reply is still streaming.",
    ),
    content: Schema.Array(
      Schema.Union([
        ThreadTextBlock,
        ThreadThinkingBlock,
        ThreadToolUseBlock,
        ThreadToolResultBlock,
      ]),
    ),
  }),
);
export const ThreadMessage = named(
  "ThreadMessage",
  Schema.Union([ThreadUserMessage, ThreadAssistantMessage]),
  "A message in a Thread.",
);
export const ThreadMessagesOptions = named(
  "ThreadMessagesOptions",
  Schema.Struct({
    from: optional(
      Schema.Literals(["start", "end"]),
      "Where to count from; `end` (the default) reads the latest messages.",
    ),
    offset: optional(
      Schema.Number,
      `Messages to skip from \`from\`, at most ${PLUGIN_LIMITS["threads.messages"].maxOffset.toLocaleString("en-US")}. Defaults to 0.`,
    ),
    limit: optional(
      Schema.Number,
      `Defaults to ${PLUGIN_LIMITS["threads.messages"].defaultMessages}, at most ${PLUGIN_LIMITS["threads.messages"].messages}.`,
    ),
    roles: optional(Schema.Array(Schema.Literals(["user", "assistant"]))),
  }),
);

// ─── Commands ───
export const ShellResult = named(
  "ShellResult",
  Schema.Struct({
    exitCode: Schema.Number,
    stdout: Schema.String,
    stderr: Schema.String,
    timedOut: described(
      Schema.Boolean,
      "The command ran past its time limit; dx stopped it (exit code 124).",
    ),
    truncated: described(
      Schema.Boolean,
      "stdout or stderr was longer than `SHELL_OUTPUT_BYTES`. A cut stream also loses its last few KB, so a secret the cut split in half never shows unmasked.",
    ),
  }),
  "A finished command. It resolves also when the command exits non-zero.",
);
export const PluginExecOptions = named(
  "PluginExecOptions",
  Schema.Struct({
    cwd: optional(
      textOfAtMost(
        PLUGIN_LIMITS.exec.cwdChars,
        "A folder in the Thread's checkout, relative to it; the checkout by default.",
      ),
    ),
    timeoutMs: optional(
      Schema.Number,
      `${PLUGIN_LIMITS.exec.minTimeoutMs.toLocaleString("en-US")} to \`SHELL_MAX_TIMEOUT_MS\`; \`SHELL_DEFAULT_TIMEOUT_MS\` by default.`,
    ),
  }),
);

// ─── The person in the Thread ───
export const PluginQuickActionSpec = named(
  "PluginQuickActionSpec",
  Schema.Union([
    Schema.Struct({
      label: Schema.String,
      action: Schema.Literals(["send-message", "copy"]),
      args: Schema.Struct({ text: Schema.String }),
    }),
    Schema.Struct({
      label: Schema.String,
      action: Schema.Literal("open-url"),
      args: Schema.Struct({ url: Schema.String }),
    }),
    Schema.Struct({
      label: Schema.String,
      action: Schema.Literal("run-command"),
      args: Schema.Struct({ command: Schema.String }),
    }),
  ]),
  "What a quick action button does: send `text` as the person's next message, copy `text`, open an https `url` in a new tab, or run one of this plugin's palette commands by id.",
);
export const PluginNoticeLevel = named(
  "PluginNoticeLevel",
  Schema.Literals(["info", "success", "warning", "error"]),
);

const promptFields = {
  title: described(Schema.String, "At most 120 characters."),
  message: optional(
    Schema.String,
    "Plain text under the title, at most 2,000 characters.",
  ),
  timeoutSeconds: optional(
    Schema.Number,
    "How long to wait, in seconds: 300 by default, at most 1,800. When nobody answers in time the prompt resolves `null`. The handler's or tool's own time limit stops while a prompt waits.",
  ),
};
const confirmFields = {
  ...promptFields,
  confirmLabel: optional(Schema.String, "At most 40 characters each."),
  cancelLabel: optional(Schema.String),
  destructive: optional(
    Schema.Boolean,
    "Draws the confirm button as a destructive action.",
  ),
};
export const PluginPromptOptions = named(
  "PluginPromptOptions",
  Schema.Struct(promptFields),
);
export const PluginPromptField = named(
  "PluginPromptField",
  Schema.Struct({
    key: described(Schema.String, "The key the edited value comes back under."),
    label: Schema.String,
    value: described(
      Schema.String,
      "The value shown for editing, at most 4,000 characters.",
    ),
    multiline: optional(Schema.Boolean),
  }),
  "A value the person may edit before confirming.",
);
export const PluginConfirmOptions = named(
  "PluginConfirmOptions",
  Schema.Struct(confirmFields),
);
export const PluginConfirmWithFieldsOptions = named(
  "PluginConfirmWithFieldsOptions",
  Schema.Struct({
    ...confirmFields,
    fields: described(
      Schema.Array(PluginPromptField),
      "Up to 8 values the person may edit before confirming.",
    ),
  }),
);
export const PluginInputOptions = named(
  "PluginInputOptions",
  Schema.Struct({
    ...promptFields,
    placeholder: optional(Schema.String),
    defaultValue: optional(Schema.String),
    multiline: optional(Schema.Boolean),
    secret: optional(
      Schema.Boolean,
      "Only the Thread's owner may answer, the field hides what they type, and dx clears the answer once the plugin has read it.",
    ),
  }),
);
export const PluginSelectChoice = named(
  "PluginSelectChoice",
  Schema.Struct({
    value: described(
      Schema.String,
      "What `select` resolves to, at most 200 characters.",
    ),
    label: described(Schema.String, "At most 120 characters."),
    description: optional(Schema.String, "At most 300 characters."),
  }),
);
export const PluginSelectOptions = named(
  "PluginSelectOptions",
  Schema.Struct({
    ...promptFields,
    options: described(
      Schema.Array(PluginSelectChoice),
      "1 to 20 choices, each with its own value.",
    ),
  }),
);

// ─── Agents ───
export const PluginAgentRunOptions = named(
  "PluginAgentRunOptions",
  Schema.Struct({
    timeoutMs: optional(
      Schema.Number,
      "How long to wait for its answer, in milliseconds: 10 minutes by default, at most 30. A timeout rejects the call but leaves the Thread running. The calling tool's own time limit stops while it waits.",
    ),
    title: optional(
      Schema.String,
      "The new Thread's title. Omitted, dx names it from the message.",
    ),
  }),
);
export const PluginAgentRunResult = named(
  "PluginAgentRunResult",
  Schema.Struct({
    threadId: described(
      Schema.String,
      "The Thread the agent ran in, a child of the calling Thread.",
    ),
    text: described(Schema.String, "The agent's final answer."),
  }),
);

// ─── Notifying people, and asks ───
const NotifyChannel = described(
  Schema.String,
  "`email`, `push`, or a kind a plugin declares, such as `phone` or `slack`.",
);

export const DeliveryOutcome = named(
  "DeliveryOutcome",
  Schema.Literals(["picked_up", "voicemail", "not_answered", "failed"]),
  "How a delivery on a channel ended: `picked_up` (a person picked up), `voicemail` (a machine did), `not_answered` (rang out, busy, rejected), or `failed`. A pickup is not an answer to an ask: pressing a key is. `answered`, the name before asks, still means `picked_up`.",
);
export const AskState = named(
  "AskState",
  Schema.Literals(["open", "answered", "closed", "expired"]),
  "`open` until the first answer (`answered`), the sender closing it (`closed`), or its maximum life of 24 hours passing (`expired`).",
);
export const AskAnswerChannel = named(
  "AskAnswerChannel",
  Schema.Literals(["phone", "push", "email", "web", "sender"]),
  "Where a person answered: `sender` when the asking plugin answered for them.",
);
export const AskChoice = named(
  "AskChoice",
  Schema.Struct({ id: Schema.String, label: Schema.String }),
  'One way to answer an ask. Version 1 offers one: `{ id: "acknowledge", label: "Acknowledge" }`.',
);
export const AskInfo = named(
  "AskInfo",
  Schema.Struct({
    id: described(
      Schema.String,
      "The sender's own id for it, as passed to `send({ ask: { id } })`.",
    ),
    threadId: Schema.String,
    state: AskState,
    choices: Schema.Array(AskChoice),
    deadline: optional(
      Schema.String,
      "When `ask.deadline` fires, if the sender set one (ISO 8601).",
    ),
    expiresAt: described(
      Schema.String,
      "When it expires on its own: 24 hours after it opened.",
    ),
    createdAt: Schema.String,
    answer: optional(
      Schema.Struct({
        userId: Schema.String,
        choice: Schema.String,
        channel: AskAnswerChannel,
        at: Schema.String,
      }),
    ),
    closedAt: optional(Schema.String),
    people: described(
      Schema.Array(
        Schema.Struct({
          userId: Schema.String,
          notifications: Schema.Array(
            Schema.Struct({
              notificationId: Schema.String,
              createdAt: Schema.String,
              deliveries: Schema.Array(
                Schema.Struct({
                  channel: NotifyChannel,
                  status: Schema.Literals(["sent", "failed"]),
                  outcome: optional(DeliveryOutcome),
                  outcomeAt: optional(Schema.String),
                }),
              ),
            }),
          ),
        }),
      ),
      "Who may answer, and every notification the ask sent them.",
    ),
  }),
  "An ask, as `ctx.asks.get` reads it: what dx holds is the truth.",
);
export const NotificationReach = named(
  "NotificationReach",
  Schema.Struct({
    userId: Schema.String,
    notificationId: optional(
      Schema.String,
      "Their notification, which `notification.outcome` and `ctx.asks.get` name. Absent for a duplicate.",
    ),
    duplicate: optional(
      Schema.Literal(true),
      "They already had this `key`: nothing new was sent.",
    ),
    attempted: Schema.Array(
      Schema.Struct({
        channel: NotifyChannel,
        status: Schema.Literals(["sent", "failed"]),
      }),
    ),
    notReached: described(
      Schema.Array(
        Schema.Struct({ channel: NotifyChannel, reason: Schema.String }),
      ),
      'Channels that could not try, and why: "no phone number", "turned off".',
    ),
  }),
);
