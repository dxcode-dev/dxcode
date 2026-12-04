import { parseMessageAuthor } from "@dx/api";
import {
  CLAUDE_CODE_DEFAULT_EFFORT,
  CLAUDE_CODE_PROVIDER_ID,
  type ClaudePlanReading,
  claudeCodeEffort,
  claudePlanBlockedUntil,
  claudePlanLimitText,
  claudePlanUsesExtraUsage,
} from "@dx/domain";
import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type Context,
  createAssistantMessageEventStream,
  createProvider,
  getCurrentSystemPrompt,
  type JsonObject,
  type Model,
  type SimpleStreamOptions,
  type Usage,
} from "@earendil-works/pi-ai";
import type {
  getModelInvocationContext,
  Sandbox,
  SelectContextAttachments,
  SelectContextMessages,
} from "@flue/runtime";
import { claudeCodeExecutor } from "../executor/sandbox.js";
import { claudeCodeLogger } from "../logging.js";
import {
  CLAUDE_CODE_API,
  CLAUDE_CODE_SMALL_MODEL,
  catalogProviderModels,
} from "../models/models.js";
import { classifyRunFailure, markRunFailure } from "../runtime/run-failure.js";
import {
  claudeCodeTitleInput,
  sanitizeGeneratedTitle,
} from "../threads/dx-title-agent.js";
import {
  answerUnofferedClaudeCodeDxCalls,
  claudeCodeDxToolList,
  deliverClaudeCodeDxToolResults,
} from "./dx-tools.js";
import { type ClaudePlanAccess, claudePlanBlockedCause } from "./plan.js";
import { claudeCodeRuns, forgetClaudeCodeThread } from "./runs.js";
import type { ClaudeCodeBlock, ClaudeCodeSegment } from "./stream.js";
import {
  claudeCodeToolGate,
  claudeCodeToolResultObserver,
} from "./tool-gate.js";
import { CLAUDE_CODE_SUBAGENT_TOOLS, mirroredToolCall } from "./tools.js";
import {
  type ClaudeCodeInputBlock,
  type ClaudeCodeRepositorySkill,
  type ClaudeCodeRun,
  claudeCodeAnswer,
  claudeCodeRunKey,
  claudeCodeTurnEnd,
  forgetClaudeCodeSession,
  forkClaudeCodeSession,
} from "./workspace-run.js";

const ALREADY_FINISHED = "Claude Code already finished this request.";

/**
 * A failure's text stamped with its class, which Flue's retry policy reads
 * (see `runtime/run-failure.ts`); text a layer below already stamped keeps
 * its stamp. A failure Flue retries keeps Claude's own detail; one the
 * person must act on says what to do.
 */
