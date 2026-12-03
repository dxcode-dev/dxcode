/**
 * The agent's replies to outside conversations (`conversation.reply`,
 * wiki/plugin-api-design.md, step 4): when a turn of a Thread bound to a
 * conversation settles, its reply is written to an outbox (`channel_reply`)
 * and the install that brings the conversation in hears it, so the people
 * there get the answer. Written for every settled turn that a message from
 * the conversation woke or joined (a turn woken only in dx sends nothing),
 * and
 * whether or not the owner has the Thread open in dx; a message dx accepted
 * from the conversation but could not deliver is reported the same way, as
 * `failed`.
 *
 * Example: Arjun's mention in a Slack thread opened a Thread. The agent
 * answers while Arjun watches it in dx. The reply is written, and the Slack
 * plugin's handler posts its excerpt and link in the Slack thread and
 * answers `accepted: true`. Had it answered `false`, the cron would try
 * again a minute later, then less often, for an hour.
 */

import {
  type ConversationReplyEvent,
  type ConversationReplyReason,
  PLUGIN_LIMITS,
} from "@dxcode/plugin-api";

/** Whether the install took a reply. */
export type ReplyDelivery =
  /** Its handler answered `accepted: true`. */
  | "accepted"
  /** It answered otherwise, or did not answer: try again later. */
  | "refused"
  /**
   * It cannot take one: it no longer runs for the Thread's owner, or no
   * longer declares the kind with `updates: ["reply"]`.
   */
  | "gone";

/** The hook's payload, as its schema in `@dxcode/plugin-api` declares it. */
export type ConversationReplyPayload = typeof ConversationReplyEvent.Type;

/** A settled turn's reply, or a failed message, to report. */
/**
 * How a message from the conversation reached the turn a reply answers:
 * `woke` it (the turn's prompt came from there) or `joined` it, woken in dx.
 * Both reply there (decided 2026-12-03); the outbox records which, so how
 * often a joined turn sends work typed in dx to the conversation can be
 * counted (`channel_reply.reach`).
 */
export type ConversationReach = "woke" | "joined";

export interface ConversationReply {
  readonly threadId: string;
  /**
   * How a message from the conversation reached the turn. Required, so a
   * writer of a turn's reply cannot leave the outbox's `reach` empty.
   */
  readonly reach: ConversationReach;
  /**
   * Names it within its Thread: the reply message's id, `turn:<id>`, or
   * `message:<key>`. Stored and sent with the Thread in front.
   */
  readonly replyId: string;
  readonly outcome: ConversationReplyPayload["outcome"];
  /** Why it failed, for `failed`; its text is that reason's sentence. */
  readonly reason?: ConversationReplyReason;
  readonly text: string;
  readonly excerpt: string;
  readonly link: string;
}

/**
 * A settled turn whose history could not be read when it settled: which of
 * the turn's messages it is, and so its reply's id and text, are read
 * later, by the cron (`resolveTurn`).
 */
export interface UnresolvedTurn {
  readonly threadId: string;
  /** The settled submission, which may have joined a running turn. */
  readonly submissionId: string;
  readonly outcome: ConversationReplyPayload["outcome"];
  readonly link: string;
}

/** What delivering replies needs, passed in by its caller. */
export interface ReplyHandles {
  readonly db: D1Database;
  /**
   * Runs the install's `conversation.reply` handler for the Thread's owner,
   * as a delivery on a channel runs (notifications/).
   */
  readonly runReply: (input: {
    readonly pluginId: string;
    readonly kind: string;
    readonly ownerUserId: string;
    readonly payload: ConversationReplyPayload;
  }) => Promise<ReplyDelivery>;
  /**
   * Reads a settled turn's reply from its Thread's history, as the turn's
   * end does (notifications/): `none` when no message from the
   * conversation woke or joined the turn, undefined while the history
   * cannot be read. Without it, a turn still to resolve waits for the
   * cron, which has it.
   */
  readonly resolveTurn?: (
    turn: UnresolvedTurn & { readonly ownerUserId: string },
  ) => Promise<ConversationReply | "none" | undefined>;
}

