import { env } from "cloudflare:test";
import type { UserId } from "@dx/domain";
import { describe, expect, it } from "vitest";
import {
  listNotifications,
  unreadNotificationCount,
} from "../../src/notifications/repository.js";
import { INBOX_TOPICS_SQL } from "../../src/notifications/topics.js";
import { countD1Calls } from "./d1-call-counter.js";
import { growingTableScans } from "./query-plans.js";

/**
 * The Mentions inbox and its unread badge on a recipient shaped like the
 * busiest one on the larger production installation on 2026-12-04: 5,813 notifications, most
 * of them `turn_completed` agent updates the inbox never lists, and a few
 * hundred mentions. With only notification_recipient_idx (recipient,
 * created_at) each call walked every one of the recipient's rows to find the
 * newest 50 mentions: 4,073 and 3,188 rows a run, 17% of rows read there.
 * Ways it could fail:
 *  1. The list or the count reads the recipient's agent updates, not only
 *     the 50 newest mentions.
 *  2. The plan searches by recipient alone, or sorts the recipient's
 *     mentions in a temporary B-tree instead of reading them in order.
 *  3. A second topic joins the inbox's IN list: the planner can no longer
 *     read (recipient, topic, created_at DESC) in order, so it reads every
 *     row of the listed topics, or the agent updates again. The plan check
 *     below fails then, by design.
 *  4. The list stops returning the newest mentions, newest first, or the
 *     badge stops counting the unread ones among them.
 *
 * DX_RECORD_D1_CALLS=<name> writes rows read per call to
 * artifacts/notification-inbox/<name>.json.
 */

declare const __DX_RECORD_D1_CALLS__: string;

const recipient = "inbox-recipient" as UserId;
const actor = "inbox-actor";
const workspaceId = "inbox-workspace";
const ownProject = "prj_00000000-0000-4000-8000-00000000b301";
const sharedProject = "prj_00000000-0000-4000-8000-00000000b302";
/** The recipient's own Threads, where agent updates come from. */
const OWN_THREADS = 40;
/** Threads the actor shared with the workspace, where mentions come from. */
const SHARED_THREADS = 6;
const AGENT_UPDATES = 5_000;
const MENTIONS = 60;
const INBOX_LIMIT = 50;
/**
 * Rows read for the newest 50 mentions and the one after them, which ends
 * the last `created_at`. Each mention on a shared Thread reads itself, its
 * Thread and Project, three membership checks of a member and a workspace
 * row each, and for the list also its actor and their account: 12 rows, 10
 * for the count. Measured 611 and 509; on main's schema 4,781 and 4,679.
 */
const LIST_ROWS_READ_AT_MOST = (INBOX_LIMIT + 1) * 12;
const COUNT_ROWS_READ_AT_MOST = (INBOX_LIMIT + 1) * 10;
/** Every third mention is unread. */
const unread = (mention: number) => mention % 3 === 0;

