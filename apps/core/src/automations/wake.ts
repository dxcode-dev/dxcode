import type { MessageAutomation } from "@dx/api";
import { THREAD_TITLE_MAX_LENGTH, type ThreadModelSelection } from "@dx/domain";
import { Effect, Result } from "effect";
import {
  agentModeSelection,
  idempotentThreadId,
  sha256Hex,
} from "../threads/agent-tools.js";
import { ownerPrincipal } from "../threads/owner-principal.js";
import {
  openRefusalText,
  ThreadPostRefused,
  type ThreadsLayer,
  type ThreadsShape,
  withThreads,
} from "../threads/threads.js";

/**
 * How work after a turn starts. A dx run ends with its turn, in dx mode and
 * in Claude Code mode alike, so nothing waits in the workspace: a schedule or
 * a GitHub event wakes a Thread the same way `send_thread_message` does, by
 * posting a user message as the owner with `Threads.post`. Flue admits
 * it as a new turn (or steers a running one), DxAgent resolves the Thread's
 * model, and a Claude Code Thread resumes its Claude session. The message's
 * author tag carries `automation`, so the agent and the transcript know it
 * did not come from a person.
 *
 * Every delivery has an idempotency key derived from what fired, so a sweep
 * that runs twice delivers once.
 */

export interface WakeTarget {
  /** The Threads service, built where the wake's work entered Core. */
  readonly threads: ThreadsLayer;
  readonly ownerUserId: string;
  /**
   * What fired: a schedule, an artifact, a settings decision, or a
   * provider's events, which carry the tag its issue tools declare.
   */
  readonly automation: MessageAutomation;
  /**
   * Who set up the schedule or subscription that fired (its
   * `created_by_user_id`, else the owner), carried in the message's tag so
   * the response acts for them; absent for any other automation.
   */
  readonly createdBy?: string;
}

/** What the wake's message carries in its author tag. */
const attributionOf = (target: WakeTarget) => ({
  automation: target.automation,
  ...(target.createdBy === undefined ? {} : { createdBy: target.createdBy }),
});

/** A refused delivery as the sweep logs it: what failed, then why. */
const failure = (operation: string, refusal: string, message: string) =>
  new Error(`${operation} failed: ${refusal} (${message})`);

/** Runs `post` on the owner's Threads; a refusal rejects as one line. */
const asOwner = async <A>(
  target: Pick<WakeTarget, "threads">,
  operation: string,
  ask: (threads: ThreadsShape) => Effect.Effect<A, ThreadPostRefused>,
) => {
  try {
    return await withThreads(target.threads, ask);
  } catch (cause) {
    if (cause instanceof ThreadPostRefused)
      throw failure(operation, cause.refusal, cause.message);
    throw cause;
  }
};

/** Delivers a message to an existing Thread; returns its submission. */
export const deliverMessage = async (
  target: WakeTarget,
  threadId: string,
  body: string,
  key: string,
) => {
  const idempotencyKey = await sha256Hex(key);
  const { submissionId } = await asOwner(
    target,
    "Delivering the message",
    (threads) =>
      threads.post({
        actor: ownerPrincipal(target.ownerUserId),
        threadId,
        text: body,
        key: idempotencyKey,
        attribution: attributionOf(target),
      }),
  );
  return submissionId;
};

/**
 * Runs an existing Thread's failed turn again, as its owner's Retry does:
 * the history it has, with nothing added. The key names what is retried, so
 * a repeated sweep admits one submission. Returns its submission.
 */
export const resumeThread = async (
  target: Omit<WakeTarget, "automation">,
  threadId: string,
  key: string,
) => {
  const idempotencyKey = await sha256Hex(key);
  const { submissionId } = await asOwner(
    target,
    "Resuming the Thread",
    (threads) =>
      threads.resume({
        actor: ownerPrincipal(target.ownerUserId),
        threadId,
        key: idempotencyKey,
      }),
  );
  return submissionId;
};

/**
 * The selection a new Thread runs: the agent mode the automation saved, or
 * the selection of the Thread it belongs to.
 */
export const selectionFor = async (
  db: D1Database,
  threadId: string,
  agentMode: string | null,
) => {
  const stored = await db
    .prepare("SELECT model_selection FROM threads WHERE id = ?")
    .bind(threadId)
    .first<string>("model_selection");
  let selection: ThreadModelSelection | undefined;
  try {
    selection =
      stored === null
        ? undefined
        : (JSON.parse(stored) as ThreadModelSelection);
  } catch {
    selection = undefined;
  }
  return agentMode === null
    ? selection
    : agentModeSelection(agentMode, selection);
};

/**
 * Starts a child Thread of `parentThreadId` with a first message. The key
 * names the Thread, so a repeated sweep finds the one it started.
 */
export const startThread = async (
  target: WakeTarget,
  input: {
    readonly parentThreadId: string;
    readonly projectId?: string;
    readonly title: string;
    readonly prompt: string;
    readonly selection: ThreadModelSelection | undefined;
    readonly key: string;
  },
) => {
  const threadId = await idempotentThreadId(input.key);
  // No one picks a plan here: a Claude Code Thread an automation starts
  // takes dx's automatic pick at creation. A repeated start answers with
  // the Thread the first one created.
  const opened = await withThreads(target.threads, (threads) =>
    threads
      .open({
        actor: ownerPrincipal(target.ownerUserId),
        threadId,
        parentThreadId: input.parentThreadId,
        ...(input.projectId === undefined
          ? {}
          : { projectId: input.projectId }),
        // A title longer than the Thread title limit fails validation.
        title: input.title.slice(0, THREAD_TITLE_MAX_LENGTH).trimEnd(),
        keepTitle: true,
        ...(input.selection === undefined
          ? {}
          : { selection: input.selection }),
        message: { text: input.prompt },
        attribution: attributionOf(target),
      })
      .pipe(Effect.result),
  );
  if (Result.isFailure(opened))
    throw new Error(
      `Starting a Thread failed: ${openRefusalText(opened.failure)}`,
    );
  return opened.success.thread.id;
};
