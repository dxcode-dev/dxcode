import { env } from "cloudflare:test";
import type { FlueObservation } from "@flue/runtime";
import { describe, expect, it } from "vitest";
import { recordFlueThreadActivity } from "../../src/threads/activity.js";
import { readInboundMessages } from "../../src/threads/list-projection-d1.js";
import type { ThreadId } from "@dx/domain";
import { countD1Calls } from "./d1-call-counter.js";
import { growingTableScans } from "./query-plans.js";

/**
 * The two statements that look up one Thread's working turns, on a Thread
 * with a long history: the activity upsert's `EXISTS (… WHERE thread_id = ?1
 * AND state = 'working')` and the inbound-message read. The table keeps
 * every turn a Thread ever had (one production Thread has 1,380), so a
 * lookup by Thread through the primary key reads all of them. Ways it could
 * fail:
 *  1. The upsert reads every settled turn of the Thread to learn whether
 *     one still works, most of all when the last one settles and none does.
 *  2. The inbound-message read reads every settled turn of the Thread.
 *  3. Either plan scans thread_activity_submission or threads.
 *  4. The Thread's status is wrong after the lookups: working while a turn
 *     works, idle once the last settles.
 *
 * DX_RECORD_D1_CALLS=<name> writes rows read per statement to
 * artifacts/thread-working-turns/<name>.json.
 */

declare const __DX_RECORD_D1_CALLS__: string;

const owner = "working-turns-owner";
const projectId = "prj_00000000-0000-4000-8000-00000000a701";
const threadId = "thr_00000000-0000-4000-8000-00000000a701" as ThreadId;
const sourceThreadId = "thr_00000000-0000-4000-8000-00000000a702";
const SETTLED_TURNS = 1_000;
/** Each statement may read the working turn and one more. */
const TURN_ROWS = 2;
/**
 * The upsert's other rows: SQLite evaluates its CTE once per use, so it
 * reads the Thread's row 6 times and its event 2 times, whatever the
 * Thread's history.
 */
const UPSERT_OTHER_ROWS = 8;

const seed = async () => {
  const timestamp = "2026-11-01T00:00:00.000Z";
  await env.DB.batch([
    env.DB.prepare(
      'INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, 1, 1)',
    ).bind(owner, owner, `${owner}@example.com`),
    env.DB.prepare(
      "INSERT INTO projects (id, owner_user_id, name, created_at, updated_at) VALUES (?, ?, 'Turns', ?, ?)",
    ).bind(projectId, owner, timestamp, timestamp),
    env.DB.prepare(
      "INSERT INTO threads (id, project_id, owner_user_id, created_at, updated_at) VALUES (?1, ?3, ?4, ?5, ?5), (?2, ?3, ?4, ?5, ?5)",
    ).bind(threadId, sourceThreadId, projectId, owner, timestamp),
    // Settled turns sort before the working one in the primary key, so a
    // search by Thread reads all of them before it finds it.
    env.DB.prepare(
      `INSERT INTO thread_activity_submission (thread_id, submission_id, state, observed_at)
       WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
       SELECT ?1, printf('sub-%06d', i), 'settled', ?3 FROM n`,
    ).bind(threadId, SETTLED_TURNS, timestamp),
    env.DB.prepare(
      `INSERT INTO thread_activity_submission (thread_id, submission_id, state, observed_at, source_thread_id)
       VALUES (?1, 'sub-working', 'working', ?2, ?3)`,
    ).bind(
      threadId,
      new Date(Date.now() - 60_000).toISOString(),
      sourceThreadId,
    ),
    env.DB.prepare(
      "UPDATE threads SET activity_status = 'working' WHERE id = ?",
    ).bind(threadId),
  ]);
};

const observe = (db: D1Database, value: Record<string, unknown>) =>
  recordFlueThreadActivity(
    value as unknown as FlueObservation,
    {
      id: "fixture",
      agentName: "dx",
      env: { DB: db },
    } as never,
  );

const statusOf = async () =>
  await env.DB.prepare("SELECT activity_status FROM threads WHERE id = ?")
    .bind(threadId)
    .first<string>("activity_status");

/** Rows read by the batched statement whose SQL starts with `prefix`. */
const rowsReadOf = (
  calls: ReturnType<typeof countD1Calls>["calls"],
  prefix: string,
) => {
  for (const call of calls) {
    const at = call.sql.findIndex((sql) => sql.startsWith(prefix));
    if (at >= 0) {
      const rows = call.rowsReadEach?.[at];
      if (rows === undefined) throw new Error(`No rows read for ${prefix}`);
      return rows;
    }
  }
  throw new Error(`No statement starting ${prefix}`);
};

describe("one Thread's working turns in workerd with real D1", () => {
  it("reads only the working turns, not the Thread's settled history", async () => {
    await seed();
    const counter = countD1Calls(env.DB);

    // The inbound-message read while the turn works.
    const inbound = await readInboundMessages(counter.db, threadId);
    expect(inbound.map((message) => message.submissionId)).toEqual([
      "sub-working",
    ]);
    const inboundRows = rowsReadOf(counter.calls, "SELECT submission_id");

    // A new turn starts while one works: the Thread stays working.
    counter.reset();
    await observe(counter.db, {
      type: "submission_queued",
      instanceId: threadId,
      submissionId: "sub-next",
      timestamp: new Date().toISOString(),
    });
    expect(await statusOf()).toBe("working");
    const admittedRows = rowsReadOf(counter.calls, "WITH next AS");
    const admittedCalls = [...counter.calls];

    // Both settle: after the last, no turn works and the Thread is idle.
    counter.reset();
    await observe(counter.db, {
      type: "submission_settled",
      instanceId: threadId,
      submissionId: "sub-working",
      outcome: "completed",
      timestamp: new Date().toISOString(),
    });
    expect(await statusOf()).toBe("working");
    counter.reset();
    await observe(counter.db, {
      type: "submission_settled",
      instanceId: threadId,
      submissionId: "sub-next",
      outcome: "failed",
      timestamp: new Date().toISOString(),
    });
    expect(await statusOf()).toBe("idle");
    const settledRows = rowsReadOf(counter.calls, "WITH next AS");

    const measured = {
      thread: { settledTurns: SETTLED_TURNS, workingTurns: 1 },
      rowsRead: {
        inboundMessages: inboundRows,
        upsertWhileWorking: admittedRows,
        upsertLastSettles: settledRows,
      },
    };
    if (__DX_RECORD_D1_CALLS__ !== "")
      await expect(
        `${JSON.stringify(measured, null, 2)}\n`,
      ).toMatchFileSnapshot(
        `../../../../artifacts/thread-working-turns/${__DX_RECORD_D1_CALLS__}.json`,
      );

    // Not the 1,000 settled turns: on main these read 1,002, 2,010, and
    // 4,016 rows.
    expect(inboundRows).toBeLessThanOrEqual(TURN_ROWS);
    expect(admittedRows).toBeLessThanOrEqual(TURN_ROWS + UPSERT_OTHER_ROWS);
    expect(settledRows).toBeLessThanOrEqual(TURN_ROWS + UPSERT_OTHER_ROWS);
    expect(
      await growingTableScans(
        env.DB,
        [...admittedCalls, ...counter.calls].flatMap((call) => call.source),
      ),
    ).toEqual([]);
  });
});
