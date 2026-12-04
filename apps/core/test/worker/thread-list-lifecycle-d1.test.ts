import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Bindings } from "../../src/http/types.js";
import { countD1Calls } from "./d1-call-counter.js";
import {
  bindings as productBindings,
  createProductApp,
  owner,
} from "./product-route-fixture.js";
import { growingTableScans } from "./query-plans.js";

/**
 * The Thread list's first page, filtered to one lifecycle state, for an owner
 * shaped like one on the larger production installation on 2026-12-03: most
 * of their Threads archived. The page walked the owner's whole pinned-activity index and
 * filtered by state, so an active page that never filled its limit read
 * every Thread the owner has (1,161 rows a run, 8.5% of rows read). Ways it
 * could fail:
 *  1. The active page reads the archived Threads (Home's roots list or a
 *     Project's list).
 *  2. Its plan scans threads.
 *  3. It lists other rows, or the same rows in another order: pinned first,
 *     then most recent activity, then id.
 *  4. Paging with a cursor drops or repeats a Thread.
 *  5. A Project's page reads the owner's Threads in other Projects.
 *  6. The archived list, or the list with no state, changes.
 *
 * DX_RECORD_D1_CALLS=<name> (with -u) writes rows read and plans per list to
 * artifacts/thread-list-lifecycle/<name>.json.
 */

declare const __DX_RECORD_D1_CALLS__: string;

const projectA = "prj_00000000-0000-4000-8000-00000000b401";
const projectB = "prj_00000000-0000-4000-8000-00000000b402";
const ARCHIVED = 1_000;
/** Active Threads: 25 in Project A among its archived ones, 5 in Project B. */
const ACTIVE_A = 25;
const ACTIVE_B = 5;
const TOTAL = ARCHIVED + ACTIVE_A + ACTIVE_B;
/** Every 41st Thread is active, so active ones sit between archived ones. */
const isActive = (n: number) => n % 41 === 0 || n > ARCHIVED + ACTIVE_A;
const id = (n: number) =>
  `thr_00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const at = (n: number) =>
  new Date(Date.UTC(2026, 10, 1) + n * 1_000).toISOString();

interface Seeded {
  readonly id: string;
  readonly projectId: string;
  readonly lifecycleState: "active" | "archived";
  readonly lastActivityAt: string;
  readonly pinnedAt: string | null;
}

const seed = async (): Promise<ReadonlyArray<Seeded>> => {
  // Thread n is created at second n; 1..1,025 in Project A, the rest in B.
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO projects (id, owner_user_id, name, created_at, updated_at) VALUES (?1, ?3, 'A', ?4, ?4), (?2, ?3, 'B', ?4, ?4)",
    ).bind(projectA, projectB, owner, at(0)),
    env.DB.prepare(
      `INSERT INTO threads (id, project_id, owner_user_id, created_at, updated_at)
       WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?3)
       SELECT printf('thr_00000000-0000-4000-8000-%012d', i),
              CASE WHEN i <= ?2 THEN ?4 ELSE ?5 END, ?1,
              strftime('%Y-%m-%dT%H:%M:%fZ', '2026-11-01', '+' || i || ' seconds'),
              strftime('%Y-%m-%dT%H:%M:%fZ', '2026-11-01', '+' || i || ' seconds')
         FROM n`,
    ).bind(owner, ARCHIVED + ACTIVE_A, TOTAL, projectA, projectB),
  ]);
  // Project A's Threads that are not every 41st are archived: 1,000 of them.
  await env.DB.prepare(
    `UPDATE threads SET lifecycle_state = 'archived'
      WHERE owner_user_id = ?1 AND project_id = ?2 AND
            CAST(substr(id, -12) AS INTEGER) % 41 != 0`,
  )
    .bind(owner, projectA)
    .run();
  // Three active Threads pinned, the oldest pinned last.
  const pinned = new Map([
    [41 * 3, at(5_000)],
    [41 * 20, at(5_002)],
    [TOTAL, at(5_001)],
  ]);
  await env.DB.batch(
    [...pinned].map(([n, pinnedAt]) =>
      env.DB.prepare(
        "UPDATE threads SET pinned_at = ?, updated_at = ? WHERE id = ?",
      ).bind(pinnedAt, pinnedAt, id(n)),
    ),
  );
  const seeded = Array.from({ length: TOTAL }, (_, index) => {
    const n = index + 1;
    return {
      id: id(n),
      projectId: n <= ARCHIVED + ACTIVE_A ? projectA : projectB,
      lifecycleState: isActive(n) ? ("active" as const) : ("archived" as const),
      lastActivityAt: at(n),
      pinnedAt: pinned.get(n) ?? null,
    };
  });
  expect(
    seeded.filter((thread) => thread.lifecycleState === "active"),
  ).toHaveLength(ACTIVE_A + ACTIVE_B);
  expect(
    await env.DB.prepare(
      "SELECT lifecycle_state, count(*) AS n FROM threads WHERE owner_user_id = ? GROUP BY lifecycle_state ORDER BY lifecycle_state",
    )
      .bind(owner)
      .all(),
  ).toMatchObject({
    results: [
      { lifecycle_state: "active", n: ACTIVE_A + ACTIVE_B },
      { lifecycle_state: "archived", n: ARCHIVED },
    ],
  });
  return seeded;
};

/** The list's order: pinned first (newest pin first), then activity, then id. */
const listed = (threads: ReadonlyArray<Seeded>) =>
  [...threads]
    .sort(
      (a, b) =>
        (b.pinnedAt ?? "").localeCompare(a.pinnedAt ?? "") ||
        b.lastActivityAt.localeCompare(a.lastActivityAt) ||
        b.id.localeCompare(a.id),
    )
    .map((thread) => thread.id);

const LIST_STATEMENT = /ORDER BY thread\.pinned_at DESC/;

/** Lists every page of a query; returns the ids and each first page's list read. */
const listAll = async (query: string) => {
  const counter = countD1Calls(env.DB);
  const bindings: Bindings = { ...productBindings, DB: counter.db };
  const ids: string[] = [];
  let cursor: string | undefined;
  let first: (typeof counter.calls)[number] | undefined;
  do {
    counter.reset();
    const response = await createProductApp().request(
      `/threads?${query}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
      {},
      bindings,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      data: { items: Array<{ id: string }>; nextCursor?: string };
    };
    ids.push(...body.data.items.map((item) => item.id));
    if (cursor === undefined) {
      first = counter.calls.find((call) =>
        call.sql.some((sql) => LIST_STATEMENT.test(sql)),
      );
      if (first === undefined) throw new Error(`No list read for ${query}`);
    }
    cursor = body.data.nextCursor;
  } while (cursor !== undefined);
  if (first === undefined) throw new Error(`No list read for ${query}`);
  const plan = (
    await env.DB.prepare(`EXPLAIN QUERY PLAN ${first.source[0]}`)
      .bind(
        ...Array.from(
          { length: (first.source[0]?.match(/\?/g) ?? []).length },
          () => null,
        ),
      )
      .all<{ detail: string }>()
  ).results.map((row) => row.detail);
  return {
    ids,
    rowsRead: first.rowsRead,
    plan,
    scans: await growingTableScans(env.DB, first.source),
  };
};

