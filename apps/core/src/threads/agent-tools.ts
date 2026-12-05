import {
  type ChoicesData,
  threadModelEffort,
  threadModelOptions,
  threadModelRefusal,
} from "@dx/api";
import {
  CLAUDE_CODE_DEFAULT_MODEL,
  CLAUDE_CODE_PROVIDER_ID,
  type ClaudePlanUsage,
  claudePlanBlockedUntil,
  claudePlanCurrentWindow,
  claudePlanWindowName,
  generateThreadTitle,
  isClaudeCodeModel,
  isDeploymentOnlyOrbProvider,
  ModeId,
  orbProviderBetaFeature,
  PROJECTLESS_PROJECT_NAME,
  pickClaudePlan,
  type RunnerProfileCatalog,
  shipPromptFor,
  THREAD_COLORS,
  ThinkingLevel,
  type ThreadId,
  type ThreadModelSelection,
  type UserId,
} from "@dx/domain";
import { defineTool, type ToolDefinition } from "@flue/runtime";
import { Effect, type Layer, Result, Schema } from "effect";
import * as v from "valibot";
import { reportIdFrom } from "../bug-reports/agent-tools.js";
import { investigateBugReport } from "../bug-reports/investigation.js";
import { loadRunnerProfileCatalog } from "../execution/execution.js";
import type { Bindings } from "../http/types.js";
import { Models } from "../models/models.js";
import { mayStartThreadIn } from "../projects/access.js";
import { publishRealtimeInvalidation } from "../realtime/publication.js";
import { listenForThreadHints } from "../realtime/thread-hints.js";
import { askOwner } from "../settings/manage-dx/ask.js";
import { threadProjectReachableSql } from "../settings/members/membership-sql.js";
import type { SourceControlShape } from "../source-control/source-control.js";
import { actsAsOwner, responseActor } from "../spaces/agent/response-actor.js";
import {
  NO_RESPONSE_AUTHORS,
  type ResponseAuthors,
} from "../spaces/agent/response-authors.js";
import {
  SPACE_CREATE_THREAD_DESCRIPTION,
  SPACE_TOOL_PARAMETER_DESCRIPTIONS,
} from "../spaces/agent/tool-descriptions.js";
import { readSpacePost } from "../spaces/posts/store.js";
import { createThreadSearchTools } from "../thread-search/agent-tools.js";
import { resolveOrbChoice } from "./agent-orbs.js";
import { type CallingThread, readCallingThread } from "./calling-thread.js";
import { ownerPrincipal } from "./owner-principal.js";
import { ownerRequest as requestAsOwner } from "./owner-request.js";
import {
  Threads,
  type ThreadsLayer,
  threadOpenReply,
  withThreads,
} from "./threads.js";

/** The Worker bindings the Thread tools resolve against at call time. */
export interface ThreadToolsContext {
  readonly db: D1Database;
  readonly bindings: Bindings;
  /** Keeps work a route starts, such as title generation, running. */
  readonly waitUntil?: (promise: Promise<unknown>) => void;
  /** The models entry; unset, the live one over `bindings`. */
  readonly models?: Layer.Layer<Models>;
  /** The Threads service, built where the agent's Durable Object starts. */
  readonly threads?: ThreadsLayer;
  /** Source control, built where the agent's Durable Object starts. */
  readonly sourceControl?: SourceControlShape;
}

/**
 * The Threads service a tool uses: the one the agent's Durable Object built,
 * or, for a context a test made without one, one built for it.
 */
export const toolThreads = (context: ThreadToolsContext): ThreadsLayer =>
  context.threads ??
  Threads.fromEnv(
    context.bindings,
    context.waitUntil === undefined ? {} : { waitUntil: context.waitUntil },
  );

/** The longest `wait_for_threads` blocks. */
const WAIT_MAX_SECONDS = 300;
/** How often `wait_for_threads` reads D1 without realtime hints. */
const WAIT_POLL_MS = 2_000;
/** How long a hinted wait trusts the hub before reading D1 anyway. */
const WAIT_HINT_RECHECK_MS = 10_000;
const WAIT_MAX_THREADS = 20;
const MESSAGE_MAX_CHARS = 32_000;
const THREAD_ID_MAX_CHARS = 128;

const description = (lines: ReadonlyArray<string>) => lines.join("\n\n");

const pause = (milliseconds: number, signal: AbortSignal | undefined) =>
  new Promise<void>((resolve, reject) => {
    signal?.throwIfAborted();
    const abort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    // A long wait pauses many times; each pause removes its listener.
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, milliseconds);
    signal?.addEventListener("abort", abort, { once: true });
  });

export const sha256Hex = async (seed: string) =>
  Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(seed)),
    ),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");

