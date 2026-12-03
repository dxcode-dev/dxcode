import type { AskAnswerChannel, AskData } from "@dx/api";
import type { ThreadId, UserId } from "@dx/domain";
import type { Bindings } from "../http/types.js";
import { notificationLogger } from "../logging.js";
import {
  deliverPush,
  deploymentVapidKeys,
  reachableSql,
  threadTitle,
} from "../notifications/notifications.js";
import { publishNotificationsInvalidation } from "../realtime/publication.js";
import { userIdentity } from "../thread-sharing/service.js";
import { tellSender, withdrawDeliveries } from "./sender-events.js";
import {
  type AskRow,
  askChoices,
  askDeliveries,
  askPeople,
  claimDueDeadlines,
  claimExpired,
  readAsk,
  recordAnswer,
  recordClose,
  recordDeadline,
} from "./store.js";

/**
 * Asks (wiki/notifications.md, "Asks"): something dx waits on a person to
 * answer about a Thread. This module is the one way in: a sender opens one
 * (today through `notifications/publish.ts`), the people it names answer
 * from any channel through `answerAsk`, the sender closes it or moves its
 * deadline, and the every-minute sweep fires deadlines and expiry. Escalation
 * is the sender's: dx only tells it.
 */

/** Keeps work alive after the call that started it; else it is awaited. */
export type Defer = (work: Promise<unknown>) => void;

const settle = async (work: Promise<unknown>, defer: Defer | undefined) => {
  const quiet = work.catch((cause) =>
    notificationLogger.error("An ask's follow-up failed.", {
      event: "ask_follow_up_failed",
      cause,
    }),
  );
  if (defer === undefined) await quiet;
  else defer(quiet);
};

/** The push messages an ended ask replaces, by the tag each was sent with. */
const replacePushes = async (bindings: Bindings, ask: AskRow, body: string) => {
  const db = bindings.DB;
  const keys = deploymentVapidKeys(bindings);
  const origin = bindings.DX_AUTH_URL?.trim().replace(/\/+$/, "");
  if (db === undefined || keys === undefined || !origin) return;
  const { results } = await db
    .prepare(
      `SELECT DISTINCT notification.recipient_user_id AS user_id,
              notification.topic
         FROM notification
         JOIN notification_delivery AS delivery
           ON delivery.notification_id = notification.id
         JOIN threads AS thread ON thread.id = ?2
         JOIN projects AS project ON project.id = thread.project_id
        WHERE notification.ask_id = ?1 AND delivery.channel = 'push'
          AND delivery.status = 'sent'
          AND ${reachableSql("notification.recipient_user_id")}`,
    )
    .bind(ask.id, ask.thread_id)
    .all<{ user_id: UserId; topic: string }>();
  const title = await threadTitle(db, ask.thread_id);
  await Promise.all(
    results
      .filter(({ user_id }) => user_id !== ask.answer_user_id)
      .map(({ user_id, topic }) =>
        deliverPush({ db, keys, subject: origin }, user_id, {
          title: title.slice(0, 120),
          body,
          url: `${origin}/threads/${encodeURIComponent(ask.thread_id)}`,
          topic,
          tag: `${topic}:${ask.thread_id}`,
        }).catch(() => undefined),
      ),
  );
};

/**
 * After an ask ends: everyone it names sees it end, the sender hears why
 * (it closed it itself, so not then), channels stop asking, and a push
 * still on someone's screen says who took it.
 */
const afterEnd = async (
  bindings: Bindings,
  ask: AskRow,
  reason: "answered" | "closed" | "expired",
) => {
  const db = bindings.DB;
  if (db === undefined) return;
  const people = await askPeople(db, ask.id);
  await Promise.all(
    people.map((userId) =>
      publishNotificationsInvalidation(bindings, userId).catch(() => undefined),
    ),
  );
  const answerer =
    reason === "answered" && ask.answer_user_id !== null
      ? (await userIdentity(db, ask.answer_user_id)).name
      : undefined;
  await Promise.all([
    reason === "answered"
      ? tellSender(bindings, ask, "ask.answered", {
          userId: ask.answer_user_id,
          choice: ask.answer_choice,
          channel: ask.answer_channel,
          at: ask.answered_at,
        })
      : reason === "expired"
        ? tellSender(bindings, ask, "ask.expired", {
            expiresAt: ask.expires_at,
          })
        : Promise.resolve(),
    withdrawDeliveries(bindings, ask, reason),
    replacePushes(
      bindings,
      ask,
      answerer === undefined
        ? "No longer waiting for an answer."
        : `${askChoices(ask).find(({ id }) => id === ask.answer_choice)?.label ?? "Answered"} by ${answerer}.`,
    ),
  ]);
};