const seed = async () => {
  const timestamp = "2026-11-01T00:00:00.000Z";
  const total = AGENT_UPDATES + MENTIONS;
  // Mentions are spread evenly among the agent updates, so finding the
  // newest 50 by time alone walks nearly all of the recipient's rows.
  const every = Math.floor(total / MENTIONS);
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt)
       VALUES (?1, ?1, ?1 || '@example.com', 1, 1, 1),
              (?2, ?2, ?2 || '@example.com', 1, 1, 1)`,
    ).bind(recipient, actor),
    env.DB.prepare(
      "INSERT INTO organization (id, name, slug, createdAt) VALUES (?1, 'Inbox', 'inbox', 1)",
    ).bind(workspaceId),
    env.DB.prepare(
      `INSERT INTO member (id, organizationId, userId, role, createdAt)
       VALUES ('inbox-member-1', ?1, ?2, 'owner', 1),
              ('inbox-member-2', ?1, ?3, 'member', 1)`,
    ).bind(workspaceId, actor, recipient),
    env.DB.prepare(
      `INSERT INTO projects (id, owner_user_id, workspace_id, name, created_at, updated_at)
       VALUES (?1, ?3, NULL, 'Own', ?5, ?5), (?2, ?4, ?6, 'Shared', ?5, ?5)`,
    ).bind(ownProject, sharedProject, recipient, actor, timestamp, workspaceId),
    env.DB.prepare(
      `INSERT INTO threads (id, project_id, owner_user_id, title, created_at, updated_at)
       WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?3)
       SELECT printf('thr_00000000-0000-4000-8000-%012d', i), ?1, ?2,
              'Own ' || i, ?4, ?4 FROM n`,
    ).bind(ownProject, recipient, OWN_THREADS, timestamp),
    env.DB.prepare(
      `INSERT INTO threads (id, project_id, owner_user_id, title, created_at, updated_at,
                            workspace_access, shared_workspace_id)
       WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?3)
       SELECT printf('thr_00000000-0000-4000-8000-%012d', 1000 + i), ?1, ?2,
              'Shared ' || i, ?4, ?4, 'view', ?5 FROM n`,
    ).bind(sharedProject, actor, SHARED_THREADS, timestamp, workspaceId),
    // Row i is a mention when i is a multiple of `every`, else an agent
    // update; created_at grows with i.
    env.DB.prepare(
      `INSERT INTO notification
         (id, recipient_user_id, topic, source_key, thread_id, actor_user_id,
          excerpt, created_at, read_at)
       WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?3)
       SELECT printf('ntf_%032d', i), ?1,
              CASE WHEN i % ?4 = 0 AND i / ?4 <= ?5 THEN 'mention' ELSE 'turn_completed' END,
              'source-' || i,
              CASE WHEN i % ?4 = 0 AND i / ?4 <= ?5
                   THEN printf('thr_00000000-0000-4000-8000-%012d', 1000 + 1 + (i / ?4) % ?6)
                   ELSE printf('thr_00000000-0000-4000-8000-%012d', 1 + i % ?7) END,
              CASE WHEN i % ?4 = 0 AND i / ?4 <= ?5 THEN ?2 END,
              'Excerpt ' || i,
              strftime('%Y-%m-%dT%H:%M:%fZ', '2026-11-01', '+' || i || ' minutes'),
              CASE WHEN i % ?4 = 0 AND i / ?4 <= ?5 AND (i / ?4) % 3 = 0 THEN NULL
                   ELSE '2026-12-01T00:00:00.000Z' END
         FROM n`,
    ).bind(
      recipient,
      actor,
      total,
      every,
      MENTIONS,
      SHARED_THREADS,
      OWN_THREADS,
    ),
  ]);
};

/** EXPLAIN QUERY PLAN details for a statement bound to the recipient. */
const planOf = async (sql: string) =>
  (
    await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .bind(recipient)
      .all<{ detail: string }>()
  ).results.map(({ detail }) => detail);

describe("Mentions inbox in workerd with real D1", () => {
  it("reads only the newest mentions, not the recipient's agent updates", async () => {
    await seed();
    const counts = await env.DB.prepare(
      "SELECT topic, count(*) AS n FROM notification WHERE recipient_user_id = ? GROUP BY topic ORDER BY topic",
    )
      .bind(recipient)
      .all<{ topic: string; n: number }>();
    expect(counts.results).toEqual([
      { topic: "mention", n: MENTIONS },
      { topic: "turn_completed", n: AGENT_UPDATES },
    ]);

    const counter = countD1Calls(env.DB);
    const list = await listNotifications(counter.db, recipient);
    const unreadCount = await unreadNotificationCount(counter.db, recipient);
    const [listCall, countCall] = counter.calls;
    if (listCall === undefined || countCall === undefined)
      throw new Error("Expected the list's and the count's reads");
    const [listSql] = listCall.source;
    const [countSql] = countCall.source;
    if (listSql === undefined || countSql === undefined)
      throw new Error("Expected one statement each");
    // `first` carries no meta, so run the count's own statement once more.
    const countRowsRead = (await env.DB.prepare(countSql).bind(recipient).all())
      .meta.rows_read;

    const measured = {
      table: {
        recipientNotifications: AGENT_UPDATES + MENTIONS,
        mentions: MENTIONS,
      },
      list: { rowsRead: listCall.rowsRead, plan: await planOf(listSql) },
      count: { rowsRead: countRowsRead, plan: await planOf(countSql) },
    };
    if (__DX_RECORD_D1_CALLS__ !== "")
      await expect(
        `${JSON.stringify(measured, null, 2)}\n`,
      ).toMatchFileSnapshot(
        `../../../../artifacts/notification-inbox/${__DX_RECORD_D1_CALLS__}.json`,
      );

    // The newest 50 mentions, newest first, and the unread ones among them.
    const newest = Array.from(
      { length: INBOX_LIMIT },
      (_, index) => MENTIONS - index,
    );
    expect(list.map(({ topic }) => topic)).toEqual(newest.map(() => "mention"));
    expect(list.map(({ excerpt }) => excerpt)).toEqual(
      newest.map(
        (mention) =>
          `Excerpt ${mention * Math.floor((AGENT_UPDATES + MENTIONS) / MENTIONS)}`,
      ),
    );
    expect(unreadCount).toBe(newest.filter(unread).length);

    // Condition 3: one topic, read in order from the index. When a second
    // inbox topic joins INBOX_TOPICS_SQL this fails, because no index can
    // then serve `topic IN (a, b) ORDER BY created_at DESC LIMIT 50` in
    // order. Before adding one, change the statements so each topic reads
    // its own newest 50 (a UNION ALL of one SELECT per topic, each ordered
    // and limited, then ordered and limited again) and keep this check
    // passing for each branch.
    for (const plan of [measured.list.plan, measured.count.plan]) {
      expect(
        plan,
        `The inbox must read notification_recipient_topic_idx by one topic in order. Inbox topics: ${INBOX_TOPICS_SQL}`,
      ).toEqual(
        expect.arrayContaining([
          expect.stringMatching(
            /^SEARCH notification USING INDEX notification_recipient_topic_idx \(recipient_user_id=\? AND topic=\?\)$/,
          ),
        ]),
      );
      expect(
        // Sorting only rows that share a created_at, by rowid, still stops
        // after 50; a sort of the whole ORDER BY reads every listed row.
        plan.filter((detail) => detail === "USE TEMP B-TREE FOR ORDER BY"),
        `The inbox must not sort the recipient's notifications. Inbox topics: ${INBOX_TOPICS_SQL}`,
      ).toEqual([]);
    }

    // 51 notifications and their joins, not the 5,000 agent updates.
    expect(listCall.rowsRead).toBeLessThanOrEqual(LIST_ROWS_READ_AT_MOST);
    expect(countRowsRead).toBeLessThanOrEqual(COUNT_ROWS_READ_AT_MOST);
    expect(await growingTableScans(env.DB, [listSql, countSql])).toEqual([]);
  });
});
