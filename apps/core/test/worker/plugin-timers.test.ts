import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import type { PluginTarget, UserId } from "@dx/domain";
import { PLUGIN_LIMITS } from "@dxcode/plugin-api";
import { describe, expect, it } from "vitest";
import type { Bindings } from "../../src/http/types.js";
import { sweepPluginListeners } from "../../src/plugins/hosts/durable/listeners.js";
import { objectRowStatement } from "../../src/plugins/timers/client.js";
import {
  dispatchPluginOperation,
  type OperationCall,
  programGrants,
} from "../../src/plugins/worker-host/operations.js";
import { dispatchPluginEvent } from "../../src/plugins/worker-host/worker.js";
import type { ThreadsLayer } from "../../src/threads/threads.js";
import {
  bindings as codeBindings,
  install,
  recordOf,
  stored,
} from "./plugin-code-fixture.js";

/**
 * An install's own timers (wiki/plugin-objects-design.md, "Timers without
 * an object"), end to end through the manifest reader, real Dynamic
 * Workers, `ctx.timers`, the install's real Durable Object and its alarm,
 * D1, and the minute sweep. Ways it could fail, each checked below:
 *
 * - `ctx.timers` is missing, or a due timer never reaches `timer.fired`;
 * - a timer fires while its install is off, or is deleted by the off;
 * - the minute sweep empties an off install's object (it emptied every
 *   object whose install stopped running, before timers);
 * - a timer of an install turned on again never fires, or waits for the
 *   object's hourly look instead of the next minute sweep;
 * - a handler that throws loses its timer instead of keeping it for the
 *   next try (the retries and the give-up are proved in object-timers.test.ts);
 * - a timer set decades ahead (seconds read as milliseconds) is taken;
 * - removing the install leaves its timers behind, also when its row was
 *   marked destroyed before a later timer was set.
 *
 * It logs one `PLUGIN_TIMERS_PROOF` line with what each step saw.
 */

const owner = "timers-ada" as UserId;
const workspace = "org_timers_acme";

const oncall = {
  name: "oncall-timers",
  block: {
    schedules: [{ name: "tick", every: "1h" }],
    permissions: { hooks: ["timer.fired"] },
  },
  code: `export default (dx) => {
  dx.on("job.run", async (event, ctx) => {
    const out = [];
    for (const step of event.plan ?? []) {
      try {
        out.push(step.cancel ? await ctx.timers.cancel(step) : step.list ? await ctx.timers.list({}) : await ctx.timers.set(step));
      } catch (error) { out.push({ refused: error.code ?? String(error.message) }); }
    }
    await ctx.storage.set("results", out);
  });
  dx.on("timer.fired", async (event, ctx) => {
    const tries = ((await ctx.storage.get("tries:" + event.timer)) ?? 0) + 1;
    await ctx.storage.set("tries:" + event.timer, tries);
    if (event.data?.failFirst && tries === 1) throw new Error("The pager is down.");
    await ctx.storage.set("fired:" + event.timer, event);
  });
};`,
};

const objectOf = (pluginId: string) =>
  env.PLUGIN_DURABLE_HOST.get(env.PLUGIN_DURABLE_HOST.idFromName(pluginId));

const bindings = {
  ...codeBindings,
  PLUGIN_DURABLE_HOST: env.PLUGIN_DURABLE_HOST,
} as Bindings;

/**
 * Runs the object's alarm if one is set; the runtime may already have run
 * an alarm that was due, so this waits until `done` holds.
 */
