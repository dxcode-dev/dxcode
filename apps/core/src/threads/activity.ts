import { THREAD_SNOOZE_UNTIL_NEEDED_MS, ThreadId, Timestamp } from "@dx/domain";
import type { FlueEventContext, FlueObservation } from "@flue/runtime";
import { Data, DateTime, Effect, Option, Schema } from "effect";
import {
  claudePlanLimitOf,
  claudePlanWaitStatement,
} from "../claude-code/plan-wait.js";
import type { Bindings } from "../http/types.js";
import { decodeD1Binding } from "../persistence/d1-binding.js";
import {
  publishRealtimeInvalidation,
  threadPresentUsers,
} from "../realtime/publication.js";
import { markThreadSeen } from "./attention-d1.js";
import type { ThreadsLayer } from "./threads.js";

const ThreadActivityInput = Schema.Struct({
  threadId: ThreadId,
  submissionId: Schema.String.check(Schema.isMinLength(1)),
  kind: Schema.Literals(["submitted", "settled"]),
  state: Schema.Literals(["working", "settled"]),
  /** How a settled submission ended. */
  outcome: Schema.optional(Schema.Literals(["completed", "failed", "aborted"])),
  /** The submission started running, which ends a plan-reset wait. */
  running: Schema.optional(Schema.Literal(true)),
  /** A failure on the Claude plan's limit: when the plan resets. */
  planResetAt: Schema.optional(Schema.Number),
  /** That limit's text, for a Space's limit card. */
  planLimitText: Schema.optional(
    Schema.String.check(Schema.isMaxLength(1_000)),
  ),
  occurredAt: Timestamp,
});

type ThreadActivityInput = typeof ThreadActivityInput.Type;

class ThreadActivityPersistenceError extends Data.TaggedError(
  "ThreadActivityPersistenceError",
)<{ readonly cause: unknown }> {}

export const threadActivityFromFlue = (
  event: FlueObservation,
): ThreadActivityInput | undefined => {
  if (event.instanceId === undefined) return undefined;
  switch (event.type) {
    case "submission_queued":
    case "submission_running":
      return Option.getOrUndefined(
        Schema.decodeOption(ThreadActivityInput)({
          threadId: event.instanceId,
          submissionId: event.submissionId,
          kind: "submitted",
          state: "working",
          ...(event.type === "submission_running" ? { running: true } : {}),
          occurredAt: event.timestamp,
        }),
      );
    case "submission_settled": {
      const planLimit =
        event.outcome === "failed"
          ? claudePlanLimitOf(event.error?.message)
          : undefined;
      return Option.getOrUndefined(
        Schema.decodeOption(ThreadActivityInput)({
          threadId: event.instanceId,
          submissionId: event.submissionId,
          kind: "settled",
          state: "settled",
          outcome: event.outcome,
          ...(planLimit === undefined
            ? {}
            : {
                planResetAt: planLimit.resetsAt,
                planLimitText: planLimit.text,
              }),
          occurredAt: event.timestamp,
        }),
      );
    }
    default:
      return undefined;
  }
};