describe("Thread list first page with a lifecycle state, in workerd with real D1", () => {
  it("reads only the listed state's Threads on Home and a Project's list, with the same rows, order, and paging", async () => {
    const seeded = await seed();
    const active = seeded.filter(
      (thread) => thread.lifecycleState === "active",
    );
    const archived = seeded.filter(
      (thread) => thread.lifecycleState === "archived",
    );

    // Home's sidebar list and a Project's page, as the web asks for them.
    const home = await listAll("limit=100&lifecycleState=active&roots=true");
    const project = await listAll(
      `limit=100&lifecycleState=active&projectId=${projectA}`,
    );
    // Paged in sevens, the same Threads in the same order.
    const homePaged = await listAll("limit=7&lifecycleState=active&roots=true");
    const projectPaged = await listAll(
      `limit=7&lifecycleState=active&projectId=${projectA}`,
    );
    const archivedHome = await listAll(
      "limit=100&lifecycleState=archived&roots=true",
    );
    const archivedProject = await listAll(
      `limit=100&lifecycleState=archived&projectId=${projectA}`,
    );
    // Project B's 5 active Threads, beside the owner's 25 active in A.
    const smallProject = await listAll(
      `limit=100&lifecycleState=active&projectId=${projectB}`,
    );
    const everyState = await listAll(`limit=100&projectId=${projectB}`);

    const measured = {
      owner: { threads: TOTAL, active: active.length, archived: ARCHIVED },
      home: { rowsRead: home.rowsRead, plan: home.plan },
      project: { rowsRead: project.rowsRead, plan: project.plan },
      smallProject: {
        rowsRead: smallProject.rowsRead,
        plan: smallProject.plan,
      },
    };
    if (__DX_RECORD_D1_CALLS__ !== "")
      await expect(
        `${JSON.stringify(measured, null, 2)}\n`,
      ).toMatchFileSnapshot(
        `../../../../artifacts/thread-list-lifecycle/${__DX_RECORD_D1_CALLS__}.json`,
      );

    expect(home.ids).toEqual(listed(active));
    expect(project.ids).toEqual(
      listed(active.filter((thread) => thread.projectId === projectA)),
    );
    expect(homePaged.ids).toEqual(home.ids);
    expect(projectPaged.ids).toEqual(project.ids);
    expect(archivedHome.ids).toEqual(listed(archived));
    expect(archivedProject.ids).toEqual(listed(archived));
    expect(smallProject.ids).toEqual(
      listed(active.filter((thread) => thread.projectId === projectB)),
    );
    expect(everyState.ids).toEqual(
      listed(seeded.filter((thread) => thread.projectId === projectB)),
    );

    // Each listed Thread costs its own row and the reach checks' reads of
    // its Project (and, for roots, its parent); none of the 1,000 archived
    // Threads is read. Before, each page read all 1,030 Threads.
    expect(home.rowsRead).toBeLessThanOrEqual(4 * active.length);
    expect(project.rowsRead).toBeLessThanOrEqual(4 * ACTIVE_A);
    // A Project's page reads that Project's Threads, not the owner's other
    // active ones.
    expect(smallProject.rowsRead).toBeLessThanOrEqual(4 * ACTIVE_B);
    expect([...home.scans, ...project.scans, ...smallProject.scans]).toEqual(
      [],
    );
  });
});