const LIMITS = PLUGIN_LIMITS["conversation.reply"];
/** The longest reply text kept; a longer one is cut. */
const REPLY_CHARS = LIMITS.textChars;
/** The longest excerpt sent. */
export const REPLY_EXCERPT_CHARS = LIMITS.excerptChars;
/** How long a reply waits before the cron tries it after a refusal. */
const RETRY_AFTER_MS = 60_000;
/** The longest wait between two tries. */
const MAX_BACKOFF_MS = 15 * 60_000;
/** How long dx keeps trying a reply. */
const GIVE_UP_AFTER_MS = LIMITS.giveUpMinutes * 60_000;
/**
 * How long a finished reply's id is kept, so a late retry repeats: as long
 * as a received message's key (`conversations.receive`'s `keyDays`).
 */
const KEEP_MS = PLUGIN_LIMITS["conversations.receive"].keyDays * 24 * 3_600_000;
/** Replies one cron run delivers. */
const SWEEP_BATCH = 50;
/**
 * Replies of one install one cron run delivers, so an install whose
 * handler keeps timing out holds up only its own.
 */
const SWEEP_PER_INSTALL = 5;

/**
 * The sentence a `failed` reply's text is, by its reason: never the run's
 * error, which is written for the Thread's owner and may name their plan
 * or account.
 */
export const REPLY_REASON_TEXT: Readonly<
  Record<ConversationReplyReason, string>
> = {
  turn_failed: "The agent's turn failed. Open the Thread in dx to see why.",
  thread_not_opened:
    "dx could not deliver this message: the Thread it would start could not be opened.",
  message_not_posted:
    "dx could not deliver this message to the Thread: its sender may not write in it, or the Thread is closed.",
  message_expired: `dx could not deliver this message to the Thread within ${LIMITS.giveUpMinutes} minutes.`,
};

/**
 * The reasons a report of a message dx could not deliver carries. Such a
 * report outlives its conversation's binding, which a failed opening
 * message ends, so it is delivered without one.
 */
const MESSAGE_REASONS: ReadonlyArray<ConversationReplyReason> = [
  "thread_not_opened",
  "message_not_posted",
  "message_expired",
];

/**
 * The statements that write the reports of messages dx could not deliver,
 * for the caller's batch, each answering the reports it wrote
 * (`RETURNING plugin_id, reply_id`): `key`'s own, written once the batch's
 * earlier statement settled it `failed`, and, when `key` was its
 * conversation's opening message and opened no Thread, one for every
 * message still waiting on it (`thread_not_opened`), which forgetting the
 * conversation then removes. Written from the binding, before the batch's
 * later statements forget it; the same report again writes nothing.
 * Example: Arjun's mention could not open a Thread and Ben's reply waited
 * on it: both hear that it failed.
 */
export const messageReportStatements = (
  db: D1Database,
  message: {
    readonly pluginId: string;
    readonly threadId: string;
    readonly key: string;
    readonly reason: ConversationReplyReason;
    readonly link: string;
  },
  now = Date.now(),
): ReadonlyArray<D1PreparedStatement> => {
  const insert = `INSERT INTO channel_reply
       (plugin_id, reply_id, kind, conversation, thread_id, owner_user_id,
        outcome, reason, text, excerpt, link, submission_id, state, attempts,
        next_attempt_at, created_at)
     SELECT b.plugin_id, substr(b.thread_id || ':message:' || m.key, 1, 256),
            b.kind, b.conversation, b.thread_id, b.owner_user_id, 'failed',
            ?4, ?5, ?5, ?6, NULL, 'pending', 0, ?7, ?8
       FROM channel_inbox m
       JOIN channel_thread b
         ON b.plugin_id = m.plugin_id AND b.thread_id = m.thread_id`;
  const values = (reason: ConversationReplyReason) =>
    [
      message.pluginId,
      message.threadId,
      message.key,
      reason,
      REPLY_REASON_TEXT[reason],
      message.link,
      new Date(now + RETRY_AFTER_MS).toISOString(),
      new Date(now).toISOString(),
    ] as const;
  return [
    db
      .prepare(
        `${insert}
          WHERE m.plugin_id = ?1 AND m.key = ?3 AND m.state = 'failed'
            AND b.thread_id = ?2
         ON CONFLICT DO NOTHING
         RETURNING plugin_id, reply_id`,
      )
      .bind(...values(message.reason)),
    db
      .prepare(
        `${insert}
          WHERE m.plugin_id = ?1 AND m.thread_id = ?2
            AND m.state = 'accepted' AND m.key != ?3
            AND b.first_key = ?3
            AND NOT EXISTS (SELECT 1 FROM threads WHERE id = ?2)
            AND EXISTS (SELECT 1 FROM channel_inbox f
                         WHERE f.plugin_id = ?1 AND f.key = ?3
                           AND f.state = 'failed')
         ON CONFLICT DO NOTHING
         RETURNING plugin_id, reply_id`,
      )
      .bind(...values("thread_not_opened")),
  ];
};

