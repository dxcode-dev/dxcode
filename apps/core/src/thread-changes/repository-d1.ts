import { type ThreadChangesCaptureId, ThreadChangesCommitSha } from "@dx/api";
import type { ThreadId } from "@dx/domain";
import { Schema } from "effect";

const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

export class ThreadChangesPersistenceUnavailable extends Schema.TaggedError<ThreadChangesPersistenceUnavailable>()(
  "ThreadChangesPersistenceUnavailable",
  { operation: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

const StateRowSchema = Schema.Struct({
  thread_id: Schema.String,
  mutation_generation: Schema.Number,
  latest_capture_id: Schema.NullOr(Schema.String),
  latest_capture_generation: Schema.NullOr(Schema.Number),
  latest_fingerprint: Schema.NullOr(Schema.String),
  latest_captured_at: Schema.NullOr(Schema.String),
  dirty_since: Schema.NullOr(Schema.String),
  summary_additions: Schema.optional(Schema.NullOr(Schema.Number)),
  summary_deletions: Schema.optional(Schema.NullOr(Schema.Number)),
  summary_files: Schema.optional(Schema.NullOr(Schema.Number)),
  shadow_refresh_token: Schema.NullOr(Schema.String),
  active_mutations: Schema.Number,
});

const SourceRowSchema = Schema.Struct({
  initial_commit_sha: ThreadChangesCommitSha,
  default_branch: Schema.String,
  repository_full_name: Schema.String,
});

const MutationLeaseRowSchema = Schema.Struct({ generation: Schema.Number });

export interface ThreadChangesState {
  readonly threadId: ThreadId;
  readonly mutationGeneration: number;
  readonly latestCaptureId?: ThreadChangesCaptureId;
  readonly latestCaptureGeneration?: number;
  readonly latestFingerprint?: string;
  readonly latestCapturedAt?: string;
  readonly dirtySince?: string;
  readonly summary?: {
    readonly additions: number;
    readonly deletions: number;
    readonly files: number;
  };
  readonly refreshToken?: string;
  readonly activeMutations: number;
}

export interface ThreadChangesSource {
  readonly baseline: string;
  readonly defaultBranch: string;
  readonly repositoryName: string;
}

export interface ThreadChangesMutationLease {
  readonly generation: number;
  readonly refreshToken: string;
  readonly renew: (durationMs: number) => Promise<void>;
  readonly release: () => Promise<void>;
  /**
   * Releases the lease and reads the state and source after the release, in
   * one transaction: what a refresh for the finished mutation needs.
   */
  readonly releaseAndRead: () => Promise<{
    readonly state?: ThreadChangesState;
    readonly source?: ThreadChangesSource;
  }>;
  /** The state and source read in the transaction that took the lease. */
  readonly began: {
    readonly state?: ThreadChangesState;
    readonly source?: ThreadChangesSource;
  };
}

export interface ThreadChangesCaptureLease {
  readonly token: string;
  readonly expiresAt: number;
  /** State and source read in the same transaction that took the lease. */
  readonly state?: ThreadChangesState;
  readonly source?: ThreadChangesSource;
  readonly release: () => Promise<void>;
}

const unavailable = (operation: string, cause?: unknown) =>
  new ThreadChangesPersistenceUnavailable({ operation, cause });

const ensureStateStatement = (
  db: D1Database,
  threadId: ThreadId,
  now: string,
) =>
  db
    .prepare(
      `INSERT OR IGNORE INTO thread_changes_state (thread_id, updated_at)
       VALUES (?, ?)`,
    )
    .bind(threadId, now);

const decodeState = (raw: unknown): ThreadChangesState | undefined => {
  if (raw === undefined || raw === null) return undefined;
  const row = Schema.decodeUnknownSync(StateRowSchema)(raw);
  return {
    threadId: row.thread_id as ThreadId,
    mutationGeneration: row.mutation_generation,
    ...(row.latest_capture_id === null
      ? {}
      : {
          latestCaptureId: row.latest_capture_id as ThreadChangesCaptureId,
        }),
    ...(row.latest_capture_generation === null
      ? {}
      : { latestCaptureGeneration: row.latest_capture_generation }),
    ...(row.latest_fingerprint === null
      ? {}
      : { latestFingerprint: row.latest_fingerprint }),
    ...(row.latest_captured_at === null
      ? {}
      : { latestCapturedAt: row.latest_captured_at }),
    ...(row.dirty_since === null ? {} : { dirtySince: row.dirty_since }),
    ...(row.summary_additions == null ||
    row.summary_deletions == null ||
    row.summary_files == null
      ? {}
      : {
          summary: {
            additions: row.summary_additions,
            deletions: row.summary_deletions,
            files: row.summary_files,
          },
        }),
    ...(row.shadow_refresh_token === null
      ? {}
      : { refreshToken: row.shadow_refresh_token }),
    activeMutations: row.active_mutations,
  };
};

/**
 * Sources read from a Thread's snapshot row, which migrations forbid changing
 * (0067's triggers), so an isolate keeps them: every Changes batch would
 * otherwise read the same row again. A scratch Thread's source is computed
 * from its project and changes when the project is renamed or gains a
 * repository, so it is never kept.
 */
const snapshotSources = new Map<ThreadId, ThreadChangesSource>();
const SNAPSHOT_SOURCES_KEPT = 2_048;

const keepSnapshotSource = (
  threadId: ThreadId,
  raw: unknown,
  source: ThreadChangesSource | undefined,
) => {
  if (
    source === undefined ||
    (raw as { readonly from_snapshot?: unknown } | null)?.from_snapshot !== 1
  )
    return;
  if (snapshotSources.size >= SNAPSHOT_SOURCES_KEPT)
    snapshotSources.delete(snapshotSources.keys().next().value as ThreadId);
  snapshotSources.set(threadId, source);
};

const decodeSource = (raw: unknown): ThreadChangesSource | undefined => {
  if (raw === undefined || raw === null) return undefined;
  const row = Schema.decodeUnknownSync(SourceRowSchema)(raw);
  return {
    baseline: row.initial_commit_sha,
    defaultBranch: row.default_branch,
    repositoryName: row.repository_full_name,
  };
};

const optional = <K extends string, V>(key: K, value: V | undefined) =>
  (value === undefined ? {} : { [key]: value }) as { [P in K]?: V };

/**
 * Deletes mutation leases that expired: a command that never settled, such as
 * one whose isolate was evicted. Every reader already ignores them, so this
 * only keeps the table small. The cron runs it once a minute on the expiry
 * index, where every Changes batch used to run it for its own Thread.
 */
export const sweepExpiredMutationLeases = async (
  db: D1Database,
  now: number,
): Promise<number> =>
  (
    await db
      .prepare(
        "DELETE FROM thread_changes_mutation_lease WHERE expires_at <= ?",
      )
      .bind(now)
      .run()
  ).meta.changes ?? 0;

export const makeThreadChangesRepository = (db: D1Database) => {
  // Every reader counts only unexpired leases, so expired ones are left for
  // the cron's sweep (`sweepExpiredMutationLeases`) instead of being deleted
  // in every batch.
  const stateStatement = (threadId: ThreadId, now: number) =>
    db
      .prepare(
        `SELECT state.*,
                (SELECT count(*) FROM thread_changes_mutation_lease AS lease
                  WHERE lease.thread_id = state.thread_id
                    AND lease.expires_at > ?) AS active_mutations
           FROM thread_changes_state AS state
          WHERE state.thread_id = ?
          LIMIT 1`,
      )
      .bind(now, threadId);

  const sourceStatement = (threadId: ThreadId) =>
    db
      .prepare(
        `SELECT initial_commit_sha, default_branch, repository_full_name,
                1 AS from_snapshot
           FROM thread_source_snapshot
          WHERE thread_id = ?
          UNION ALL
         SELECT ?, 'main', project.name, 0
           FROM threads AS thread
           JOIN projects AS project ON project.id = thread.project_id
          WHERE thread.id = ?
            AND NOT EXISTS (
              SELECT 1 FROM project_repository WHERE project_id = project.id
            )
            AND NOT EXISTS (
              SELECT 1 FROM thread_source_snapshot WHERE thread_id = thread.id
            )
          LIMIT 1`,
      )
      .bind(threadId, EMPTY_TREE_SHA, threadId);

  /**
   * The source read for a batch: none when the isolate keeps the Thread's
   * snapshot source. Put last in a batch, so leaving it out moves no other
   * result.
   */
  const sourceRead = (threadId: ThreadId) => {
    const kept = snapshotSources.get(threadId);
    return {
      statements: kept === undefined ? [sourceStatement(threadId)] : [],
      source: (raw: unknown) => {
        if (kept !== undefined) return kept;
        const decoded = decodeSource(raw);
        keepSnapshotSource(threadId, raw, decoded);
        return decoded;
      },
    };
  };

  /**
   * Bumps the generation and marks the state dirty, creating the row when it
   * is missing: one upsert, where an INSERT OR IGNORE and an UPDATE ran
   * before. With `whenActive` it writes nothing for a Thread that is not
   * active.
   */
  const bumpStatement = (
    threadId: ThreadId,
    now: string,
    refreshToken: string,
    options: { readonly whenActive?: boolean; readonly returning?: string },
  ) =>
    db
      .prepare(
        `INSERT INTO thread_changes_state (
           thread_id, mutation_generation, dirty_since, shadow_refresh_token,
           updated_at
         )
         SELECT ?1, 1, ?2, ?3, ?2
          WHERE ${
            options.whenActive
              ? `EXISTS (SELECT 1 FROM threads
                          WHERE id = ?1 AND lifecycle_state = 'active')`
              : "true"
          }
         ON CONFLICT (thread_id) DO UPDATE SET
           mutation_generation = mutation_generation + 1,
           dirty_since = COALESCE(dirty_since, excluded.dirty_since),
           shadow_refresh_token = excluded.shadow_refresh_token,
           updated_at = excluded.updated_at${
             options.returning === undefined
               ? ""
               : `
         RETURNING ${options.returning}`
}`,
      )
      .bind(threadId, now, refreshToken);

  const read = async (
    threadId: ThreadId,
  ): Promise<ThreadChangesState | undefined> => {
    try {
      return decodeState(await stateStatement(threadId, Date.now()).first());
    } catch (cause) {
      throw unavailable("thread-changes.state.read", cause);
    }
  };

  const source = async (
    threadId: ThreadId,
  ): Promise<ThreadChangesSource | undefined> => {
    try {
      const read = sourceRead(threadId);
      const [statement] = read.statements;
      return read.source(
        statement === undefined ? undefined : await statement.first(),
      );
    } catch (cause) {
      throw unavailable("thread-changes.source.read", cause);
    }
  };

  /**
   * Record a resident filesystem hint in one round trip: bump the generation,
   * keep the oldest dirty time, and mint the only token a candidate may carry.
   * No mutation lease is held, so the capture it requests can publish as
   * complete once nothing else is mutating. With `holdCaptureMs` the same
   * batch also takes (or renews `held`) the capture lease and reads the state
   * after the mark, so the candidate can be validated without another trip.
   */
  const markDirty = async (
    threadId: ThreadId,
    refreshToken: string = crypto.randomUUID(),
    hold?: {
      readonly holdCaptureMs: number;
      readonly held?: ThreadChangesCaptureLease;
    },
  ): Promise<{
    readonly refreshToken: string;
    readonly latestFingerprint?: string;
    readonly capture?: ThreadChangesCaptureLease;
  }> => {
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const leaseToken = hold?.held?.token ?? crypto.randomUUID();
    const expiresAt = nowMs + Math.max(1_000, hold?.holdCaptureMs ?? 0);
    const sourceOf = sourceRead(threadId);
    try {
      const [marked, leased, state, source] = await db.batch([
        bumpStatement(threadId, now, refreshToken, {
          returning: "latest_fingerprint",
        }),
        ...(hold === undefined
          ? []
          : [
              captureLeaseStatement(threadId, leaseToken, expiresAt, nowMs),
              stateStatement(threadId, nowMs),
              ...sourceOf.statements,
            ]),
      ]);
      const row = marked?.results[0] as
        | { readonly latest_fingerprint: string | null }
        | undefined;
      if (row === undefined) throw unavailable("thread-changes.mark-dirty");
      return {
        refreshToken,
        ...(row.latest_fingerprint === null
          ? {}
          : { latestFingerprint: row.latest_fingerprint }),
        ...(leased?.meta.changes === 1
          ? {
              capture: captureLease(
                threadId,
                leaseToken,
                expiresAt,
                state?.results[0],
                sourceOf.source(source?.results[0]),
              ),
            }
          : {}),
      };
    } catch (cause) {
      if (cause instanceof ThreadChangesPersistenceUnavailable) throw cause;
      throw unavailable("thread-changes.mark-dirty", cause);
    }
  };

  /**
   * The statements that take a mutation lease, for a caller that adds them to
   * its own batch (one round trip), and how to read the lease from their
   * results. With `whenActive`, the generation bump and the lease are written
   * only while the Thread is active, so a batch that also checks the Thread's
   * lifecycle writes nothing for a Thread it refuses.
   */
  const beginMutationStatements = (
    threadId: ThreadId,
    durationMs: number,
    options: { readonly whenActive?: boolean } = {},
  ) => {
    const leaseToken = crypto.randomUUID();
    const refreshToken = crypto.randomUUID();
    const now = new Date().toISOString();
    const expiresAt = Date.now() + Math.max(1_000, durationMs);
    const active = options.whenActive
      ? ` AND EXISTS (SELECT 1 FROM threads
                       WHERE id = ? AND lifecycle_state = 'active')`
      : "";
    const activeBinding = options.whenActive ? [threadId] : [];
    const sourceOf = sourceRead(threadId);
    const statements = [
      bumpStatement(threadId, now, refreshToken, {
        whenActive: options.whenActive === true,
      }),
      db
        .prepare(
          `INSERT INTO thread_changes_mutation_lease (
             thread_id, lease_token, generation, expires_at, created_at
           )
           SELECT thread_id, ?, mutation_generation, ?, ?
             FROM thread_changes_state
            WHERE thread_id = ?${active}
        RETURNING generation`,
        )
        .bind(leaseToken, expiresAt, now, threadId, ...activeBinding),
      stateStatement(threadId, Date.now()),
      ...sourceOf.statements,
    ];
    const lease = (
      result: ReadonlyArray<D1Result | undefined>,
    ): ThreadChangesMutationLease => {
      // The insert returns the generation it took, and the reads see the
      // lease: they share the caller's transaction.
      const rawLease = result[1]?.results[0];
      if (
        result[0]?.meta.changes !== 1 ||
        result[1]?.meta.changes !== 1 ||
        rawLease === undefined
      )
        throw unavailable("thread-changes.mutation.begin");
      const leaseRow = Schema.decodeUnknownSync(MutationLeaseRowSchema)(
        rawLease,
      );
      let released = false;
      const releaseStatement = db
        .prepare(
          `DELETE FROM thread_changes_mutation_lease
            WHERE thread_id = ? AND lease_token = ?`,
        )
        .bind(threadId, leaseToken);
      const beganSource = sourceOf.source(result[3]?.results[0]);
      return {
        generation: leaseRow.generation,
        began: {
          ...optional("state", decodeState(result[2]?.results[0])),
          ...optional("source", beganSource),
        },
        refreshToken,
        renew: async (nextDurationMs) => {
          if (released) return;
          try {
            const renewed = await db
              .prepare(
                `UPDATE thread_changes_mutation_lease
                    SET expires_at = ?
                  WHERE thread_id = ? AND lease_token = ?`,
              )
              .bind(
                Date.now() + Math.max(1_000, nextDurationMs),
                threadId,
                leaseToken,
              )
              .run();
            if (renewed.meta.changes !== 1)
              throw unavailable("thread-changes.mutation.renew");
          } catch (cause) {
            if (cause instanceof ThreadChangesPersistenceUnavailable)
              throw cause;
            throw unavailable("thread-changes.mutation.renew", cause);
          }
        },
        release: async () => {
          if (released) return;
          try {
            await releaseStatement.run();
            released = true;
          } catch (cause) {
            throw unavailable("thread-changes.mutation.release", cause);
          }
        },
        releaseAndRead: async () => {
          // The source the lease began with is the source after it: a
          // snapshot cannot change, and the start read it a command ago.
          const after =
            beganSource === undefined ? sourceRead(threadId) : undefined;
          try {
            const [, state, source] = await db.batch([
              // Released already: the reads still run, and deleting no row
              // changes nothing.
              releaseStatement,
              stateStatement(threadId, Date.now()),
              ...(after?.statements ?? []),
            ]);
            released = true;
            return {
              ...optional("state", decodeState(state?.results[0])),
              ...optional(
                "source",
                after === undefined
                  ? beganSource
                  : after.source(source?.results[0]),
              ),
            };
          } catch (cause) {
            throw unavailable("thread-changes.mutation.release", cause);
          }
        },
      };
    };
    return { statements, lease };
  };

  const beginMutation = async (
    threadId: ThreadId,
    durationMs: number,
  ): Promise<ThreadChangesMutationLease> => {
    const begin = beginMutationStatements(threadId, durationMs);
    try {
      return begin.lease(await db.batch(begin.statements));
    } catch (cause) {
      if (cause instanceof ThreadChangesPersistenceUnavailable) throw cause;
      throw unavailable("thread-changes.mutation.begin", cause);
    }
  };

  const captureLeaseStatement = (
    threadId: ThreadId,
    token: string,
    expiresAt: number,
    now: number,
  ) =>
    db
      .prepare(
        `INSERT INTO thread_changes_capture_lease (
           thread_id, lease_token, expires_at
         ) VALUES (?, ?, ?)
         ON CONFLICT(thread_id) DO UPDATE SET
           lease_token = excluded.lease_token,
           expires_at = excluded.expires_at
         WHERE thread_changes_capture_lease.expires_at <= ?
            OR thread_changes_capture_lease.lease_token = excluded.lease_token`,
      )
      .bind(threadId, token, expiresAt, now);

  const captureLease = (
    threadId: ThreadId,
    token: string,
    expiresAt: number,
    state: unknown,
    leasedSource: ThreadChangesSource | undefined,
  ): ThreadChangesCaptureLease => {
    let released = false;
    const leased = decodeState(state);
    return {
      token,
      expiresAt,
      ...(leased === undefined ? {} : { state: leased }),
      ...(leasedSource === undefined ? {} : { source: leasedSource }),
      release: async () => {
        if (released) return;
        try {
          await db
            .prepare(
              `DELETE FROM thread_changes_capture_lease
                WHERE thread_id = ? AND lease_token = ?`,
            )
            .bind(threadId, token)
            .run();
          released = true;
        } catch (cause) {
          throw unavailable("thread-changes.capture.release", cause);
        }
      },
    };
  };

  const acquireCapture = async (
    threadId: ThreadId,
    durationMs: number,
  ): Promise<ThreadChangesCaptureLease | undefined> => {
    const token = crypto.randomUUID();
    const now = Date.now();
    const expiresAt = now + Math.max(1_000, durationMs);
    const sourceOf = sourceRead(threadId);
    try {
      // One round trip: take the lease and read what the holder validates.
      const [, result, state, source] = await db.batch([
        ensureStateStatement(db, threadId, new Date(now).toISOString()),
        captureLeaseStatement(threadId, token, expiresAt, now),
        stateStatement(threadId, now),
        ...sourceOf.statements,
      ]);
      if (result?.meta.changes !== 1) return undefined;
      return captureLease(
        threadId,
        token,
        expiresAt,
        state?.results[0],
        sourceOf.source(source?.results[0]),
      );
    } catch (cause) {
      throw unavailable("thread-changes.capture.acquire", cause);
    }
  };

  const publish = async (input: {
    readonly threadId: ThreadId;
    readonly generation: number;
    readonly captureId: ThreadChangesCaptureId;
    readonly fingerprint: string;
    readonly capturedAt: string;
    readonly summary?: {
      readonly additions: number;
      readonly deletions: number;
      readonly files: number;
    };
    readonly preview?: boolean;
  }) => {
    try {
      const result = await db
        .prepare(
          `UPDATE thread_changes_state
              SET latest_capture_id = ?,
                  latest_capture_generation = ?,
                  latest_fingerprint = ?,
                  latest_captured_at = ?,
                  summary_additions = ?,
                  summary_deletions = ?,
                  summary_files = ?,
                  dirty_since = CASE WHEN ? = 1 THEN dirty_since ELSE NULL END,
                  updated_at = ?
            WHERE thread_id = ?
              AND mutation_generation = ?
              AND (? = 1 OR NOT EXISTS (
                SELECT 1 FROM thread_changes_mutation_lease
                 WHERE thread_id = ? AND expires_at > ?
              ))`,
        )
        .bind(
          input.captureId,
          input.generation,
          input.fingerprint,
          input.capturedAt,
          input.summary?.additions ?? null,
          input.summary?.deletions ?? null,
          input.summary?.files ?? null,
          input.preview ? 1 : 0,
          input.capturedAt,
          input.threadId,
          input.generation,
          input.preview ? 1 : 0,
          input.threadId,
          Date.now(),
        )
        .run();
      return result.meta.changes === 1;
    } catch (cause) {
      throw unavailable("thread-changes.capture.publish", cause);
    }
  };

  const confirmUnchanged = async (input: {
    readonly threadId: ThreadId;
    readonly generation: number;
    readonly captureId: ThreadChangesCaptureId;
    readonly fingerprint: string;
  }) => {
    const now = new Date().toISOString();
    try {
      const result = await db
        .prepare(
          `UPDATE thread_changes_state
              SET dirty_since = NULL,
                  updated_at = ?
            WHERE thread_id = ?
              AND mutation_generation = ?
              AND latest_capture_id = ?
              AND latest_fingerprint = ?
              AND NOT EXISTS (
                SELECT 1 FROM thread_changes_mutation_lease
                 WHERE thread_id = ? AND expires_at > ?
              )`,
        )
        .bind(
          now,
          input.threadId,
          input.generation,
          input.captureId,
          input.fingerprint,
          input.threadId,
          Date.now(),
        )
        .run();
      return result.meta.changes === 1;
    } catch (cause) {
      throw unavailable("thread-changes.capture.confirm-unchanged", cause);
    }
  };

  return {
    read,
    source,
    markDirty,
    beginMutation,
    acquireCapture,
    beginMutationStatements,
    publish,
    confirmUnchanged,
  };
};