/**
 * One person answers. The first answer wins; any other, or one for an ask
 * that ended, changes nothing and returns `answered: false` with the ask as
 * it is.
 */
export const answerAsk = async (
  bindings: Bindings,
  input: {
    readonly askId: string;
    readonly userId: UserId;
    readonly choice: string;
    readonly channel: AskAnswerChannel;
  },
  defer?: Defer,
): Promise<{ readonly answered: boolean; readonly ask: AskRow | null }> => {
  const db = bindings.DB;
  if (db === undefined) return { answered: false, ask: null };
  const answered = await recordAnswer(db, input);
  if (answered === null)
    return { answered: false, ask: await readAsk(db, input.askId) };
  notificationLogger.info("An ask was answered.", {
    event: "ask_answered",
    channel: input.channel,
    choice: input.choice,
  });
  await settle(afterEnd(bindings, answered, "answered"), defer);
  return { answered: true, ask: answered };
};

/** The sender stops asking. */
export const closeAsk = async (
  bindings: Bindings,
  askId: string,
  defer?: Defer,
): Promise<AskRow | null> => {
  const db = bindings.DB;
  if (db === undefined) return null;
  const closed = await recordClose(db, askId);
  if (closed === null) return readAsk(db, askId);
  await settle(afterEnd(bindings, closed, "closed"), defer);
  return closed;
};

/** Moves an open ask's deadline; it can't outlive the ask. */
export const updateAskDeadline = async (
  db: D1Database,
  ask: AskRow,
  deadline: string | null,
) =>
  (await recordDeadline(
    db,
    ask.id,
    deadline === null || deadline <= ask.expires_at ? deadline : ask.expires_at,
  )) ?? (await readAsk(db, ask.id));

/**
 * The every-minute sweep: tells each sender once about a deadline that
 * passed, and ends asks past their life. Returns how many of each.
 */
export const sweepAsks = async (bindings: Bindings, now: Date) => {
  const db = bindings.DB;
  if (db === undefined) return { deadlines: 0, expired: 0 };
  const [due, expired] = await Promise.all([
    claimDueDeadlines(db, now),
    claimExpired(db, now),
  ]);
  await Promise.all([
    ...due.map((ask) =>
      tellSender(bindings, ask, "ask.deadline", { deadline: ask.deadline }),
    ),
    ...expired.map((ask) =>
      afterEnd(bindings, ask, "expired").catch((cause) =>
        notificationLogger.error("An expired ask's follow-up failed.", {
          event: "ask_expiry_follow_up_failed",
          cause,
        }),
      ),
    ),
  ]);
  return { deadlines: due.length, expired: expired.length };
};

/**
 * A channel reported how a delivery ended: the ask's sender hears it, by
 * the notification id `send` returned.
 */
export const reportOutcomeToSender = async (
  bindings: Bindings,
  notificationId: string,
) => {
  const db = bindings.DB;
  if (db === undefined) return;
  const row = await db
    .prepare(
      `SELECT ask.*, notification.recipient_user_id AS recipient,
              delivery.channel AS delivery_channel, delivery.outcome,
              delivery.outcome_at
         FROM notification
         JOIN ask ON ask.id = notification.ask_id
         JOIN notification_delivery AS delivery
           ON delivery.notification_id = notification.id
          AND delivery.outcome IS NOT NULL
        WHERE notification.id = ?1
        ORDER BY delivery.outcome_at DESC LIMIT 1`,
    )
    .bind(notificationId)
    .first<
      AskRow & {
        recipient: string;
        delivery_channel: string;
        outcome: string;
        outcome_at: string;
      }
    >();
  if (row === null) return;
  await tellSender(bindings, row, "notification.outcome", {
    notificationId,
    userId: row.recipient,
    channel: row.delivery_channel,
    outcome: row.outcome,
    at: row.outcome_at,
  });
};