/** A reply's stored and sent id: its Thread, then its name there. */
const qualified = (threadId: string, replyId: string) =>
  `${threadId}:${replyId}`.slice(0, 256);

/** The conversation a Thread is bound to, if any. */
export const threadConversation = (db: D1Database, threadId: string) =>
  db
    .prepare(
      `SELECT plugin_id, kind, conversation, owner_user_id FROM channel_thread
        WHERE thread_id = ?1`,
    )
    .bind(threadId)
    .first<{
      plugin_id: string;
      kind: string;
      conversation: string;
      owner_user_id: string;
    }>();

/** Writes a pending row for the Thread's binding; the same id again writes nothing. */
const insertReply = async (
  db: D1Database,
  row: {
    readonly threadId: string;
    readonly replyId: string;
    readonly outcome: ConversationReplyPayload["outcome"];
    readonly reason: ConversationReplyReason | null;
    readonly text: string | null;
    readonly excerpt: string | null;
    readonly link: string;
    /** Set for a turn still to resolve (`recordUnresolvedTurn`). */
    readonly submissionId: string | null;
    readonly reach: ConversationReach | null;
  },
  now: number,
) => {
  const bound = await threadConversation(db, row.threadId);
  if (bound === null) return undefined;
  const replyId = qualified(row.threadId, row.replyId);
  // The cron's first try waits a minute: the writer tries it at once
  // (`first`), and the cron's sweep takes only what is due.
  await db
    .prepare(
      `INSERT INTO channel_reply
         (plugin_id, reply_id, kind, conversation, thread_id, owner_user_id,
          outcome, reason, text, excerpt, link, submission_id, reach, state,
          attempts, next_attempt_at, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13,
               'pending', 0, ?14, ?15)
       ON CONFLICT DO NOTHING`,
    )
    .bind(
      bound.plugin_id,
      replyId,
      bound.kind,
      bound.conversation,
      row.threadId,
      bound.owner_user_id,
      row.outcome,
      row.reason,
      row.text?.slice(0, REPLY_CHARS) ?? null,
      row.excerpt?.slice(0, REPLY_EXCERPT_CHARS) ?? null,
      row.link,
      row.submissionId,
      row.reach,
      new Date(now + RETRY_AFTER_MS).toISOString(),
      new Date(now).toISOString(),
    )
    .run();
  return { pluginId: bound.plugin_id, replyId };
};

/**
 * Writes a reply for the conversation the Thread is bound to; nothing for a
 * Thread with no binding. The same reply id again writes nothing new.
 * Answers the row's key, to deliver.
 */
export const recordConversationReply = (
  db: D1Database,
  reply: ConversationReply,
  now = Date.now(),
) =>
  insertReply(
    db,
    {
      threadId: reply.threadId,
      replyId: reply.replyId,
      outcome: reply.outcome,
      reason: reply.reason ?? null,
      text: reply.text,
      excerpt: reply.excerpt,
      link: reply.link,
      submissionId: null,
      reach: reply.reach,
    },
    now,
  );

/**
 * Writes a settled turn whose history could not be read, so its reply is
 * not lost: the delivery reads the history again (`resolveTurn`) and
 * replaces it with the turn's reply, or drops it when no message from the
 * conversation woke or joined the turn. Keyed by the settled submission;
 * two that joined one turn resolve to one reply.
 */
