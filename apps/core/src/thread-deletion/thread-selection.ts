import type { ThreadId, UserId } from "@dx/domain";

/** Held only here, so no other folder can make a `ThreadSelection`. */
const built: unique symbol = Symbol("ThreadSelection");

/**
 * Which Threads a deletion batch removes rows for: a SELECT of Thread IDs and
 * the values it binds, as one value. Only `thread-deletion/` builds one, so
 * an owner module's deletion function never takes SQL from anywhere else.
 * Example: Thread deletion passes `tombstonedThreads(ids, ownerUserId)` to
 * `deletePlanWaitsOfThreads(db, selection)`, which runs
 * `DELETE FROM thread_plan_wait WHERE thread_id IN (<sql>)` with its params.
 */
export class ThreadSelection {
  readonly sql: string;
  readonly params: ReadonlyArray<unknown>;

  constructor(key: typeof built, sql: string, params: ReadonlyArray<unknown>) {
    if (key !== built)
      throw new TypeError("Only thread-deletion/ selects Threads.");
    this.sql = sql;
    this.params = params;
  }
}

/** The JSON array of Thread IDs bound as `?1`. */
const inThreads = "SELECT value FROM json_each(?1)";

/** These deleted Threads, only the owner's when `?2` names one. */
export const TOMBSTONED_THREADS_SQL = `
  SELECT id FROM threads
   WHERE id IN (${inThreads}) AND (?2 IS NULL OR owner_user_id = ?2)
     AND lifecycle_state = 'deleted'
`;

/**
 * The Threads `tombstoneStatements` turned into tombstones earlier in the
 * same batch: these IDs, only `ownerUserId`'s when it is not null.
 */
export const tombstonedThreads = (
  threadIds: ReadonlyArray<ThreadId>,
  ownerUserId: UserId | null,
) =>
  new ThreadSelection(built, TOMBSTONED_THREADS_SQL, [
    JSON.stringify(threadIds),
    ownerUserId,
  ]);

/**
 * Every Thread in the project, but only once the project's deletion earlier
 * in the same batch set its `deleted_at` to `deletedAt`.
 */
export const threadsOfDeletedProject = (projectId: string, deletedAt: string) =>
  new ThreadSelection(
    built,
    `SELECT id FROM threads
      WHERE project_id = ?1
        AND EXISTS (SELECT 1 FROM projects WHERE id = ?1 AND deleted_at = ?2)`,
    [projectId, deletedAt],
  );

/** Every Thread in the workspace's Projects. */
export const threadsOfWorkspace = (workspaceId: string) =>
  new ThreadSelection(
    built,
    `SELECT id FROM threads
      WHERE project_id IN (SELECT id FROM projects WHERE workspace_id = ?1)`,
    [workspaceId],
  );
