import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  DELIVERIES_PER_HOUR,
  expireSubscriptions,
  listOwnerSubscriptions,
  recordCappedEvent,
} from "../../src/automations/subscriptions.js";
import { countD1Calls } from "./d1-call-counter.js";

/**
 * Three GitHub subscription statements on a table shaped like the larger
 * production installation's on 2026-12-04: one owner holds 3,670 of its
 * 3,736 subscriptions, 3,473 of them finished, and 10,189 events, 32 of them
 * from the last hour. On v0.2.229 the delivery cap read 17,142 rows a run,
 * the expiry sweep 3,679, and one Thread's subscription list 1,514
 * (wiki/research/d1-query-cost-2026-12.md, L1, L2, L6). Ways they could fail:
 *  1. The cap walks every subscription the owner has and every event of each.
 *  2. The cap counts failed events, events older than an hour, another
 *     owner's, or the other destination's, or stops refusing past a cap.
 *  3. The sweep scans every subscription, expires a finished or not yet due
 *     one, or misses a due active one.
 *  4. One Thread's list walks all the owner's subscriptions, or returns
 *     another owner's subscription on the same Thread.
 *
 * DX_RECORD_D1_CALLS=<name> writes rows read per statement to
 * artifacts/github-subscription-rows/<name>.json.
 */

declare const __DX_RECORD_D1_CALLS__: string;