/** An ask as its sender reads it (`ctx.asks.get`). */
export const askInfo = async (db: D1Database, ask: AskRow) => {
  const [people, deliveries] = await Promise.all([
    askPeople(db, ask.id),
    askDeliveries(db, ask.id),
  ]);
  return {
    id: ask.sender_key,
    threadId: ask.thread_id,
    state: ask.state,
    choices: askChoices(ask),
    ...(ask.deadline === null ? {} : { deadline: ask.deadline }),
    expiresAt: ask.expires_at,
    createdAt: ask.created_at,
    ...(ask.answer_user_id === null
      ? {}
      : {
          answer: {
            userId: ask.answer_user_id,
            choice: ask.answer_choice,
            channel: ask.answer_channel,
            at: ask.answered_at,
          },
        }),
    ...(ask.closed_at === null ? {} : { closedAt: ask.closed_at }),
    people: people.map((userId) => {
      const mine = deliveries.filter((row) => row.user_id === userId);
      const ids = [...new Set(mine.map((row) => row.notification_id))];
      return {
        userId,
        notifications: ids.map((notificationId) => {
          const rows = mine.filter(
            (row) => row.notification_id === notificationId,
          );
          return {
            notificationId,
            createdAt: rows[0]?.created_at ?? "",
            deliveries: rows.flatMap((row) =>
              row.channel === null || row.status === null
                ? []
                : [
                    {
                      channel: row.channel,
                      status: row.status,
                      ...(row.outcome === null ? {} : { outcome: row.outcome }),
                      ...(row.outcome_at === null
                        ? {}
                        : { outcomeAt: row.outcome_at }),
                    },
                  ],
            ),
          };
        }),
      };
    }),
  };
};

/** The open asks a person may answer, newest first, optionally in one Thread. */
export const listOpenAsks = async (
  db: D1Database,
  userId: UserId,
  threadId?: ThreadId,
  now = new Date(),
): Promise<ReadonlyArray<AskRow>> =>
  (
    await db
      .prepare(
        `SELECT ask.* FROM ask_person
           JOIN ask ON ask.id = ask_person.ask_id
           JOIN threads AS thread ON thread.id = ask.thread_id
           JOIN projects AS project ON project.id = thread.project_id
          WHERE ask_person.user_id = ?1 AND ask.state = 'open'
            AND ask.expires_at > ?2
            AND (?3 IS NULL OR ask.thread_id = ?3)
            AND ${reachableSql("?1")}
          ORDER BY ask.created_at DESC, ask.id
          LIMIT 20`,
      )
      .bind(userId, now.toISOString(), threadId ?? null)
      .all<AskRow>()
  ).results;

/**
 * Whether this person is one the ask names and can still open its Thread.
 * Someone removed from the Thread's share learns nothing more of it.
 */
export const asksPerson = async (
  db: D1Database,
  askId: string,
  userId: UserId,
) =>
  (await db
    .prepare(
      `SELECT 1 FROM ask_person
         JOIN ask ON ask.id = ask_person.ask_id
         JOIN threads AS thread ON thread.id = ask.thread_id
         JOIN projects AS project ON project.id = thread.project_id
        WHERE ask_person.ask_id = ?1 AND ask_person.user_id = ?2
          AND ${reachableSql("?2")}`,
    )
    .bind(askId, userId)
    .first()) !== null;

/** An ask as a person it names sees it on the web. */
export const askData = async (
  db: D1Database,
  ask: AskRow,
  userId: UserId,
): Promise<AskData> => {
  const [title, latest, answerer] = await Promise.all([
    threadTitle(db, ask.thread_id),
    db
      .prepare(
        `SELECT excerpt FROM notification
          WHERE ask_id = ?1 AND recipient_user_id = ?2
          ORDER BY created_at DESC LIMIT 1`,
      )
      .bind(ask.id, userId)
      .first<{ excerpt: string }>(),
    ask.answer_user_id === null
      ? Promise.resolve(undefined)
      : userIdentity(db, ask.answer_user_id),
  ]);
  return {
    id: ask.id,
    threadId: ask.thread_id,
    threadTitle: title.slice(0, 256),
    from: ask.sender_name,
    ...(ask.subject === null ? {} : { subject: ask.subject }),
    ...(latest === null ? {} : { excerpt: latest.excerpt.slice(0, 512) }),
    state: ask.state,
    choices: askChoices(ask),
    ...(ask.deadline === null ? {} : { deadline: ask.deadline }),
    expiresAt: ask.expires_at,
    createdAt: ask.created_at,
    ...(ask.answer_user_id === null ||
    ask.answer_choice === null ||
    ask.answer_channel === null ||
    ask.answered_at === null
      ? {}
      : {
          answer: {
            userId: ask.answer_user_id,
            name: (answerer?.name ?? "Someone").slice(0, 256),
            choice: ask.answer_choice,
            channel: ask.answer_channel,
            at: ask.answered_at,
          },
        }),
  };
};
