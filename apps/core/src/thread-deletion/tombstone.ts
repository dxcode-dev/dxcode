import type { ThreadId, UserId } from "@dx/domain";
import { deleteLinksOfThreads } from "../automations/links.js";
import { deleteSchedulesOfThreads } from "../automations/schedules.js";
import { deleteSubscriptionsOfThreads } from "../automations/subscriptions.js";
import { deletePlanWaitsOfThreads } from "../claude-code/plan-wait.js";
import { deleteConversationsOfThreads } from "../conversations/receive.js";
import { deleteVisitsOfSpaces } from "../spaces/catch-up.js";
import { deleteCommentsOfThreads } from "../spaces/message-comments/store.js";
import { deleteOpenAsksOfThreads } from "../thread-artifacts/ask-effects.js";
import { deleteFollowersOfThreads } from "../thread-sharing/members.js";
import { deleteReactionsOfThreads } from "../thread-sharing/message-reactions.js";
import { deleteParticipantsOfThreads } from "../thread-sharing/service.js";
import { listedUnderParentSql } from "../threads/list-projection-d1.js";
import {
  TOMBSTONED_THREADS_SQL,
  tombstonedThreads,
} from "./thread-selection.js";

/** The title a tombstone keeps: the real one is part of what was deleted. */
export const DELETED_THREAD_TITLE = "Deleted thread";

/** The JSON array of Thread IDs bound as `?1`. */
const inThreads = "SELECT value FROM json_each(?1)";

/** Whether the Thread `column` names is one of the tombstoned Threads. */
const tombstoneOf = (column: string) =>
  `${column} IN (${TOMBSTONED_THREADS_SQL})`;

/**
 * The statements that turn live Threads into tombstones, for one D1
 * transaction. Each row stays, so its ID can never be issued again. Titles,
 * instructions, and snapshots are scrubbed. Their child Threads become
 * top-level Threads. Their notifications, sidebar placement, sharing
 * records, who saw them, attention rows, schedules, GitHub subscriptions,
 * GitHub issue links, outside conversations bound to them, and comments
 * on a Space's messages are removed,
 * and each deletion is recorded for cleanup. With `ownerUserId`, only that
 * owner's Threads change. The first statement returns the Threads it
 * tombstoned.
 */
export const tombstoneStatements = (
  db: D1Database,
  threadIds: ReadonlyArray<ThreadId>,
  ownerUserId: UserId | null,
  deletedAt: string,
): ReadonlyArray<D1PreparedStatement> => {
  const ids = JSON.stringify(threadIds);
  const tombstoned = tombstonedThreads(threadIds, ownerUserId);
  return [
    db
      .prepare(
        `UPDATE threads
            SET lifecycle_state = 'deleted',
                title = ?3,
                title_pending_until = NULL,
                agent_instructions = '',
                workspace_agent_instructions = '',
                skill_snapshot_json = '[]',
                plugin_snapshot_json = '[]',
                pinned_at = NULL,
                snoozed_until = NULL,
                snoozed_at = NULL,
                color = NULL,
                parent_thread_id = NULL,
                started_by_thread_id = NULL,
                visibility = 'private',
                workspace_access = 'none',
                shared_workspace_id = NULL,
                contribute_until = NULL,
                activity_status = 'idle',
                turn_settled_at = NULL,
                turn_failed = 0,
                updated_at = ?4
          WHERE id IN (${inThreads}) AND (?2 IS NULL OR owner_user_id = ?2)
            AND lifecycle_state != 'deleted'
         RETURNING id`,
      )
      .bind(ids, ownerUserId, DELETED_THREAD_TITLE, deletedAt),
    db
      .prepare(
        `INSERT INTO thread_deletion (thread_id, owner_user_id, requested_at)
         SELECT id, owner_user_id, ?3 FROM threads WHERE ${tombstoneOf("id")}
         ON CONFLICT (thread_id) DO NOTHING`,
      )
      .bind(ids, ownerUserId, deletedAt),
    // A child of a deleted root becomes a root, which no Thread started.
    db
      .prepare(
        `UPDATE threads SET parent_thread_id = NULL, started_by_thread_id = NULL
          WHERE ${tombstoneOf("parent_thread_id")}`,
      )
      .bind(ids, ownerUserId),
    // What a deleted child started moves under its family's root.
    db
      .prepare(
        `UPDATE threads SET started_by_thread_id = NULL
          WHERE ${tombstoneOf("started_by_thread_id")}`,
      )
      .bind(ids, ownerUserId),
    db
      .prepare(`DELETE FROM notification WHERE ${tombstoneOf("thread_id")}`)
      .bind(ids, ownerUserId),
    db
      .prepare(
        `DELETE FROM sidebar_layout_entry
          WHERE kind = 'thread' AND ${tombstoneOf("item_id")}`,
      )
      .bind(ids, ownerUserId),
    deleteParticipantsOfThreads(db, tombstoned),
    deleteFollowersOfThreads(db, tombstoned),
    db
      .prepare(`DELETE FROM thread_seen WHERE ${tombstoneOf("thread_id")}`)
      .bind(ids, ownerUserId),
    db
      .prepare(
        `DELETE FROM thread_attention_request
          WHERE ${tombstoneOf("thread_id")}`,
      )
      .bind(ids, ownerUserId),
    db
      .prepare(
        `DELETE FROM thread_pane_layout WHERE ${tombstoneOf("thread_id")}`,
      )
      .bind(ids, ownerUserId),
    db
      .prepare(`DELETE FROM thread_draft WHERE ${tombstoneOf("thread_id")}`)
      .bind(ids, ownerUserId),
    db
      .prepare(
        `DELETE FROM thread_slot_draft WHERE ${tombstoneOf("thread_id")}`,
      )
      .bind(ids, ownerUserId),
    // A deleted Thread's schedule and event subscriptions must stop waking
    // anything; a subscription's delivered events go with it.
    deleteSchedulesOfThreads(db, tombstoned),
    deletePlanWaitsOfThreads(db, tombstoned),
    deleteSubscriptionsOfThreads(db, tombstoned),
    deleteLinksOfThreads(db, tombstoned),
    ...deleteConversationsOfThreads(db, tombstoned),
    deleteOpenAsksOfThreads(db, tombstoned),
    deleteVisitsOfSpaces(db, tombstoned),
    // What people wrote about a deleted Space's messages goes with them.
    deleteCommentsOfThreads(db, tombstoned),
    deleteReactionsOfThreads(db, tombstoned),
  ];
};

