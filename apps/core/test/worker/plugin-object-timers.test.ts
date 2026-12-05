import { env, runDurableObjectAlarm } from "cloudflare:test";
import type { PluginTarget, UserId } from "@dx/domain";
import { describe, expect, it } from "vitest";
import type { Bindings } from "../../src/http/types.js";
import { hostName } from "../../src/plugins/objects/client.js";
import { sweepPluginObjects } from "../../src/plugins/objects/sweep.js";
import { dispatchPluginEvent } from "../../src/plugins/worker-host/worker.js";
import {
  bindings as codeBindings,
  install,
  recordOf,
  stored,
  updateTo,
} from "./plugin-code-fixture.js";

/**
 * An object instance's own timers (wiki/plugin-objects-design.md, "Timers",
 * build-order step 3), end to end through real Dynamic Workers, the plugin
 * object host's SQLite and alarm, the facet's `onTimer`, the `DX` loopback,
 * D1, and the minute sweep. Ways it could fail, each checked below:
 *
 * - `this.dx.timers` inside the class sets a timer of another instance, or
 *   of none, since the class does not know which instance it is;
 * - the host's alarm never fires `onTimer`, or fires it on a facet without
 *   the instance's data;
 * - function code cannot set a timer for an object, or it lands on the
 *   install's own timers instead;
 * - a throwing `onTimer` loses its timer instead of keeping it, with its
 *   error, for the next try;
 * - a timer fires while its install is off, or never fires after it is
 *   turned on again; or a wait leaves no audit row, or one an hour;
 * - an install that declares objects but lists no `timer.fired` gets
 *   install timers nothing would hear;
 * - removing the instance leaves its timers behind.
 */

const owner = "timers-ada" as UserId;
const workspace = "org_object_timers";

const rooms = {
  name: "rooms",
  block: {
    schedules: [{ name: "tick", every: "1h" }],
    objects: [
      {
        name: "Room",
        export: "Room",
        access: "server",
        methods: [
          { name: "schedule", writes: true },
          { name: "fired", writes: false },
          { name: "timers", writes: false },
          { name: "cancel", writes: true },
          { name: "fail", writes: true },
        ],
      },
    ],
  },
  code: `import { PluginObject } from "@dxcode/plugin";
export class Room extends PluginObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS fired (timer TEXT, data TEXT, attempt INTEGER)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS flag (name TEXT PRIMARY KEY)");
  }
  async schedule({ timer, inMs, data }) {
    return await this.dx.timers.set({ timer, at: Date.now() + inMs, data });
  }
  async cancel({ timer }) { return await this.dx.timers.cancel({ timer }); }
  async timers({ state }) { return await this.dx.timers.list({ state }); }
  async fail({ on }) {
    if (on) this.ctx.storage.sql.exec("INSERT OR IGNORE INTO flag VALUES ('fail')");
    else this.ctx.storage.sql.exec("DELETE FROM flag");
    return {};
  }
  async fired() {
    return this.ctx.storage.sql.exec("SELECT timer, data, attempt FROM fired ORDER BY rowid").toArray();
  }
  async onTimer({ timer, data, attempt }) {
    if (this.ctx.storage.sql.exec("SELECT count(*) AS n FROM flag").one().n > 0)
      throw new Error("The pager is down.");
    this.ctx.storage.sql.exec("INSERT INTO fired VALUES (?, ?, ?)", timer, JSON.stringify(data), attempt);
  }
}
export default (dx) => {
  dx.on("job.run", async (event, ctx) => {
    const out = [];
    for (const step of event.plan ?? []) {
      try {
        if (step.set) out.push(await ctx.timers.set(step.set));
        else if (step.list) out.push(await ctx.timers.list(step.list));
        else out.push(await ctx.objects.call(step));
      } catch (error) { out.push({ refused: error.code ?? "none", message: String(error.message) }); }
    }
    await ctx.storage.set("results", out);
  });
};`,
};

