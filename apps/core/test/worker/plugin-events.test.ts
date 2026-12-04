import { env } from "cloudflare:test";
import {
  type PluginTarget,
  type ProjectId,
  ProjectRepository,
  ThreadRepository,
  type UserId,
} from "@dx/domain";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
  type PluginEventSweep,
  runPluginEvent,
  sweepPluginEvents,
} from "../../src/plugins/events/outbox.js";
import { notifyPluginsOfArchive } from "../../src/plugins/thread-ui/archive.js";
import { dispatchPluginEvent } from "../../src/plugins/worker-host/worker.js";
import { project, thread } from "./fixtures.js";
import {
  bindings,
  install,
  recordOf,
  runJob,
  stored,
} from "./plugin-code-fixture.js";
import { runRepositories } from "./runtime.js";

/**
 * Events between plugins (wiki/plugin-events-design.md), end to end through
 * the manifest reader, real Dynamic Workers, `ctx.events.emit`, D1's outbox,
 * and the cron's sweep. Ways it could fail, each checked below:
 *
 * - an event reaches an install of another principal: a member's personal
 *   plugin hears the workspace's, or the workspace's hears a person's;
 * - a handler reaches another principal's installs through plugins.call;
 * - an emit of an undeclared name, or of data outside its schema, is sent;
 * - the same key twice is sent twice;
 * - a subscriber that throws is never tried again, or blocks another;
 * - A emits, B reacts and emits, A reacts and emits: the loop goes on;
 * - a sweep with nothing due reads more than the one index probe D1
 *   counts for any statement that touches a table;
 * - a subscriber turned off still gets its waiting deliveries.
 *
 * It logs one `PLUGIN_EVENTS_PROOF` line with what each step measured.
 */

const ada = "events-ada";
const priya = "events-priya";
const workspace = "org_events_acme";

const ALERT_SCHEMA = {
  type: "object",
  required: ["alertId", "count"],
  properties: {
    alertId: { type: "string" },
    count: { type: "integer" },
  },
};

/** The emitter: emits what its `job.run` payload's plan lists. */
const logWatch = {
  name: "log-watch",
  block: {
    schedules: [{ name: "tick", every: "1h" }],
    events: [
      {
        name: "alert.raised",
        description: "An alert found a new serious issue.",
        schema: ALERT_SCHEMA,
      },
    ],
    subscribes: ["alert-notes:notes.taken"],
    exports: [{ name: "status", description: "Answers ok." }],
  },
  code: `export default (dx) => {
  dx.on("job.run", async (event, ctx) => {
    const out = [];
    for (const emit of event.plan ?? []) {
      try { out.push(await ctx.events.emit(emit)); }
      catch (error) { out.push({ refused: error.code ?? String(error.message) }); }
    }
    await ctx.storage.set("emitted", out);
  });
  dx.on("alert-notes:notes.taken", async (event, ctx) => {
    try {
      await ctx.events.emit({ name: "alert.raised", data: { alertId: "loop", count: 1 }, key: "loop." + event.id });
      await ctx.storage.set("loop", "emitted");
    } catch (error) { await ctx.storage.set("loop", String(error.code)); }
  });
  dx.expose({ status: async () => "ok" });
};`,
};

/** A listener that notes each alert, emits, and calls other plugins. */
const alertNotes = {
  name: "alert-notes",
  block: {
    events: [
      {
        name: "notes.taken",
        description: "A note was taken about an alert.",
        schema: { type: "object", properties: { alertId: { type: "string" } } },
      },
    ],
    subscribes: ["log-watch:alert.raised", "priya-oncall:oncall.paged"],
    permissions: { plugins: ["log-watch", "priya-pager"] },
  },
  code: `export default (dx) => {
  dx.on("log-watch:alert.raised", async (event, ctx) => {
    await ctx.storage.set("heard:" + event.key, { id: event.id, data: event.data, emitter: event.emitter });
    await ctx.events.emit({ name: "notes.taken", data: { alertId: event.data.alertId }, key: "noted." + event.id });
    const call = async (plugin, fn) => {
      try { return await ctx.plugins.call(plugin, fn, {}); }
      catch (error) { return "refused: " + String(error.code ?? error.message).slice(0, 60); }
    };
    await ctx.storage.set("calls", { logWatch: await call("log-watch", "status"), priyaPager: await call("priya-pager", "page") });
  });
  dx.on("priya-oncall:oncall.paged", async (event, ctx) => {
    await ctx.storage.set("heard-personal", event.id);
  });
};`,
};