/**
 * Turns the owner's live Threads into tombstones in one D1 transaction (see
 * `tombstoneStatements`). Returns the Threads it tombstoned: one already
 * deleted, or not the owner's, is left out.
 */
export const tombstoneThreads = async (
  db: D1Database,
  threadIds: ReadonlyArray<ThreadId>,
  ownerUserId: UserId,
  deletedAt: string,
): Promise<ReadonlyArray<ThreadId>> => {
  const [tombstoned] = await db.batch([
    ...tombstoneStatements(db, threadIds, ownerUserId, deletedAt),
  ]);
  return (tombstoned?.results ?? []).map((row) => (row as { id: ThreadId }).id);
};

/** The child Threads a deletion of these Threads turns into top-level ones. */
export const childThreadIds = async (
  db: D1Database,
  threadIds: ReadonlyArray<ThreadId>,
) =>
  (
    await db
      .prepare(
        `SELECT id FROM threads
          WHERE parent_thread_id IN (${inThreads})
            AND lifecycle_state != 'deleted'`,
      )
      .bind(JSON.stringify(threadIds))
      .all<{ id: ThreadId }>()
  ).results.map(({ id }) => id);

/**
 * The owner's child Threads listed under this one, as the sidebar counts
 * them, most recent activity first, up to `limit`.
 */
export const listedChildThreadIds = async (
  db: D1Database,
  threadId: ThreadId,
  ownerUserId: UserId,
  limit: number,
) =>
  (
    await db
      .prepare(
        `SELECT child.id FROM threads AS child
           JOIN threads AS parent ON parent.id = child.parent_thread_id
           JOIN projects AS child_project ON child_project.id = child.project_id
          WHERE child.parent_thread_id = ?1 AND parent.owner_user_id = ?2
            AND ${listedUnderParentSql}
          ORDER BY COALESCE(child.last_activity_at, child.updated_at) DESC,
                   child.id DESC
          LIMIT ?3`,
      )
      .bind(threadId, ownerUserId, limit)
      .all<{ id: ThreadId }>()
  ).results.map(({ id }) => id);

export interface ThreadDeletionRecord {
  readonly threadId: ThreadId;
  readonly ownerUserId: UserId;
  readonly requestedAt: string;
  readonly completedAt: string | null;
}

/** The owner's record of deleting this Thread, if they deleted it. */
export const findOwnedDeletion = async (
  db: D1Database,
  threadId: ThreadId,
  ownerUserId: UserId,
): Promise<ThreadDeletionRecord | undefined> =>
  (await db
    .prepare(
      `SELECT thread_id AS threadId, owner_user_id AS ownerUserId,
              requested_at AS requestedAt, completed_at AS completedAt
         FROM thread_deletion
        WHERE thread_id = ? AND owner_user_id = ?`,
    )
    .bind(threadId, ownerUserId)
    .first<ThreadDeletionRecord>()) ?? undefined;

/**
 * Whether any Thread row holds `threadId`, live or a tombstone, whoever
 * owns it. Only for a create that already failed to insert it: the answer
 * is the same for every holder (`ThreadIdUnavailable`).
 */
export const isThreadIdTaken = async (
  db: D1Database,
  threadId: string,
): Promise<boolean> =>
  (await db
    .prepare("SELECT 1 AS taken FROM threads WHERE id = ?1")
    .bind(threadId)
    .first()) !== null;

/**
 * Whether this ID is a deleted Thread's tombstone. With `ownerUserId`, only
 * that owner's: everyone else is told the Thread does not exist.
 */
export const isDeletedThread = async (
  db: D1Database,
  threadId: string,
  ownerUserId?: string,
): Promise<boolean> =>
  (await db
    .prepare(
      `SELECT 1 AS deleted FROM threads
        WHERE id = ?1 AND lifecycle_state = 'deleted'
          AND (?2 IS NULL OR owner_user_id = ?2)`,
    )
    .bind(threadId, ownerUserId ?? null)
    .first()) !== null;