const stamped = (message: string) => {
  if (/\(dx_failure:/.test(message)) return message;
  const failure = classifyRunFailure({ message });
  return markRunFailure(failure.retryable ? { ...failure, message } : failure);
};

/** Claude's process went with its sandbox: a platform reset, retried. */
const PROCESS_LOST = markRunFailure({
  class: "platform",
  code: "CLAUDE_CODE_PROCESS_LOST",
  message: "Claude Code stopped responding.",
  retryable: true,
});

/**
 * The `claude-code` Flue provider. A model call does not reach a model API:
 * it starts (or rejoins) the Claude Code CLI run for the newest user input
 * and streams the run's next segment as one assistant message. Flue keeps
 * history, streaming, Stop, and settlement; Claude keeps its own session.
 */
export interface ClaudeCodeProviderDeps {
  readonly invocation: typeof getModelInvocationContext;
  readonly sandbox: (threadId: string) => Promise<Sandbox>;
  readonly credential: (
    threadId: string,
    submissionId: string,
    canonical: string,
  ) => Promise<{ readonly token: string; readonly plan: ClaudePlanAccess }>;
  /**
   * Records plan limits the run reported, read at `observedAt` (epoch
   * seconds); answers with the plan's current extra usage choice. Throws
   * when the reading could not be recorded.
   */
  readonly recordUsage: (
    threadId: string,
    submissionId: string,
    canonical: string,
    reading: ClaudePlanReading,
    observedAt: number,
  ) => Promise<ClaudePlanAccess>;
  /**
   * A new Thread's pending title, which Claude Code answers once the first
   * run has started (see \`titleThread\`).
   */
  readonly title?: {
    /** The owner while the title is pending; undefined otherwise. */
    readonly pendingOwner: (threadId: string) => Promise<string | undefined>;
    /** Ends the pending state with the title, or undefined for the fallback. */
    readonly store: (
      threadId: string,
      owner: string,
      title: string | undefined,
    ) => Promise<void>;
  };
}

/**
 * Each Thread's latest known plan choice. A turn's later model calls rejoin
 * its run without fetching the credential, so they start from this one.
 */
const knownPlans = new Map<string, ClaudePlanAccess>();
const KNOWN_PLANS = 500;

/**
 * Resets what this isolate keeps for a Thread at a submission's start: its
 * sandbox handle, its run readers with their read failures, and its plan
 * choice, so nothing a failed submission left behind fails the next one.
 */
export const resetClaudeCodeThreadState = (threadId: string) => {
  forgetClaudeCodeThread(threadId);
  knownPlans.delete(threadId);
};

const rememberPlan = (threadId: string, plan: ClaudePlanAccess) => {
  knownPlans.delete(threadId);
  knownPlans.set(threadId, plan);
  if (knownPlans.size > KNOWN_PLANS)
    for (const key of [...knownPlans.keys()].slice(
      0,
      knownPlans.size - KNOWN_PLANS,
    ))
      knownPlans.delete(key);
};

/**
 * DxAgent's Claude Code prompt for each Thread, and the person's own
 * instructions from dx Settings, from its latest render.
 */
const prompts = new Map<
  string,
  {
    readonly prompt: string;
    readonly personalInstructions: string;
    readonly repositorySkills: ReadonlyArray<ClaudeCodeRepositorySkill>;
    /** A plugin agent's Thread keeps only these of Claude's own tools. */
    readonly builtInTools?: ReadonlyArray<string>;
  }
>();

export const rememberClaudeCodePrompt = (
  threadId: string,
  prompt: string,
  personalInstructions: string,
  /** Skills of the repository's plugins this submission loads. */
  repositorySkills: ReadonlyArray<ClaudeCodeRepositorySkill> = [],
  /** Claude's own tools to keep, for a plugin agent's tool list. */
  builtInTools?: ReadonlyArray<string>,
) => {
  prompts.set(threadId, {
    prompt,
    personalInstructions,
    repositorySkills,
    ...(builtInTools === undefined ? {} : { builtInTools }),
  });
};

/** A failed recording is tried again after these delays, in milliseconds. */
const RECORD_RETRY_DELAYS = [250, 1_000];

/**
 * Titles a new Thread with one \`claude -p\` answer beside its first run: the
 * Claude plan is used only through the Claude Code CLI, and the workspace is
 * already up for the run. The run's credential is reused, so a plan that is
 * used up (with extra usage off) never gets this far. Never rejects.
 */
const titleThread = async (
  deps: ClaudeCodeProviderDeps,
  threadId: string,
  sandbox: Sandbox,
  token: string,
  anchor: UserMessage,
  record: (reading: ClaudePlanReading, observedAt: number) => void,
) => {
  const titles = deps.title;
  const input = claudeCodeTitleInput(
    typeof anchor.content === "string"
      ? anchor.content
      : anchor.content
          .flatMap((block) => (block.type === "text" ? [block.text] : []))
          .join("\n"),
  );
  if (titles === undefined || input === undefined) return;
  try {
    const owner = await titles.pendingOwner(threadId);
    if (owner === undefined) return;
    const started = Date.now();
    const answer = await claudeCodeAnswer(sandbox, {
      model: CLAUDE_CODE_SMALL_MODEL,
      token,
      input,
    });
    if (answer.reading !== undefined) record(answer.reading, answer.readingAt);
    const title =
      answer.text === undefined
        ? undefined
        : sanitizeGeneratedTitle(answer.text);
    if (title === undefined)
      claudeCodeLogger.warn("Claude Code thread title was unusable.", {
        event: "claude_code_title_failed",
        threadId,
      });
    else
      claudeCodeLogger.info("Claude Code thread title answered.", {
        event: "claude_code_title_generated",
        threadId,
        durationMs: Date.now() - started,
      });
    await titles.store(threadId, owner, title);
  } catch (error) {
    claudeCodeLogger.warn("Claude Code thread title failed.", {
      event: "claude_code_title_failed",
      threadId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
};

const usage = (segment?: ClaudeCodeSegment): Usage => {
  const input = segment?.usage.input ?? 0;
  const output = segment?.usage.output ?? 0;
  const cacheRead = segment?.usage.cacheRead ?? 0;
  const cacheWrite = segment?.usage.cacheWrite ?? 0;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: input + output + cacheRead + cacheWrite,
    // The owner's Claude plan pays; dx records no cost.
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
};

type Content = AssistantMessage["content"][number];

const contentFor = (block: ClaudeCodeBlock): Content => {
  switch (block.type) {
    case "text":
      return { type: "text", text: block.text };
    case "thinking":
      return {
        type: "thinking",
        thinking: block.thinking,
        ...(block.signature === undefined
          ? {}
          : { thinkingSignature: block.signature }),
      };
    case "toolCall": {
      const call = mirroredToolCall(block.name, block.input ?? {});
      return {
        type: "toolCall",
        id: block.id,
        name: call.name,
        arguments: call.arguments as JsonObject,
      };
    }
  }
};

/**
 * Emits one segment as pi-ai events, sending only what is new since the
 * last update, so a segment read live and one read after a restart produce
 * the same message.
 */
class SegmentEmitter {
  #started = false;
  /** Characters of each block already sent; -1 once the block has ended. */
  readonly #sent: number[] = [];

  constructor(
    private readonly model: Model<Api>,
    private readonly push: (event: AssistantMessageEvent) => void,
  ) {}

  message(
    source: ClaudeCodeSegment | undefined,
    stopReason: AssistantMessage["stopReason"],
    blocks = this.#sent.length,
  ): AssistantMessage {
    const segment = this.#view(source);
    return {
      role: "assistant",
      content: (segment?.blocks ?? []).slice(0, blocks).map(contentFor),
      api: this.model.api,
      provider: this.model.provider,
      model: this.model.id,
      usage: usage(segment),
      stopReason,
      timestamp: Date.now(),
    };
  }

  /** A leading text block dx adds before Claude's own content. */
  prefix: ClaudeCodeBlock | undefined;

  #view(segment: ClaudeCodeSegment | undefined): ClaudeCodeSegment | undefined {
    if (this.prefix === undefined || segment === undefined) return segment;
    return { ...segment, blocks: [this.prefix, ...segment.blocks] };
  }

  update(source: ClaudeCodeSegment, final: boolean) {
    const segment = this.#view(source) ?? source;
    if (!this.#started) {
      this.#started = true;
      this.push({
        type: "start",
        partial: this.message(source, "pending", 0),
      });
    }
    segment.blocks.forEach((block, index) => {
      const closed = final || index < segment.blocks.length - 1;
      if (this.#sent[index] === -1) return;
      if (this.#sent[index] === undefined) {
        this.#sent[index] = 0;
        const partial = this.message(source, "pending", index + 1);
        if (block.type === "text")
          this.push({ type: "text_start", contentIndex: index, partial });
        else if (block.type === "thinking")
          this.push({ type: "thinking_start", contentIndex: index, partial });
        else
          this.push({ type: "toolcall_start", contentIndex: index, partial });
      }
      const body =
        block.type === "text"
          ? block.text
          : block.type === "thinking"
            ? block.thinking
            : block.json;
      const sent = this.#sent[index] ?? 0;
      if (body.length > sent) {
        const partial = this.message(source, "pending", index + 1);
        const delta = body.slice(sent);
        this.#sent[index] = body.length;
        if (block.type === "text")
          this.push({
            type: "text_delta",
            contentIndex: index,
            delta,
            partial,
          });
        else if (block.type === "thinking")
          this.push({
            type: "thinking_delta",
            contentIndex: index,
            delta,
            partial,
          });
        else
          this.push({
            type: "toolcall_delta",
            contentIndex: index,
            delta,
            partial,
          });
      }
      const complete =
        block.type === "toolCall" ? block.complete || final : closed;
      if (!complete) return;
      this.#sent[index] = -1;
      const partial = this.message(source, "pending", index + 1);
      if (block.type === "text")
        this.push({
          type: "text_end",
          contentIndex: index,
          content: block.text,
          partial,
        });
      else if (block.type === "thinking")
        this.push({
          type: "thinking_end",
          contentIndex: index,
          content: block.thinking,
          partial,
        });
      else {
        const toolCall = contentFor(block);
        if (toolCall.type === "toolCall")
          this.push({
            type: "toolcall_end",
            contentIndex: index,
            toolCall,
            partial,
          });
      }
    });
  }
}

const inputBlocks = (messages: Context["messages"]): ClaudeCodeInputBlock[] =>
  messages.flatMap((message): ClaudeCodeInputBlock[] => {
    if (message.role !== "user") return [];
    if (typeof message.content === "string")
      return [{ type: "text", text: message.content }];
    return message.content.map((block) =>
      block.type === "text"
        ? { type: "text", text: block.text }
        : {
            type: "image",
            source: {
              type: "base64",
              media_type: block.mimeType,
              data: block.data,
            },
          },
    );
  });

type UserMessage = Extract<Context["messages"][number], { role: "user" }>;

const firstText = (message: Context["messages"][number]) =>
  message.role !== "user"
    ? undefined
    : typeof message.content === "string"
      ? message.content
      : message.content.find((block) => block.type === "text")?.text;

/**
 * A message a person edited into the place of an earlier one, or the first
 * after they deleted one: dx rewound the conversation, so Claude's session
 * remembers turns that are gone.
 */
const isEditedMessage = (message: Context["messages"][number]) => {
  const tag = parseMessageAuthor(firstText(message) ?? "");
  return tag.edited === true || tag.rewound === true;
};

/**
 * The Thread changed its model and another model answered after Claude Code
 * last did: Claude's session lacks those turns, so the turn starts a new
 * session told the whole conversation. A Thread that only ever ran Claude
 * Code keeps resuming its session.
 */
const answeredByAnotherModel = (messages: Context["messages"]) => {
  const last = messages.findLast(
    (message) =>
      message.role === "assistant" &&
      message.stopReason !== "error" &&
      message.stopReason !== "aborted",
  );
  return (
    last !== undefined &&
    last.role === "assistant" &&
    last.api !== CLAUDE_CODE_API
  );
};

/** The most of the earlier conversation a new session is given. */
const EARLIER_CONVERSATION_CHARS = 60_000;
/** The most of one tool result or call a new session is given. */
const EARLIER_TOOL_CHARS = 600;

const shorten = (text: string, limit: number) =>
  text.length <= limit ? text : `${text.slice(0, limit)} …`;

/** One message as the earlier conversation gives it to a new session. */
const earlierEntries = (message: Context["messages"][number]): string[] => {
  if (message.role === "user") {
    if (isLifecycleSignal(message)) return [];
    const text =
      typeof message.content === "string"
        ? message.content
        : message.content
            .map((block) => (block.type === "text" ? block.text : "[image]"))
            .join("\n");
    return [`User: ${text.trim()}`];
  }
  if (message.role === "assistant")
    return message.content.flatMap((block): string[] =>
      block.type === "text" && block.text.trim() !== ""
        ? [`Assistant: ${block.text.trim()}`]
        : block.type === "toolCall"
          ? [
              `Assistant used ${block.name}: ${shorten(JSON.stringify(block.arguments), EARLIER_TOOL_CHARS)}`,
            ]
          : [],
    );
  if (message.role !== "toolResult") return [];
  const output = message.content
    .map((block) => (block.type === "text" ? block.text : "[image]"))
    .join("\n")
    .trim();
  return [
    `${message.isError ? "Tool error" : "Tool result"}: ${shorten(output, EARLIER_TOOL_CHARS)}`,
  ];
};

/**
 * The conversation before this turn, for a new Claude session: one that
 * replaced a lost one, or one an edit started. Messages, Claude's tool calls
 * and their results as Flue recorded them, oldest first, long tool output
 * shortened, and the oldest part dropped past a budget. Undefined when the
 * turn is the Thread's first.
 */
const earlierConversation = (messages: Context["messages"]) => {
  const entries = messages.flatMap(earlierEntries);
  if (entries.length === 0) return undefined;
  let text = entries.join("\n\n");
  if (text.length > EARLIER_CONVERSATION_CHARS)
    text = `[Earlier messages omitted.]\n\n${text.slice(-EARLIER_CONVERSATION_CHARS)}`;
  return `<earlier_conversation>\nThis Thread's conversation before this message, oldest first, which this Claude Code session did not see. Long tool output is shortened.\n\n${text}\n</earlier_conversation>\n\n`;
};

/** FNV-1a, enough to tell two user messages with one timestamp apart. */
const fingerprint = (value: string) => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16);
};

/**
 * A user turn's identity: its anchoring user message, stable across Flue
 * retries, resumes, and Durable Object restarts, unlike the submission.
 */
const turnKey = (anchor: UserMessage) =>
  claudeCodeRunKey(
    `t${anchor.timestamp}-${fingerprint(
      typeof anchor.content === "string"
        ? anchor.content
        : anchor.content
            .map((block) => (block.type === "text" ? block.text : "[image]"))
            .join("\n"),
    )}`,
  );

/**
 * Flue records a submission's own outcome (an abort, a failure) as a
 * `submission_*` signal in the conversation. It is not input: a Retry after
 * one continues the interrupted turn. Nor is Flue's narration of a change
 * to the agent's tools or instructions between tool calls (`resources`,
 * `instructions`, `environment`), such as a draft plugin's tool loaded
 * mid-turn: Claude Code learns of a tool from the dx tool bridge's
 * `tools/list_changed`, and the turn goes on. Other signals, such as plugin
 * deliveries, are input like a user message.
 */
const isLifecycleSignal = (message: Context["messages"][number]) => {
  if (message.role !== "user") return false;
  const first =
    typeof message.content === "string"
      ? message.content
      : message.content.find((block) => block.type === "text")?.text;
  const start = first?.trimStart() ?? "";
  return (
    start.startsWith('<signal type="submission_') ||
    start.startsWith('<signal type="resources"') ||
    start.startsWith('<signal type="instructions"') ||
    start.startsWith('<signal type="environment"')
  );
};

/** A submission's own outcome: an abort or a failure ended an attempt. */
const isSubmissionSignal = (message: Context["messages"][number]) => {
  if (message.role !== "user") return false;
  const first =
    typeof message.content === "string"
      ? message.content
      : message.content.find((block) => block.type === "text")?.text;
  return first?.trimStart().startsWith('<signal type="submission_') === true;
};

/**
 * Whether an assistant message is one of Claude's segments that Flue ran
 * the tools of. A failed or stopped call's message is not, though an
 * explicit resume returns it to the context as a stop (Flue's
 * `resumeFailedAssistant`): the run is still on that segment. A final stop
 * ends the turn, so no later call follows it.
 */
const isRecordedSegment = (message: Context["messages"][number]) =>
  message.role === "assistant" &&
  (message.stopReason === "toolUse" ||
    message.content.some((block) => block.type === "toolCall"));

/**
 * Where this call sits: new user input after the last assistant message
 * starts a turn; otherwise Flue continues the turn after tool results and
 * wants its next segment. `previous` is the turn new input interrupts, with
 * how many of its segments Flue recorded.
 */
const isInput = (message: Context["messages"][number]) =>
  message.role === "user" && !isLifecycleSignal(message);

/**
 * Where the latest turn starts: its newest user input, and the last
 * assistant message before it. Everything after that message is the input
 * Claude is given; the rest is in Claude's own session already.
 */
const turnBounds = (messages: Context["messages"]) => {
  const lastUser = messages.findLastIndex(isInput);
  return {
    lastUser,
    turnStart: messages.findLastIndex(
      ({ role }, index) => role === "assistant" && index < lastUser,
    ),
  };
};

/**
 * The context messages whose images Flue loads for a call: the latest
 * turn's user input, the only images Claude Code is sent. Claude's session
 * already holds every earlier image, and the transcript reads them from
 * Flue's attachment route, so loading them would only hold a long Thread's
 * whole history of screenshots in the Durable Object's memory.
 */
export const claudeCodeContextAttachments: SelectContextAttachments = (
  messages,
) => {
  const context = messages as Context["messages"];
  const { turnStart } = turnBounds(context);
  return context.map(
    (message, index) => index > turnStart && message.role === "user",
  );
};

/**
 * Where the messages Claude Code reads begin: the turn before the latest
 * one, which tells whether an edit or a model switch starts a new session,
 * and as much earlier conversation as a new session is given
 * (`EARLIER_CONVERSATION_CHARS`), from a user message. Claude's session holds
 * the rest, so Flue lets its settled messages leave the Durable Object's
 * memory instead of holding a long Thread's whole history (#3039).
 */
export const claudeCodeContextMessages: SelectContextMessages = (messages) => {
  const context = messages as Context["messages"];
  const { turnStart } = turnBounds(context);
  const previousInput = context.findLastIndex(
    (message, index) => isInput(message) && index <= turnStart,
  );
  // The entries joined with blank lines: one separator fewer than entries.
  let chars = -2;
  let index = turnStart;
  for (; index >= 0 && chars < EARLIER_CONVERSATION_CHARS; index -= 1) {
    const message = context[index];
    if (message !== undefined)
      for (const entry of earlierEntries(message)) chars += entry.length + 2;
  }
  if (chars < EARLIER_CONVERSATION_CHARS) return 0;
  // From the user message at or before the budget's first message.
  const budgetStart = context.findLastIndex(
    (message, at) => isInput(message) && at <= index + 1,
  );
  return Math.max(0, Math.min(budgetStart, previousInput));
};

/**
 * The errors Flue recorded for Claude's subagent calls after its last
 * segment, as a note for the attempt that replaces a stopped one. dx stops
 * Claude when it cannot answer a subagent's dx call (#2282); the resumed
 * session only shows that Agent call as interrupted, so without the note
 * Claude would start the same subagent again.
 */
const subagentFailureNote = (
  messages: Context["messages"],
): ClaudeCodeInputBlock[] => {
  const lastAssistant = messages.findLastIndex(
    ({ role }) => role === "assistant",
  );
  const failures = messages
    .slice(lastAssistant + 1)
    .flatMap((message) =>
      message.role === "toolResult" &&
      message.isError &&
      CLAUDE_CODE_SUBAGENT_TOOLS.has(message.toolName)
        ? [
            `- ${message.toolName} (${message.toolCallId}): ${message.content
              .flatMap((block) => (block.type === "text" ? [block.text] : []))
              .join("\n")}`,
          ]
        : [],
    );
  return failures.length === 0
    ? []
    : [
        {
          type: "text",
          text: `dx stopped your previous attempt at this turn. These subagent calls failed and returned nothing:\n${failures.join("\n")}`,
        },
      ];
};

const position = (context: Context) => {
  const messages = context.messages;
  const { lastUser, turnStart } = turnBounds(messages);
  const lastAssistant = messages.findLastIndex(
    ({ role }) => role === "assistant",
  );
  const pending =
    lastUser > lastAssistant
      ? messages.slice(lastAssistant + 1).filter(isInput)
      : [];
  const segment = messages.slice(lastUser + 1).filter(isRecordedSegment).length;
  const anchor = messages[lastUser];
  // The input that started this turn: everything after the turn before it.
  const turnInput = messages.slice(turnStart + 1, lastUser + 1).filter(isInput);
  // Segments Flue recorded before the latest interruption of this turn.
  const interruption = messages.findLastIndex(
    (message, index) => index > lastUser && isSubmissionSignal(message),
  );
  const interruptedAt =
    interruption < 0
      ? undefined
      : messages.slice(lastUser + 1, interruption).filter(isRecordedSegment)
          .length;
  const previousIndex =
    pending.length === 0
      ? -1
      : messages.findLastIndex(
          (message, index) => isInput(message) && index < lastAssistant,
        );
  const previousAnchor = messages[previousIndex];
  const last = messages[lastAssistant];
  return {
    pending,
    turnInput,
    segment,
    anchor: anchor?.role === "user" ? anchor : undefined,
    interruptedAt,
    previous:
      previousAnchor?.role === "user"
        ? {
            anchor: previousAnchor,
            // Claude's result ended it, and no failure or Stop followed.
            finished:
              last?.role === "assistant" &&
              last.stopReason === "stop" &&
              !messages.slice(lastAssistant + 1).some(isSubmissionSignal),
            /** Tool calls Flue recorded for it, in order. */
            calls: messages
              .slice(previousIndex + 1, lastAssistant + 1)
              .flatMap((message) =>
                message.role === "assistant"
                  ? message.content.flatMap((block) =>
                      block.type === "toolCall" ? [block.id] : [],
                    )
                  : [],
              ),
          }
        : undefined,
  };
};

const describeToolCall = (
  block: Extract<ClaudeCodeBlock, { type: "toolCall" }>,
) => {
  const input = block.input ?? {};
  const detail =
    typeof input.command === "string"
      ? `\`${input.command.split("\n")[0]?.slice(0, 120)}\``
      : typeof input.file_path === "string"
        ? input.file_path
        : typeof input.description === "string"
          ? input.description
          : "";
  return detail === "" ? block.name : `${block.name} ${detail}`;
};

/**
 * Work Claude did after the last segment Flue recorded for the interrupted
 * turn: it happened in the workspace and in Claude's session, so the new
 * turn's transcript names it. A run this isolate never read is read from
 * the chunk that names the last call Flue recorded.
 */
const unrecordedWork = async (
  run: ClaudeCodeRun,
  recorded: ReadonlyArray<string>,
): Promise<string | undefined> => {
  const last = run.unread ? recorded.at(-1) : undefined;
  const from = run.exited ? undefined : await run.stop(last);
  const reader = from === undefined ? run : run.readerFrom(from);
  await reader.poll();
  const known = new Set(recorded);
  const calls = reader.stream.segments
    .flatMap(({ blocks }) => blocks)
    .flatMap((block) =>
      block.type === "toolCall" && block.complete && !known.has(block.id)
        ? [describeToolCall(block)]
        : [],
    );
  if (calls.length === 0) return undefined;
  return `Before this message, Claude Code also ran: ${calls.join("; ")}.\n\n`;
};

/**
 * The model a Claude Code pin runs: the catalog's entry, or, for a Claude
 * id this isolate's catalog has not seen yet, the same shape under that id.
 * Undefined for an id that is not a Claude model.
 */
export const claudeCodeRuntimeModel = (
  modelId: string,
): Model<Api> | undefined => {
  if (!modelId.startsWith("claude-")) return undefined;
  const models = catalogProviderModels(CLAUDE_CODE_PROVIDER_ID);
  const known = models.find(({ id }) => id === modelId);
  const base = known ?? models[0];
  if (base === undefined) return undefined;
  return {
    ...base,
    ...(known === undefined ? { id: modelId, name: modelId } : {}),
    api: CLAUDE_CODE_API,
    // Claude Code compacts its own session; Flue must never summarize it.
    contextWindow: 0,
  };
};

export const createClaudeCodeProvider = (deps: ClaudeCodeProviderDeps) => {
  const models = catalogProviderModels(CLAUDE_CODE_PROVIDER_ID).map(
    (model) => ({
      ...model,
      // Claude Code compacts its own session; Flue must never summarize it.
      contextWindow: 0,
    }),
  );

  const streamSimple = (
    model: Model<Api>,
    context: Context,
    options?: SimpleStreamOptions,
  ) => {
    const events = createAssistantMessageEventStream();
    const emitter = new SegmentEmitter(model, (event) => events.push(event));
    const fail = (
      message: string,
      reason: "error" | "aborted",
      segment?: ClaudeCodeSegment,
    ) => {
      events.push({
        type: "error",
        reason,
        error: {
          ...emitter.message(segment, reason),
          errorMessage: reason === "error" ? stamped(message) : message,
        },
      });
      events.end();
    };
    const alreadyFinished = () => {
      const finished: ClaudeCodeSegment = {
        blocks: [{ type: "text", text: ALREADY_FINISHED }],
        usage: { input: 0, output: 1, cacheRead: 0, cacheWrite: 0 },
        stopReason: "stop",
      };
      emitter.update(finished, true);
      events.push({
        type: "done",
        reason: "stop",
        message: emitter.message(finished, "stop"),
      });
      events.end();
    };
    const signal = options?.signal;
    void (async () => {
      let run: ClaudeCodeRun | undefined;
      try {
        const invocation = deps.invocation();
        const scope = invocation?.scope;
        if (invocation === undefined || scope?.kind !== "prompt")
          throw new Error("Claude Code runs only for a Thread submission.");
        const threadId = invocation.instanceId;
        const { pending, turnInput, segment, anchor, previous, interruptedAt } =
          position(context);
        if (anchor === undefined)
          throw new Error("Claude Code needs a user message to answer.");
        const turn = turnKey(anchor);
        const sandbox = await deps.sandbox(threadId);
        await deliverClaudeCodeDxToolResults(context, sandbox);
        const attempts = await claudeCodeRuns.attempts(threadId, turn, sandbox);
        // An edited message must not resume Claude's session, which still
        // holds the turns the edit removed. It forks the session at the last
        // message of the turn before it, so the conversation it keeps
        // reaches Claude byte for byte and reads from the prompt cache. When
        // that point is unknown, or the message was the Thread's first, a
        // new session starts, told the conversation before it.
        const edited = pending.some(isEditedMessage);
        if (attempts.length === 0 && edited) {
          const kept =
            previous === undefined
              ? undefined
              : await claudeCodeTurnEnd(sandbox, turnKey(previous.anchor));
          if (kept === undefined) await forgetClaudeCodeSession(sandbox);
          else await forkClaudeCodeSession(sandbox, kept);
          claudeCodeLogger.info(
            "Claude Code rewinds its session for an edit.",
            {
              event: "claude_code_edit_rewind",
              threadId,
              way:
                kept !== undefined
                  ? "fork"
                  : previous === undefined
                    ? "first-message"
                    : "turn-end-unknown",
            },
          );
        }
        const turnStartsAt = context.messages.indexOf(
          pending[0] ?? turnInput[0] ?? anchor,
        );
        if (
          attempts.length === 0 &&
          !edited &&
          answeredByAnotherModel(
            context.messages.slice(0, Math.max(0, turnStartsAt)),
          )
        ) {
          await forgetClaudeCodeSession(sandbox);
          claudeCodeLogger.info(
            "Claude Code starts a new session after another model answered.",
            { event: "claude_code_model_switch_session", threadId },
          );
        }
        const earlier = earlierConversation(
          context.messages.slice(0, Math.max(0, turnStartsAt)),
        );
        let latest: { attempt: number; run: ClaudeCodeRun } | undefined;
        for (const candidate of [...attempts].reverse())
          if ((await candidate.run.base()) <= segment) {
            latest = candidate;
            break;
          }
        let relaunch = latest === undefined;
        let freshSession = false;
        if (latest !== undefined) {
          const existing = latest.run;
          await existing.settle();
          const local = segment - (await existing.base());
          const found = existing.stream.segments[local];
          const settled =
            found?.stopReason === "stop" || found?.stopReason === "toolUse";
          // An attempt from before the turn was stopped or failed is replaced,
          // even if its process has not finished exiting yet.
          const interrupted =
            interruptedAt !== undefined &&
            (await existing.base()) < interruptedAt;
          if (interrupted && !existing.exited) await existing.stop();
          // A run lost with its workspace's processes (a cold boot keeps only
          // files) never writes its exit marker; it counts as exited.
          if (!interrupted && !settled) await existing.lost();
          // The turn already ended, so there is no further segment to run.
          // A stopped attempt's result does not end it.
          if (
            !interrupted &&
            !settled &&
            existing.stream.finished &&
            existing.stream.result?.isError === false &&
            found === undefined &&
            !(await existing.stopped())
          ) {
            alreadyFinished();
            return;
          }
          // A failure already reported, a stopped attempt, or a lost process:
          // Flue is retrying, so this call starts the next attempt.
          relaunch =
            interrupted ||
            (!settled &&
              (found?.stopReason === "error" ||
                existing.stream.finished ||
                existing.exited));
          // A resumed CLI that exited on its own before naming a session
          // could not load it; the next attempt starts a new session.
          if (
            relaunch &&
            existing.stream.sessionId === undefined &&
            (await existing.resumed()) &&
            (await existing.exitedOnItsOwn(signal))
          ) {
            await existing.forgetSession();
            freshSession = true;
          }
        }
        const canonical = `${model.provider}/${model.id}`;
        // The plan's extra usage choice: from the credential at launch, then
        // from each reading recorded, since the owner may change it mid-run.
        let plan = knownPlans.get(threadId);
        const setPlan = (next: ClaudePlanAccess) => {
          plan = next;
          rememberPlan(threadId, next);
        };
        let recording = Promise.resolve();
        const record = (reading: ClaudePlanReading, observedAt: number) => {
          recording = recording.then(async () => {
            for (const delay of [0, ...RECORD_RETRY_DELAYS]) {
              if (delay > 0)
                await new Promise((resolve) => setTimeout(resolve, delay));
              try {
                setPlan(
                  await deps.recordUsage(
                    threadId,
                    scope.submissionId,
                    canonical,
                    reading,
                    observedAt,
                  ),
                );
                return;
              } catch {}
            }
          });
        };
        let nextAttempt = (attempts.at(-1)?.attempt ?? -1) + 1;
        // A retry re-runs the turn from history, with nothing added: the
        // resumed session gets the turn's own input again, a new session the
        // message that anchors it. Flue owns how often a turn is retried.
        const input = () => [
          ...subagentFailureNote(context.messages),
          ...(pending.length > 0
            ? inputBlocks(pending)
            : inputBlocks(freshSession ? [anchor] : turnInput)),
        ];
        let launchedToken: string | undefined;
        let launchedSession: string | undefined;
        const launchAttempt = async () => {
          const credential = await deps.credential(
            threadId,
            scope.submissionId,
            canonical,
          );
          setPlan(credential.plan);
          if (credential.plan.blockedUntil !== undefined)
            throw new Error(
              claudePlanLimitText({
                ...(credential.plan.limitWindow === undefined
                  ? {}
                  : { window: credential.plan.limitWindow }),
                resetsAt: credential.plan.blockedUntil,
                cause: claudePlanBlockedCause(credential.plan),
              }),
            );
          const next = claudeCodeRuns.create(
            threadId,
            turn,
            nextAttempt,
            segment,
            sandbox,
          );
          nextAttempt += 1;
          // Set before launching, so Stop during the launch stops it.
          run = next;
          launchedToken = credential.token;
          const remembered = prompts.get(threadId);
          const session = await next.launch(
            {
              model: model.id,
              effort: claudeCodeEffort(
                options?.reasoning ?? CLAUDE_CODE_DEFAULT_EFFORT,
              ),
              // Claude Code appends DxAgent's Claude Code prompt to its own and
              // loads instruction files itself: AGENTS.md or CLAUDE.md from the
              // repository, nested ones as it opens files, and the person's
              // instructions from ~/.claude/CLAUDE.md. Flue's composed prompt
              // is for dx's own loop: it repeats CLAUDE.md, lists skills and
              // subagents for tools Claude does not have, and carries the
              // date, which would miss the session's prompt cache.
              systemPrompt:
                remembered?.prompt ?? getCurrentSystemPrompt(context.messages),
              personalInstructions: remembered?.personalInstructions,
              ...(remembered === undefined
                ? {}
                : { repositorySkills: remembered.repositorySkills }),
              input: input(),
              ...(earlier === undefined
                ? {}
                : {
                    freshInput: [
                      { type: "text" as const, text: earlier },
                      ...subagentFailureNote(context.messages),
                      ...inputBlocks(pending.length > 0 ? pending : turnInput),
                    ],
                  }),
              token: credential.token,
              tools: claudeCodeDxToolList(threadId),
              ...(claudeCodeToolGate(threadId) === undefined
                ? {}
                : { gateTools: true }),
              ...(claudeCodeToolResultObserver(threadId) === undefined
                ? {}
                : { observeToolResults: true }),
              // A Thread on its executor keeps only its profile's built-ins;
              // a plugin agent's Thread, only those its tool list keeps.
              ...(claudeCodeExecutor(threadId) !== undefined
                ? {
                    builtInTools:
                      claudeCodeExecutor(threadId)?.builtInTools ?? [],
                  }
                : remembered?.builtInTools === undefined
                  ? {}
                  : { builtInTools: remembered.builtInTools }),
            },
            signal,
          );
          launchedSession = session;
          if (edited || (session !== undefined && session !== "resume"))
            claudeCodeLogger.info("Claude Code started a run.", {
              event: "claude_code_session",
              threadId,
              session,
              edited,
              attempt: nextAttempt - 1,
            });
          return next;
        };
        if (relaunch) {
          // A fresh turn names the interrupted turn's unrecorded work.
          if (
            nextAttempt === 0 &&
            previous !== undefined &&
            !previous.finished
          ) {
            const earlier = (
              await claudeCodeRuns.attempts(
                threadId,
                turnKey(previous.anchor),
                sandbox,
              )
            ).at(-1);
            const note =
              earlier === undefined
                ? undefined
                : await unrecordedWork(earlier.run, previous.calls);
            if (note !== undefined)
              emitter.prefix = { type: "text", text: note };
          }
          run = await launchAttempt();
          // The Thread's first attempt at its first turn: the title starts
          // beside it and never delays it.
          if (
            nextAttempt === 1 &&
            launchedToken !== undefined &&
            !context.messages.some(({ role }) => role === "assistant")
          )
            void titleThread(
              deps,
              threadId,
              sandbox,
              launchedToken,
              anchor,
              record,
            );
        } else run = latest?.run;
        if (run === undefined)
          throw new Error("Claude Code has no run to read.");
        let current = run;
        let local = segment - (await current.base());
        // Each new reading is recorded, starting with the latest one already
        // read: a rejoined run may have read past it while settling. One that
        // says the response drew on extra usage stops the wait until the
        // plan's current choice is known. A run that already finished is not
        // stopped: its work is done and billed.
        let reported: ClaudePlanReading | undefined;
        let extraUsage: ClaudePlanReading | undefined;
        let overLimit: ClaudePlanReading | undefined;
        const watchPlan = () => {
          const reading = current.stream.planReading;
          if (reading === undefined || reading === reported) return false;
          reported = reading;
          // Sent with when dx first read it: a later model call sends the
          // run's last reading again, and it must not replace a newer one.
          record(reading, current.stream.planReadingAt);
          if (!claudePlanUsesExtraUsage(reading)) return false;
          extraUsage = reading;
          return true;
        };
        const waitForSegment = async () => {
          for (;;) {
            await current.waitFor(() => {
              if (watchPlan()) return true;
              const found = current.stream.segments[local];
              if (found !== undefined) emitter.update(found, false);
              return found?.stopReason !== undefined;
            }, signal);
            if (extraUsage === undefined) return;
            const reading = extraUsage;
            extraUsage = undefined;
            await recording;
            // The choice the recording answered with, else the last one known
            // for this Thread; unknown when none ever was: fail closed.
            if (
              plan?.allowExtraUsage !== true &&
              current.stream.segments[local]?.stopReason !== "stop"
            ) {
              overLimit = reading;
              return;
            }
          }
        };
        await waitForSegment();
        const stopForPlan = async () => {
          if (overLimit === undefined) return false;
          await current.stop();
          const now = Math.floor(Date.now() / 1000);
          const resetsAt =
            plan?.blockedUntil ??
            claudePlanBlockedUntil(
              { ...overLimit, observedAt: now },
              false,
              now,
              model.id,
            ) ??
            now;
          fail(
            claudePlanLimitText({
              ...(overLimit.limit === undefined
                ? {}
                : { window: overLimit.limit.id }),
              resetsAt,
              cause: "stopped",
            }),
            "error",
            current.stream.segments[local],
          );
          return true;
        };
        if (await stopForPlan()) return;
        let found = current.stream.segments[local];
        // A resumed CLI that exited on its own before naming a session could
        // not load it: forget it and answer once more in a new session.
        if (
          found?.stopReason !== "stop" &&
          found?.stopReason !== "toolUse" &&
          current.stream.sessionId === undefined &&
          (await current.resumed()) &&
          (await current.exitedOnItsOwn(signal))
        ) {
          claudeCodeLogger.warn(
            "Claude Code could not load its session; a new one answers.",
            {
              event: "claude_code_session_refused",
              threadId,
              session: launchedSession,
              detail: (await current.stderrTail()).slice(0, 500),
            },
          );
          await current.forgetSession();
          freshSession = true;
          current = await launchAttempt();
          run = current;
          local = 0;
          await waitForSegment();
          if (await stopForPlan()) return;
          found = current.stream.segments[local];
        }
        // The run finished at a segment before this one: the turn is over,
        // and Claude's answer is no failure.
        if (
          found === undefined &&
          current.stream.result?.isError === false &&
          !(await current.stopped())
        ) {
          alreadyFinished();
          return;
        }
        if (found?.stopReason === undefined || found.stopReason === "error") {
          // Claude Code fails a request the plan has no usage left for, and
          // no extra usage covers: say which limit, and when it resets, in
          // the form the web app shows. Other failures keep their own text.
          const reading = current.stream.planReading;
          const now = Math.floor(Date.now() / 1000);
          const limitedUntil =
            reading?.status === "rejected" && !claudePlanUsesExtraUsage(reading)
              ? claudePlanBlockedUntil(
                  { ...reading, observedAt: now },
                  false,
                  now,
                  model.id,
                )
              : undefined;
          if (reading !== undefined && limitedUntil !== undefined) {
            await recording;
            fail(
              claudePlanLimitText({
                ...(reading.limit === undefined
                  ? {}
                  : { window: reading.limit.id }),
                resetsAt: limitedUntil,
                cause: "exhausted",
              }),
              "error",
              found,
            );
            return;
          }
          const result = current.stream.result;
          const detail =
            found?.errorMessage ??
            (result?.isError === true ? result.text : undefined) ??
            (current.dead
              ? PROCESS_LOST
              : (await current.stderrTail()) ||
                "Claude Code exited without a result.");
          fail(detail, "error", found);
          return;
        }
        emitter.update(found, true);
        if (found.stopReason === "stop") await current.syncChanges();
        else
          await answerUnofferedClaudeCodeDxCalls(
            found.blocks.flatMap((block) =>
              block.type === "toolCall" ? [block] : [],
            ),
            context,
            sandbox,
          );
        events.push({
          type: "done",
          reason: found.stopReason,
          message: emitter.message(found, found.stopReason),
        });
        events.end();
      } catch (error) {
        if (signal?.aborted) {
          await run?.stop();
          fail("Stopped.", "aborted");
          return;
        }
        // A failed turn must not leave Claude working unobserved.
        if (run !== undefined && !run.exited) await run.stop();
        // Name what was thrown: a bare "failed" hides the cause.
        const detail =
          error instanceof Error
            ? error.message || error.name
            : typeof error === "string"
              ? error
              : (JSON.stringify(error) ?? String(error));
        claudeCodeLogger.error("Claude Code model call failed.", {
          event: "claude_code_model_call_failed",
          threadId: deps.invocation()?.instanceId,
          detail: detail.slice(0, 2_000),
          stack: error instanceof Error ? error.stack : undefined,
        });
        fail(
          error instanceof Error && error.message !== ""
            ? error.message
            : detail === ""
              ? "Claude Code failed."
              : `Claude Code failed: ${detail}`,
          "error",
        );
      }
    })();
    return events;
  };

  return createProvider({
    id: CLAUDE_CODE_PROVIDER_ID,
    name: "Claude Code",
    auth: {
      apiKey: {
        name: "Claude Pro/Max connection",
        resolve: async () => ({ auth: {} }),
      },
    },
    models: models.map((model) => ({
      ...model,
      api: CLAUDE_CODE_API,
    })) as Model<typeof CLAUDE_CODE_API>[],
    api: {
      stream: (model, context, options) =>
        streamSimple(model, context, options as SimpleStreamOptions),
      streamSimple,
    },
  });
};
