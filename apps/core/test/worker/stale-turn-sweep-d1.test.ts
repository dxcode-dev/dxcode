import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import type { Bindings } from "../../src/http/types.js";
import { reconcileStaleThreadActivity } from "../../src/threads/activity.js";
import { Threads } from "../../src/threads/threads.js";
import { countD1Calls } from "./d1-call-counter.js";
import { growingTableScans } from "./query-plans.js";

/**
 * The once-a-minute stale-turn sweep on a table shaped like the larger
 * production installation's on 2026-12-02: 28,105 turns, 35 of them still
 * marked working. Without an index on working turns it read the whole table
 * every minute (about 26,000 rows, 34 ms). Ways it could fail:
 *  1. It reads every turn, not only the working ones.
 *  2. Its plan scans thread_activity_submission or threads.
 *  3. Deleted threads, whose turns never settle, fill its batch of 20, so a
 *     live thread's lost settlement is never recorded.
 *  4. A thread that is still running is settled.
 *
 * DX_RECORD_D1_CALLS=<name> writes rows read and time per run to
 * artifacts/stale-turn-sweep/<name>.json.
 */

declare const __DX_RECORD_D1_CALLS__: string;

// Flue's history: a thread with no conversation runs nothing, so the sweep
// settles its turns as aborted.
vi.mock("../../src/thread-search/history.js", () => ({
  readHistory: async () => ({ kind: "empty" }),
}));

const owner = "stale-sweep-owner";
const projectId = "prj_00000000-0000-4000-8000-00000000a501";
const thread = (n: number) =>
  `thr_00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const minutesAgo = (minutes: number) =>
  new Date(Date.now() - minutes * 60_000).toISOString();

/** Production's shape, scaled to one owner: settled turns across threads. */
const SETTLED_TURNS = 28_000;
const THREADS = 200;
/** More deleted threads with stale working turns than one batch takes. */
const DELETED_STALE = 21;
const liveStale = thread(900_001);
const liveRunning = thread(900_002);

const seed = async () => {
  const timestamp = "2026-11-01T00:00:00.000Z";
  await env.DB.batch([
    env.DB.prepare(
      'INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, 1, 1)',
    ).bind(owner, owner, `${owner}@example.com`),
    env.DB.prepare(
      "INSERT INTO projects (id, owner_user_id, name, created_at, updated_at) VALUES (?, ?, 'Sweep', ?, ?)",
    ).bind(projectId, owner, timestamp, timestamp),
    env.DB.prepare(
      `INSERT INTO threads (id, project_id, owner_user_id, created_at, updated_at)
       WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?4)
       SELECT printf('thr_00000000-0000-4000-8000-%012d', i), ?1, ?2, ?3, ?3 FROM n`,
    ).bind(projectId, owner, timestamp, THREADS + DELETED_STALE),
    env.DB.prepare(
      "INSERT INTO threads (id, project_id, owner_user_id, created_at, updated_at) VALUES (?1, ?3, ?4, ?5, ?5), (?2, ?3, ?4, ?5, ?5)",
    ).bind(liveStale, liveRunning, projectId, owner, timestamp),
    env.DB.prepare(
      `INSERT INTO thread_activity_submission (thread_id, submission_id, state, observed_at)
       WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
       SELECT printf('thr_00000000-0000-4000-8000-%012d', 1 + i % ?2),
              printf('sub-%06d', i), 'settled', ?3 FROM n`,
    ).bind(SETTLED_TURNS, THREADS, timestamp),
    // Deleted threads' turns are the oldest working ones.
    env.DB.prepare(
      `UPDATE threads SET lifecycle_state = 'deleted'
        WHERE id > printf('thr_00000000-0000-4000-8000-%012d', ?1)
          AND id <= printf('thr_00000000-0000-4000-8000-%012d', ?2)`,
    ).bind(THREADS, THREADS + DELETED_STALE),
    env.DB.prepare(
      `INSERT INTO thread_activity_submission (thread_id, submission_id, state, observed_at)
       WITH RECURSIVE n(i) AS (SELECT ?1 + 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
       SELECT printf('thr_00000000-0000-4000-8000-%012d', i), 'sub-deleted', 'working', ?3 FROM n`,
    ).bind(THREADS, THREADS + DELETED_STALE, minutesAgo(120)),
    env.DB.prepare(
      "INSERT INTO thread_activity_submission (thread_id, submission_id, state, observed_at) VALUES (?1, 'sub-lost', 'working', ?2), (?3, 'sub-running', 'working', ?4)",
    ).bind(liveStale, minutesAgo(30), liveRunning, minutesAgo(1)),
  ]);
};

const stateOf = async (threadId: string) =>
  (
    await env.DB.prepare(
      "SELECT state FROM thread_activity_submission WHERE thread_id = ? AND submission_id LIKE 'sub-%' ORDER BY submission_id DESC LIMIT 1",
    )
      .bind(threadId)
      .first<{ state: string }>()
  )?.state;

describe("stale-turn sweep in workerd with real D1", () => {
  it("reads only working turns, scans no growing table, and settles a live thread's lost turn past deleted ones", async () => {
    await seed();
    expect(
      await env.DB.prepare(
        "SELECT count(*) AS n FROM thread_activity_submission",
      ).first("n"),
    ).toBe(SETTLED_TURNS + DELETED_STALE + 2);

    const counter = countD1Calls(env.DB);
    const bindings: Bindings = { DB: counter.db };
    await reconcileStaleThreadActivity(
      bindings,
      Date.now(),
      Threads.fromEnv(bindings),
    );
    const [sweep] = counter.calls;
    if (sweep === undefined) throw new Error("Expected the sweep's read");
    const measured = {
      table: {
        turns: SETTLED_TURNS + DELETED_STALE + 2,
        working: DELETED_STALE + 2,
      },
      sweep: {
        rowsRead: sweep.rowsRead,
        ms: Math.round((sweep.endedAt - sweep.startedAt) * 10) / 10,
      },
    };
    if (__DX_RECORD_D1_CALLS__ !== "")
      await expect(
        `${JSON.stringify(measured, null, 2)}\n`,
      ).toMatchFileSnapshot(
        `../../../../artifacts/stale-turn-sweep/${__DX_RECORD_D1_CALLS__}.json`,
      );

    // The live thread's lost turn settles; the running one and the deleted
    // threads' turns stay as they were.
    expect(await stateOf(liveStale)).toBe("settled");
    expect(await stateOf(liveRunning)).toBe("working");
    expect(await stateOf(thread(THREADS + 1))).toBe("working");
    // Working turns and their threads only, not the 28,000 settled turns.
    expect(sweep.rowsRead).toBeLessThan(500);
    expect(
      await growingTableScans(
        env.DB,
        counter.calls.flatMap((call) => call.source),
      ),
    ).toEqual([]);
  });
});