const record = (bindings: Bindings, activity: ThreadActivityInput) =>
  Effect.gen(function* () {
    const db = yield* decodeD1Binding(bindings.DB);
    const recordedAt = yield* DateTime.now.pipe(
      Effect.flatMap(Schema.encodeEffect(Schema.DateTimeUtcFromString)),
    );
    const occurredAt = yield* Schema.encodeEffect(Schema.DateTimeUtcFromString)(
      activity.occurredAt,
    );
    const eventKey = `submission:${activity.submissionId}:${activity.kind}`;
    // A finished turn, completed or failed, is what a person comes back
    // for; one they aborted they were watching.
    const finished =
      activity.outcome === "completed" || activity.outcome === "failed";
    // A Thread whose turn failed on its Claude plan's limit runs again once
    // the plan resets (claude-code/plan-wait.ts).
    const planWait = claudePlanWaitStatement(db, {
      threadId: activity.threadId,
      submissionId: activity.submissionId,
      running: activity.running === true,
      ...(activity.planResetAt === undefined
        ? {}
        : { planResetAt: activity.planResetAt }),
      ...(activity.planLimitText === undefined
        ? {}
        : { planLimitText: activity.planLimitText }),
      recordedAt,
    });
    // Snooze Until I'm Needed: a turn that finishes after the snooze needs
    // its owner, so it wakes the Thread as a message from someone does.
    // One that settled before it, observed late, does not; a snooze with a
    // wake time sleeps through turns.
    const wakeUntilNeeded = finished
      ? db
          .prepare(
            `UPDATE threads
                SET snooze_woke_at = ?2,
                    snoozed_until = NULL,
                    snoozed_at = NULL,
                    updated_at = ?2
              WHERE id = ?1 AND snoozed_until = ?3 AND snoozed_at < ?2`,
          )
          .bind(
            activity.threadId,
            occurredAt,
            new Date(THREAD_SNOOZE_UNTIL_NEEDED_MS).toISOString(),
          )
      : undefined;
    const [, recorded, projected] = yield* Effect.tryPromise({
      try: () =>
        db.batch([
          db
            .prepare(
              `INSERT INTO thread_activity_submission (
                 thread_id, submission_id, state, observed_at
               ) VALUES (?, ?, ?, ?)
               ON CONFLICT(thread_id, submission_id) DO UPDATE SET
                 state = CASE
                   WHEN thread_activity_submission.state = 'settled'
                     THEN 'settled'
                   ELSE excluded.state
                 END,
                 observed_at = MAX(
                   thread_activity_submission.observed_at,
                   excluded.observed_at
                 )`,
            )
            .bind(
              activity.threadId,
              activity.submissionId,
              activity.state,
              occurredAt,
            ),
          db
            .prepare(
              `INSERT OR IGNORE INTO thread_activity (
                 thread_id, event_key, kind, occurred_at, recorded_at
               )
               SELECT ?, ?, ?, ?, ?
               WHERE ? = 'settled'
                  OR EXISTS (
                    SELECT 1
                    FROM thread_activity_submission
                    WHERE thread_id = ?
                      AND submission_id = ?
                      AND state = 'working'
                  )`,
            )
            .bind(
              activity.threadId,
              eventKey,
              activity.kind,
              occurredAt,
              recordedAt,
              activity.state,
              activity.threadId,
              activity.submissionId,
            ),
          // Compare-and-set: the row changes, and counts as changed, only
          // when its status, last activity, or turn outcome moves. A turn
          // starting clears a failure; one settling records whether it
          // failed and, when it finished, when. MAX keeps a replayed
          // settlement from making a Thread unread again.
          db
            .prepare(
              `WITH next AS (
                 SELECT MAX(
                          last_activity_at,
                          COALESCE(
                            (SELECT occurred_at
                             FROM thread_activity
                             WHERE thread_id = ?1 AND event_key = ?2),
                            last_activity_at
                          )
                        ) AS last_activity_at,
                        CASE
                          WHEN EXISTS (
                            SELECT 1
                            FROM thread_activity_submission
                            WHERE thread_id = ?1 AND state = 'working'
                          ) THEN 'working'
                          ELSE 'idle'
                        END AS activity_status,
                        CASE
                          WHEN ?3 = 'working' THEN 0
                          WHEN ?4 = 'failed' AND NOT EXISTS (
                            SELECT 1
                            FROM thread_activity_submission
                            WHERE thread_id = ?1 AND state = 'working'
                          ) THEN 1
                          WHEN ?4 = 'completed' THEN 0
                          ELSE turn_failed
                        END AS turn_failed,
                        CASE
                          WHEN ?5 = 1
                            THEN MAX(COALESCE(turn_settled_at, ''), ?6)
                          ELSE turn_settled_at
                        END AS turn_settled_at
                 FROM threads
                 WHERE id = ?1
               )
               UPDATE threads
               SET last_activity_at = (SELECT last_activity_at FROM next),
                   activity_status = (SELECT activity_status FROM next),
                   turn_failed = (SELECT turn_failed FROM next),
                   turn_settled_at = (SELECT turn_settled_at FROM next)
               WHERE id = ?1
                 AND (last_activity_at, activity_status, turn_failed,
                      turn_settled_at) IS NOT (
                   SELECT last_activity_at, activity_status, turn_failed,
                          turn_settled_at
                   FROM next
                 )`,
            )
            .bind(
              activity.threadId,
              eventKey,
              activity.state,
              activity.outcome ?? null,
              finished ? 1 : 0,
              occurredAt,
            ),
          ...(planWait === undefined ? [] : [planWait]),
          // Last, so the results read above keep their places.
          ...(wakeUntilNeeded === undefined ? [] : [wakeUntilNeeded]),
        ]),
      catch: (cause) => new ThreadActivityPersistenceError({ cause }),
    });
    // A repeated observation, such as running after queued or a retried
    // settlement, records no event and leaves the Thread row as it was:
    // there is nothing for a client to refetch.
    if (
      (recorded?.meta.changes ?? 0) === 0 &&
      (projected?.meta.changes ?? 0) === 0
    )
      return;
    // Whoever has the Thread open as a turn finishes has seen it, before
    // their lists hear the row changed.
    if (finished && (projected?.meta.changes ?? 0) > 0) {
      const watching = yield* Effect.promise(() =>
        threadPresentUsers(bindings, activity.threadId),
      );
      if (watching.size > 0)
        yield* Effect.tryPromise({
          try: () =>
            markThreadSeen(db, activity.threadId, [...watching], occurredAt),
          catch: (cause) => new ThreadActivityPersistenceError({ cause }),
        });
    }
    yield* Effect.promise(() =>
      publishRealtimeInvalidation(
        bindings,
        activity.threadId,
        "thread.invalidated",
      ),
    );
  });

export const recordFlueThreadActivity = (
  event: FlueObservation,
  context: FlueEventContext,
): Promise<void> => {
  const activity = threadActivityFromFlue(event);
  return activity === undefined
    ? Promise.resolve()
    : Effect.runPromise(
        record(context.env as Bindings, activity).pipe(Effect.asVoid),
      );
};