/** A listener whose first try throws. */
const alertCount = {
  name: "alert-count",
  block: { subscribes: ["log-watch:alert.raised"] },
  code: `export default (dx) => {
  dx.on("log-watch:alert.raised", async (event, ctx) => {
    const tries = ((await ctx.storage.get("tries:" + event.id)) ?? 0) + 1;
    await ctx.storage.set("tries:" + event.id, tries);
    if (tries === 1) throw new Error("Slack is down.");
    await ctx.storage.set("counted:" + event.key, tries);
  });
};`,
};

/** Priya's own pager: subscribes to the workspace's Log Watch, hears nothing. */
const priyaPager = {
  name: "priya-pager",
  block: {
    subscribes: ["log-watch:alert.raised", "priya-oncall:oncall.paged"],
    exports: [{ name: "page", description: "Pages Priya." }],
  },
  code: `export default (dx) => {
  dx.on("log-watch:alert.raised", async (event, ctx) => ctx.storage.set("heard-workspace", event.id));
  dx.on("priya-oncall:oncall.paged", async (event, ctx) => ctx.storage.set("heard-own", event.id));
  dx.expose({ page: async () => "paged" });
};`,
};

/** Priya's own emitter. */
const priyaOncall = {
  name: "priya-oncall",
  block: {
    schedules: [{ name: "tick", every: "1h" }],
    events: [
      {
        name: "oncall.paged",
        description: "Priya was paged.",
        schema: { type: "object" },
      },
    ],
  },
  code: `export default (dx) => {
  dx.on("job.run", async (event, ctx) => {
    await ctx.storage.set("emitted", await ctx.events.emit({ name: "oncall.paged", data: {}, key: "paged.1" }));
  });
};`,
};

const run = runPluginEvent(env.DB, {
  dispatch: (dependencies, name, envelope, timeoutMs) =>
    dispatchPluginEvent(
      { db: env.DB, bindings, ...dependencies },
      name,
      envelope,
      timeoutMs,
    ),
  callProgram: async () => ({ ok: false, message: "No programs here." }),
});

const deliveries = async () =>
  (
    await env.DB.prepare(
      `SELECT d.plugin_id, d.state, d.attempts, e.emitter, e.name, e.key
         FROM plugin_event_delivery d JOIN plugin_event e ON e.id = d.event_id
        ORDER BY e.emitted_at, d.plugin_id`,
    ).all<{
      plugin_id: string;
      state: string;
      attempts: number;
      emitter: string;
      name: string;
      key: string;
    }>()
  ).results;