export const recordUnresolvedTurn = (
  db: D1Database,
  turn: UnresolvedTurn,
  now = Date.now(),
) =>
  insertReply(
    db,
    {
      threadId: turn.threadId,
      replyId: `settled:${turn.submissionId}`,
      outcome: turn.outcome,
      reason: null,
      text: null,
      excerpt: null,
      link: turn.link,
      submissionId: turn.submissionId,
      // Read with the turn: the reply that replaces this row records it.
      reach: null,
    },
    now,
  );

interface ReplyRow {
  readonly kind: string;
  readonly conversation: string;
  readonly thread_id: string;
  readonly owner_user_id: string;
  readonly outcome: ConversationReplyPayload["outcome"];
  readonly reason: ConversationReplyReason | null;
  readonly text: string | null;
  readonly excerpt: string | null;
  readonly link: string;
  readonly submission_id: string | null;
  readonly attempts: number;
}

/** Ends a row: delivered, or failed for good. */
const finish = (
  db: D1Database,
  pluginId: string,
  replyId: string,
  state: "delivered" | "failed",
) =>
  db
    .prepare(
      `UPDATE channel_reply
          SET state = ?3, text = NULL, excerpt = NULL
        WHERE plugin_id = ?1 AND reply_id = ?2 AND state = 'pending'`,
    )
    .bind(pluginId, replyId, state);

/**
 * Delivers one pending reply to its install, at most once at a time: the
 * delivery first claims the row in one statement (counting the attempt and
 * putting the next one off), and only the claim that changed it runs the
 * handler, so two sweeps, or a sweep and the turn's end, never post it
 * twice. `first` claims a reply nobody tried yet, as the writer does right
 * after writing it; otherwise only a reply whose next try is due. A reply
 * whose conversation's binding is gone (its Thread was deleted) is dropped
 * without a call. A turn written unresolved is resolved first: replaced by
 * its reply, which is then delivered, or dropped. Answers how it ended.
 */
export const deliverConversationReply = async (
  handles: ReplyHandles,
  pluginId: string,
  replyId: string,
  options: { readonly now?: number; readonly first?: boolean } = {},
): Promise<ReplyDelivery | "skipped"> => {
  const { db } = handles;
  const now = options.now ?? Date.now();
  // Counted and put off before it runs: an attempt that throws or whose
  // isolate dies waits its turn like one that was refused. The next try is
  // counted from the wall clock, never from a cron run's start: a run that
  // reaches this reply late must not leave it due while its handler still
  // runs, or a later run would claim it too. Every wait is longer than a
  // handler's 25 seconds.
  const row = await db
    .prepare(
      `UPDATE channel_reply
          SET attempts = attempts + 1,
              next_attempt_at = strftime('%Y-%m-%dT%H:%M:%fZ', ?7 / 1000.0,
                'unixepoch',
                '+' || (min(?4 * (1 << attempts), ?5) / 1000) || ' seconds')
        WHERE plugin_id = ?1 AND reply_id = ?2 AND state = 'pending'
          AND (CASE WHEN ?6 THEN attempts = 0
                    ELSE next_attempt_at <= strftime('%Y-%m-%dT%H:%M:%fZ',
                           ?3 / 1000.0, 'unixepoch') END)
       RETURNING kind, conversation, thread_id, owner_user_id, outcome,
                 reason, text, excerpt, link, submission_id, attempts`,
    )
    .bind(
      pluginId,
      replyId,
      now,
      RETRY_AFTER_MS,
      MAX_BACKOFF_MS,
      options.first === true ? 1 : 0,
      Math.max(now, Date.now()),
    )
    .first<ReplyRow>();
  if (row === null) return "skipped";
  if (row.submission_id !== null) {
    // A turn whose history could not be read when it settled.
    if (handles.resolveTurn === undefined) return "refused";
    const resolved = await handles
      .resolveTurn({
        threadId: row.thread_id,
        submissionId: row.submission_id,
        outcome: row.outcome,
        link: row.link,
        ownerUserId: row.owner_user_id,
      })
      .catch(() => undefined);
    // Still unreadable: tried again when it is next due.
    if (resolved === undefined) return "refused";
    // The turn's reply takes its place; a turn no message from the
    // conversation woke or joined sends nothing.
    const recorded =
      resolved === "none"
        ? undefined
        : await recordConversationReply(db, resolved, now);
    await db
      .prepare(
        `DELETE FROM channel_reply
          WHERE plugin_id = ?1 AND reply_id = ?2 AND state = 'pending'`,
      )
      .bind(pluginId, replyId)
      .run();
    if (recorded === undefined) return "gone";
    return deliverConversationReply(
      handles,
      recorded.pluginId,
      recorded.replyId,
      { now, first: true },
    );
  }
  // A report of a message dx could not deliver goes out without its
  // binding, which a failed opening message ends; any other reply needs it.
  const bound =
    row.reason !== null && MESSAGE_REASONS.includes(row.reason)
      ? true
      : await db
          .prepare(
            `SELECT 1 AS bound FROM channel_thread
              WHERE plugin_id = ?1 AND conversation = ?2 AND thread_id = ?3`,
          )
          .bind(pluginId, row.conversation, row.thread_id)
          .first();
  const delivery: ReplyDelivery =
    bound === null
      ? "gone"
      : await handles
          .runReply({
            pluginId,
            kind: row.kind,
            ownerUserId: row.owner_user_id,
            payload: {
              kind: row.kind,
              conversation: row.conversation,
              threadId: row.thread_id,
              replyId,
              outcome: row.outcome,
              ...(row.reason === null ? {} : { reason: row.reason }),
              text: row.text ?? "",
              excerpt: row.excerpt ?? "",
              link: row.link,
            },
          })
          .catch((): ReplyDelivery => "refused");
  if (delivery !== "refused")
    await finish(
      db,
      pluginId,
      replyId,
      delivery === "accepted" ? "delivered" : "failed",
    ).run();
  return delivery;
};