/** A stable Thread ID per tool call, so a retried call reuses its Thread. */
export const idempotentThreadId = async (seed: string) => {
  const hex = (await sha256Hex(seed)).slice(0, 32);
  const variant = ((Number.parseInt(hex[16] ?? "0", 16) & 0x3) | 0x8).toString(
    16,
  );
  return `thr_${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

interface ThreadRow {
  readonly id: string;
  readonly title: string;
  readonly title_pending_until: string | null;
  readonly project_id: string;
  readonly parent_thread_id: string | null;
  readonly color: string | null;
  readonly lifecycle_state: string;
  readonly activity_status: "idle" | "working";
  readonly last_activity_at: string | null;
  readonly created_at: string;
  readonly snoozed_until: string | null;
  /** Its Claude plan's reset, epoch seconds, while a wake waits for it. */
  readonly plan_resets_at: number | null;
}

/** What the tools report for one Thread. */
const threadState = (row: ThreadRow) => ({
  threadId: row.id,
  title: row.title,
  ...(row.title_pending_until !== null &&
  Date.parse(row.title_pending_until) > Date.now()
    ? { titlePending: true }
    : {}),
  projectId: row.project_id,
  ...(row.parent_thread_id === null
    ? {}
    : { parentThreadId: row.parent_thread_id }),
  color: row.color ?? "auto",
  state: row.activity_status,
  archived: row.lifecycle_state !== "active",
  ...(row.snoozed_until !== null &&
  row.lifecycle_state === "active" &&
  Date.parse(row.snoozed_until) > Date.now()
    ? { snoozedUntil: row.snoozed_until }
    : {}),
  ...(typeof row.plan_resets_at !== "number" || row.lifecycle_state !== "active"
    ? {}
    : {
        waitingForPlanReset: new Date(row.plan_resets_at * 1000).toISOString(),
      }),
  lastActivityAt: row.last_activity_at ?? row.created_at,
  createdAt: row.created_at,
});

const isMode = Schema.is(ModeId);

/** How long a started child counts as working before its activity shows. */
const STARTED_CHILD_MS = 10_000;

/**
 * Children each calling Thread started whose Thread activity may not show the
 * first submission yet. create_thread returns as soon as the route admits the
 * child's message; until activity records it, a status read reports the child
 * working, so a check right after create_thread never sees it idle.
 */
const startedChildren = new Map<
  string,
  Map<string, { readonly submissionId: string; readonly until: number }>
>();

const startedChild = (callingThreadId: string, childId: string) => {
  const children = startedChildren.get(callingThreadId);
  const child = children?.get(childId);
  if (child === undefined) return undefined;
  if (child.until > Date.now()) return child;
  children?.delete(childId);
  return undefined;
};

/** A model id as a Thread pins it: `<provider>/<model>`. */
const modelAgentMode = (model: string) => /^[^\s/]+\/[^\s]+$/.test(model);

/**
 * A child Thread's selection for an agent mode. A dx mode keeps the calling
 * Thread's profile. A model id from list_agent_modes (the composer's
 * models, threadModelOptions) pins that model at `effort`, else its default
 * (thread-models.ts). Bare `claude-code` pins the calling Thread's Claude
 * Code model or the default, at the calling Thread's Claude Code effort.
 * Whether a connection serves the model is checked against the owner's
 * Choices by the caller (create_thread) or at submission.
 */
export const agentModeSelection = (
  agentMode: string,
  caller: ThreadModelSelection | undefined,
  effort?: ThinkingLevel,
  choices?: Pick<ChoicesData, "models">,
): ThreadModelSelection => {
  if (isMode(agentMode)) {
    if (effort !== undefined)
      throw new Error(
        `effort is for a model agent_mode; mode ${agentMode} runs at its own effort.`,
      );
    return {
      kind: "mode",
      profileId: caller?.kind === "mode" ? caller.profileId : "default",
      mode: agentMode,
    } as ThreadModelSelection;
  }
  const claudeCaller =
    caller?.kind === "model" && isClaudeCodeModel(caller.model)
      ? caller
      : undefined;
  const model =
    agentMode === CLAUDE_CODE_PROVIDER_ID
      ? (claudeCaller?.model ?? CLAUDE_CODE_DEFAULT_MODEL)
      : agentMode;
  if (!modelAgentMode(model))
    throw new Error(
      `agent_mode must be one of ${ModeId.literals.join(", ")}, a model from list_agent_modes such as github-copilot/claude-opus-5-5, or ${CLAUDE_CODE_PROVIDER_ID}.`,
    );
  const thinking = threadModelEffort(
    choices,
    model,
    effort ?? (isClaudeCodeModel(model) ? claudeCaller?.thinking : undefined),
  );
  return {
    kind: "model",
    model,
    ...(thinking === undefined ? {} : { thinking }),
  } as ThreadModelSelection;
};

const isoSeconds = (seconds: number) => new Date(seconds * 1000).toISOString();

/**
 * A Claude plan as list_agent_modes reports it: the limits Claude Code runs
 * last reported on it, a window past its reset at 0%, and until when it is
 * used up for `model`. Unknown until Claude Code first runs on the plan.
 */
const claudePlanListing = (
  plan: {
    readonly connectionId: string;
    readonly name: string;
    readonly enabled: boolean;
    readonly allowExtraUsage: boolean;
    readonly usage?: ClaudePlanUsage;
    readonly load?: number;
  },
  model: string,
) => {
  const now = Math.floor(Date.now() / 1000);
  const usedUpUntil = claudePlanBlockedUntil(
    plan.usage,
    plan.allowExtraUsage,
    now,
    model.slice(model.indexOf("/") + 1),
  );
  return {
    plan: plan.connectionId,
    name: plan.name,
    enabled: plan.enabled,
    ...(usedUpUntil === undefined
      ? {}
      : { usedUpUntil: isoSeconds(usedUpUntil) }),
    limits:
      plan.usage === undefined || plan.usage.windows.length === 0
        ? "unknown until Claude Code runs on this plan"
        : plan.usage.windows.map((window) => {
            // A weekly window past its reset shows its next expected reset.
            const { id, utilization, resetsAt } =
              claudePlanCurrentWindow(window, now) ?? window;
            return {
              limit: claudePlanWindowName(id),
              usedPercent:
                resetsAt <= now
                  ? 0
                  : Math.round(Math.min(utilization, 1) * 100),
              resetsAt: isoSeconds(resetsAt),
            };
          }),
    ...(plan.usage === undefined
      ? {}
      : { reportedAt: isoSeconds(plan.usage.observedAt) }),
    runningThreads: plan.load ?? 0,
  };
};

/**
 * The plan dx would bind a Claude Code child to now when create_thread names
 * none: the same pick Core makes at creation. With one enabled plan the
 * child simply takes it.
 */
const claudeAutoPlanListing = (
  plans: ReadonlyArray<{
    readonly connectionId: string;
    readonly name: string;
    readonly enabled: boolean;
    readonly allowExtraUsage: boolean;
    readonly usage?: ClaudePlanUsage;
    readonly load?: number;
  }>,
  model: string,
) => {
  const now = Math.floor(Date.now() / 1000);
  const auto = pickClaudePlan(
    plans.filter(({ enabled }) => enabled),
    model.slice(model.indexOf("/") + 1),
    now,
  );
  if (auto === undefined) return {};
  return {
    claudeAutoPlan:
      auto.kind === "picked"
        ? { plan: auto.connectionId, name: auto.name, why: auto.reason }
        : {
            usedUpUntil: isoSeconds(auto.resetsAt),
            why: `Every plan is used up; ${auto.name} resets first. A new Claude Code child is refused until then.`,
          },
  };
};

/**
 * Tools that let the agent start, message, check on, wait for, and update
 * the owner's other Threads. Every call acts as the calling Thread's owner,
 * whoever sent the message that started the turn, and reaches only Threads
 * that owner owns. A Thread started here is the owner's private Thread and
 * lists under the calling Thread, or under its parent when the calling
 * Thread is itself a child.
 */
export const createThreadTools = (
  callingThreadId: string,
  getContext: () => ThreadToolsContext,
  /** The submission this turn runs, which a retried tool call shares. */
  submissionId?: string,
  /** Claude Code mode: read_thread returns material instead of an answer. */
  claudeCode = false,
  /**
   * Everyone whose words this response read (`useResponseRequesters`). A
   * Thread started here records the person the response acts for
   * (`responseActor`) as its requester; nobody when it acts for no one.
   */
  responseRequesters: ResponseAuthors = NO_RESPONSE_AUTHORS,
  /**
   * A Space's main thread: create_thread takes the post that asked for the
   * work (`request_post_id`) and a Project by name, in the Space's words.
   */
  options?: { readonly space?: true },
): ToolDefinition[] => {
  const space = options?.space === true;
  const spaceParameter = (name: string, fallback: string) =>
    space
      ? (SPACE_TOOL_PARAMETER_DESCRIPTIONS.create_thread?.[name] ?? fallback)
      : fallback;
  /**
   * What a tool call's Thread IDs and message keys derive from, so a retry
   * of the call reuses them. Providers may repeat or omit tool call IDs
   * across turns, so the submission is part of it; a call with no ID gets a
   * fresh seed and is not retried safely, but never reuses another's work.
   */
  const callSeed = (toolCallId: string) =>
    toolCallId.trim() === ""
      ? `${callingThreadId}:${crypto.randomUUID()}`
      : `${callingThreadId}:${submissionId ?? ""}:${toolCallId}`;

  /** The calling Thread, whose owner every Thread tool acts as. */
  const callingThread = (context: ThreadToolsContext): Promise<CallingThread> =>
    readCallingThread(context.db, callingThreadId);

  /** The owner's Threads among `threadIds`; others are absent. */
  const readThreads = async (
    context: ThreadToolsContext,
    owner: CallingThread,
    threadIds: ReadonlyArray<string>,
  ) => {
    const threads = context.db
      .prepare(
        `SELECT id, title, title_pending_until, project_id, parent_thread_id, color,
           lifecycle_state, activity_status, last_activity_at, created_at,
           snoozed_until,
           (SELECT resets_at FROM thread_plan_wait
             WHERE thread_id = threads.id) AS plan_resets_at
         FROM threads
         WHERE owner_user_id = ? AND lifecycle_state != 'deleted'
           AND id IN (${threadIds.map(() => "?").join(", ")})${
             owner.sharedFamilyRoot === undefined
               ? ""
               : " AND (id = ? OR parent_thread_id = ?)"
}`,
      )
      .bind(
        owner.ownerUserId,
        ...threadIds,
        ...(owner.sharedFamilyRoot === undefined
          ? []
          : [owner.sharedFamilyRoot, owner.sharedFamilyRoot]),
      );
    const started = threadIds.flatMap((id) => {
      const child = startedChild(callingThreadId, id);
      return child === undefined ? [] : [{ id, ...child }];
    });
    if (started.length === 0) {
      const rows = await threads.all<ThreadRow>();
      return new Map(rows.results.map((row) => [row.id, row]));
    }
    // In the same round trip: which started children's activity shows.
    const [rows, recorded] = await context.db.batch([
      threads,
      context.db
        .prepare(
          `SELECT thread_id FROM thread_activity_submission
            WHERE ${started.map(() => "(thread_id = ? AND submission_id = ?)").join(" OR ")}`,
        )
        .bind(...started.flatMap(({ id, submissionId }) => [id, submissionId])),
    ]);
    const shown = new Set(
      (recorded?.results ?? []).map(
        (row) => (row as { readonly thread_id: string }).thread_id,
      ),
    );
    for (const id of shown) startedChildren.get(callingThreadId)?.delete(id);
    return new Map(
      ((rows?.results ?? []) as ThreadRow[]).map((row) => [
        row.id,
        shown.has(row.id) ||
        !started.some(({ id }) => id === row.id) ||
        row.lifecycle_state !== "active"
          ? row
          : { ...row, activity_status: "working" as const },
      ]),
    );
  };

  const readThread = async (
    context: ThreadToolsContext,
    owner: CallingThread,
    threadId: string,
  ) => {
    const row = (await readThreads(context, owner, [threadId])).get(threadId);
    if (row === undefined)
      throw new Error(
        owner.sharedFamilyRoot === undefined
          ? `Thread ${threadId} was not found among this Thread owner's Threads.`
          : `Thread ${threadId} is not reachable from this shared Thread: it reaches only its parent and child Threads.`,
      );
    return row;
  };

  /**
   * What a message this Thread sends to another carries: that it came from
   * here, and whom this response acts for (`on_behalf_of`), so the other
   * Thread acts for them too, hop after hop. A response that acts for
   * nobody sends nobody. Core writes it from this response's authors; the
   * agent cannot. Example: a member asks a shared Space's coordinator, which
   * starts a child; the child's schedule is the member's and pauses when
   * their access ends.
   */
  const relayFrom = (owner: CallingThread) => {
    const actor = responseActor(owner.ownerUserId, responseRequesters);
    return {
      sourceThreadId: callingThreadId,
      ...(actor === undefined
        ? {}
        : {
            onBehalfOf: {
              userId: actor,
              automation: responseRequesters.byAutomation,
            },
          }),
    };
  };

  /** Calls the web client's routes as the Thread owner; see `ownerRequest`. */
  const ownerRequest = (
    context: ThreadToolsContext,
    owner: CallingThread,
    method: "GET" | "POST" | "PATCH",
    path: string,
    body?: unknown,
  ) =>
    requestAsOwner(
      {
        bindings: context.bindings,
        ownerUserId: owner.ownerUserId,
        // Messages this request delivers come from the calling Thread.
        sourceThreadId: callingThreadId,
        ...(context.waitUntil === undefined
          ? {}
          : { waitUntil: context.waitUntil }),
      },
      method,
      path,
      body,
    );

  /** The route's error code and message, from a dx or a Flue error body. */
  const routeFailure = (
    operation: string,
    status: number,
    payload: Record<string, unknown> | undefined,
  ) => {
    const detail = (payload?.data ?? payload?.error) as
      | { code?: string; type?: string; message?: string }
      | undefined;
    const code = detail?.code ?? detail?.type ?? status;
    return new Error(
      `${operation} failed: ${code}${detail?.message === undefined ? "" : ` (${detail.message})`}`,
    );
  };

  /** The owner's Choices: the models and modes their Threads can run on. */
  const ownerChoices = (
    context: ThreadToolsContext,
    owner: CallingThread,
    operation: string,
  ) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const models = yield* Models;
        return yield* models.choices(owner.ownerUserId);
      }).pipe(
        Effect.provide(context.models ?? Models.layer(context.bindings)),
        Effect.mapError(
          () =>
            new Error(
              `${operation} failed: MODEL_ROUTING_UNAVAILABLE (Model routing is not configured.)`,
            ),
        ),
      ),
    );

  /**
   * A child's selection for create_thread's agent_mode: a mode, or a model
   * the owner's Choices offer, at an effort that model takes.
   */
  const childModelSelection = async (
    context: ThreadToolsContext,
    owner: CallingThread,
    agentMode: string,
    effort: ThinkingLevel | undefined,
  ) => {
    const selection = agentModeSelection(agentMode, owner.selection, effort);
    if (selection.kind === "mode") return selection;
    const choices = await ownerChoices(context, owner, "create_thread");
    const refusal = threadModelRefusal(choices, selection.model, effort);
    if (refusal !== undefined) throw new Error(refusal);
    return agentModeSelection(agentMode, owner.selection, effort, choices);
  };

  /**
   * Waits briefly until Thread activity has recorded a just-admitted
   * submission, so a status check or wait that follows reports it working.
   */
  const awaitActivity = async (
    context: ThreadToolsContext,
    threadId: string,
    submissionId: string,
    signal: AbortSignal | undefined,
  ) => {
    for (let attempt = 0; attempt < 10; attempt++) {
      const row = await context.db
        .prepare(
          "SELECT 1 AS seen FROM thread_activity_submission WHERE thread_id = ? AND submission_id = ?",
        )
        .bind(threadId, submissionId)
        .first();
      if (row !== null) return;
      await pause(200, signal);
    }
  };

  interface HistoryMessage {
    readonly role?: string;
    readonly purpose?: string;
    readonly parts?: ReadonlyArray<{ readonly type?: string; text?: string }>;
  }

  /**
   * The whole text of the Thread's latest agent message, read from the
   * history route the web client loads, so a parent gets a child's full
   * report; null before the agent has answered.
   */
  const lastAgentMessage = async (
    context: ThreadToolsContext,
    owner: CallingThread,
    threadId: string,
  ) => {
    const read = await withThreads(toolThreads(context), (threads) =>
      threads.read({
        actor: ownerPrincipal(owner.ownerUserId),
        threadId,
        promptLimit: 1,
      }),
    );
    // No conversation yet, or Flue is still indexing its history.
    if (read.kind !== "history" && read.kind !== "unavailable") return null;
    if (read.kind === "unavailable")
      throw new Error(`Reading the Thread failed: ${read.status}`);
    const messages = (read.payload.messages ??
      []) as ReadonlyArray<HistoryMessage>;
    const message = messages.findLast(
      ({ role, purpose }) => role === "assistant" && purpose === "assistant",
    );
    const text = (message?.parts ?? [])
      .flatMap(({ type, text }) => (type === "text" && text ? [text] : []))
      .join("\n")
      .trim();
    return text === "" ? null : text;
  };

  /**
   * create_thread in a plugin's agent mode: the child runs as the plugin's
   * agent, on the agent's model or this Thread's, in the caller's Project.
   */
  const startPluginModeChild = async (
    context: ThreadToolsContext,
    owner: CallingThread,
    request: {
      readonly agentMode: string;
      readonly prompt: string | undefined;
      readonly title: string | undefined;
      readonly projectId: string | undefined;
      readonly bugReport: boolean;
      readonly orbChoice: boolean;
    },
  ) => {
    if (owner.space)
      throw new Error(
        "A Space runs no plugin code, so it cannot start a plugin's agent mode. Start the child in a dx mode instead.",
      );
    if (request.bugReport || request.prompt === undefined)
      throw new Error("A plugin agent mode's Thread needs a prompt.");
    if (request.orbChoice)
      throw new Error(
        "A plugin agent mode decides its own model; omit orb_provider, orb_size, and claude_plan.",
      );
    const { findPluginAgentMode, startAgentThread } = await import(
      "../plugins/agents/agents.js"
    );
    const mode = await findPluginAgentMode(
      context.bindings,
      context.db,
      callingThreadId,
      request.agentMode,
    );
    const started = await startAgentThread({
      bindings: context.bindings,
      threads: toolThreads(context),
      db: context.db,
      install: mode.install,
      ownerUserId: owner.ownerUserId,
      definition: mode.definition,
      modeKey: mode.key,
      prompt: request.prompt,
      ...(request.title === undefined ? {} : { title: request.title }),
      parent: {
        threadId: callingThreadId,
        ...(request.projectId === undefined
          ? {}
          : { projectId: request.projectId }),
        selection: owner.selection,
      },
      startedBy: "agent",
      ...(context.waitUntil === undefined
        ? {}
        : { waitUntil: context.waitUntil }),
    });
    // The child counts as working until its activity shows.
    if (started.submissionId !== undefined) {
      const children = startedChildren.get(callingThreadId) ?? new Map();
      children.set(started.threadId, {
        submissionId: started.submissionId,
        until: Date.now() + STARTED_CHILD_MS,
      });
      startedChildren.set(callingThreadId, children);
    }
    return {
      threadId: started.threadId,
      projectId: request.projectId ?? null,
      agentMode: request.agentMode,
      agent: mode.label,
    };
  };

  /**
   * The project a child joins when the call names none: the caller's. A
   * projectless Thread's child is projectless too; the route resolves the
   * owner's projectless defaults when no project is named.
   */
  const defaultProjectId = (owner: CallingThread) =>
    owner.projectless ? undefined : owner.projectId;

  const withContext = async <T>(
    use: (context: ThreadToolsContext, owner: CallingThread) => Promise<T>,
  ) => {
    const context = getContext();
    return use(context, await callingThread(context));
  };

  const threadIdInput = (text: string) =>
    v.pipe(
      v.string(),
      v.minLength(1),
      v.maxLength(THREAD_ID_MAX_CHARS),
      v.description(text),
    );

  /** The deployment's Orb catalog; a missing or invalid one has no Orbs. */
  const orbCatalog = async (context: ThreadToolsContext) => {
    const loaded = await Effect.runPromise(
      Effect.result(loadRunnerProfileCatalog(context.bindings)),
    );
    if (Result.isFailure(loaded))
      throw new Error("This deployment's Orb catalog is unavailable.");
    return loaded.success.publicCatalog;
  };
  /**
   * A Project the owner can reach, by ID or by name (ignoring case): a
   * Space without a Project names one for code work.
   */
  const projectIdOrName = async (
    context: ThreadToolsContext,
    owner: CallingThread,
    value: string,
  ) => {
    const found = await context.db
      .prepare(
        `SELECT project.id FROM projects AS project
          WHERE project.deleted_at IS NULL
            AND (project.id = ?2 OR lower(project.name) = lower(?2))
            AND ${threadProjectReachableSql("project", "?1")}
          ORDER BY project.id = ?2 DESC, project.created_at
          LIMIT 1`,
      )
      .bind(owner.ownerUserId, value.trim())
      .first<string>("id");
    if (found === null)
      throw new Error(
        `No Project named or with ID "${value}" is reachable for this Space's owner.`,
      );
    return found;
  };
  /**
   * The Project a call names in `project_id` (in a Space, by ID or name),
   * or this Thread's when it names none. A child copies its parent's
   * sharing, so in a Thread shared with a workspace a response may name a
   * Project the person it acts for (`responseActor`) could start a Thread
   * in themselves:
   * - This Thread's Project: always.
   * - A Project of the workspace the Thread is shared with. With no binding
   *   or a workspace-owned one, every member reaches it, so any response
   *   qualifies, even one acting for nobody. One bound through a personal
   *   grant needs the person the response acts for to reach it themselves
   *   (`mayStartThreadIn`, the check Projects use for "can start
   *   Threads"), else the refusal. The owner's own message and a member's
   *   own then start it with no card; a response that acts for the owner
   *   without her message (her schedule or subscription, a relay) waits on
   *   her card, since its words may be anyone's and the child shows the
   *   repository to members who cannot reach it.
   * - Anything else: only a response that acts for the owner alone
   *   (`actsAsOwner`), and its child waits on the owner's card
   *   (`confirmSharedChild`), since a PR comment or an earlier message can
   *   steer the owner's own turn. Every other response gets one refusal,
   *   the same whether the Project exists or not.
   * Example: in Alice's Thread shared with Acme, Bob may start a child in
   * Acme's unbound Warehouse. Acme's Payments, bound through Alice's
   * personal GitHub grant, is refused for Bob until his own connection
   * reaches its repository; for Alice it starts with no card. Her private
   * Payroll is refused for Bob and waits on her card for her.
   * `outside` is set when the child needs that card.
   */
  const namedProject = async (
    context: ThreadToolsContext,
    owner: CallingThread,
    value: string | undefined,
  ): Promise<{
    readonly projectId: string | undefined;
    readonly outside?: {
      readonly id: string;
      readonly name: string;
      /** Why the card is asked, when the owner's own message did not ask. */
      readonly askedIn?: string;
    };
  }> => {
    if (value === undefined) return { projectId: defaultProjectId(owner) };
    if (owner.sharedFamilyRoot === undefined)
      return {
        projectId: space ? await projectIdOrName(context, owner, value) : value,
      };
    const ownerAlone = actsAsOwner(owner.ownerUserId, responseRequesters);
    const refusal =
      "In a Thread shared with a workspace, a child starts only in this Thread's Project or in a Project of that workspace the person you act for could start a Thread in themselves; any other Project needs the owner's own message. Leave out project_id to use this Thread's Project, or ask the owner to send the request.";
    // A response not the owner's looks only among Projects its sharing
    // already shows, so a refusal never tells whether another exists. A
    // name matching several prefers this Thread's Project, then the shared
    // workspace's. Other members' "No Project" rows in the workspace stay
    // hidden, as `projectsNamed` hides them.
    const found = await context.db
      .prepare(
        `SELECT project.id, project.name, project.workspace_id
           FROM projects AS project
          WHERE project.deleted_at IS NULL
            AND (project.id = ?2${space ? " OR lower(project.name) = lower(?2)" : ""})
            AND ${threadProjectReachableSql("project", "?1")}
            AND (project.name != ?6 OR project.owner_user_id = ?1)
            AND (?3 = 0 OR project.id = ?4
                 OR (?5 IS NOT NULL AND project.workspace_id = ?5))
          ORDER BY project.id = ?2 DESC, project.id = ?4 DESC,
                   (?5 IS NOT NULL AND project.workspace_id = ?5) DESC,
                   project.created_at
          LIMIT 1`,
      )
      .bind(
        owner.ownerUserId,
        value.trim(),
        ownerAlone ? 0 : 1,
        owner.projectId,
        owner.sharedWorkspaceId ?? null,
        PROJECTLESS_PROJECT_NAME,
      )
      .first<{ id: string; name: string; workspace_id: string | null }>();
    if (found === null)
      throw new Error(
        ownerAlone
          ? `No Project named or with ID "${value}" is reachable for this Thread's owner.`
          : refusal,
      );
    if (found.id === owner.projectId)
      return { projectId: defaultProjectId(owner) };
    if (
      owner.sharedWorkspaceId !== undefined &&
      found.workspace_id === owner.sharedWorkspaceId
    ) {
      // Without source control, a personal grant fails closed.
      const sourceControl = context.sourceControl ?? {
        viewerAccess: async () => {
          throw new Error("Source control is unavailable to this Thread.");
        },
        refreshMemberGrants: async () => false,
      };
      // Every member reaches it: no binding, or a workspace-owned one.
      if (
        await mayStartThreadIn(sourceControl, context.db, undefined, found.id)
      )
        return { projectId: found.id };
      // Bound through someone's personal grant: the person the response
      // acts for must reach it themselves.
      const actor = responseActor(owner.ownerUserId, responseRequesters);
      if (!(await mayStartThreadIn(sourceControl, context.db, actor, found.id)))
        throw new Error(refusal);
      // The owner's own message, or a member's own: no card.
      if (ownerAlone || actor !== owner.ownerUserId)
        return { projectId: found.id };
      // Acts for the owner without her own message: her schedule or
      // subscription woke the Thread, or another Thread relayed a request
      // for her. Words in it may be anyone's (a PR comment), and the child
      // shows the repository to members who cannot reach it: her card.
      return {
        projectId: found.id,
        outside: {
          id: found.id,
          name: found.name,
          askedIn: `${
            responseRequesters.relayed
              ? "Asked in a turn another Thread started, relaying a request for the owner."
              : "Asked in a turn the owner's schedule or subscription started, which can carry other people's words."
          } Members without their own access to the repository will read it through the child.`,
        },
      };
    }
    if (!ownerAlone) throw new Error(refusal);
    return {
      projectId: found.id,
      outside: { id: found.id, name: found.name },
    };
  };
  /**
   * Asks the owner, on dx's card above the composer, to start a child in a
   * Project its sharing does not already show (`namedProject`): any
   * Project on the owner's own turn, or, on a turn that acts for the owner
   * without her message (her automation, a relay), a workspace Project
   * bound through a personal grant, with `askedIn` saying what woke it.
   * Nothing starts unless she allows it. `askedIn` and the title show to
   * contributors, so neither names the Project.
   * The card names the Project, says what the child's sharing grants, and
   * lists every argument the call set. Members who contribute see a dx
   * card's title but not its items (thread-ui routes), and View members see
   * no card, so the title names no Project. Example: "Start a shared child
   * Thread in another Project?" with "Payroll (prj_…)" and "Shared with
   * Acme for Contribute, like this Thread: …".
   */
  const confirmSharedChild = async (
    context: ThreadToolsContext,
    owner: CallingThread,
    project: {
      readonly id: string;
      readonly name: string;
      readonly askedIn?: string;
    },
    call: {
      readonly prompt?: string | undefined;
      readonly title?: string | undefined;
      readonly agent_mode?: string | undefined;
      readonly effort?: string | undefined;
      readonly orb_provider?: string | undefined;
      readonly orb_size?: string | undefined;
      readonly claude_plan?: string | undefined;
      readonly request_post_id?: string | undefined;
    },
    signal: AbortSignal | undefined,
  ) => {
    const workspace =
      (await context.db
        .prepare(
          `SELECT workspace.name FROM threads AS thread
             JOIN organization AS workspace
               ON workspace.id = thread.shared_workspace_id
            WHERE thread.id = ?1`,
        )
        .bind(callingThreadId)
        .first<string>("name")) ?? "the workspace";
    // What each sharing grants a member (product-architecture.md, "The Orb
    // is for contributors"; `mayReadOrbContents`).
    const shared = owner.othersWrite
      ? `Shared with ${workspace} for Contribute, like this Thread: its members can write in the child and read its transcript, Orb, files, Terminal, and diffs, which hold ${project.name}'s repository and Project variables.`
      : `Shared with ${workspace} for View, like this Thread: its members can read the child's transcript, its Changes file list (paths and counts, no diffs), and files it shares in Thread storage; not its Orb.`;
    const argument = (label: string, value: string | undefined) =>
      value === undefined
        ? []
        : [{ label, format: "text" as const, content: value }];
    const outcome = await askOwner(
      {
        db: context.db,
        bindings: context.bindings,
        threadId: callingThreadId,
        ...(signal === undefined ? {} : { signal }),
        ...(project.askedIn === undefined ? {} : { askedIn: project.askedIn }),
      },
      {
        kind: "change",
        title: "Start a shared child Thread in another Project?",
        scope: "Threads",
        confirmLabel: "Start",
        items: [
          ...argument("Project", `${project.name} (${project.id})`),
          ...argument("Shared", shared),
          ...argument("Title", call.title),
          ...argument("Agent mode", call.agent_mode),
          ...argument("Effort", call.effort),
          ...argument("Orb provider", call.orb_provider),
          ...argument("Orb size", call.orb_size),
          ...argument("Claude plan", call.claude_plan),
          ...argument("Request post", call.request_post_id),
          ...argument("Prompt", call.prompt),
        ],
        plan: { topic: "threads", operation: "confirm", requests: [] },
      },
    );
    if (outcome !== "expired" && outcome.approved) return;
    throw new Error(
      outcome === "expired"
        ? `The owner did not answer the card to start a child in ${project.name} in time. No Thread was started.`
        : `The owner declined the card to start a child in ${project.name}. No Thread was started.`,
    );
  };
  const shipInput = v.optional(
    v.pipe(
      v.boolean(),
      v.description(
        SPACE_TOOL_PARAMETER_DESCRIPTIONS.send_thread_message?.ship ?? "",
      ),
    ),
  );
  /** The project's Ship Behavior prompt for a thread, as its Ship sends it. */
  const shipPromptOf = async (
    context: ThreadToolsContext,
    threadId: string,
  ) => {
    const row = await context.db
      .prepare(
        `SELECT project.ship_behavior, project.ship_prompt,
                snapshot.default_branch
           FROM threads AS thread
           JOIN projects AS project ON project.id = thread.project_id
           LEFT JOIN thread_source_snapshot AS snapshot
             ON snapshot.thread_id = thread.id
          WHERE thread.id = ?1`,
      )
      .bind(threadId)
      .first<{
        ship_behavior: "ship" | "push" | "custom";
        ship_prompt: string | null;
        default_branch: string | null;
      }>();
    if (row === null) throw new Error(`Thread ${threadId} was not found.`);
    return shipPromptFor(
      {
        shipAction: row.ship_behavior,
        ...(row.ship_prompt === null ? {} : { shipPrompt: row.ship_prompt }),
      },
      row.default_branch ?? undefined,
    );
  };
  const requestPostIdInput = v.optional(
    v.pipe(
      v.string(),
      v.regex(/^pst_[0-9a-z]{26}$/),
      v.description(
        spaceParameter(
          "request_post_id",
          "The ID of the post that asked for this work.",
        ),
      ),
    ),
  );
  return [
    defineTool({
      name: "create_thread",
      description: space
        ? SPACE_CREATE_THREAD_DESCRIPTION
        : description([
            "Start a child Thread: a new dx Thread with its own agent and its own Orb that works on a task while you continue. It belongs to this Thread's owner, lists under this Thread in their sidebar, and has this Thread's sharing: private while this Thread is private, and open to the same people with the same access while it is shared, so they can read its prompt and work.",
            "Use a child Thread for a self-contained task that can run on its own or in parallel with yours, or that needs a separate Orb. Do the work yourself when it is small, when you need its result immediately, or when it depends on files you changed here.",
            "Files do not transfer on their own. The child starts from its project's repository, not from this Orb, so uncommitted changes here are invisible to it. Put everything it needs in the prompt and push any commits it must build on first; for unpushed work, tell the child to copy it from this Thread with download_thread_changes or download_thread_file, naming the repository and branch.",
            "Returns the child's thread ID. The child sends its result to this Thread as a message when it finishes, and that message starts a new turn here. Use send_thread_message for follow-ups.",
            "Before choosing an Orb or a mode, call list_orbs for the providers and sizes the owner can start, and list_agent_modes for the modes and the models they run. Omit them to use the project's Orb and this Thread's mode.",
            "To investigate a bug report (when asked to \"investigate bug_...\"), pass bug_report instead of prompt. A report has at most one investigating Thread: if it already has one, you get that Thread instead of a new one. dx writes its first message, which has the child load the report with read_bug_report; never copy a report's text into a prompt. Like any child, it starts in this Thread's Project unless you pass project_id.",
          ]),
      input: v.object({
        // Only a Space's create_thread has it; elsewhere it is absent.
        ...((space ? { request_post_id: requestPostIdInput } : {}) as {
          readonly request_post_id: typeof requestPostIdInput;
        }),
        prompt: v.optional(
          v.pipe(
            v.string(),
            v.minLength(1),
            v.maxLength(MESSAGE_MAX_CHARS),
            v.description(
              spaceParameter(
                "prompt",
                "The complete task for the child's agent. It cannot see this conversation. Required unless bug_report is set.",
              ),
            ),
          ),
        ),
        bug_report: v.optional(
          v.pipe(
            v.string(),
            v.minLength(1),
            v.maxLength(2_048),
            v.description(
              "A bug report ID (bug_...) or dx bug report URL: start the Thread that investigates it, instead of a prompt.",
            ),
          ),
        ),
        title: v.optional(
          v.pipe(
            v.string(),
            v.minLength(1),
            v.maxLength(256),
            v.description(
              spaceParameter(
                "title",
                "Title for the child Thread in the sidebar; kept as given. Omit to have one generated.",
              ),
            ),
          ),
        ),
        project_id: v.optional(
          v.pipe(
            v.string(),
            v.description(
              spaceParameter(
                "project_id",
                "Project ID for the child Thread. Defaults to this Thread's project. In a Thread shared with a workspace, the child is shared too, so it may use only this Thread's Project or a Project of that workspace the person you act for could start a Thread in; any other Project needs the owner's own message and their confirmation card.",
              ),
            ),
          ),
        ),
        orb_provider: v.optional(
          v.pipe(
            v.string(),
            v.maxLength(64),
            v.description(
              "The Orb provider, such as e2b or cloudflare. With no orb_size, the provider's default size. Omit both for the project's Orb.",
            ),
          ),
        ),
        orb_size: v.optional(
          v.pipe(
            v.string(),
            v.maxLength(64),
            v.description(
              "The Orb size: a size ID such as a1.tiny, or its short name such as tiny when orb_provider is set. Omit both for the project's Orb.",
            ),
          ),
        ),
        agent_mode: v.optional(
          v.pipe(
            v.string(),
            v.description(
              "The child's model: a mode (low, medium, high, or ultra), or any model id from list_agent_modes' models, such as github-copilot/claude-opus-5-5, the same models the composer offers. A claude-code/<model> runs the child through Claude Code on the owner's Claude Pro/Max plan, and bare claude-code takes this Thread's Claude Code model. Or plugin:<plugin>/<key> from list_agent_modes' pluginModes, to run the child as an installed plugin's agent, with its instructions, tools, and model. Defaults to this Thread's mode.",
            ),
          ),
        ),
        effort: v.optional(
          v.pipe(
            v.picklist(ThinkingLevel.literals),
            v.description(
              "With a model agent_mode: the effort it runs at, one of that model's efforts in list_agent_modes. Omit it for the model's default.",
            ),
          ),
        ),
        claude_plan: v.optional(
          v.pipe(
            v.string(),
            v.maxLength(128),
            v.description(
              "For a Claude Code child: the plan ID from list_agent_modes' claudePlans that it runs on for its whole life. Omit it to let dx pick the plan (list_agent_modes' claudeAutoPlan shows which and why), and name one only when the user asks for it. A plan that is used up is refused with its reset time.",
            ),
          ),
        ),
      }),
      run: async ({ data, toolCallId, signal }) =>
        withContext(async (context, owner) => {
          if ((data.prompt === undefined) === (data.bug_report === undefined))
            throw new Error(
              "create_thread needs either prompt or bug_report, not both.",
            );
          if (data.agent_mode?.startsWith("plugin:"))
            return {
              output: await startPluginModeChild(context, owner, {
                agentMode: data.agent_mode,
                prompt: data.prompt,
                title: data.title,
                projectId: await (async () => {
                  const named = await namedProject(
                    context,
                    owner,
                    data.project_id,
                  );
                  if (named.outside !== undefined)
                    await confirmSharedChild(
                      context,
                      owner,
                      named.outside,
                      data,
                      signal,
                    );
                  return named.projectId;
                })(),
                bugReport: data.bug_report !== undefined,
                orbChoice:
                  data.orb_provider !== undefined ||
                  data.orb_size !== undefined ||
                  data.claude_plan !== undefined,
              }),
            };
          if (data.effort !== undefined && data.agent_mode === undefined)
            throw new Error("effort needs a model agent_mode.");
          const selection: ThreadModelSelection | undefined =
            data.agent_mode === undefined
              ? owner.childSelection
              : await childModelSelection(
                  context,
                  owner,
                  data.agent_mode,
                  data.effort,
                );
          const runnerProfileId =
            data.orb_provider === undefined && data.orb_size === undefined
              ? undefined
              : resolveOrbChoice(
                  await orbCatalog(context),
                  data.orb_provider,
                  data.orb_size,
                );
          const named = await namedProject(context, owner, data.project_id);
          const projectId = named.projectId;
          // A Space's child is requested by the author of the post that
          // asked for it.
          const requestPost =
            space && data.request_post_id !== undefined
              ? await readSpacePost(
                  context.db,
                  callingThreadId,
                  data.request_post_id,
                )
              : undefined;
          if (requestPost === null)
            throw new Error(
              `Post ${data.request_post_id} was not found in this Space.`,
            );
          const requester =
            requestPost?.author_kind === "user" &&
            requestPost.author_user_id !== null
              ? (requestPost.author_user_id as UserId)
              : responseActor(owner.ownerUserId, responseRequesters);
          // A retried tool call reuses its Thread.
          const threadId = await idempotentThreadId(callSeed(toolCallId));
          if (data.bug_report !== undefined) {
            // Reports hold other people's private transcripts.
            if (owner.sharedFamilyRoot !== undefined)
              throw new Error(
                "A Thread shared with the workspace cannot start a bug report's investigation.",
              );
            const reportId = reportIdFrom(data.bug_report);
            signal?.throwIfAborted();
            const outcome = await investigateBugReport({
              bindings: context.bindings,
              principal: {
                userId: owner.ownerUserId,
                credentialScopes: ["personal", "workspace"],
              },
              reportId,
              threadId,
              parentThreadId: callingThreadId,
              sourceThreadId: callingThreadId,
              ...(projectId === undefined ? {} : { projectId }),
              ...(selection === undefined ? {} : { selection }),
              ...(data.claude_plan === undefined
                ? {}
                : { claudeConnectionId: data.claude_plan }),
              ...(runnerProfileId === undefined ? {} : { runnerProfileId }),
              threads: toolThreads(context),
            });
            if (outcome.kind === "not-found")
              throw new Error(`Bug report ${reportId} was not found.`);
            if (outcome.kind === "failed")
              throw new Error(`create_thread failed: ${outcome.message}`);
            if (outcome.kind === "existing")
              return {
                output: {
                  ...(outcome.threadId === undefined
                    ? {
                        note: "Another person's Thread already investigates this report.",
                      }
                    : {
                        threadId: outcome.threadId,
                        note: "This report already has an investigating Thread; no new one was started.",
                      }),
                  bugReport: reportId,
                  started: false,
                },
              };
            // The child counts as working until its activity shows.
            if (outcome.submissionId !== undefined) {
              const children =
                startedChildren.get(callingThreadId) ?? new Map();
              children.set(outcome.threadId, {
                submissionId: outcome.submissionId,
                until: Date.now() + STARTED_CHILD_MS,
              });
              startedChildren.set(callingThreadId, children);
            }
            return {
              output: {
                threadId: outcome.threadId,
                projectId: outcome.projectId ?? null,
                bugReport: reportId,
                started: true,
              },
            };
          }
          if (named.outside !== undefined)
            await confirmSharedChild(
              context,
              owner,
              named.outside,
              data,
              signal,
            );
          signal?.throwIfAborted();
          const opened = await withThreads(toolThreads(context), (threads) =>
            threads
              .open({
                actor: ownerPrincipal(owner.ownerUserId),
                attribution: relayFrom(owner),
                threadId,
                parentThreadId: callingThreadId,
                ...(projectId === undefined ? {} : { projectId }),
                // An explicit title is final: DxTitleAgent does not replace
                // it. Shortened as a Thread title is, so a long one never
                // fails.
                ...(data.title === undefined
                  ? {}
                  : {
                      title: generateThreadTitle(data.title),
                      keepTitle: true,
                    }),
                ...(runnerProfileId === undefined ? {} : { runnerProfileId }),
                ...(selection === undefined ? {} : { selection }),
                ...(data.claude_plan === undefined
                  ? {}
                  : { claudeConnectionId: data.claude_plan }),
                message: { text: data.prompt ?? "" },
                // A Space's child is requested by whoever asked the Space.
                ...(owner.space
                  ? { requestedBy: (requester ?? owner.ownerUserId) as UserId }
                  : {}),
              })
              .pipe(Effect.result),
          );
          if (Result.isFailure(opened)) {
            const reply = threadOpenReply(
              opened,
              `create_thread_${toolCallId}`,
            );
            throw routeFailure(
              "create_thread",
              reply.status,
              reply.body as Record<string, unknown>,
            );
          }
          const created = opened.success.thread;
          const submission = opened.success.initialSubmission;
          if (requestPost !== undefined)
            await context.db
              .prepare(
                "UPDATE threads SET request_post_id = ?2 WHERE id = ?1 AND parent_thread_id = ?3",
              )
              .bind(created.id, requestPost.id, callingThreadId)
              .run();
          // The child counts as working until its activity shows, so the
          // call returns without waiting for that record.
          if (submission?.submissionId !== undefined) {
            const children = startedChildren.get(callingThreadId) ?? new Map();
            children.set(created.id, {
              submissionId: submission.submissionId,
              until: Date.now() + STARTED_CHILD_MS,
            });
            startedChildren.set(callingThreadId, children);
          }
          return {
            output: {
              threadId: created.id,
              projectId: created.projectId ?? projectId ?? null,
            },
          };
        }),
    }),
    defineTool({
      name: "send_thread_message",
      description: description([
        "Send a message to another of this Thread owner's Threads, such as a child you started. It shows there as a message from this Thread. Returns as soon as the Thread accepts it; waitingForPlanReset means its Claude plan is used up and it answers once the plan resets then. A child you started replies with a message to this Thread; ask any other Thread for a reply in the message if you want one.",
        "Only the owner's own Threads can receive it, not Threads other people shared with them. If the Thread is working, the message steers its current turn. A message carries text only: files and commits do not transfer. Copy files with upload_thread_file, or have the recipient copy them with download_thread_file or download_thread_changes, and name the repository and branch of any commits.",
      ]),
      input: v.object({
        thread: threadIdInput("The thread ID, as create_thread returned it."),
        message: v.pipe(
          v.string(),
          v.minLength(1),
          v.maxLength(MESSAGE_MAX_CHARS),
          v.description("The message to deliver. Write it in full."),
        ),
        // Only a Space's send_thread_message has it; elsewhere it is absent.
        ...((space ? { ship: shipInput } : {}) as {
          readonly ship: typeof shipInput;
        }),
      }),
      run: async ({ data, toolCallId, signal }) =>
        withContext(async (context, owner) => {
          if (data.thread === callingThreadId)
            throw new Error("A Thread cannot send a message to itself.");
          const thread = await readThread(context, owner, data.thread);
          if (thread.lifecycle_state !== "active")
            throw new Error(`Thread ${data.thread} is archived.`);
          const working = thread.activity_status === "working";
          signal?.throwIfAborted();
          const text =
            space && data.ship === true
              ? `${await shipPromptOf(context, data.thread)}\n\n${data.message}`
              : data.message;
          const key = await sha256Hex(`${callSeed(toolCallId)}:send`);
          const posted = await withThreads(toolThreads(context), (threads) =>
            threads
              .post({
                actor: ownerPrincipal(owner.ownerUserId),
                threadId: data.thread,
                text,
                key,
                // Messages this tool sends come from the calling Thread.
                attribution: relayFrom(owner),
              })
              .pipe(Effect.result),
          );
          if (Result.isFailure(posted))
            throw new Error(
              `send_thread_message failed: ${posted.failure.refusal} (${posted.failure.message})`,
            );
          const { submissionId } = posted.success;
          await awaitActivity(context, data.thread, submissionId, signal);
          // Flue shows a message joining a running turn only once it joins;
          // until then the Thread's clients show that it is on its way. The
          // message itself stays in Flue.
          if (working) {
            const markSource = async () =>
              (
                await context.db
                  .prepare(
                    `UPDATE thread_activity_submission SET source_thread_id = ?
                      WHERE thread_id = ? AND submission_id = ?`,
                  )
                  .bind(callingThreadId, data.thread, submissionId)
                  .run()
              ).meta.changes > 0;
            // Thread activity can record the submission after the first
            // wait; one more wait catches a slow record.
            if (!(await markSource())) {
              await awaitActivity(context, data.thread, submissionId, signal);
              await markSource();
            }
            await publishRealtimeInvalidation(
              context.bindings,
              data.thread as ThreadId,
              "thread.invalidated",
            ).catch(() => undefined);
          }
          // A Thread whose plan is used up keeps the message and answers it
          // once the plan resets.
          return {
            output: {
              threadId: data.thread,
              submissionId,
              steered: working,
              ...(typeof thread.plan_resets_at !== "number"
                ? {}
                : {
                    waitingForPlanReset: new Date(
                      thread.plan_resets_at * 1000,
                    ).toISOString(),
                  }),
            },
          };
        }),
    }),
    defineTool({
      name: "get_thread_status",
      description: description([
        "Check one of this Thread owner's Threads: whether its agent is working or idle, its title, its last activity, and the text of its latest agent message.",
        "Idle means the Thread finished its turn and is waiting for a message, not that it failed. waitingForPlanReset means its Claude plan is used up: the messages it got are kept and it answers them by itself at that time. A child you started messages this Thread when it finishes, so do not call this repeatedly.",
      ]),
      input: v.object({ thread: threadIdInput("The thread ID.") }),
      run: async ({ data }) =>
        withContext(async (context, owner) => {
          const thread = await readThread(context, owner, data.thread);
          return {
            output: {
              ...threadState(thread),
              lastMessage: await lastAgentMessage(context, owner, data.thread),
            },
          };
        }),
    }),
    defineTool({
      name: "wait_for_threads",
      description: description([
        "Wait until each listed Thread is idle, meaning its agent finished its turn, or until the timeout. Returns each Thread's state and the text of its latest agent message, and settled: true when every Thread is idle or archived.",
        "Use it only when you cannot continue your turn without a Thread's result; otherwise a child's result arrives as a message that starts a new turn here. On a timeout, call it again to keep waiting.",
      ]),
      input: v.object({
        threads: v.pipe(
          v.array(threadIdInput("A thread ID.")),
          v.minLength(1),
          v.maxLength(WAIT_MAX_THREADS),
          v.description(`Thread IDs to wait on, at most ${WAIT_MAX_THREADS}.`),
        ),
        timeout_seconds: v.optional(
          v.pipe(
            v.number(),
            v.integer(),
            v.minValue(1),
            v.maxValue(WAIT_MAX_SECONDS),
            v.description(
              `Seconds to wait, from 1 to ${WAIT_MAX_SECONDS}. Defaults to 120.`,
            ),
          ),
        ),
      }),
      run: async ({ data, signal }) =>
        withContext(async (context, owner) => {
          const ids = [...new Set(data.threads)];
          if (ids.includes(callingThreadId))
            throw new Error("A Thread cannot wait for itself.");
          const deadline = Date.now() + (data.timeout_seconds ?? 120) * 1_000;
          const isSettled = (rows: ReadonlyMap<string, ThreadRow>) =>
            ids.every((id) => {
              const row = rows.get(id);
              return (
                row === undefined ||
                row.activity_status === "idle" ||
                row.lifecycle_state !== "active"
              );
            });
          let rows = await readThreads(context, owner, ids);
          // Threads already settled need no hub connection. Otherwise
          // subscribe, then read again, so a Thread that settled before the
          // subscription is seen and one that settles after sends this wait
          // a hint. Without the hub, poll D1.
          const hints = isSettled(rows)
            ? undefined
            : await listenForThreadHints(
                context.bindings,
                owner.ownerUserId,
                ids,
              );
          let listening = hints !== undefined;
          try {
            if (hints !== undefined)
              rows = await readThreads(context, owner, ids);
            while (!isSettled(rows)) {
              const remaining = deadline - Date.now();
              if (listening && hints !== undefined) {
                if (remaining <= 0) break;
                // A hint wakes the wait; D1 decides. The periodic read
                // covers a hint the best-effort hub dropped.
                const wake = await hints.next(
                  Math.min(remaining, WAIT_HINT_RECHECK_MS),
                  signal,
                );
                if (wake === "closed") listening = false;
              } else {
                if (remaining < WAIT_POLL_MS) break;
                await pause(WAIT_POLL_MS, signal);
              }
              rows = await readThreads(context, owner, ids);
            }
          } finally {
            hints?.close();
          }
          const settled = isSettled(rows);
          return {
            output: {
              settled,
              threads: await Promise.all(
                ids.map(async (id) => {
                  const row = rows.get(id);
                  return row === undefined
                    ? { threadId: id, state: "not-found" }
                    : {
                        ...threadState(row),
                        lastMessage: await lastAgentMessage(context, owner, id),
                      };
                }),
              ),
            },
          };
        }),
    }),
    defineTool({
      name: "list_orbs",
      description: description([
        "List the Orbs this Thread's owner can start a child Thread on: each provider (such as e2b or cloudflare) with its status and whose key pays, and the sizes it offers with CPU, memory, and disk. Also returns the size a new Thread in the project gets by default.",
        "Call it before create_thread when the user names a provider or size, or asks what is available. Pass the provider ID and a size ID to create_thread as orb_provider and orb_size.",
      ]),
      input: v.object({
        project_id: v.optional(
          v.pipe(
            v.string(),
            v.description(
              "Project ID to check. Defaults to this Thread's project.",
            ),
          ),
        ),
      }),
      run: async ({ data }) =>
        withContext(async (context, owner) => {
          // A lookup starts nothing, so a Project outside the sharing
          // needs no card here.
          const { projectId } = await namedProject(
            context,
            owner,
            data.project_id,
          );
          const query =
            projectId === undefined
              ? ""
              : `?projectId=${encodeURIComponent(projectId)}`;
          const [providers, defaults] = await Promise.all([
            ownerRequest(
              context,
              owner,
              "GET",
              `/v1/settings/personal/orb-providers${query}`,
            ),
            ownerRequest(
              context,
              owner,
              "GET",
              "/v1/settings/personal/projects",
            ),
          ]);
          if (!providers.response.ok)
            throw routeFailure(
              "list_orbs",
              providers.response.status,
              providers.payload,
            );
          if (!defaults.response.ok)
            throw routeFailure(
              "list_orbs",
              defaults.response.status,
              defaults.payload,
            );
          const resolved =
            (
              providers.payload?.data as
                | {
                    readonly resolved: ReadonlyArray<{
                      readonly providerId: string;
                      readonly scope: string;
                      readonly status: string;
                    }>;
                  }
                | undefined
            )?.resolved ?? [];
          const settings = defaults.payload?.data as
            | {
                readonly catalog: RunnerProfileCatalog;
                readonly restrictions: {
                  readonly allowedRunnerProfileIds: ReadonlyArray<string> | null;
                };
                readonly resolved: {
                  readonly runnerProfileId: { readonly value: string };
                };
              }
            | undefined;
          if (settings === undefined)
            throw new Error(
              "list_orbs failed: the Orb catalog is unavailable.",
            );
          const allowed = settings.restrictions.allowedRunnerProfileIds;
          // Only a project the owner reaches: their own, or their
          // workspace's while they belong to it.
          const projectDefault =
            projectId === undefined
              ? null
              : await context.db
                  .prepare(
                    `SELECT runner_profile_id FROM projects
                      WHERE id = ?1 AND ${threadProjectReachableSql("projects", "?2")}`,
                  )
                  .bind(projectId, owner.ownerUserId)
                  .first<string>("runner_profile_id");
          if (data.project_id !== undefined && projectDefault === null)
            throw new Error(`Project ${data.project_id} was not found.`);
          return {
            output: {
              projectId: projectId ?? null,
              defaultSize:
                projectDefault ?? settings.resolved.runnerProfileId.value,
              providers: (
                settings.catalog.providers ??
                [
                  ...new Set(settings.catalog.profiles.map((p) => p.adapter)),
                ].map((adapter) => ({ adapter, displayName: adapter }))
              )
                // A beta provider the owner has not turned on (#1924), or a
                // deployment-only one not offered to them (a deployment's
                // own offer before it launches), is not listed either.
                .filter(
                  ({ adapter }) =>
                    (orbProviderBetaFeature(adapter) === undefined &&
                      !isDeploymentOnlyOrbProvider(adapter)) ||
                    resolved.some(({ providerId }) => providerId === adapter),
                )
                .map((provider) => {
                  const usable = resolved.find(
                    ({ providerId }) => providerId === provider.adapter,
                  );
                  return {
                    provider: provider.adapter,
                    name: provider.displayName,
                    // ready, building, or failed; unavailable when the owner
                    // has no key or deployment access for it.
                    status: usable?.status ?? "unavailable",
                    ...(usable === undefined ? {} : { paidBy: usable.scope }),
                    sizes: settings.catalog.profiles
                      .filter(
                        (profile) =>
                          profile.adapter === provider.adapter &&
                          profile.availability === "available" &&
                          (allowed === null || allowed.includes(profile.id)),
                      )
                      .map((profile) => ({
                        size: profile.id,
                        cpu: profile.resources.cpuCores,
                        memoryGb: profile.resources.memoryMb / 1024,
                        diskGb: profile.resources.diskGb,
                      })),
                  };
                }),
            },
          };
        }),
    }),
    defineTool({
      name: "list_agent_modes",
      description: description([
        "List what a child Thread can run on for this Thread's owner. modes: the agent modes (low, medium, high, ultra) with the model and thinking level each uses, and whether a connection serves that model now. models: every model the composer's model picker offers, each with the connection that serves it and the efforts it takes; pass its mode as agent_mode and, optionally, one of its efforts as effort. pluginModes lists agents installed plugins offer, each with its own instructions, tools, and model; pass its mode, plugin:<plugin>/<key>, as agent_mode. Models marked agent Claude Code run the child through Claude Code on the owner's Claude Pro/Max plan; with one connected it also lists claudePlans: each plan's ID, its limits and reset times as Claude Code last reported them, and until when it is used up. Each plan also shows its running Threads, and claudeAutoPlan names the plan dx picks for a Claude Code child that names none, and why. Also returns this Thread's mode, which a child gets by default.",
        "Call it before create_thread when the user asks for a mode or a model. Pass the mode to create_thread as agent_mode. For Claude Code, pass a plan's ID as claude_plan; when claudeAutoPlan is listed, omit claude_plan to take it unless the user names a plan. A child stays on its plan; it never moves to another.",
      ]),
      input: v.object({}),
      run: async () =>
        withContext(async (context, owner) => {
          // A Space runs no plugin code, so it has no plugin modes.
          const [choices, pluginModes] = await Promise.all([
            ownerChoices(context, owner, "list_agent_modes"),
            owner.space
              ? []
              : import("../plugins/agents/agents.js").then(
                  ({ listPluginAgentModes }) =>
                    listPluginAgentModes(
                      context.bindings,
                      context.db,
                      callingThreadId,
                    ),
                ),
          ]);
          // A child gets this by default: a Space's thread model, or the
          // calling Thread's own.
          const childDefault = owner.childSelection;
          const claudeCaller =
            childDefault?.kind === "model" &&
            isClaudeCodeModel(childDefault.model)
              ? childDefault
              : undefined;
          return {
            output: {
              currentMode:
                childDefault?.kind === "mode"
                  ? childDefault.mode
                  : claudeCaller !== undefined
                    ? claudeCaller.model
                    : childDefault?.kind === "model"
                      ? `model:${childDefault.model}`
                      : "medium",
              modes: [
                ...choices.modes.map((mode) => ({
                  mode: mode.mode,
                  model: mode.config.model,
                  thinking: mode.config.thinking,
                  served: mode.served,
                  ...(mode.servingConnectionName === null
                    ? {}
                    : { connection: mode.servingConnectionName }),
                })),
              ],
              // The composer's models: any of them is an agent_mode.
              models: threadModelOptions(choices).map((option) => ({
                mode: option.model,
                name: option.name,
                connection: option.connection,
                ...(option.efforts.length === 0
                  ? {}
                  : {
                      efforts: option.efforts,
                      defaultEffort:
                        option.claudeCode && claudeCaller?.thinking
                          ? claudeCaller.thinking
                          : option.defaultEffort,
                    }),
                ...(option.claudeCode ? { agent: "Claude Code" } : {}),
              })),
              ...(pluginModes.length === 0
                ? {}
                : {
                    pluginModes: pluginModes.map((mode) => ({
                      mode: mode.agentMode,
                      label: mode.label,
                      plugin: mode.install.displayName,
                      ...(mode.description === undefined
                        ? {}
                        : { description: mode.description }),
                      model: mode.definition.model ?? "this Thread's mode",
                      ...(mode.definition.reasoningEffort === undefined
                        ? {}
                        : { reasoningEffort: mode.definition.reasoningEffort }),
                    })),
                  }),
              ...(choices.claudePlans.length === 0
                ? {}
                : {
                    claudePlans: choices.claudePlans.map((plan) =>
                      claudePlanListing(
                        plan,
                        claudeCaller?.model ?? CLAUDE_CODE_DEFAULT_MODEL,
                      ),
                    ),
                    ...claudeAutoPlanListing(
                      choices.claudePlans,
                      claudeCaller?.model ?? CLAUDE_CODE_DEFAULT_MODEL,
                    ),
                  }),
            },
          };
        }),
    }),
    defineTool({
      name: "update_thread",
      description: description([
        "Rename, recolor, pin or unpin, snooze or wake, or archive or restore one of this Thread owner's Threads. Omit thread to update this Thread. Change only what the user asked for. In a Thread shared with the workspace, only the owner's own message can pin or snooze.",
        "Archiving stops the Thread's Orb, so this Thread cannot archive itself.",
        "Snoozing hides a Thread from the owner's sidebar until its wake time; it keeps its Orb and keeps working. A message someone sends wakes it early. Threads started by another Thread follow their parent and cannot be snoozed.",
      ]),
      input: v.object({
        thread: v.optional(
          threadIdInput("The thread ID. Omit to update this Thread."),
        ),
        title: v.optional(
          v.pipe(
            v.string(),
            v.minLength(1),
            v.maxLength(256),
            v.description("New title."),
          ),
        ),
        color: v.optional(
          v.pipe(
            v.picklist([...THREAD_COLORS, "auto"]),
            v.description(
              `The Thread's color in the sidebar: ${THREAD_COLORS.join(", ")}, or auto to derive one from the Thread.`,
            ),
          ),
        ),
        pinned: v.optional(
          v.pipe(v.boolean(), v.description("True to pin, false to unpin.")),
        ),
        archived: v.optional(
          v.pipe(
            v.boolean(),
            v.description("True to archive, false to restore."),
          ),
        ),
        snoozed_until: v.optional(
          v.pipe(
            v.string(),
            v.check(
              (value) => value === "none" || !Number.isNaN(Date.parse(value)),
              "Use an ISO 8601 date and time, or none.",
            ),
            v.description(
              "ISO 8601 date and time to snooze the Thread until, within a year, such as 2026-10-22T09:00:00+05:30; or none to wake it.",
            ),
          ),
        ),
      }),
      run: async ({ data }) =>
        withContext(async (context, owner) => {
          const threadId = data.thread ?? callingThreadId;
          if (
            data.title === undefined &&
            data.color === undefined &&
            data.pinned === undefined &&
            data.archived === undefined &&
            data.snoozed_until === undefined
          )
            throw new Error(
              "Name at least one of title, color, pinned, snoozed_until, or archived.",
            );
          if (data.archived === true && threadId === callingThreadId)
            throw new Error("This Thread cannot archive itself.");
          // Pins and snoozes are the owner's own sidebar. In a shared
          // Thread only the owner's own message changes them; a member's
          // request, an automation, or another Thread's relay may still
          // rename, recolor, or archive, which Spaces rely on.
          if (
            (data.pinned !== undefined || data.snoozed_until !== undefined) &&
            owner.sharedFamilyRoot !== undefined &&
            !actsAsOwner(owner.ownerUserId, responseRequesters)
          )
            throw new Error(
              "In a Thread shared with the workspace, only the owner's own message can pin, unpin, snooze, or wake a Thread: they are the owner's sidebar. Leave out pinned and snoozed_until, or ask the owner to send the request.",
            );
          await readThread(context, owner, threadId);
          const patch = async (path: string, body: unknown) => {
            const { response, payload } = await ownerRequest(
              context,
              owner,
              "PATCH",
              `/v1/threads/${encodeURIComponent(threadId)}${path}`,
              body,
            );
            if (!response.ok)
              throw routeFailure("update_thread", response.status, payload);
          };
          // Restore before pinning: only an active Thread can be pinned.
          if (data.archived === false)
            await patch("/archive", { archived: false });
          // A rename also ends a pending generated title.
          if (data.title !== undefined || data.color !== undefined)
            await patch("", {
              ...(data.title === undefined ? {} : { title: data.title }),
              ...(data.color === undefined
                ? {}
                : { color: data.color === "auto" ? null : data.color }),
            });
          if (data.pinned !== undefined)
            await patch("/pin", { pinned: data.pinned });
          // After pinning, which wakes a snoozed Thread.
          if (data.snoozed_until !== undefined)
            await patch("/snooze", {
              snoozedUntil:
                data.snoozed_until === "none"
                  ? null
                  : new Date(data.snoozed_until).toISOString(),
            });
          if (data.archived === true)
            await patch("/archive", { archived: true });
          return {
            output: threadState(await readThread(context, owner, threadId)),
          };
        }),
    }),
    // find_thread and read_thread only read; see thread-search/agent-tools.ts.
    ...createThreadSearchTools(callingThreadId, getContext, { claudeCode }),
  ];
};