const owner = "ghs-rows-owner";
const other = "ghs-rows-other";
const projectId = "prj_00000000-0000-4000-8000-00000000b701";
const thread = (n: number) =>
  `thr_00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const subscription = (n: number) =>
  `ghs_00000000-0000-4000-8000-${String(n).padStart(8, "0")}`;
const hoursAgo = (now: Date, hours: number) =>
  new Date(now.getTime() - hours * 3_600_000).toISOString();

/** The owner's subscriptions, spread over Threads, each with old events. */
const SUBSCRIPTIONS = 3_000;
const OLD_EVENTS_EACH = 3;
const THREADS = 50;
/** A Thread with two of the owner's subscriptions and one of another's. */
const listedThread = thread(9_001);
const capped = subscription(1);
const RECENT_ON_CAPPED = 10;
const ACTIVE_DUE = 3;
const ACTIVE_LATER = 100;

const seed = async (now: Date) => {
  const old = hoursAgo(now, 48);
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO \"user\" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?1, ?1, ?1 || '@example.com', 1, 1, 1), (?2, ?2, ?2 || '@example.com', 1, 1, 1)",
    ).bind(owner, other),
    env.DB.prepare(
      "INSERT INTO projects (id, owner_user_id, name, created_at, updated_at) VALUES (?, ?, 'Subscriptions', ?, ?)",
    ).bind(projectId, owner, old, old),
    env.DB.prepare(
      `INSERT INTO threads (id, project_id, owner_user_id, created_at, updated_at)
       WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?4)
       SELECT printf('thr_00000000-0000-4000-8000-%012d', i), ?1, ?2, ?3, ?3 FROM n`,
    ).bind(projectId, owner, old, THREADS),
    env.DB.prepare(
      "INSERT INTO threads (id, project_id, owner_user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    ).bind(listedThread, projectId, owner, old, old),
    // Finished subscriptions, with expiry, across the owner's Threads.
    env.DB.prepare(
      `INSERT INTO github_subscription (
         id, owner_user_id, thread_id, title, repository, filter_kind,
         filter_json, destination, automatic, enabled, state, expires_at,
         equivalence_key, created_at, updated_at)
       WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?3)
       SELECT printf('ghs_00000000-0000-4000-8000-%08d', i), ?1,
              printf('thr_00000000-0000-4000-8000-%012d', 1 + i % ?4),
              'Sub', 'acme/app', 'ci', '{}', 'this-thread', 1, 1, 'finished',
              ?2, printf('%064d', i), ?2, ?2
         FROM n`,
    ).bind(owner, old, SUBSCRIPTIONS, THREADS),
    // The capped subscription is active and never expires.
    env.DB.prepare(
      "UPDATE github_subscription SET state = 'active', expires_at = NULL WHERE id = ?",
    ).bind(capped),
    // Active ones: a few past their expiry, the rest due later.
    env.DB.prepare(
      `UPDATE github_subscription SET state = 'active', expires_at = ?1
        WHERE id > ?2 AND id <= printf('ghs_00000000-0000-4000-8000-%08d', ?3)`,
    ).bind(hoursAgo(now, 1), subscription(1), 1 + ACTIVE_DUE),
    env.DB.prepare(
      `UPDATE github_subscription SET state = 'active', expires_at = ?1
        WHERE id > printf('ghs_00000000-0000-4000-8000-%08d', ?2)
          AND id <= printf('ghs_00000000-0000-4000-8000-%08d', ?3)`,
    ).bind(hoursAgo(now, -24), 1 + ACTIVE_DUE, 1 + ACTIVE_DUE + ACTIVE_LATER),
    // Two of the owner's subscriptions and one of another owner's on the
    // listed Thread.
    env.DB.prepare(
      `INSERT INTO github_subscription (
         id, owner_user_id, thread_id, title, repository, filter_kind,
         filter_json, destination, automatic, enabled, state,
         equivalence_key, created_at, updated_at)
       VALUES (?1, ?4, ?6, 'Listed', 'acme/app', 'ci', '{}', 'this-thread', 1, 1, 'active', printf('%064d', 90001), ?7, ?7),
              (?2, ?4, ?6, 'Listed', 'acme/app', 'ci', '{}', 'this-thread', 1, 1, 'active', printf('%064d', 90002), ?7, ?7),
              (?3, ?5, ?6, 'Other', 'acme/app', 'ci', '{}', 'this-thread', 1, 1, 'active', printf('%064d', 90003), ?7, ?7)`,
    ).bind(
      subscription(90_001),
      subscription(90_002),
      subscription(90_003),
      owner,
      other,
      listedThread,
      old,
    ),
    env.DB.prepare(
      `INSERT INTO github_subscription_event (subscription_id, event_key, summary, status, created_at)
       WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 * ?2 - 1)
       SELECT printf('ghs_00000000-0000-4000-8000-%08d', 1 + i / ?2),
              printf('old-%d', i % ?2), 'Old', 'delivered', ?3 FROM n`,
    ).bind(SUBSCRIPTIONS, OLD_EVENTS_EACH, old),
    // Recent events on the capped subscription, and recent failed and
    // other-owner events the cap must not count.
    env.DB.prepare(
      `INSERT INTO github_subscription_event (subscription_id, event_key, summary, status, created_at)
       WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
       SELECT ?1, printf('recent-%d', i), 'Recent', 'delivered', ?3 FROM n`,
    ).bind(capped, RECENT_ON_CAPPED, hoursAgo(now, 0.5)),
    env.DB.prepare(
      `INSERT INTO github_subscription_event (subscription_id, event_key, summary, status, created_at)
       VALUES (?1, 'recent-failed', 'Failed', 'failed', ?3),
              (?2, 'recent-other', 'Other', 'delivered', ?3)`,
    ).bind(subscription(2), subscription(90_003), hoursAgo(now, 0.5)),
  ]);
};

/**
 * `first()` returns no meta, so each statement runs as `all()` under the
 * counter, which then records its rows read.
 */
const firstThroughAll = (db: D1Database): D1Database =>
  new Proxy(db, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property !== "prepare") return value.bind?.(target) ?? value;
      return (sql: string) => {
        const wrap = (statement: D1PreparedStatement): D1PreparedStatement =>
          new Proxy(statement, {
            get(inner, key) {
              if (key === "bind")
                return (...values: unknown[]) => wrap(inner.bind(...values));
              if (key === "first")
                return async () => (await inner.all()).results[0] ?? null;
              const member = Reflect.get(inner, key, inner);
              return typeof member === "function" ? member.bind(inner) : member;
            },
          });
        return wrap(target.prepare(sql));
      };
    },
  });

/** How many values a statement binds: ?N's highest N, or its bare ?s. */
const parameters = (sql: string) =>
  Math.max(
    (sql.match(/\?(?!\d)/g) ?? []).length,
    ...[...sql.matchAll(/\?(\d+)/g)].map(([, at]) => Number(at)),
    0,
  );

const capRow = {
  id: capped,
  owner_user_id: owner,
  destination: "this-thread",
} as const;

describe("GitHub subscription statements in workerd with real D1", () => {
  it("read a few rows each at production's shape, and keep their answers", async () => {
    const now = new Date();
    await seed(now);
    const counter = countD1Calls(env.DB);
    const db = firstThroughAll(counter.db);

    // L1: the delivery cap counts only the last hour's deliveries.
    const delivered = await recordCappedEvent(
      db,
      capRow,
      { key: "next", label: "Next" },
      now,
    );
    const cap = counter.calls.at(-1);
    expect(delivered).toBe(true);

    // L2: the expiry sweep ends the due active subscriptions only.
    const expired = await expireSubscriptions(db, now);
    const sweep = counter.calls.at(-1);
    expect(expired).toBe(ACTIVE_DUE);

    // L6: one Thread's list is the owner's two subscriptions on it.
    const listed = await listOwnerSubscriptions(db, owner, listedThread);
    const list = counter.calls.at(-1);
    expect(listed.map((row) => row.id).sort()).toEqual([
      subscription(90_001),
      subscription(90_002),
    ]);

    const measured = {
      table: {
        subscriptions: SUBSCRIPTIONS + 3,
        events: SUBSCRIPTIONS * OLD_EVENTS_EACH + RECENT_ON_CAPPED + 2,
        recentEvents: RECENT_ON_CAPPED + 2,
      },
      deliveryCap: { rowsRead: cap?.rowsRead },
      expirySweep: { rowsRead: sweep?.rowsRead },
      threadList: { rowsRead: list?.rowsRead },
    };
    if (__DX_RECORD_D1_CALLS__ !== "")
      await expect(
        `${JSON.stringify(measured, null, 2)}\n`,
      ).toMatchFileSnapshot(
        `../../../../artifacts/github-subscription-rows/${__DX_RECORD_D1_CALLS__}.json`,
      );

    // The last hour's events and their subscriptions, not 9,000 old events.
    expect(cap?.rowsRead).toBeLessThan(60);
    // The due active subscriptions, not 3,003 rows.
    expect(sweep?.rowsRead).toBeLessThan(20);
    // The Thread's three subscriptions and their events, not the owner's 3,002.
    expect(list?.rowsRead).toBeLessThan(40);
    // None of the three scans either table.
    const plans = await Promise.all(
      counter.calls.flatMap((call) =>
        call.source.map(async (sql) => ({
          sql,
          details: (
            await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`)
              .bind(...Array.from({ length: parameters(sql) }, () => null))
              .all<{ detail: string }>()
          ).results.map((row) => row.detail),
        })),
      ),
    );
    expect(
      plans.filter(({ details }) =>
        details.some((detail) =>
          /^SCAN github_subscription(_event)?\b/.test(detail),
        ),
      ),
    ).toEqual([]);
  });

  it("still refuses a delivery past the subscription's hourly cap", async () => {
    const now = new Date();
    await seed(now);
    const cap = DELIVERIES_PER_HOUR["this-thread"].subscription;
    const outcomes: Array<boolean | undefined> = [];
    for (let i = RECENT_ON_CAPPED; i <= cap; i += 1)
      outcomes.push(
        await recordCappedEvent(
          env.DB,
          capRow,
          { key: `burst-${i}`, label: "Burst" },
          now,
        ),
      );
    // 10 recent deliveries, then 20 more fill the cap of 30; the next fails.
    expect(outcomes.slice(0, cap - RECENT_ON_CAPPED)).toEqual(
      Array(cap - RECENT_ON_CAPPED).fill(true),
    );
    expect(outcomes.at(-1)).toBe(false);
    // An event seen before records nothing.
    expect(
      await recordCappedEvent(
        env.DB,
        capRow,
        { key: "burst-10", label: "Burst" },
        now,
      ),
    ).toBeUndefined();
  });
});
