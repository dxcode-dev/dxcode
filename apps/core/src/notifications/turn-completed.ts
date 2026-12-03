import type { ThreadId, UserId } from "@dx/domain";
import { Effect, Result } from "effect";
import { claudePlanResetOf } from "../claude-code/plan-wait.js";
import {
  type ConversationReply,
  deliverConversationReply,
  REPLY_EXCERPT_CHARS,
  REPLY_REASON_TEXT,
  type ReplyHandles,
  recordConversationReply,
  recordUnresolvedTurn,
} from "../conversations/receive.js";
import type { Bindings } from "../http/types.js";
import { notificationLogger } from "../logging.js";
import { threadPresentUsers } from "../realtime/publication.js";
import { classifyRunFailure, runFailureText } from "../runtime/run-failure.js";
import { sha256Hex } from "../threads/agent-tools.js";
import { ownerPrincipal } from "../threads/owner-principal.js";
import { type ThreadsLayer, withThreads } from "../threads/threads.js";
import { runProviderEvent } from "./channels/plugin-channel.js";
import { conversationReplyRunner } from "./conversation-replies.js";
import { cutExcerpt, plainExcerptText } from "./excerpt.js";
import { settledTurn } from "./latest-reply.js";
import { publishNotification } from "./publish.js";

/**
 * The agent settled a submission. Flue reports it once per submission, and
 * once for each message that joined the running turn.
 */
export interface TurnCompletion {
  readonly threadId: ThreadId;
  readonly submissionId: string;
  readonly outcome: "completed" | "failed" | "aborted";
  /** Why a failed turn failed, as Flue settled it. */
  readonly error?: { readonly message: string; readonly type?: string };
}

const FINISHED_WITHOUT_REPLY =
  "The agent finished its turn and is waiting for you.";
const STOPPED = "The agent stopped before finishing its turn.";
/** A failed child tells its parent at most once in this window. */
const PARENT_NOTICE_WINDOW_MS = 30 * 60_000;
const EXCERPT_FAILURE_CHARS = 240;

/** What a failed turn tells people, without dx's failure stamp. */
const failureText = (error: TurnCompletion["error"]) => {
  if (error === undefined || error.message.trim() === "") return undefined;
  const code = classifyRunFailure({ message: error.message }).code;
  if (code === "WORKSPACE_DISK_FULL")
    return "Orb disk full: the turn failed before the agent could start. Send a message to retry: dx clears package caches and temporary files first, and if the disk is still full, starts the agent in recovery mode to free space.";
  return `The turn failed: ${runFailureText(error.message).slice(0, EXCERPT_FAILURE_CHARS)}`;
};

/**
 * A child Thread's failed turn, told to the parent that started it: its
 * agent never replied, so without this the parent waits forever (#1614).
 * Sent as a message from the child, so it starts the parent's turn; at most
 * once per child in PARENT_NOTICE_WINDOW_MS, so a child that keeps failing
 * cannot loop with its parent. A turn stopped on its Claude plan's limit
 * waits for the plan's reset and then runs again by itself
 * (claude-code/plan-wait.ts), so the parent hears that, once per reset,
 * however often the child is woken while it waits. Answers whether the
 * parent took it.
 */
const tellParent = async (
  threads: ThreadsLayer,
  ownerUserId: UserId,
  child: { readonly id: ThreadId; readonly title: string | null },
  parentThreadId: string,
  text: string,
  planResetsAt: number | undefined,
) => {
  const window = Math.floor(Date.now() / PARENT_NOTICE_WINDOW_MS);
  const resumes =
    planResetsAt === undefined
      ? ""
      : ` dx runs it again by itself when the plan resets at ${new Date(
          planResetsAt * 1000,
        )
          .toISOString()
          .slice(0, 16)
          .replace("T", " ")} UTC, and it reports then.`;
  const key = await sha256Hex(
    planResetsAt === undefined
      ? `turn-failed:${child.id}:${String(window)}`
      : `turn-failed:${child.id}:plan:${String(planResetsAt)}`,
  );
  const posted = await withThreads(threads, (service) =>
    service
      .post({
        actor: ownerPrincipal(ownerUserId),
        threadId: parentThreadId,
        text: `Child Thread ${child.title === null ? "" : `"${child.title}" `}(${child.id}) failed its turn and could not reply. ${text}${resumes}`,
        key,
        attribution: { sourceThreadId: child.id },
      })
      .pipe(Effect.result),
  );
  return Result.isSuccess(posted);
};

/** How long the reply's first try, at the turn's end, waits on the handler. */
const TURN_END_REPLY_TIMEOUT_MS = 5_000;