const bindings = {
  ...codeBindings,
  PLUGIN_OBJECT_HOST: env.PLUGIN_OBJECT_HOST,
  PLUGIN_DURABLE_HOST: env.PLUGIN_DURABLE_HOST,
  DX_PLUGIN_OBJECTS: "preview",
  DX_DEPLOYMENT_TARGET: "branch",
} as Bindings;

const seedWorkspace = async () => {
  await env.DB.batch([
    env.DB.prepare(
      'INSERT OR IGNORE INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, 1, 1)',
    ).bind(owner, "Ada", "timers-ada@example.test"),
    env.DB.prepare(
      "INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, 'Acme', 'object-timers', 1)",
    ).bind(workspace),
    env.DB.prepare(
      "INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'owner', 1)",
    ).bind("mem_object_timers", workspace, owner),
  ]);
};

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
      workspaceId: workspace,
    },
    "job.run",
    { name: "tick", scheduledAt: new Date().toISOString(), plan },
    60_000,
  );
  return (await stored(record.pluginId, "results")) as Array<unknown>;
};

const sweep = async () => {
  const pending: Array<Promise<unknown>> = [];
  await sweepPluginObjects(bindings, new Date(), (promise) =>
    pending.push(promise),
  );
  await Promise.all(pending);
};

const room = (name: string, method: string, args: unknown = {}) => ({
  object: "Room",
  name,
  method,
  args,
});

const hostOf = (pluginId: string, name: string) =>
  env.PLUGIN_OBJECT_HOST.get(
    env.PLUGIN_OBJECT_HOST.idFromName(hostName({ pluginId }, "Room", name)),
  );