/**
 * The cron's sweep of replies: gives up on those it could not deliver
 * within an hour, forgets finished ones after 7 days, and delivers the
 * pending ones whose next try is due, so ones that keep failing do not hold
 * back the rest.
 */
export const sweepConversationReplies = async (
  handles: ReplyHandles,
  now = Date.now(),
) => {
  const { db } = handles;
  const before = (ms: number) => new Date(now - ms).toISOString();
  await db.batch([
    // A turn whose history stayed unreadable for the whole time tells the
    // people waiting that it failed, rather than nothing: sent from now,
    // with the time a reply has.
    db
      .prepare(
        `UPDATE channel_reply
            SET submission_id = NULL, outcome = 'failed',
                reason = 'turn_failed', text = ?2, excerpt = ?2, attempts = 0,
                next_attempt_at = ?3, created_at = ?3
          WHERE state = 'pending' AND submission_id IS NOT NULL
            AND created_at < ?1`,
      )
      .bind(
        before(GIVE_UP_AFTER_MS),
        REPLY_REASON_TEXT.turn_failed,
        new Date(now).toISOString(),
      ),
    db
      .prepare(
        `UPDATE channel_reply SET state = 'failed', text = NULL, excerpt = NULL
          WHERE state = 'pending' AND created_at < ?1`,
      )
      .bind(before(GIVE_UP_AFTER_MS)),
    db
      .prepare(
        `DELETE FROM channel_reply
          WHERE (plugin_id, reply_id) IN
                (SELECT plugin_id, reply_id FROM channel_reply
                  WHERE state IN ('delivered', 'failed')
                    AND created_at < ?1 LIMIT 5000)`,
      )
      .bind(before(KEEP_MS)),
  ]);
  // The due replies, oldest first, at most a few of each install.
  const due = (
    await db
      .prepare(
        `SELECT plugin_id, reply_id FROM (
           SELECT plugin_id, reply_id, next_attempt_at,
                  row_number() OVER (PARTITION BY plugin_id
                                     ORDER BY next_attempt_at) AS place
             FROM channel_reply
            WHERE state = 'pending' AND next_attempt_at <= ?1)
          WHERE place <= ?3
          ORDER BY next_attempt_at LIMIT ?2`,
      )
      .bind(new Date(now).toISOString(), SWEEP_BATCH, SWEEP_PER_INSTALL)
      .all<{ plugin_id: string; reply_id: string }>()
  ).results;
  let delivered = 0;
  for (const { plugin_id, reply_id } of due)
    if (
      (await deliverConversationReply(handles, plugin_id, reply_id, {
        now,
      })) === "accepted"
    )
      delivered += 1;
  return { due: due.length, delivered };
};