type SettledTurn = Awaited<ReturnType<typeof settledTurn>>;

/**
 * The reply a settled turn sends its conversation, from the turn as read:
 * `none` when no message from the conversation woke or joined it, so a turn
 * woken only in dx, by a schedule, or by another Thread stays in dx. A
 * failed turn sends a fixed sentence and its reason, never the run's error,
 * which is written for the owner and may name their plan or account.
 */
const conversationReplyOf = (
  turn: SettledTurn,
  settled: {
    readonly threadId: string;
    readonly outcome: TurnCompletion["outcome"];
    readonly link: string;
  },
): ConversationReply | "none" => {
  if (turn.fromConversation === undefined) return "none";
  const text =
    settled.outcome === "completed"
      ? (turn.replyText ?? FINISHED_WITHOUT_REPLY)
      : settled.outcome === "failed"
        ? REPLY_REASON_TEXT.turn_failed
        : STOPPED;
  return {
    threadId: settled.threadId,
    reach: turn.fromConversation,
    // A reply is named by its message, so messages that joined the turn
    // share it; a turn that ended with none, by the turn.
    replyId:
      settled.outcome === "completed" && turn.replyId !== undefined
        ? turn.replyId
        : `turn:${turn.submissionId}`,
    outcome: settled.outcome,
    ...(settled.outcome === "failed" ? { reason: "turn_failed" as const } : {}),
    text,
    excerpt: cutExcerpt(plainExcerptText(text), REPLY_EXCERPT_CHARS),
    link: settled.link,
  };
};

/**
 * Reads a settled turn's reply again, for one written while its history
 * could not be read (the cron's handle, `ReplyHandles.resolveTurn`).
 */
export const conversationTurnResolver =
  (
    /** The Threads service where the work entered Core. */
    threads: ThreadsLayer,
  ): ReplyHandles["resolveTurn"] =>
  async (turn) => {
    const read = await settledTurn(
      threads,
      turn.ownerUserId as UserId,
      turn.threadId,
      turn.submissionId,
      { whole: true },
    ).catch(() => undefined);
    return read?.read === true ? conversationReplyOf(read, turn) : undefined;
  };

/**
 * The settled turn's reply to the outside conversation the Thread is bound
 * to (`conversation.reply`), written to its outbox and handed to the
 * install that brings the conversation in, when a message from that
 * conversation woke the turn or joined it: someone there waits for it,
 * whether or not the owner watched the turn in dx. A turn whose history
 * cannot be read yet is written unresolved, and the cron reads it again.
 * Example: Arjun's Slack mention woke the turn and he watches the Thread
 * in dx; the agent's answer still reaches the Slack thread.
 */
const replyToConversation = async (
  handles: {
    readonly db: D1Database;
    readonly origin: string;
    readonly runReply: ReturnType<typeof conversationReplyRunner>;
    readonly threads: ThreadsLayer;
  },
  completion: TurnCompletion,
  ownerUserId: UserId,
  turnOf: (ownerUserId: UserId) => Promise<SettledTurn>,
) => {
  const link = `${handles.origin}/threads/${encodeURIComponent(completion.threadId)}`;
  const turn = await turnOf(ownerUserId);
  if (turn.read !== true) {
    // Unreadable, or a page that no longer holds the turn (the next
    // message started another): which turn this submission joined, and so
    // its reply, is read later, as a whole. The row keeps it until then.
    notificationLogger.warn("A conversation's reply waits for its history.", {
      event: "conversation_reply_turn_unknown",
      threadId: completion.threadId,
    });
    await recordUnresolvedTurn(handles.db, {
      threadId: completion.threadId,
      submissionId: completion.submissionId,
      outcome: completion.outcome,
      link,
    });
    return;
  }
  const reply = conversationReplyOf(turn, {
    threadId: completion.threadId,
    outcome: completion.outcome,
    link,
  });
  if (reply === "none") return;
  const recorded = await recordConversationReply(handles.db, reply);
  if (recorded !== undefined)
    await deliverConversationReply(
      {
        db: handles.db,
        runReply: handles.runReply,
        resolveTurn: conversationTurnResolver(handles.threads),
      },
      recorded.pluginId,
      recorded.replyId,
      { first: true },
    );
};

/**
 * Notifies a Thread's owner that its agent finished, with what the agent
 * said, or why the turn failed. Only root Threads notify the owner: a child
 * Thread is the agent's own errand, and its parent is already waiting on it,
 * so a child's failed turn is told to its parent instead (or to the owner
 * when the parent can no longer take it). A cancelled turn notifies nobody
 * — the person who stopped it is looking at it. Neither does a turn whose
 * owner has that Thread open: they are watching the reply arrive, and a
 * notification about what is already on their screen is noise.
 *
 * Never throws: a notification must not disturb the runtime observation it
 * rides on.
 */