/**
 * Records a submission dx saw admitted, such as a new Thread's first
 * message, as Flue's `submission_queued` would: the Thread shows working from
 * then, not only once Flue's own observation lands. Flue's later
 * observations of the same submission change nothing, and a settlement
 * observed first keeps it settled.
 */
export const recordAdmittedThreadSubmission = (
  bindings: Bindings,
  admitted: {
    readonly threadId: string;
    readonly submissionId: string;
    readonly admittedAt: number;
  },
): Promise<void> => {
  const activity = Option.getOrUndefined(
    Schema.decodeOption(ThreadActivityInput)({
      threadId: admitted.threadId,
      submissionId: admitted.submissionId,
      kind: "submitted",
      state: "working",
      occurredAt: new Date(admitted.admittedAt).toISOString(),
    }),
  );
  return activity === undefined
    ? Promise.resolve()
    : Effect.runPromise(record(bindings, activity).pipe(Effect.asVoid));
};

/** A turn this long without a settlement dx heard of is checked with Flue. */
export const STALE_ACTIVITY_AFTER_MS = 5 * 60_000;
/** How many threads one cron tick checks; the next tick takes the rest. */
const STALE_ACTIVITY_BATCH = 20;

/**
 * Settles the turns Flue settled whose settlement dx never recorded, so a
 * thread that stopped stops showing as running (the header's Orb, its Space
 * card and tab, the sidebar). Recording an observation is best effort
 * (`observability/flue.ts`): a D1 error or an evicted isolate loses it, and
 * nothing else ever moved the turn's row off `working`.
 *
 * Each tick reads the history of threads whose oldest running turn is older
 * than `STALE_ACTIVITY_AFTER_MS`, asking Flue for those turns' settlements,
 * and records each one Flue settled as its observation would have; a
 * thread whose agent has no conversation at all runs nothing, so its turns
 * end as aborted. A turn Flue has not settled is still queued or running
 * and stays as it is.
 * Returns how many turns it settled.
 */
export const reconcileStaleThreadActivity = async (
  bindings: Bindings,
  now: number,
  /** The cron run's Threads service. */
  service: ThreadsLayer,
): Promise<number> => {
  const { readHistory } = await import("../thread-search/history.js");
  const db = await Effect.runPromise(decodeD1Binding(bindings.DB));
  const rows = (
    await db
      .prepare(
        `SELECT submission.thread_id, submission.submission_id,
              thread.owner_user_id
         FROM thread_activity_submission AS submission
         JOIN threads AS thread ON thread.id = submission.thread_id
        WHERE submission.state = 'working'
          AND submission.observed_at < ?1
          AND submission.thread_id IN (
            -- The oldest stale threads that are not deleted: a deleted
            -- thread's turns never settle, so picking them here would fill
            -- every batch and starve live threads. Only working turns are
            -- read, through thread_activity_submission_working_idx.
            SELECT stale.thread_id FROM thread_activity_submission AS stale
              JOIN threads AS live ON live.id = stale.thread_id
             WHERE stale.state = 'working' AND stale.observed_at < ?1
               AND live.lifecycle_state != 'deleted'
             GROUP BY stale.thread_id
             ORDER BY MIN(stale.observed_at)
             LIMIT ?2
          )`,
      )
      .bind(
        new Date(now - STALE_ACTIVITY_AFTER_MS).toISOString(),
        STALE_ACTIVITY_BATCH,
      )
      .all<{
        thread_id: string;
        submission_id: string;
        owner_user_id: string;
      }>()
  ).results;
  const threads = new Map<
    string,
    { readonly owner: string; readonly submissions: string[] }
  >();
  for (const row of rows) {
    const thread = threads.get(row.thread_id) ?? {
      owner: row.owner_user_id,
      submissions: [],
    };
    thread.submissions.push(row.submission_id);
    threads.set(row.thread_id, thread);
  }
  let settled = 0;
  for (const [threadId, { owner, submissions }] of threads) {
    const history = await readHistory(
      service,
      owner as never,
      threadId,
      1,
      submissions.slice(0, 50),
    ).catch(() => undefined);
    if (history === undefined) continue;
    // No conversation at all: Flue runs nothing for the thread.
    if (history.kind !== "page" && history.kind !== "empty") continue;
    for (const submissionId of submissions) {
      const outcome =
        history.kind === "empty"
          ? "aborted"
          : history.page.settled.get(submissionId);
      if (outcome === undefined) continue;
      const planLimit =
        outcome === "failed" && history.kind === "page"
          ? claudePlanLimitOf(history.page.failures.get(submissionId)?.message)
          : undefined;
      const activity = Option.getOrUndefined(
        Schema.decodeOption(ThreadActivityInput)({
          threadId,
          submissionId,
          kind: "settled",
          state: "settled",
          outcome,
          ...(planLimit === undefined
            ? {}
            : {
                planResetAt: planLimit.resetsAt,
                planLimitText: planLimit.text,
              }),
          occurredAt: new Date(now).toISOString(),
        }),
      );
      if (activity === undefined) continue;
      await Effect.runPromise(record(bindings, activity).pipe(Effect.asVoid));
      settled += 1;
    }
  }
  return settled;
};
