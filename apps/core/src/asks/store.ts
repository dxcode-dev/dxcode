import type { AskAnswerChannel, AskChoice, AskState } from "@dx/api";
import type { ThreadId, UserId } from "@dx/domain";
import { reachableSql } from "../notifications/repository.js";

/**
 * The ask tables (migration 0254): one row per ask, its people, and the
 * notifications that carry it. Every write that changes an ask's state is
 * one conditional update, so the first answer wins and a late one changes
 * nothing.
 */

/** Who opened an ask. Only `plugin` opens one today. */
export interface AskSender {
  readonly type: "plugin" | "thread" | "dx";
  /** A plugin install's id, a Thread id, or "dx". */
  readonly id: string;
  /** What people see as who asks: "Log Watch". */
  readonly name: string;
}

/** Version 1's only choice. */
export const ACKNOWLEDGE: AskChoice = {
  id: "acknowledge",
  label: "Acknowledge",
};

/** Every ask ends this long after it opened, answered or not. */
export const ASK_MAX_LIFE_MS = 24 * 60 * 60_000;

export interface AskRow {
  readonly id: string;
  readonly sender_type: AskSender["type"];
  readonly sender_id: string;
  readonly sender_key: string;
  readonly sender_name: string;
  readonly subject: string | null;
  readonly thread_id: ThreadId;
  readonly choices_json: string;
  readonly state: AskState;
  readonly deadline: string | null;
  readonly deadline_fired_at: string | null;
  readonly expires_at: string;
  readonly answer_user_id: UserId | null;
  readonly answer_choice: string | null;
  readonly answer_channel: AskAnswerChannel | null;
  readonly answered_at: string | null;
  readonly closed_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export const askChoices = (row: Pick<AskRow, "choices_json">) => {
  try {
    const parsed = JSON.parse(row.choices_json) as unknown;
    return Array.isArray(parsed)
      ? (parsed as ReadonlyArray<AskChoice>)
      : [ACKNOWLEDGE];
  } catch {
    return [ACKNOWLEDGE];
  }
};

const newAskId = () => `ask_${crypto.randomUUID().replaceAll("-", "")}`;

export const senderOf = (row: AskRow): AskSender => ({
  type: row.sender_type,
  id: row.sender_id,
  name: row.sender_name,
});

export const readAsk = (db: D1Database, id: string) =>
  db.prepare("SELECT * FROM ask WHERE id = ?1").bind(id).first<AskRow>();

export const readSenderAsk = (
  db: D1Database,
  sender: Pick<AskSender, "type" | "id">,
  key: string,
) =>
  db
    .prepare(
      "SELECT * FROM ask WHERE sender_type = ?1 AND sender_id = ?2 AND sender_key = ?3",
    )
    .bind(sender.type, sender.id, key)
    .first<AskRow>();

/** Thrown when an ask cannot open: the message says what to fix. */
export class AskError extends Error {}

/**
 * Opens the sender's ask under `key`, or finds the one it opened before.
 * A deadline passed (or null) replaces the old one and arms it again; none
 * leaves it. An ask that is no longer open is returned as it is: the
 * caller sends without asking.
 */
export const openAsk = async (
  db: D1Database,
  input: {
    readonly sender: AskSender;
    readonly key: string;
    readonly threadId: ThreadId;
    readonly subject?: string;
    readonly choices: ReadonlyArray<AskChoice>;
    /** undefined: keep; null: clear; else ISO 8601. */
    readonly deadline?: string | null;
  },
  now = new Date(),
): Promise<AskRow> => {
  const at = now.toISOString();
  const expires = new Date(now.getTime() + ASK_MAX_LIFE_MS).toISOString();
  const deadlineGiven = input.deadline !== undefined;
  const row = await db
    .prepare(
      `INSERT INTO ask
         (id, sender_type, sender_id, sender_key, sender_name, thread_id,
          choices_json, state, deadline, expires_at, created_at, updated_at,
          subject)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'open', ?8, ?9, ?10, ?10, ?12)
       ON CONFLICT (sender_type, sender_id, sender_key) DO UPDATE SET
         deadline = CASE WHEN ?11 THEN excluded.deadline ELSE ask.deadline END,
         deadline_fired_at =
           CASE WHEN ?11 THEN NULL ELSE ask.deadline_fired_at END,
         sender_name = excluded.sender_name,
         subject = coalesce(excluded.subject, ask.subject),
         updated_at = excluded.updated_at
       WHERE ask.state = 'open' AND ask.thread_id = excluded.thread_id
       RETURNING *`,
    )
    .bind(
      newAskId(),
      input.sender.type,
      input.sender.id,
      input.key,
      input.sender.name.slice(0, 128),
      input.threadId,
      JSON.stringify(input.choices),
      input.deadline ?? null,
      expires,
      at,
      deadlineGiven ? 1 : 0,
      input.subject?.slice(0, 256) ?? null,
    )
    .first<AskRow>();
  if (row !== null) return row;
  const existing = await readSenderAsk(db, input.sender, input.key);
  if (existing === null) throw new AskError("The ask could not be opened.");
  if (existing.thread_id !== input.threadId)
    throw new AskError(
      `Ask ${input.key} is about another Thread: use a new ask id for this one.`,
    );
  return existing;
};

/** Lets these people answer an open ask. */
export const addAskPeople = async (
  db: D1Database,
  askId: string,
  people: ReadonlyArray<UserId>,
  now = new Date(),
) => {
  if (people.length === 0) return;
  await db
    .prepare(
      `INSERT INTO ask_person (ask_id, user_id, added_at)
       SELECT ?1, value, ?3 FROM json_each(?2)
        WHERE EXISTS (SELECT 1 FROM "user" WHERE id = value)
       ON CONFLICT (ask_id, user_id) DO NOTHING`,
    )
    .bind(askId, JSON.stringify(people), now.toISOString())
    .run();
};

/** Ties the notifications that carry an ask to it. */
export const linkAskNotifications = async (
  db: D1Database,
  askId: string,
  notificationIds: ReadonlyArray<string>,
) => {
  if (notificationIds.length === 0) return;
  await db
    .prepare(
      `UPDATE notification SET ask_id = ?1
        WHERE id IN (SELECT value FROM json_each(?2))`,
    )
    .bind(askId, JSON.stringify(notificationIds))
    .run();
};

/**
 * The first answer: the ask must be open and unexpired, offer the choice,
 * name the person, and the person must still open its Thread. Returns the
 * answered row, or null when any of that fails.
 */
export const recordAnswer = (
  db: D1Database,
  input: {
    readonly askId: string;
    readonly userId: UserId;
    readonly choice: string;
    readonly channel: AskAnswerChannel;
  },
  now = new Date(),
) =>
  db
    .prepare(
      `UPDATE ask SET state = 'answered', answer_user_id = ?2,
              answer_choice = ?3, answer_channel = ?4, answered_at = ?5,
              updated_at = ?5
        WHERE id = ?1 AND state = 'open' AND expires_at > ?5
          AND EXISTS (SELECT 1 FROM json_each(ask.choices_json)
                       WHERE json_extract(value, '$.id') = ?3)
          AND EXISTS (SELECT 1 FROM ask_person
                       WHERE ask_person.ask_id = ask.id
                         AND ask_person.user_id = ?2)
          AND EXISTS (SELECT 1 FROM threads AS thread
                        JOIN projects AS project
                          ON project.id = thread.project_id
                       WHERE thread.id = ask.thread_id
                         AND ${reachableSql("?2")})
        RETURNING *`,
    )
    .bind(
      input.askId,
      input.userId,
      input.choice,
      input.channel,
      now.toISOString(),
    )
    .first<AskRow>();

/** The sender stops asking. Null when it was not open. */
export const recordClose = (db: D1Database, askId: string, now = new Date()) =>
  db
    .prepare(
      `UPDATE ask SET state = 'closed', closed_at = ?2, updated_at = ?2
        WHERE id = ?1 AND state = 'open' RETURNING *`,
    )
    .bind(askId, now.toISOString())
    .first<AskRow>();

/** Moves an open ask's deadline, arming it again. */
export const recordDeadline = (
  db: D1Database,
  askId: string,
  deadline: string | null,
  now = new Date(),
) =>
  db
    .prepare(
      `UPDATE ask SET deadline = ?2, deadline_fired_at = NULL, updated_at = ?3
        WHERE id = ?1 AND state = 'open' RETURNING *`,
    )
    .bind(askId, deadline, now.toISOString())
    .first<AskRow>();

/** People an ask names. */
export const askPeople = async (db: D1Database, askId: string) =>
  (
    await db
      .prepare(
        "SELECT user_id FROM ask_person WHERE ask_id = ?1 ORDER BY added_at, user_id",
      )
      .bind(askId)
      .all<{ user_id: UserId }>()
  ).results.map(({ user_id }) => user_id);

/** Claims, at most `limit` at a time, open asks whose deadline passed. */
export const claimDueDeadlines = async (
  db: D1Database,
  now: Date,
  limit = 50,
) =>
  (
    await db
      .prepare(
        `UPDATE ask SET deadline_fired_at = ?1, updated_at = ?1
          WHERE id IN (SELECT id FROM ask
                        WHERE state = 'open' AND deadline IS NOT NULL
                          AND deadline_fired_at IS NULL AND deadline <= ?1
                        ORDER BY deadline LIMIT ?2)
          RETURNING *`,
      )
      .bind(now.toISOString(), limit)
      .all<AskRow>()
  ).results;

/** Expires, at most `limit` at a time, open asks past their life. */
export const claimExpired = async (db: D1Database, now: Date, limit = 50) =>
  (
    await db
      .prepare(
        `UPDATE ask SET state = 'expired', closed_at = ?1, updated_at = ?1
          WHERE id IN (SELECT id FROM ask
                        WHERE state = 'open' AND expires_at <= ?1
                        ORDER BY expires_at LIMIT ?2)
          RETURNING *`,
      )
      .bind(now.toISOString(), limit)
      .all<AskRow>()
  ).results;

export interface AskDeliveryRow {
  readonly notification_id: string;
  readonly user_id: UserId;
  readonly created_at: string;
  readonly channel: string | null;
  readonly status: "sent" | "failed" | null;
  readonly outcome: string | null;
  readonly outcome_at: string | null;
  readonly provider_plugin_id: string | null;
}

/** Every notification an ask sent, with each delivery, oldest first. */
export const askDeliveries = async (db: D1Database, askId: string) =>
  (
    await db
      .prepare(
        `SELECT notification.id AS notification_id,
                notification.recipient_user_id AS user_id,
                notification.created_at, delivery.channel, delivery.status,
                delivery.outcome, delivery.outcome_at,
                delivery.provider_plugin_id
           FROM notification
           LEFT JOIN notification_delivery AS delivery
                  ON delivery.notification_id = notification.id
          WHERE notification.ask_id = ?1
          ORDER BY notification.created_at, notification.id, delivery.channel`,
      )
      .bind(askId)
      .all<AskDeliveryRow>()
  ).results;