export const notifyTurnCompleted = async (
  bindings: Bindings,
  /** The Threads service where the settled turn's observation entered Core. */
  threads: ThreadsLayer,
  completion: TurnCompletion,
): Promise<void> => {
  const db = bindings.DB;
  if (db === undefined) return;
  // The settled turn, read once for the conversation's reply and the
  // owner's notification.
  let turnRead: Promise<SettledTurn> | undefined;
  const turnOf = (ownerUserId: UserId) => {
    turnRead ??= settledTurn(
      threads,
      ownerUserId,
      completion.threadId,
      completion.submissionId,
    ).catch((cause): SettledTurn => {
      notificationLogger.warn("The finished turn's reply was not read.", {
        event: "turn_completion_reply_read_failed",
        threadId: completion.threadId,
        cause,
      });
      return { submissionId: completion.submissionId };
    });
    return turnRead;
  };
  try {
    // The Thread, and whether an outside conversation is bound to it, in
    // the one read every settled turn already made.
    const thread = await db
      .prepare(
        `SELECT t.owner_user_id, t.parent_thread_id, t.title,
                p.lifecycle_state AS parent_lifecycle_state,
                b.thread_id IS NOT NULL AS bound
           FROM threads t
           LEFT JOIN threads p ON p.id = t.parent_thread_id
           LEFT JOIN channel_thread b ON b.thread_id = t.id
          WHERE t.id = ?1 AND t.lifecycle_state != 'deleted'`,
      )
      .bind(completion.threadId)
      .first<{
        owner_user_id: string;
        parent_thread_id: string | null;
        title: string | null;
        parent_lifecycle_state: string | null;
        bound: number;
      }>();
    if (thread === null) return;
    // An outside conversation hears every settled turn it woke or joined, before any rule
    // below that keeps the owner from being notified.
    if (thread.bound === 1)
      await replyToConversation(
        {
          db,
          threads,
          origin: bindings.DX_AUTH_URL?.trim().replace(/\/+$/, "") ?? "",
          runReply: conversationReplyRunner({
            db,
            // The owner's notification waits for this try; a slow handler
            // gets its full time from the cron's next one.
            timeoutMs: TURN_END_REPLY_TIMEOUT_MS,
            runEvent: (provider, event, payload, timeoutMs) =>
              runProviderEvent(
                bindings,
                db,
                provider,
                event,
                payload,
                timeoutMs,
              ),
          }),
        },
        completion,
        thread.owner_user_id as UserId,
        turnOf,
      ).catch((cause) =>
        notificationLogger.warn("A conversation's reply was not recorded.", {
          event: "conversation_reply_record_failed",
          threadId: completion.threadId,
          cause,
        }),
      );
    if (completion.outcome === "aborted") return;
    const failure =
      completion.outcome === "failed"
        ? failureText(completion.error)
        : undefined;
    // A child's turn is its parent's errand: only a failure is news there.
    // A parent that is gone or archived cannot take it; the owner can.
    if (thread.parent_thread_id !== null) {
      if (failure === undefined) return;
      const told =
        thread.parent_lifecycle_state === "active" &&
        (await tellParent(
          threads,
          thread.owner_user_id as UserId,
          { id: completion.threadId, title: thread.title },
          thread.parent_thread_id,
          failure,
          claudePlanResetOf(completion.error?.message),
        ).catch(() => false));
      if (told) return;
    }
    const ownerUserId = thread.owner_user_id as UserId;
    const watching = await threadPresentUsers(bindings, completion.threadId);
    if (watching.has(ownerUserId)) return;
    const turn = await turnOf(ownerUserId);
    // Keyed by the turn, not the submission: messages that joined a running
    // turn settle with it, and the person is told about that turn once.
    await publishNotification(bindings, {
      topic: "turn_completed",
      sourceKey: `turn:${turn.submissionId}`,
      recipients: [ownerUserId],
      threadId: completion.threadId,
      // Opens the Thread at the reply it quotes.
      ...(completion.outcome === "completed" && turn.replyRow !== undefined
        ? { messageId: turn.replyRow }
        : {}),
      excerpt:
        completion.outcome === "completed"
          ? (turn.reply ?? FINISHED_WITHOUT_REPLY)
          : (failure ?? STOPPED),
    });
  } catch (cause) {
    notificationLogger.warn("Turn completion was not notified.", {
      event: "turn_completion_notify_failed",
      threadId: completion.threadId,
      cause,
    });
  }
};