/** Runs the instance's alarm until `done`, as the platform would. */
const alarmUntil = async (
  pluginId: string,
  name: string,
  done: () => Promise<boolean>,
) => {
  for (let tries = 0; tries < 60; tries += 1) {
    if (await done()) return;
    await runDurableObjectAlarm(hostOf(pluginId, name));
    if (await done()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("The alarm never did what the step waits for.");
};

describe("an object instance's own timers", () => {
  it("are set inside the class and from function code, fire onTimer with the instance's data, keep a failing one, and refuse install timers nobody hears", async () => {
    await seedWorkspace();
    const target: PluginTarget = { scope: "workspace", id: workspace as never };
    const pluginId = await install(rooms, target, owner);
    const record = await recordOf(
      { scope: "workspace", targetId: workspace },
      "rooms",
    );

    // Inside the class: this.dx.timers names this instance.
    const [set, pending] = await runPlan(record, [
      room("standup", "schedule", {
        timer: "close",
        inMs: 1_000,
        data: { why: "empty" },
      }),
      room("standup", "timers", {}),
    ]);
    expect(set).toEqual({ replaced: false });
    expect(pending).toMatchObject({
      total: 1,
      timers: [{ timer: "close", state: "pending", data: { why: "empty" } }],
    });
    const fired = async (name: string) =>
      ((await runPlan(record, [room(name, "fired")]))[0] ?? []) as Array<{
        timer: string;
      }>;
    await alarmUntil(
      pluginId,
      "standup",
      async () => (await fired("standup")).length > 0,
    );
    expect(await fired("standup")).toEqual([
      { timer: "close", data: '{"why":"empty"}', attempt: 1 },
    ]);
    // Delivered: gone from the instance's timers; another instance has none.
    expect(
      await runPlan(record, [
        room("standup", "timers", {}),
        room("retro", "timers", {}),
      ]),
    ).toEqual([
      { timers: [], total: 0 },
      { timers: [], total: 0 },
    ]);

    // From function code, for an instance its first timer creates.
    expect(
      await runPlan(record, [
        {
          set: {
            object: "Room",
            name: "retro",
            timer: "remind",
            at: Date.now(),
            data: 7,
          },
        },
        { list: { object: "Room", name: "retro" } },
        // Without object, an install timer: refused, since nothing hears it.
        { set: { timer: "orphan", at: Date.now() } },
        // A name without its object names nothing: refused, never taken
        // as the install's own timer.
        { set: { name: "retro", timer: "lost", at: Date.now() } },
      ]),
    ).toMatchObject([
      { replaced: false },
      { total: 1, timers: [{ timer: "remind", data: 7 }] },
      { refused: "not_granted" },
      { refused: "bad_input" },
    ]);
    expect(
      await env.DB.prepare(
        "SELECT name FROM plugin_object WHERE plugin_id = ?1 ORDER BY name",
      )
        .bind(pluginId)
        .all(),
    ).toMatchObject({ results: [{ name: "retro" }, { name: "standup" }] });
    await alarmUntil(
      pluginId,
      "retro",
      async () => (await fired("retro")).length > 0,
    );
    expect(await fired("retro")).toEqual([
      { timer: "remind", data: "7", attempt: 1 },
    ]);

    // A throwing onTimer keeps its timer, with its error, for the next try.
    await runPlan(record, [
      room("standup", "fail", { on: true }),
      room("standup", "schedule", { timer: "page", inMs: 0, data: null }),
    ]);
    await alarmUntil(pluginId, "standup", async () => {
      const [list] = await runPlan(record, [room("standup", "timers", {})]);
      return (
        (list as { timers: Array<{ attempts: number }> }).timers[0]
          ?.attempts === 1
      );
    });
    expect(
      (await runPlan(record, [room("standup", "timers", {})]))[0],
    ).toMatchObject({
      total: 1,
      timers: [
        {
          timer: "page",
          state: "pending",
          attempts: 1,
          lastError: expect.stringContaining("The pager is down."),
        },
      ],
    });
    expect((await fired("standup")).map(({ timer }) => timer)).toEqual([
      "close",
    ]);
    // Cancelled from inside the class: gone, never fired.
    expect(
      await runPlan(record, [
        room("standup", "cancel", { timer: "page" }),
        room("standup", "timers", {}),
      ]),
    ).toEqual([{ cancelled: true }, { timers: [], total: 0 }]);
  });

  it("wait while the install is off, with one audit row, fire after it is on again, and go with their instance", async () => {
    await seedWorkspace();
    const target: PluginTarget = { scope: "workspace", id: workspace as never };
    const pluginId = await install(
      { ...rooms, name: "rooms-off" },
      target,
      owner,
    );
    const record = await recordOf(
      { scope: "workspace", targetId: workspace },
      "rooms-off",
    );
    await runPlan(record, [
      room("standup", "schedule", { timer: "close", inMs: 0, data: 1 }),
    ]);

    // Off: the alarm runs nothing, keeps the timer, and notes the wait once.
    await env.DB.prepare("UPDATE trusted_plugin SET enabled = 0 WHERE id = ?1")
      .bind(pluginId)
      .run();
    await sweep();
    for (let tries = 0; tries < 3; tries += 1)
      await runDurableObjectAlarm(hostOf(pluginId, "standup"));
    const waits = await env.DB.prepare(
      "SELECT target, outcome, json_extract(detail_json, '$.reason') AS reason FROM plugin_audit WHERE plugin_id = ?1 AND action = 'timer.fire'",
    )
      .bind(pluginId)
      .all();
    expect(waits.results).toEqual([
      { target: "Room:standup:close", outcome: "rejected", reason: "off" },
    ]);
    expect(
      await hostOf(pluginId, "standup").listTimers(undefined),
    ).toMatchObject({
      total: 1,
      timers: [{ timer: "close", state: "pending", attempts: 0 }],
    });

    // On again: the sweep reopens the instance and wakes its timers.
    await env.DB.prepare("UPDATE trusted_plugin SET enabled = 1 WHERE id = ?1")
      .bind(pluginId)
      .run();
    await sweep();
    const fired = async () =>
      ((await runPlan(record, [room("standup", "fired")]))[0] ??
        []) as Array<unknown>;
    await alarmUntil(
      pluginId,
      "standup",
      async () => (await fired()).length > 0,
    );
    expect(await fired()).toEqual([{ timer: "close", data: "1", attempt: 1 }]);

    // Removed: the sweep destroys the instance, its timers with it.
    await runPlan(record, [
      room("standup", "schedule", {
        timer: "later",
        inMs: 3_600_000,
        data: null,
      }),
    ]);
    await env.DB.prepare(
      "UPDATE trusted_plugin SET enabled = 0, removed_at = ?2 WHERE id = ?1",
    )
      .bind(pluginId, new Date().toISOString())
      .run();
    await sweep();
    expect(await hostOf(pluginId, "standup").listTimers(undefined)).toEqual({
      timers: [],
      total: 0,
    });
  });

  it("wait with one audit row naming object-not-declared while an update drops the object, and fire at once when it comes back", async () => {
    // The architecture verdict on #3183: a timer parked because an update
    // dropped its object writes exactly one row, with that reason, whether
    // or not the version lists timer.fired; and re-adding the object wakes
    // its timers through the sweep's refresh, not within the hour.
    await seedWorkspace();
    const target: PluginTarget = { scope: "workspace", id: workspace as never };
    const pluginId = await install(
      { ...rooms, name: "rooms-drop" },
      target,
      owner,
    );
    const record = await recordOf(
      { scope: "workspace", targetId: workspace },
      "rooms-drop",
    );
    await runPlan(record, [
      room("standup", "schedule", { timer: "close", inMs: 1_500, data: 1 }),
    ]);
    // 1.1.0 drops Room (and lists timer.fired, so it is no install-timer
    // reason either).
    const { objects: _dropped, ...withoutRoom } = rooms.block;
    await updateTo(
      pluginId,
      {
        ...rooms,
        name: "rooms-drop",
        block: { ...withoutRoom, permissions: { hooks: ["timer.fired"] } },
      },
      target,
      owner,
      "1.1.0",
    );
    await new Promise((resolve) => setTimeout(resolve, 1_600));
    for (let tries = 0; tries < 3; tries += 1)
      await runDurableObjectAlarm(hostOf(pluginId, "standup"));
    const waits = async () =>
      (
        await env.DB.prepare(
          "SELECT target, outcome, json_extract(detail_json, '$.reason') AS reason FROM plugin_audit WHERE plugin_id = ?1 AND action = 'timer.fire'",
        )
          .bind(pluginId)
          .all()
      ).results;
    const oneWait = [
      {
        target: "Room:standup:close",
        outcome: "rejected",
        reason: "object-not-declared",
      },
    ];
    expect(await waits()).toEqual(oneWait);
    // The sweep refreshes the instance for 1.1.0 (every update moves the
    // activation), which wakes its alarm; the object is still not
    // declared, so the woken alarm parks again without a second row.
    await sweep();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await runDurableObjectAlarm(hostOf(pluginId, "standup"));
    expect(await waits()).toEqual(oneWait);
    // 1.2.0 brings Room back: the sweep refreshes the instance, which wakes
    // the timer at once, and onTimer fires on the new code.
    await updateTo(
      pluginId,
      { ...rooms, name: "rooms-drop" },
      target,
      owner,
      "1.2.0",
    );
    await sweep();
    const fired = async () =>
      ((
        await runPlan(
          await recordOf(
            { scope: "workspace", targetId: workspace },
            "rooms-drop",
          ),
          [room("standup", "fired")],
        )
      )[0] ?? []) as Array<unknown>;
    // No forced alarm: the platform runs the one the refresh set for now.
    // Without the wake, the parked timer's next look is an hour away.
    for (let tries = 0; tries < 50 && (await fired()).length === 0; tries += 1)
      await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await fired()).toEqual([{ timer: "close", data: "1", attempt: 1 }]);
    // Firing wrote no row of its own: still the one wait.
    expect(await waits()).toEqual(oneWait);
  });
});