describe("events between plugins", () => {
  it("delivers to the emitter's principal only, retries, stops loops, and an idle sweep reads one index probe", async () => {
    const proof: Record<string, unknown> = {};
    await env.DB.batch([
      ...[ada, priya].map((id) =>
        env.DB.prepare(
          'INSERT OR IGNORE INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, 1, 1)',
        ).bind(id, id, `${id}@example.test`),
      ),
      env.DB.prepare(
        "INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, 'Acme', 'events-acme', 1)",
      ).bind(workspace),
      ...[
        [ada, "owner"],
        [priya, "member"],
      ].map(([userId, role]) =>
        env.DB.prepare(
          "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, 1)",
        ).bind(`mem_${crypto.randomUUID()}`, workspace, userId, role),
      ),
    ]);
    const acme = { scope: "workspace", id: workspace } as PluginTarget;
    const hers = { scope: "personal", id: priya } as PluginTarget;
    const ids = {
      logWatch: await install(logWatch, acme, ada),
      alertNotes: await install(alertNotes, acme, ada),
      alertCount: await install(alertCount, acme, ada),
      priyaPager: await install(priyaPager, hers, priya),
      priyaOncall: await install(priyaOncall, hers, priya),
    };
    const acmePrincipal = { scope: "workspace", targetId: workspace } as const;
    const priyaPrincipal = { scope: "personal", targetId: priya } as const;

    // An idle sweep is one statement on the partial index: D1 counts the
    // probe that finds nothing as one row read.
    const idle = await sweepPluginEvents(env.DB, run, Date.now());
    expect(idle.claimed).toBe(0);
    expect(idle.rowsRead).toBe(1);
    proof.idleSweepRowsRead = idle.rowsRead;

    // Log Watch emits: once, a repeat, an undeclared name, and bad data.
    const lw = await recordOf(acmePrincipal, "log-watch");
    expect(
      lw.code.events?.map(({ name }) => name),
      JSON.stringify(lw.code),
    ).toEqual(["alert.raised"]);
    const emittedAt = Date.now();
    await runJob(await recordOf(acmePrincipal, "log-watch"), ada, [
      {
        name: "alert.raised",
        data: { alertId: "a1", count: 3 },
        key: "raised.a1",
      },
      {
        name: "alert.raised",
        data: { alertId: "a1", count: 3 },
        key: "raised.a1",
      },
      { name: "alert.cleared", data: {}, key: "cleared.a1" },
      {
        name: "alert.raised",
        data: { alertId: "a2", count: "x" },
        key: "raised.a2",
      },
    ]);
    const emitted = (await stored(ids.logWatch, "emitted")) as ReadonlyArray<{
      readonly eventId?: string;
      readonly repeated?: boolean;
      readonly refused?: string;
    }>;
    expect(emitted[0]?.repeated, JSON.stringify(emitted)).toBe(false);
    expect(emitted[1]).toEqual({
      eventId: emitted[0]?.eventId,
      repeated: true,
      subscribers: 0,
    });
    // Queued for Acme's two listeners, not for Priya's own pager.
    expect((emitted[0] as { subscribers?: number }).subscribers).toBe(2);
    expect(emitted[2]).toEqual({ refused: "not_granted" });
    expect(emitted[3]).toEqual({ refused: "bad_input" });
    proof.emits = emitted;

    // Only Acme's two listeners wait; Priya's own pager does not.
    const waiting = await deliveries();
    expect(waiting.map(({ plugin_id }) => plugin_id).sort()).toEqual(
      [ids.alertNotes, ids.alertCount].sort(),
    );

    // The first sweep: alert-notes takes it, alert-count throws.
    const first = await sweepPluginEvents(env.DB, run, Date.now());
    expect(first.claimed).toBe(2);
    expect(first.delivered).toBe(1);
    expect(first.retried).toBe(1);
    proof.firstSweep = first;
    proof.emitToFirstTryMs = first.firstTryWaitsMs;
    expect(
      (await stored(ids.alertNotes, "heard:raised.a1")) as { emitter: string },
    ).toMatchObject({
      emitter: "log-watch",
      data: { alertId: "a1", count: 3 },
    });
    // Its handler reached Log Watch's export, never Priya's personal one.
    const calls = (await stored(ids.alertNotes, "calls")) as {
      logWatch: string;
      priyaPager: string;
    };
    expect(calls.logWatch).toBe("ok");
    expect(calls.priyaPager).toMatch(/^refused: not-installed/);
    proof.handlerCalls = calls;

    // A minute later: alert-count's retry, and Log Watch hears notes.taken,
    // whose handler's emit of alert.raised is the loop's second round.
    const later = Date.now() + 61_000;
    const second = await sweepPluginEvents(env.DB, run, later);
    expect(second.claimed).toBe(2);
    expect(second.delivered).toBe(2);
    proof.secondSweep = second;
    expect(await stored(ids.alertCount, "counted:raised.a1")).toBe(2);
    expect(await stored(ids.logWatch, "loop")).toBe("too_deep");

    // Nothing is due now: with finished rows in the table, the sweep still
    // reads only the probe.
    const idleAgain = await sweepPluginEvents(env.DB, run, later + 1);
    expect(idleAgain.claimed).toBe(0);
    expect(idleAgain.rowsRead).toBe(1);
    proof.idleSweepAfterRowsRead = idleAgain.rowsRead;

    // Priya's own event reaches her pager, and no workspace install.
    await runJob(await recordOf(priyaPrincipal, "priya-oncall"), priya, []);
    const personal = (await deliveries()).filter(
      ({ emitter }) => emitter === "priya-oncall",
    );
    expect(personal.map(({ plugin_id }) => plugin_id)).toEqual([
      ids.priyaPager,
    ]);
    // One due delivery: what the sweep reads for it.
    const one = await sweepPluginEvents(env.DB, run, later + 2);
    expect(one.claimed).toBe(1);
    expect(one.delivered).toBe(1);
    proof.oneDueSweepRowsRead = one.rowsRead;
    expect(await stored(ids.priyaPager, "heard-own")).toBeDefined();
    expect(await stored(ids.priyaPager, "heard-workspace")).toBeUndefined();
    expect(await stored(ids.alertNotes, "heard-personal")).toBeUndefined();

    // A subscriber turned off after the emit loses what waits for it.
    await runJob(await recordOf(acmePrincipal, "log-watch"), ada, [
      {
        name: "alert.raised",
        data: { alertId: "a3", count: 1 },
        key: "raised.a3",
      },
    ]);
    await env.DB.prepare("UPDATE trusted_plugin SET enabled = 0 WHERE id = ?1")
      .bind(ids.alertCount)
      .run();
    const offSweep: PluginEventSweep = await sweepPluginEvents(
      env.DB,
      run,
      later + 3,
    );
    expect(offSweep.claimed).toBe(2);
    expect(offSweep.delivered).toBe(1);
    expect(offSweep.dropped).toBe(1);
    expect(
      (await deliveries()).filter(({ key }) => key === "raised.a3"),
    ).toEqual([
      expect.objectContaining({
        plugin_id: ids.alertNotes,
        state: "delivered",
      }),
    ]);
    proof.waitedMsSinceFirstEmit = Date.now() - emittedAt;
    console.log(`PLUGIN_EVENTS_PROOF ${JSON.stringify(proof)}`);
  });

  it("one subscriber's backlog does not keep another's delivery waiting", async () => {
    // Only this test's rows wait.
    await env.DB.prepare("DELETE FROM plugin_event_delivery").run();
    const now = Date.now();
    const rows = [
      ...Array.from({ length: 10 }, (_, index) => [
        `evt_backlog_${index}`,
        "plg_backlogged",
      ]),
      ["evt_other", "plg_other"],
    ];
    await env.DB.batch(
      rows.map(([eventId, pluginId]) =>
        env.DB.prepare(
          `INSERT INTO plugin_event_delivery (event_id, plugin_id, state, attempts, next_attempt_at)
           VALUES (?1, ?2, 'pending', 0, ?3)`,
        ).bind(eventId, pluginId, now - 1_000),
      ),
    );
    const sweep = await sweepPluginEvents(env.DB, async () => undefined, now);
    // At most 4 of the backlogged subscriber's, and the other's one.
    expect(sweep.claimed).toBe(5);
    const claimed = await env.DB.prepare(
      "SELECT plugin_id, count(*) AS n FROM plugin_event_delivery WHERE attempts = 1 GROUP BY plugin_id ORDER BY plugin_id",
    ).all<{ plugin_id: string; n: number }>();
    // Their events are gone, so each claimed row was dropped; none ran twice.
    expect(claimed.results).toEqual([]);
    expect(sweep.dropped).toBe(5);
  });

  it("dx's thread.archived reaches a hook written before the move and a subscriber, in the Thread, and retries", async () => {
    const owner = "events-archiver" as UserId;
    await env.DB.prepare(
      'INSERT OR IGNORE INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, 1, 1)',
    )
      .bind(owner, owner, `${owner}@example.test`)
      .run();
    const ownProject = project(
      "prj_00000000-0000-4000-8000-000000000a01",
      owner,
      "Archive",
    );
    const ownThread = thread(
      "thr_00000000-0000-4000-9000-000000000a01",
      ownProject.id as ProjectId,
      owner,
    );
    await runRepositories(
      Effect.gen(function* () {
        yield* (yield* ProjectRepository).insert(ownProject);
        yield* (yield* ThreadRepository).insert(ownThread);
      }),
    );
    const mine = { scope: "personal", id: owner } as PluginTarget;
    // Written as before step 5's fourth pull request: a hook, event.threadId.
    const oldId = await install(
      {
        name: "archive-old",
        block: {
          permissions: { hooks: ["thread.archived", "thread.unarchived"] },
        },
        code: `export default (dx) => {
  dx.on("thread.archived", async (event, ctx) => ctx.storage.set("archived:" + event.threadId, { threadId: ctx.thread?.id ?? event.threadId, keys: Object.keys(event).sort() }));
  dx.on("thread.unarchived", async (event, ctx) => ctx.storage.set("unarchived:" + event.threadId, true));
};`,
      },
      mine,
      owner,
    );
    // Written as dx's event, whose first try throws.
    const newId = await install(
      {
        name: "archive-new",
        block: { subscribes: ["dx:thread.archived"] },
        code: `export default (dx) => {
  dx.on("dx:thread.archived", async (event, ctx) => {
    const tries = ((await ctx.storage.get("tries")) ?? 0) + 1;
    await ctx.storage.set("tries", tries);
    if (tries === 1) throw new Error("The device did not stop yet.");
    await ctx.storage.set("archived:" + event.data.threadId, { emitter: event.emitter, name: event.name, tries });
  });
};`,
      },
      mine,
      owner,
    );
    const principal = { scope: "personal", targetId: owner } as const;
    // The old manifest's hooks read as the subscription.
    expect((await recordOf(principal, "archive-old")).code.subscribes).toEqual([
      "dx:thread.archived",
      "dx:thread.unarchived",
    ]);
    await env.DB.prepare("DELETE FROM plugin_event_delivery").run();
    await notifyPluginsOfArchive(bindings, {
      threadId: ownThread.id,
      ownerUserId: owner,
      archived: true,
      requestId: "archive-request-1",
    });
    // The same request again sends nothing new.
    await notifyPluginsOfArchive(bindings, {
      threadId: ownThread.id,
      ownerUserId: owner,
      archived: true,
      requestId: "archive-request-1",
    });
    const first = await sweepPluginEvents(env.DB, run, Date.now());
    expect(first.claimed).toBe(2);
    expect(first.delivered).toBe(1);
    expect(first.retried).toBe(1);
    expect(await stored(oldId, `archived:${ownThread.id}`)).toMatchObject({
      threadId: ownThread.id,
    });
    const second = await sweepPluginEvents(env.DB, run, Date.now() + 61_000);
    expect(second.delivered).toBe(1);
    expect(await stored(newId, `archived:${ownThread.id}`)).toEqual({
      emitter: "dx",
      name: "thread.archived",
      tries: 2,
    });
    await notifyPluginsOfArchive(bindings, {
      threadId: ownThread.id,
      ownerUserId: owner,
      archived: false,
      requestId: "archive-request-2",
    });
    const restored = await sweepPluginEvents(env.DB, run, Date.now() + 62_000);
    expect(restored.delivered).toBe(1);
    expect(await stored(oldId, `unarchived:${ownThread.id}`)).toBe(true);
  });
});
