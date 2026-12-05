import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import type { PluginTarget, UserId } from "@dx/domain";
import { describe, expect, it } from "vitest";
import type { Bindings } from "../../src/http/types.js";
import { hostName, setObjectTimer } from "../../src/plugins/objects/client.js";
import { OBJECT_SOCKET_ENTRY_HEADER } from "../../src/plugins/objects/host.js";
import { deploymentRunsObjects } from "../../src/plugins/objects/capability.js";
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
 * - removing the instance leaves its timers behind;
 * - an alarm lost to a crash never comes back, since no entry re-arms it,
 *   or an entry (a call, a socket frame, a timer) is not counted in usage;
 * - the alarm loads a class where objects do not run;
 * - a class that sets its own alarm in onTimer fails with the runtime's
 *   words instead of being told to use this.dx.timers;
 * - an alarm racing a destroy writes the timer back or sets the alarm
 *   again, so the destroyed instance keeps something;
 * - a wait after a failed fire writes no row, because the first wait's
 *   mark was never cleared;
 * - a class an update dropped leaves its timers out of reach of
 *   timers.cancel and timers.list;
 * - an instance holds more timers than timers.perObject;
 * - a timer set inside onTimer is lost, or a 1.0.0 timer fires into old
 *   code after the update;
 * - a host that is not the instance, or a destroyed life of it, takes a
 *   timer.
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
          { name: "handed", writes: false },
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
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS handed (what TEXT)");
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
  handed() {
    return this.ctx.storage.sql.exec("SELECT what FROM handed").toArray().map((row) => JSON.parse(row.what));
  }
  async onTimer(fired, ...more) {
    const { timer, data, attempt } = fired;
    // What dx hands onTimer: the timer, and nothing naming a person.
    this.ctx.storage.sql.exec("INSERT INTO handed VALUES (?)", JSON.stringify({ more: more.length, keys: Object.keys(fired).sort() }));
    if (this.ctx.storage.sql.exec("SELECT count(*) AS n FROM flag").one().n > 0)
      throw new Error("The pager is down.");
    if (timer === "alarm") await this.ctx.storage.setAlarm(Date.now() + 60000);
    if (timer === "slow") await new Promise((resolve) => setTimeout(resolve, data.ms));
    if (timer === "chain") await this.dx.timers.set({ timer: "chain-2", at: Date.now(), data: data + 1 });
    this.ctx.storage.sql.exec("INSERT INTO fired VALUES (?, ?, ?)", timer, VERSION + JSON.stringify(data), attempt);
  }
  onSocketMessage(socket, data) { socket.send("echo:" + data); }
}
const VERSION = "";
export default (dx) => {
  dx.on("job.run", async (event, ctx) => {
    const out = [];
    for (const step of event.plan ?? []) {
      try {
        if (step.set) out.push(await ctx.timers.set(step.set));
        else if (step.list) out.push(await ctx.timers.list(step.list));
        else if (step.cancel) out.push(await ctx.timers.cancel(step.cancel));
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
  withBindings: Bindings = bindings,
) => {
  await dispatchPluginEvent(
    {
      db: env.DB,
      bindings: withBindings,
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
  /** A fresh install of the fixture under its own name. */
  const fresh = async (name: string) => {
    await seedWorkspace();
    const target: PluginTarget = { scope: "workspace", id: workspace as never };
    const pluginId = await install({ ...rooms, name }, target, owner);
    const record = await recordOf(
      { scope: "workspace", targetId: workspace },
      name,
    );
    return { target, pluginId, record };
  };
  const createdAtOf = async (pluginId: string, name: string) =>
    (await env.DB.prepare(
      "SELECT created_at FROM plugin_object WHERE plugin_id = ?1 AND name = ?2",
    )
      .bind(pluginId, name)
      .first<string>("created_at")) as string;
  /** The host's own storage, read inside it: its alarm and its usage count. */
  const inside = (pluginId: string, name: string) =>
    runInDurableObject(hostOf(pluginId, name), async (_instance, state) => ({
      alarm: await state.storage.getAlarm(),
      entries:
        (await state.storage.get<{ entries: number }>("objects:usage"))
          ?.entries ?? 0,
      keys: [...(await state.storage.list()).keys()].sort(),
    }));
  const auditRows = async (pluginId: string, action: string) =>
    (
      await env.DB.prepare(
        "SELECT target, outcome, json_extract(detail_json, '$.reason') AS reason, json_extract(detail_json, '$.refused') AS refused FROM plugin_audit WHERE plugin_id = ?1 AND action = ?2 ORDER BY rowid",
      )
        .bind(pluginId, action)
        .all()
    ).results;

  it("re-arms a lost alarm on every entry and counts each entry in usage: a call, a socket frame, a timer", async () => {
    const { pluginId, record } = await fresh("rooms-entries");
    await runPlan(record, [
      room("standup", "schedule", {
        timer: "far",
        inMs: 3_600_000,
        data: null,
      }),
    ]);
    const lose = () =>
      runInDurableObject(hostOf(pluginId, "standup"), (_instance, state) =>
        state.storage.deleteAlarm(),
      );

    // A call: counted, and the alarm a crash lost is set again.
    await lose();
    const beforeCall = await inside(pluginId, "standup");
    expect(beforeCall.alarm).toBeNull();
    await runPlan(record, [room("standup", "timers", {})]);
    const afterCall = await inside(pluginId, "standup");
    expect(afterCall.alarm).not.toBeNull();
    expect(afterCall.entries).toBe(beforeCall.entries + 1);

    // A socket frame: the host holds the socket; its open and its frame
    // each count, and the frame sets a lost alarm again.
    const activation =
      (await env.DB.prepare(
        "SELECT activation FROM trusted_plugin WHERE id = ?1",
      )
        .bind(pluginId)
        .first<number>("activation")) ?? 0;
    const response = await hostOf(pluginId, "standup").fetch(
      new Request("http://host/socket", {
        headers: {
          upgrade: "websocket",
          [OBJECT_SOCKET_ENTRY_HEADER]: encodeURIComponent(
            JSON.stringify({
              installId: pluginId,
              integrity: record.integrity,
              activation,
              object: "Room",
              name: "standup",
              createdAt: await createdAtOf(pluginId, "standup"),
              caller: { ref: owner, name: "Ada" },
              thread: null,
            }),
          ),
        },
      }),
    );
    expect(response.status).toBe(101);
    const socket = response.webSocket;
    if (socket === null) throw new Error("No socket.");
    const echoed = new Promise<string>((resolve) =>
      socket.addEventListener("message", (event) =>
        resolve(String(event.data)),
      ),
    );
    socket.accept();
    await lose();
    const beforeFrame = await inside(pluginId, "standup");
    socket.send("hi");
    expect(await echoed).toBe("echo:hi");
    // The host counts the frame after the class answered it.
    let afterFrame = await inside(pluginId, "standup");
    for (
      let tries = 0;
      tries < 50 &&
      (afterFrame.alarm === null ||
        afterFrame.entries !== beforeFrame.entries + 1);
      tries += 1
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      afterFrame = await inside(pluginId, "standup");
    }
    expect(afterFrame.alarm).not.toBeNull();
    expect(afterFrame.entries).toBe(beforeFrame.entries + 1);
    socket.close(1000, "done");
    // The close is an entry too, counted when the host hears it: wait until
    // the count settles, so the timer's entry is measured alone.
    let settled = await inside(pluginId, "standup");
    for (let tries = 0; tries < 50; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 40));
      const now = await inside(pluginId, "standup");
      if (now.entries === settled.entries && tries > 2) break;
      settled = now;
    }

    // A timer: its entry into the facet counts, beside the call that set
    // it. The platform may run the alarm before the test does.
    const beforeTimer = await inside(pluginId, "standup");
    await runPlan(record, [
      room("standup", "schedule", { timer: "now", inMs: 0, data: 2 }),
    ]);
    await runDurableObjectAlarm(hostOf(pluginId, "standup"));
    let afterTimer = await inside(pluginId, "standup");
    for (
      let tries = 0;
      tries < 50 && afterTimer.entries !== beforeTimer.entries + 2;
      tries += 1
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      afterTimer = await inside(pluginId, "standup");
    }
    expect(
      await hostOf(pluginId, "standup").listTimers(undefined),
    ).toMatchObject({ total: 1, timers: [{ timer: "far" }] });
    // The schedule call and the timer, each once.
    expect(afterTimer.entries).toBe(beforeTimer.entries + 2);
  });

  it("does nothing in the alarm on a deployment that runs no objects, and fires once it does", async () => {
    const { pluginId, record } = await fresh("rooms-no-objects");
    await runPlan(record, [
      room("standup", "schedule", {
        timer: "close",
        inMs: 3_600_000,
        data: 3,
      }),
    ]);
    const ran = await runInDurableObject(
      hostOf(pluginId, "standup"),
      async (instance, state) => {
        // Due now, with no wait for the platform's alarm to run it first.
        state.storage.sql.exec(
          "UPDATE install_timer SET due_at = 0, next_try_at = 0",
        );
        const host = instance as unknown as {
          env: Bindings;
          alarm(): Promise<void>;
        };
        const kept = host.env;
        host.env = { ...kept, LOADER: undefined } as Bindings;
        try {
          await host.alarm();
        } finally {
          host.env = kept;
        }
        return "returned";
      },
    );
    expect(ran).toBe("returned");
    expect(
      await hostOf(pluginId, "standup").listTimers(undefined),
    ).toMatchObject({
      total: 1,
      timers: [{ timer: "close", state: "pending", attempts: 0 }],
    });
    expect(await auditRows(pluginId, "timer.fire")).toEqual([]);
    await runDurableObjectAlarm(hostOf(pluginId, "standup"));
    expect((await runPlan(record, [room("standup", "fired")]))[0]).toEqual([
      { timer: "close", data: "3", attempt: 1 },
    ]);
    expect(await hostOf(pluginId, "standup").listTimers(undefined)).toEqual({
      timers: [],
      total: 0,
    });
  });

  it("stops with DX_PLUGIN_OBJECTS=off: a call answers unavailable, the alarm waits, the data stays, and on again the timer fires", async () => {
    // The architecture verdict on #3191: the operator's way back without a
    // release. Off is a deployment that runs no objects.
    const { pluginId, record } = await fresh("rooms-off-switch");
    await runPlan(record, [
      room("standup", "schedule", { timer: "later", inMs: 3_600_000, data: 5 }),
      room("standup", "schedule", { timer: "now", inMs: 0, data: 6 }),
    ]);
    await runDurableObjectAlarm(hostOf(pluginId, "standup"));
    const firedBefore = (await runPlan(record, [room("standup", "fired")]))[0];
    expect(firedBefore).toEqual([{ timer: "now", data: "6", attempt: 1 }]);

    const off = { ...bindings, DX_PLUGIN_OBJECTS: "off" } as Bindings;
    expect(deploymentRunsObjects(off)).toBe(false);
    expect(deploymentRunsObjects(bindings)).toBe(true);
    // A call and a timer from function code: unavailable.
    expect(
      await runPlan(
        record,
        [
          room("standup", "fired"),
          room("standup", "schedule", { timer: "x", inMs: 1_000, data: 0 }),
        ],
        off,
      ),
    ).toMatchObject([
      {
        refused: "unavailable",
        message: expect.stringContaining("DX_PLUGIN_OBJECTS=off"),
      },
      {
        refused: "unavailable",
        message: expect.stringContaining("DX_PLUGIN_OBJECTS=off"),
      },
    ]);
    // The host's alarm, on a deployment switched off, fires nothing, and
    // sets itself again: the platform consumed the alarm that ran, and an
    // instance driven only by its timers has no other entry to wake it.
    const alarmAfterOff = await runInDurableObject(
      hostOf(pluginId, "standup"),
      async (instance, state) => {
        state.storage.sql.exec(
          "UPDATE install_timer SET due_at = 0, next_try_at = 0 WHERE timer = 'later'",
        );
        // The alarm that runs is one the platform already took off.
        await state.storage.deleteAlarm();
        const host = instance as unknown as {
          env: Bindings;
          alarm(): Promise<void>;
        };
        const kept = host.env;
        host.env = { ...kept, DX_PLUGIN_OBJECTS: "off" } as Bindings;
        try {
          await host.alarm();
        } finally {
          host.env = kept;
        }
        // Read here, not through listTimers: an entry sets the alarm for a
        // due timer itself, which would hide what the off alarm left.
        return {
          alarm: await state.storage.getAlarm(),
          timers: state.storage.sql
            .exec("SELECT timer, attempts FROM install_timer")
            .toArray(),
        };
      },
    );
    // An hour ahead, as for an install that does not run.
    expect(alarmAfterOff.alarm).not.toBeNull();
    expect(alarmAfterOff.alarm ?? 0).toBeGreaterThan(Date.now() + 50 * 60_000);
    expect(alarmAfterOff.timers).toEqual([{ timer: "later", attempts: 0 }]);

    // On again: the alarm the off branch set runs, the waiting timer fires,
    // and what the instance stored before is still there.
    expect(await runDurableObjectAlarm(hostOf(pluginId, "standup"))).toBe(true);
    expect((await runPlan(record, [room("standup", "fired")]))[0]).toEqual([
      { timer: "now", data: "6", attempt: 1 },
      { timer: "later", data: "5", attempt: 1 },
    ]);
  });

  it("tells a class that sets its own alarm in onTimer to use this.dx.timers, and audits it", async () => {
    const { pluginId, record } = await fresh("rooms-own-alarm");
    await runPlan(record, [
      room("standup", "schedule", { timer: "alarm", inMs: 0, data: null }),
    ]);
    await runDurableObjectAlarm(hostOf(pluginId, "standup"));
    expect(
      await hostOf(pluginId, "standup").listTimers(undefined),
    ).toMatchObject({
      total: 1,
      timers: [
        {
          timer: "alarm",
          state: "pending",
          attempts: 1,
          lastError:
            "Use this.dx.timers: a plugin object cannot set an alarm (ctx.storage.setAlarm); dx holds its alarm.",
        },
      ],
    });
    expect(await auditRows(pluginId, "object.call")).toEqual([
      {
        target: "Room:standup",
        outcome: "rejected",
        reason: null,
        refused: "wrong_context",
      },
    ]);
  });

  it("leaves nothing behind when the alarm races a destroy: no timer, no alarm, no key but the destroyed life", async () => {
    const { pluginId, record } = await fresh("rooms-race");
    await runPlan(record, [
      room("standup", "schedule", {
        timer: "slow",
        inMs: 0,
        data: { ms: 800 },
      }),
      room("standup", "schedule", {
        timer: "later",
        inMs: 3_600_000,
        data: null,
      }),
    ]);
    const createdAt = await createdAtOf(pluginId, "standup");
    // The alarm enters onTimer, which takes 800 ms; the destroy lands
    // while it runs.
    const racing = runDurableObjectAlarm(hostOf(pluginId, "standup"));
    await new Promise((resolve) => setTimeout(resolve, 250));
    await hostOf(pluginId, "standup").destroy(createdAt);
    await racing;
    await new Promise((resolve) => setTimeout(resolve, 900));
    const left = await inside(pluginId, "standup");
    expect(left.alarm).toBeNull();
    expect(left.keys).toEqual(["objects:destroyed"]);
    const tables = await runInDurableObject(
      hostOf(pluginId, "standup"),
      (_instance, state) =>
        state.storage.sql
          .exec<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%'",
          )
          .toArray()
          .map(({ name }) => name),
    );
    expect(tables).toEqual([]);
    // That life of the instance takes no timer.
    expect(
      await hostOf(pluginId, "standup").setTimer(
        { installId: pluginId, object: "Room", name: "standup", createdAt },
        { timer: "again", at: Date.now(), dataJson: "null" },
        { perInstall: 64, failedKept: 64 },
      ),
    ).toEqual({ ok: false, gone: true });
  });

  it("notes a second wait after a failed fire with its own row", async () => {
    const { pluginId, record } = await fresh("rooms-second-wait");
    await runPlan(record, [
      room("standup", "fail", { on: true }),
      room("standup", "schedule", { timer: "page", inMs: 0, data: null }),
    ]);
    const enabled = (on: boolean) =>
      env.DB.prepare("UPDATE trusted_plugin SET enabled = ?2 WHERE id = ?1")
        .bind(pluginId, on ? 1 : 0)
        .run();
    // Off: one row, however often the alarm looks.
    await enabled(false);
    for (let tries = 0; tries < 2; tries += 1)
      await runDurableObjectAlarm(hostOf(pluginId, "standup"));
    expect(await auditRows(pluginId, "timer.fire")).toHaveLength(1);
    // On again, with no sweep: the alarm's own look fires it, and it fails.
    await enabled(true);
    await runDurableObjectAlarm(hostOf(pluginId, "standup"));
    expect(
      await hostOf(pluginId, "standup").listTimers(undefined),
    ).toMatchObject({ timers: [{ timer: "page", attempts: 1 }] });
    // Off again once its retry is due: a second row.
    await enabled(false);
    await runInDurableObject(hostOf(pluginId, "standup"), (_instance, state) =>
      state.storage.sql.exec("UPDATE install_timer SET next_try_at = 0"),
    );
    for (let tries = 0; tries < 2; tries += 1)
      await runDurableObjectAlarm(hostOf(pluginId, "standup"));
    expect(await auditRows(pluginId, "timer.fire")).toEqual([
      {
        target: "Room:standup:page",
        outcome: "rejected",
        reason: "off",
        refused: null,
      },
      {
        target: "Room:standup:page",
        outcome: "rejected",
        reason: "off",
        refused: null,
      },
    ]);
  });

  it("lists and cancels the timers of a class an update dropped", async () => {
    const { pluginId, record, target } = await fresh("rooms-dropped-reach");
    await runPlan(record, [
      room("standup", "schedule", {
        timer: "a",
        inMs: 3_600_000,
        data: null,
      }),
      room("standup", "schedule", {
        timer: "b",
        inMs: 3_600_000,
        data: null,
      }),
    ]);
    const { objects: _dropped, ...withoutRoom } = rooms.block;
    await updateTo(
      pluginId,
      {
        ...rooms,
        name: "rooms-dropped-reach",
        block: { ...withoutRoom, permissions: { hooks: ["timer.fired"] } },
      },
      target,
      owner,
      "1.1.0",
    );
    const updated = await recordOf(
      { scope: "workspace", targetId: workspace },
      "rooms-dropped-reach",
    );
    expect(
      await runPlan(updated, [
        { list: { object: "Room", name: "standup" } },
        { cancel: { object: "Room", name: "standup", timer: "a" } },
        { list: { object: "Room", name: "standup" } },
        // Setting one needs the class: refused.
        {
          set: {
            object: "Room",
            name: "standup",
            timer: "c",
            at: Date.now() + 60_000,
          },
        },
      ]),
    ).toMatchObject([
      { total: 2 },
      { cancelled: true },
      { total: 1, timers: [{ timer: "b" }] },
      { refused: "not_found" },
    ]);
  });

  it("refuses a timer past timers.perObject, naming the guard", async () => {
    const { record } = await fresh("rooms-per-object");
    const guarded = {
      ...bindings,
      DX_PLUGIN_GUARDS: JSON.stringify({ "timers.perObject": 2 }),
    } as Bindings;
    const set = (timer: string) => ({
      set: {
        object: "Room",
        name: "standup",
        timer,
        at: Date.now() + 60_000,
      },
    });
    const out = (await runPlan(
      record,
      [set("a"), set("b"), set("c"), set("a")],
      guarded,
    )) as Array<{ refused?: string; message?: string }>;
    expect(out.slice(0, 2)).toEqual([{ replaced: false }, { replaced: false }]);
    expect(out[2]?.refused).toBe("limit_reached");
    expect(out[2]?.message).toContain("timers.perObject");
    // Setting one it holds again replaces it, within the guard.
    expect(out[3]).toEqual({ replaced: true });
  });

  it("fires a timer that onTimer set, and a 1.0.0 timer on 1.1.0's code after the update", async () => {
    const { pluginId, record, target } = await fresh("rooms-chain");
    await runPlan(record, [
      room("standup", "schedule", { timer: "chain", inMs: 0, data: 1 }),
      room("retro", "schedule", { timer: "late", inMs: 1_500, data: 9 }),
    ]);
    const fired = async (name: string) =>
      ((
        await runPlan(
          await recordOf(
            { scope: "workspace", targetId: workspace },
            "rooms-chain",
          ),
          [room(name, "fired")],
        )
      )[0] ?? []) as Array<{ timer: string }>;
    await alarmUntil(
      pluginId,
      "standup",
      async () => (await fired("standup")).length > 1,
    );
    expect(await fired("standup")).toEqual([
      { timer: "chain", data: "1", attempt: 1 },
      { timer: "chain-2", data: "2", attempt: 1 },
    ]);

    // Updated before retro's timer is due: it fires on 1.1.0's onTimer.
    await updateTo(
      pluginId,
      {
        ...rooms,
        name: "rooms-chain",
        code: rooms.code.replace(
          'const VERSION = "";',
          'const VERSION = "1.1.0:";',
        ),
      },
      target,
      owner,
      "1.1.0",
    );
    await sweep();
    await new Promise((resolve) => setTimeout(resolve, 1_600));
    await alarmUntil(
      pluginId,
      "retro",
      async () => (await fired("retro")).length > 0,
    );
    expect(await fired("retro")).toEqual([
      { timer: "late", data: "1.1.0:9", attempt: 1 },
    ]);
  });

  it("takes a timer only on the instance's own host and life", async () => {
    const { pluginId, record } = await fresh("rooms-hosted");
    await runPlan(record, [room("standup", "timers", {})]);
    const createdAt = await createdAtOf(pluginId, "standup");
    const who = {
      installId: pluginId,
      object: "Room",
      name: "standup",
      createdAt,
    };
    const timer = { timer: "x", at: Date.now() + 60_000, dataJson: "null" };
    const limits = { perInstall: 64, failedKept: 64 };
    // Another instance's host refuses it.
    const elsewhere = await hostOf(pluginId, "retro")
      .setTimer(who, timer, limits)
      .then(
        () => "taken",
        (error: unknown) => String(error),
      );
    expect(elsewhere).toContain('This host is not Room "standup"');
    expect(await hostOf(pluginId, "retro").listTimers(undefined)).toEqual({
      timers: [],
      total: 0,
    });
    // Destroyed: the host answers gone, and function code is told so.
    await hostOf(pluginId, "standup").destroy(createdAt);
    expect(
      await hostOf(pluginId, "standup").setTimer(who, timer, limits),
    ).toEqual({ ok: false, gone: true });
    const told = await setObjectTimer(bindings, env.DB, record, {
      object: "Room",
      name: "standup",
      timer: "x",
      at: Date.now() + 60_000,
      data: null,
    }).then(
      () => undefined,
      (error: { code?: string; message?: string }) => error,
    );
    expect(told?.code).toBe("not_found");
    expect(told?.message).toContain("was deleted while this timer was set");
  });

  it("names nobody: onTimer gets the timer alone, with no caller, name, or handle", async () => {
    // A timer runs as the instance, for no person: nothing a person's call
    // carries (ctx.caller's name and handle, an object's caller) reaches it
    // (worker-host/caller-identity.test.ts holds the function side).
    const { pluginId, record } = await fresh("rooms-nameless");
    await runPlan(record, [
      room("standup", "schedule", { timer: "close", inMs: 0, data: null }),
    ]);
    const handed = async () =>
      ((await runPlan(record, [room("standup", "handed")]))[0] ??
        []) as Array<unknown>;
    await alarmUntil(
      pluginId,
      "standup",
      async () => (await handed()).length > 0,
    );
    expect(await handed()).toEqual([
      { more: 0, keys: ["attempt", "data", "dueAt", "late", "timer"] },
    ]);
  });

  it("names the instance's timer in the row of a timer dx gave up on", async () => {
    const { pluginId, record } = await fresh("rooms-give-up");
    await runPlan(record, [
      room("standup", "fail", { on: true }),
      room("standup", "schedule", { timer: "page", inMs: 0, data: null }),
    ]);
    const attempts = async () =>
      ((await hostOf(pluginId, "standup").listTimers(undefined)).timers[0]
        ?.attempts ?? 0) as number;
    await alarmUntil(pluginId, "standup", async () => (await attempts()) >= 1);
    // Its first try was past timers.giveUpMinutes ago: the next failure is
    // the last.
    await runInDurableObject(hostOf(pluginId, "standup"), (_instance, state) =>
      state.storage.sql.exec(
        "UPDATE install_timer SET first_attempt_at = 0, next_try_at = 0",
      ),
    );
    const failed = async () =>
      (await auditRows(pluginId, "timer.fire")).filter(
        (row) => (row as { outcome: string }).outcome === "failed",
      );
    await alarmUntil(
      pluginId,
      "standup",
      async () => (await failed()).length > 0,
    );
    expect(await failed()).toEqual([
      {
        target: "Room:standup:page",
        outcome: "failed",
        reason: expect.stringContaining("The pager is down."),
        refused: null,
      },
    ]);
  });

  it("wakes timers that waited while the install was off when it is on again before a sweep saw it off", async () => {
    const { pluginId, record } = await fresh("rooms-off-on");
    await runPlan(record, [
      room("standup", "schedule", { timer: "close", inMs: 1_500, data: 1 }),
    ]);
    const enabled = (on: boolean) =>
      env.DB.prepare("UPDATE trusted_plugin SET enabled = ?2 WHERE id = ?1")
        .bind(pluginId, on ? 1 : 0)
        .run();
    // Off, and on again, inside one minute: no sweep runs between them, so
    // the sweep's bookkeeping sees the install as it was.
    await enabled(false);
    await new Promise((resolve) => setTimeout(resolve, 1_600));
    await runDurableObjectAlarm(hostOf(pluginId, "standup"));
    // The platform may have run the alarm itself first: wait until the
    // park has written its row and the install's parked_at.
    const parkedAt = () =>
      env.DB.prepare(
        "SELECT parked_at FROM plugin_object_install WHERE plugin_id = ?1",
      )
        .bind(pluginId)
        .first("parked_at");
    for (let tries = 0; tries < 50 && (await parkedAt()) === null; tries += 1)
      await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await parkedAt()).not.toBeNull();
    expect(await auditRows(pluginId, "timer.fire")).toEqual([
      {
        target: "Room:standup:close",
        outcome: "rejected",
        reason: "off",
        refused: null,
      },
    ]);
    await enabled(true);
    // One sweep wakes it: no forced alarm, and without the wake the waiting
    // host's next look is an hour away.
    await sweep();
    const fired = async () =>
      ((await runPlan(record, [room("standup", "fired")]))[0] ??
        []) as Array<unknown>;
    for (let tries = 0; tries < 50 && (await fired()).length === 0; tries += 1)
      await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await fired()).toEqual([{ timer: "close", data: "1", attempt: 1 }]);
    // The wake is recorded as done.
    expect(
      await env.DB.prepare(
        "SELECT parked_at FROM plugin_object_install WHERE plugin_id = ?1",
      )
        .bind(pluginId)
        .first("parked_at"),
    ).toBeNull();
  });

  it("writes a wait's row again when its reason changes, and none when it stays the same", async () => {
    const { pluginId, target } = await fresh("rooms-reasons");
    const record = await recordOf(
      { scope: "workspace", targetId: workspace },
      "rooms-reasons",
    );
    await runPlan(record, [
      room("standup", "schedule", { timer: "close", inMs: 1_500, data: 1 }),
    ]);
    const { objects: _dropped, ...withoutRoom } = rooms.block;
    await updateTo(
      pluginId,
      {
        ...rooms,
        name: "rooms-reasons",
        block: { ...withoutRoom, permissions: { hooks: ["timer.fired"] } },
      },
      target,
      owner,
      "1.1.0",
    );
    await new Promise((resolve) => setTimeout(resolve, 1_600));
    const look = async (times: number) => {
      for (let tries = 0; tries < times; tries += 1)
        await runDurableObjectAlarm(hostOf(pluginId, "standup"));
    };
    const reasons = async () =>
      (await auditRows(pluginId, "timer.fire")).map(
        (row) => (row as { reason: string }).reason,
      );
    await look(2);
    expect(await reasons()).toEqual(["object-not-declared"]);
    // Turned off: a new reason, a new row; looked at again, none.
    await env.DB.prepare("UPDATE trusted_plugin SET enabled = 0 WHERE id = ?1")
      .bind(pluginId)
      .run();
    await look(2);
    expect(await reasons()).toEqual(["object-not-declared", "off"]);
    // Removed before the sweep destroys it: one more.
    await env.DB.prepare(
      "UPDATE trusted_plugin SET removed_at = ?2 WHERE id = ?1",
    )
      .bind(pluginId, new Date().toISOString())
      .run();
    await look(2);
    expect(await reasons()).toEqual(["object-not-declared", "off", "removed"]);
  });
});