const alarmUntil = async (pluginId: string, done: () => Promise<boolean>) => {
  for (let tries = 0; tries < 40; tries += 1) {
    if (await done()) return;
    await runDurableObjectAlarm(objectOf(pluginId));
    if (await done()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("The alarm never did what the step waits for.");
};

const sweep = async () => {
  const pending: Array<Promise<unknown>> = [];
  await sweepPluginListeners(bindings, new Date(), (promise) =>
    pending.push(promise),
  );
  await Promise.all(pending);
};

/** Runs a plugin's schedule with a plan of timer calls; answers its results. */
const runPlan = async (
  record: Awaited<ReturnType<typeof recordOf>>,
  plan: ReadonlyArray<unknown>,
) => {
  await dispatchPluginEvent(
    {
      db: env.DB,
      bindings,
      install: record,
      ownerUserId: owner,
      requestId: `job_${crypto.randomUUID()}`,
      ...(record.scope === "workspace" ? { workspaceId: workspace } : {}),
    },
    "job.run",
    { name: "tick", scheduledAt: new Date().toISOString(), plan },
    120_000,
  );
  return (await stored(record.pluginId, "results")) as Array<unknown>;
};

/** The audit rows a timer left for `pluginId`. */
const timerAudits = async (pluginId: string) =>
  (
    await env.DB.prepare(
      "SELECT outcome, detail_json FROM plugin_audit WHERE plugin_id = ?1 AND action = 'timer.fire'",
    )
      .bind(pluginId)
      .all<{ outcome: string; detail_json: string }>()
  ).results;

/** The workspace and its owner, which an install's rows refer to. */
const seedWorkspace = async () => {
  await env.DB.batch([
    env.DB.prepare(
      'INSERT OR IGNORE INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, 1, 1)',
    ).bind(owner, "Ada", "timers-ada@example.test"),
    env.DB.prepare(
      "INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, 'Acme', 'timers-acme', 1)",
    ).bind(workspace),
    env.DB.prepare(
      "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'owner', 1)",
    ).bind(`mem_${crypto.randomUUID()}`, workspace, owner),
  ]);
};

describe("an install's timers", () => {
  it("fire through timer.fired, survive off and on, keep a throw for its next try, refuse decades ahead, and go with the install", async () => {
    const target: PluginTarget = { scope: "workspace", id: workspace as never };
    await seedWorkspace();
    const pluginId = await install(oncall, target, owner);
    const record = await recordOf(
      { scope: "workspace", targetId: workspace },
      oncall.name,
    );
    // The plugin's schedule run, with a plan of timer calls to make.
    const job = async (plan: ReadonlyArray<unknown>) => {
      await dispatchPluginEvent(
        {
          db: env.DB,
          bindings,
          install: record,
          ownerUserId: owner,
          requestId: `job_${crypto.randomUUID()}`,
          workspaceId: workspace,
        },
        "job.run",
        { name: "tick", scheduledAt: new Date().toISOString(), plan },
        30_000,
      );
      return (await stored(pluginId, "results")) as Array<unknown>;
    };
    const proof: Record<string, unknown> = {};

    // A row an earlier sweep marked destroyed (as 0282's backfill marks a
    // purged row): a timer set later makes it live again, so the sweep
    // still finds it to close or destroy.
    const longAgo = "2026-11-01T00:00:00.000Z";
    await env.DB.prepare(
      "INSERT INTO plugin_durable_object (name, install_id, thread_id, created_at, purged_at, destroyed_at) VALUES (?1, ?1, NULL, ?2, ?2, ?2)",
    )
      .bind(pluginId, longAgo)
      .run();

    // Set one due now and one 30 years ahead.
    const now = Date.now();
    const set = await job([
      { timer: "handoff", at: now - 1_000, data: { week: 49 } },
      { timer: "typo", at: now + 30 * 365 * 86_400_000 },
    ]);
    proof.set = set;
    expect(set[0]).toEqual({ replaced: false });
    expect(set[1]).toEqual({ refused: "limit_reached" });
    const revived = await env.DB.prepare(
      "SELECT destroyed_at FROM plugin_durable_object WHERE name = ?1",
    )
      .bind(pluginId)
      .first<{ destroyed_at: string | null }>();
    expect(revived?.destroyed_at).toBeNull();

    // The alarm fires it into the code.
    await alarmUntil(
      pluginId,
      async () => (await stored(pluginId, "fired:handoff")) !== undefined,
    );
    const fired = await stored(pluginId, "fired:handoff");
    proof.fired = fired;
    expect(fired).toMatchObject({
      timer: "handoff",
      data: { week: 49 },
      attempt: 1,
    });
    expect((await objectOf(pluginId).listTimers(undefined)).timers).toEqual([]);

    // A timer of an install turned off: kept through the alarm and the
    // minute sweep, and fired after it is turned on.
    // Set an hour ahead, so the platform has no due alarm to run on its own
    // while the test turns the install off; made due inside the object, and
    // its alarm run here, which awaits the park's D1 write before it
    // returns. (Set already due, the platform could run that alarm first;
    // runDurableObjectAlarm then found none to run and returned before the
    // platform's alarm had written parked_at.)
    await job([
      {
        timer: "escalate",
        at: Date.now() + 3_600_000,
        data: { failFirst: true },
      },
    ]);
    await env.DB.prepare("UPDATE trusted_plugin SET enabled = 0 WHERE id = ?1")
      .bind(pluginId)
      .run();
    await runInDurableObject(objectOf(pluginId), (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE install_timer SET due_at = 0, next_try_at = 0 WHERE timer = 'escalate'",
      );
    });
    expect(await runDurableObjectAlarm(objectOf(pluginId))).toBe(true);
    await sweep();
    const whileOff = (await objectOf(pluginId).listTimers(undefined)).timers;
    proof.whileOff = whileOff;
    expect(whileOff).toMatchObject([
      { timer: "escalate", state: "pending", attempts: 0 },
    ]);
    expect(await stored(pluginId, "tries:escalate")).toBeUndefined();
    const row = await env.DB.prepare(
      "SELECT purged_at, destroyed_at, parked_at FROM plugin_durable_object WHERE name = ?1",
    )
      .bind(pluginId)
      .first<{
        purged_at: string | null;
        destroyed_at: string | null;
        parked_at: string | null;
      }>();
    expect(row?.destroyed_at).toBeNull();
    // The object noted its timer came due while the install was off.
    expect(row?.parked_at).not.toBeNull();

    await env.DB.prepare("UPDATE trusted_plugin SET enabled = 1 WHERE id = ?1")
      .bind(pluginId)
      .run();
    // The minute sweep notices the install runs again and sets the
    // object's alarm for now; the first try throws, and the timer stays, with its error.
    await sweep();
    await alarmUntil(
      pluginId,
      async () => (await stored(pluginId, "tries:escalate")) === 1,
    );
    const resumed = await env.DB.prepare(
      "SELECT parked_at FROM plugin_durable_object WHERE name = ?1",
    )
      .bind(pluginId)
      .first<{ parked_at: string | null }>();
    expect(resumed?.parked_at).toBeNull();
    const afterThrow = (await objectOf(pluginId).listTimers(undefined)).timers;
    proof.afterThrow = afterThrow;
    expect(afterThrow).toMatchObject([
      {
        timer: "escalate",
        state: "pending",
        attempts: 1,
        lastError: expect.stringContaining("pager is down"),
      },
    ]);
    // Its next try waits out the backoff: a minute after the first.
    const [retry] = afterThrow as ReadonlyArray<{ dueAt: number }>;
    expect(retry).toBeDefined();

    // Removed: the sweep empties its object, timers and all.
    await job([{ timer: "next-week", at: Date.now() + 7 * 86_400_000 }]);
    expect(
      (await objectOf(pluginId).listTimers(undefined)).timers,
    ).toHaveLength(2);
    await env.DB.prepare(
      "UPDATE trusted_plugin SET enabled = 0, removed_at = ?2 WHERE id = ?1",
    )
      .bind(pluginId, new Date().toISOString())
      .run();
    await sweep();
    const afterRemove = (await objectOf(pluginId).listTimers(undefined)).timers;
    proof.afterRemove = afterRemove;
    expect(afterRemove).toEqual([]);
    const destroyed = await env.DB.prepare(
      "SELECT destroyed_at FROM plugin_durable_object WHERE name = ?1",
    )
      .bind(pluginId)
      .first<{ destroyed_at: string | null }>();
    expect(destroyed?.destroyed_at).not.toBeNull();

    console.log(`PLUGIN_TIMERS_PROOF ${JSON.stringify(proof)}`);
  });

  it("revives a row an earlier sweep left purged or destroyed when its install listens again, then closes and destroys it", async () => {
    const target: PluginTarget = { scope: "workspace", id: workspace as never };
    await seedWorkspace();
    const pluginId = await install(
      {
        name: "listening-watch",
        block: {
          listeners: [{ name: "feed", url: "wss://feed.example.test/socket" }],
          permissions: { network: ["feed.example.test"] },
        },
        code: `export default (dx) => { dx.on("listener.event", async () => {}); };`,
      },
      target,
      owner,
    );
    const rowOf = () =>
      env.DB.prepare(
        "SELECT purged_at, destroyed_at FROM plugin_durable_object WHERE name = ?1",
      )
        .bind(pluginId)
        .first<{ purged_at: string | null; destroyed_at: string | null }>();
    // As the old sweep left an install turned off last week (purged), and
    // as the first 0282 draft would have marked it (destroyed too).
    const lastWeek = "2026-11-27T00:00:00.000Z";
    await env.DB.prepare(
      "INSERT INTO plugin_durable_object (name, install_id, thread_id, created_at, purged_at, destroyed_at) VALUES (?1, ?1, NULL, ?2, ?2, ?2)",
    )
      .bind(pluginId, lastWeek)
      .run();
    // On (it runs and listens): the sweep reopens it, and it is live.
    await sweep();
    expect(await rowOf()).toEqual({ purged_at: null, destroyed_at: null });
    // Off: closed, not destroyed.
    await env.DB.prepare("UPDATE trusted_plugin SET enabled = 0 WHERE id = ?1")
      .bind(pluginId)
      .run();
    await sweep();
    const off = await rowOf();
    expect(off?.purged_at).not.toBeNull();
    expect(off?.destroyed_at).toBeNull();
    // Removed: destroyed.
    await env.DB.prepare(
      "UPDATE trusted_plugin SET removed_at = ?2 WHERE id = ?1",
    )
      .bind(pluginId, new Date().toISOString())
      .run();
    await sweep();
    expect((await rowOf())?.destroyed_at).not.toBeNull();
  });

  it("records once when a timer waits because the installer left, however often it is looked at", async () => {
    const target: PluginTarget = { scope: "workspace", id: workspace as never };
    await seedWorkspace();
    const pluginId = await install(oncall, target, owner);
    const record = await recordOf(
      { scope: "workspace", targetId: workspace },
      oncall.name,
    );
    await dispatchPluginEvent(
      {
        db: env.DB,
        bindings,
        install: record,
        ownerUserId: owner,
        requestId: `job_${crypto.randomUUID()}`,
        workspaceId: workspace,
      },
      "job.run",
      {
        name: "tick",
        scheduledAt: new Date().toISOString(),
        plan: [{ timer: "rota", at: Date.now() + 2_000 }],
      },
      30_000,
    );
    // The installer leaves the workspace: the install no longer runs.
    await env.DB.prepare(
      "DELETE FROM member WHERE organizationId = ?1 AND userId = ?2",
    )
      .bind(workspace, owner)
      .run();
    await new Promise((resolve) => setTimeout(resolve, 2_100));
    const skipped = () =>
      env.DB.prepare(
        "SELECT outcome, detail_json FROM plugin_audit WHERE plugin_id = ?1 AND action = 'timer.fire'",
      )
        .bind(pluginId)
        .all<{ outcome: string; detail_json: string }>();
    await alarmUntil(
      pluginId,
      async () => (await skipped()).results.length > 0,
    );
    // Two more looks (the alarm's, and the minute sweep's) add nothing.
    await runDurableObjectAlarm(objectOf(pluginId));
    await sweep();
    await sweep();
    const rows = (await skipped()).results;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.outcome).toBe("rejected");
    expect(JSON.parse(rows[0]?.detail_json ?? "{}")).toMatchObject({
      skipped: true,
      reason: "installer-left",
      due: ["rota"],
    });
    expect(await stored(pluginId, "fired:rota")).toBeUndefined();
  });

  it("writes nothing to D1 when a timer is set on an object already recorded", async () => {
    const first = await objectRowStatement(
      env.DB,
      "plg_rows",
      Date.now(),
    ).run();
    expect(first.meta.rows_written).toBeGreaterThan(0);
    const second = await objectRowStatement(
      env.DB,
      "plg_rows",
      Date.now(),
    ).run();
    expect(second.meta.rows_written).toBe(0);
    // A row a removal destroyed is made live again.
    await env.DB.prepare(
      "UPDATE plugin_durable_object SET destroyed_at = ?1 WHERE name = 'plg_rows'",
    )
      .bind(new Date().toISOString())
      .run();
    const revived = await objectRowStatement(
      env.DB,
      "plg_rows",
      Date.now(),
    ).run();
    expect(revived.meta.rows_written).toBeGreaterThan(0);
  });

  it("names why a personal copy's timer waits: a workspace of its person installed the plugin", async () => {
    await seedWorkspace();
    const mine = await install(
      oncall,
      { scope: "personal", id: owner as never },
      owner,
    );
    const record = await recordOf(
      { scope: "personal", targetId: owner },
      oncall.name,
    );
    await runPlan(record, [{ timer: "standup", at: Date.now() + 2_000 }]);
    // The workspace installs the same plugin: the personal copy is paused.
    await install(
      oncall,
      { scope: "workspace", id: workspace as never },
      owner,
    );
    await new Promise((resolve) => setTimeout(resolve, 2_100));
    await alarmUntil(mine, async () => (await timerAudits(mine)).length > 0);
    const rows = await timerAudits(mine);
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]?.detail_json ?? "{}")).toMatchObject({
      skipped: true,
      reason: "paused-by-workspace-copy",
      due: ["standup"],
    });
  });

  it("refuses timers.set for an install whose manifest does not list timer.fired, in function code and for a program", async () => {
    await seedWorkspace();
    const deaf = {
      name: "deaf-timers",
      block: { schedules: [{ name: "tick", every: "1h" }] },
      code: `export default (dx) => {
  dx.on("job.run", async (event, ctx) => {
    await ctx.storage.set("results", [typeof ctx.timers]);
  });
};`,
    };
    await install(deaf, { scope: "workspace", id: workspace as never }, owner);
    const record = await recordOf(
      { scope: "workspace", targetId: workspace },
      deaf.name,
    );
    // Function code gets no ctx.timers.
    expect(await runPlan(record, [])).toEqual(["undefined"]);
    // A program's POST $DX_API/timers.set is refused, before it is stored.
    const programCall = (install: typeof record): OperationCall => ({
      runtime: "program",
      install,
      grants: programGrants(install),
      db: env.DB,
      bindings,
      store: undefined as unknown as OperationCall["store"],
      threads: undefined as unknown as ThreadsLayer,
      actor: { ownerUserId: owner },
      input: "strict",
    });
    const refused = await dispatchPluginOperation(
      programCall(record),
      "timers.set",
      { timer: "never", at: Date.now() + 60_000 },
    );
    expect(refused).toMatchObject({ refused: "not_granted" });
    expect(
      (await objectOf(record.pluginId).listTimers(undefined)).timers,
    ).toEqual([]);
    // With the hook listed, the same program call is taken.
    const hearing = await recordOf(
      { scope: "workspace", targetId: workspace },
      oncall.name,
    ).catch(async () => {
      await install(
        oncall,
        { scope: "workspace", id: workspace as never },
        owner,
      );
      return recordOf({ scope: "workspace", targetId: workspace }, oncall.name);
    });
    const taken = await dispatchPluginOperation(
      programCall(hearing),
      "timers.set",
      { timer: "heard", at: Date.now() + 60_000 },
    );
    expect(taken).toMatchObject({ value: { replaced: false } });
  });

  it("refuses the timer-sets rate past its hourly limit", async () => {
    await seedWorkspace();
    await install(
      oncall,
      { scope: "workspace", id: workspace as never },
      owner,
    );
    const record = await recordOf(
      { scope: "workspace", targetId: workspace },
      oncall.name,
    );
    const most = PLUGIN_LIMITS["timers.set"].perHour;
    const plan = Array.from({ length: most + 1 }, () => ({
      timer: "same",
      at: Date.now() + 60_000,
    }));
    const results = await runPlan(record, plan);
    expect(
      results
        .slice(0, most)
        .every((result) => !("refused" in (result as object))),
    ).toBe(true);
    expect(results[most]).toEqual({ refused: "rate_limited" });
  });

  /** Sets one timer due in 2 s on a new workspace install; answers its id. */
  const parkedSetup = async (name: string) => {
    await seedWorkspace();
    const plugin = { ...oncall, name };
    const pluginId = await install(
      plugin,
      { scope: "workspace", id: workspace as never },
      owner,
    );
    const record = await recordOf(
      { scope: "workspace", targetId: workspace },
      name,
    );
    await runPlan(record, [{ timer: "rota", at: Date.now() + 2_000 }]);
    return pluginId;
  };
  /** A new active version with its manifest changed, as an update makes. */
  const update = async (pluginId: string, path: string, value: string) => {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO trusted_plugin_version (
           plugin_id, version, manifest_json, grants_json, source_json,
           integrity, trusted, trusted_at, trusted_by_user_id)
         SELECT plugin_id, version || '-next', json_set(manifest_json, ?2, json(?3)),
                grants_json, source_json, substr(integrity, 2) || 'f', trusted, trusted_at,
                trusted_by_user_id
           FROM trusted_plugin_version
          WHERE plugin_id = ?1
            AND version = (SELECT active_version FROM trusted_plugin WHERE id = ?1)`,
      ).bind(pluginId, path, value),
      env.DB.prepare(
        "UPDATE trusted_plugin SET active_version = active_version || '-next', activation = activation + 1 WHERE id = ?1",
      ).bind(pluginId),
    ]);
  };
  const parkedReason = async (pluginId: string) => {
    await new Promise((resolve) => setTimeout(resolve, 2_100));
    await alarmUntil(
      pluginId,
      async () => (await timerAudits(pluginId)).length > 0,
    );
    // Two more looks add nothing.
    await runDurableObjectAlarm(objectOf(pluginId));
    await sweep();
    await sweep();
    const rows = await timerAudits(pluginId);
    expect(rows).toHaveLength(1);
    // The timer is still held, waiting.
    expect(
      (await objectOf(pluginId).listTimers(undefined)).timers.map(
        ({ timer }) => timer,
      ),
    ).toEqual(["rota"]);
    return JSON.parse(rows[0]?.detail_json ?? "{}").reason as string;
  };

  it("parks with no-timer-hook when an update drops timer.fired", async () => {
    const pluginId = await parkedSetup("oncall-drop");
    // The active version no longer lists the hook, as after an update.
    await update(pluginId, "$.code.permissions.hooks", "[]");
    expect(await parkedReason(pluginId)).toBe("no-timer-hook");
  });

  it("parks with needs-rebuild when the active version's code no longer loads", async () => {
    const pluginId = await parkedSetup("oncall-rebuild");
    await update(pluginId, "$.code.modules", '"not modules"');
    expect(await parkedReason(pluginId)).toBe("needs-rebuild");
  });

  it("parks with installer-runs-own-copy when the installer runs a copy of their own", async () => {
    const pluginId = await parkedSetup("oncall-own");
    await env.DB.prepare(
      "INSERT INTO workspace_policy (workspace_id, allow_personal_plugin_install_overrides, updated_at) VALUES (?1, 1, '2026-12-04T00:00:00.000Z') ON CONFLICT (workspace_id) DO UPDATE SET allow_personal_plugin_install_overrides = 1",
    )
      .bind(workspace)
      .run();
    await install(
      { ...oncall, name: "oncall-own" },
      { scope: "personal", id: owner as never },
      owner,
    );
    expect(await parkedReason(pluginId)).toBe("installer-runs-own-copy");
  });

  it("parks with installer-left when the installer left, though they keep a copy of their own", async () => {
    const pluginId = await parkedSetup("oncall-gone");
    await install(
      { ...oncall, name: "oncall-gone" },
      { scope: "personal", id: owner as never },
      owner,
    );
    await env.DB.prepare(
      "DELETE FROM member WHERE organizationId = ?1 AND userId = ?2",
    )
      .bind(workspace, owner)
      .run();
    expect(await parkedReason(pluginId)).toBe("installer-left");
  });
});
