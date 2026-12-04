import { env } from "cloudflare:test";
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
 * A plugin's own objects (wiki/plugin-objects-design.md, step 6 PR 2), end
 * to end through the manifest reader, real Dynamic Workers, the plugin
 * object host mounting the plugin's class as a facet, its own SQLite, the
 * `DX` loopback, D1's `plugin_object`, and the minute sweep. Ways it could
 * fail, each checked below:
 *
 * - the class does not mount, or its SQLite does not keep rows between calls;
 * - two instances, or two installs, share one object;
 * - a method the manifest does not list, or arguments outside its input,
 *   reach the class;
 * - a call that loaded an older activation remounts older code;
 * - turning the install off loses the object's own storage, or its code
 *   still reaches dx through `this.dx`;
 * - removing the install leaves its objects behind, and a reinstall of the
 *   same version reaches them;
 * - a deployment that has not turned objects on runs them.
 */

const owner = "objects-ada" as UserId;
const workspace = "org_objects_acme";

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
          {
            name: "join",
            writes: true,
            input: {
              type: "object",
              required: ["who"],
              properties: { who: { type: "string" } },
            },
          },
          { name: "count", writes: false },
          { name: "settings", writes: false },
          { name: "later", writes: true },
        ],
      },
      {
        name: "Seat",
        export: "Seat",
        access: "thread",
        methods: [{ name: "count", writes: false }],
      },
    ],
  },
  code: `import { PluginObject } from "@dxcode/plugin";
export class Room extends PluginObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS member (who TEXT)");
  }
  async join({ who }, call) {
    this.ctx.storage.sql.exec("INSERT INTO member VALUES (?)", who);
    return { members: this.#count(), call };
  }
  async count() { return { members: this.#count() }; }
  async settings() {
    try { return { settings: await this.dx.settings.get({}) }; }
    catch (error) { return { refused: error.code ?? String(error.message) }; }
  }
  async later() { await this.ctx.storage.setAlarm(Date.now() + 60000); return {}; }
  #count() { return this.ctx.storage.sql.exec("SELECT count(*) AS n FROM member").one().n; }
}
export class Seat extends PluginObject {
  count() { return { seats: 0 }; }
}
export default (dx) => {
  dx.on("job.run", async (event, ctx) => {
    const out = [];
    for (const step of event.plan ?? []) {
      try { out.push(await ctx.objects.call(step)); }
      catch (error) { out.push({ refused: error.code ?? String(error.message) }); }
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
    ).bind(owner, "Ada", "objects-ada@example.test"),
    env.DB.prepare(
      "INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, 'Acme', 'objects-acme', 1)",
    ).bind(workspace),
    env.DB.prepare(
      "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'owner', 1)",
    ).bind(`mem_${crypto.randomUUID()}`, workspace, owner),
  ]);
};

const runPlan = async (
  record: Awaited<ReturnType<typeof recordOf>>,
  plan: ReadonlyArray<unknown>,
  using: Bindings = bindings,
) => {
  await dispatchPluginEvent(
    {
      db: env.DB,
      bindings: using,
      install: record,
      ownerUserId: owner,
      requestId: `job_${crypto.randomUUID()}`,
      ...(record.scope === "workspace" ? { workspaceId: workspace } : {}),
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

const join = (name: string, who: string) => ({
  object: "Room",
  name,
  method: "join",
  args: { who },
});

describe("a plugin's own objects", () => {
  it("run the plugin's class with its own SQLite, per instance and per install, and refuse what the manifest does not list", async () => {
    await seedWorkspace();
    const target: PluginTarget = { scope: "workspace", id: workspace as never };
    const pluginId = await install(rooms, target, owner);
    const record = await recordOf(
      { scope: "workspace", targetId: workspace },
      "rooms",
    );
    const results = await runPlan(record, [
      join("room-1", "ada"),
      join("room-1", "ben"),
      join("room-2", "cara"),
      { object: "Room", name: "room-1", method: "count", args: {} },
      { object: "Room", name: "room-1", method: "drop", args: {} },
      { object: "Room", name: "room-1", method: "join", args: { who: 7 } },
      { object: "Hall", name: "x", method: "count", args: {} },
      { object: "Room", name: "room-1", method: "settings", args: {} },
      // A thread object only for a Thread the install runs in.
      { object: "Seat", name: "thr_nowhere", method: "count", args: {} },
      // dx holds an object's alarm.
      { object: "Room", name: "room-1", method: "later", args: {} },
    ]);
    expect(results[0]).toMatchObject({
      members: 1,
      call: { object: "Room", name: "room-1", via: "server" },
    });
    expect(results[1]).toMatchObject({ members: 2 });
    expect(results[2]).toMatchObject({ members: 1 });
    expect(results[3]).toEqual({ members: 2 });
    expect(results[4]).toEqual({ refused: "not_found" });
    expect(results[5]).toEqual({ refused: "bad_input" });
    expect(results[6]).toEqual({ refused: "not_found" });
    // this.dx reaches dx as the install, through its DX binding.
    expect(results[7]).toMatchObject({ settings: {} });
    expect(results[8]).toEqual({ refused: "thread_not_found" });
    expect(results[9]).toEqual({ refused: "wrong_context" });
    const rows = await env.DB.prepare(
      "SELECT object, name FROM plugin_object WHERE plugin_id = ?1 ORDER BY name",
    )
      .bind(pluginId)
      .all();
    expect(rows.results).toEqual([
      { object: "Room", name: "room-1" },
      { object: "Room", name: "room-2" },
    ]);
    // Each instance created and each refusal writes an audit row; a call
    // that works writes none.
    const audits = await env.DB.prepare(
      "SELECT action, target, outcome, json_extract(detail_json, '$.refused') AS refused FROM plugin_audit WHERE plugin_id = ?1 AND action LIKE 'object.%' ORDER BY created_at, action",
    )
      .bind(pluginId)
      .all();
    expect(audits.results).toEqual(
      expect.arrayContaining([
        {
          action: "object.create",
          target: "Room:room-1",
          outcome: "success",
          refused: null,
        },
        {
          action: "object.create",
          target: "Room:room-2",
          outcome: "success",
          refused: null,
        },
        {
          action: "object.call",
          target: "Room:room-1",
          outcome: "rejected",
          refused: "not_found",
        },
        {
          action: "object.call",
          target: "Room:room-1",
          outcome: "rejected",
          refused: "bad_input",
        },
        {
          action: "object.call",
          target: "Room:room-1",
          outcome: "rejected",
          refused: "wrong_context",
        },
      ]),
    );
    expect(audits.results).toHaveLength(5);

    // Another person's own install of the same plugin has objects of its
    // own, though the instance has the same name.
    const ben = "objects-ben" as UserId;
    await env.DB.prepare(
      'INSERT OR IGNORE INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, 1, 1)',
    )
      .bind(ben, "Ben", "objects-ben@example.test")
      .run();
    const mine = await install(
      rooms,
      { scope: "personal", id: ben as never },
      ben,
    );
    const mineRecord = await recordOf(
      { scope: "personal", targetId: ben },
      "rooms",
    );
    expect(mine).not.toBe(pluginId);
    expect(
      (await runPlan(mineRecord, [join("room-1", "dan")]))[0],
    ).toMatchObject({
      members: 1,
    });

    // A deployment that has not turned objects on refuses them.
    expect(
      await runPlan(record, [join("room-1", "eve")], {
        ...bindings,
        DX_PLUGIN_OBJECTS: undefined,
      } as Bindings),
    ).toEqual([{ refused: "unavailable" }]);
  });

  it("keeps an object's own storage through off and on, cuts its this.dx while off, refuses a stale activation, and destroys it with the install", async () => {
    await seedWorkspace();
    const target: PluginTarget = { scope: "workspace", id: workspace as never };
    const pluginId = await install(rooms, target, owner);
    const record = await recordOf(
      { scope: "workspace", targetId: workspace },
      "rooms",
    );
    await runPlan(record, [join("standup", "ada"), join("standup", "ben")]);
    const host = env.PLUGIN_OBJECT_HOST.get(
      env.PLUGIN_OBJECT_HOST.idFromName(hostName(record, "Room", "standup")),
    );

    // Off: the sweep closes the object; its storage stays.
    await env.DB.prepare("UPDATE trusted_plugin SET enabled = 0 WHERE id = ?1")
      .bind(pluginId)
      .run();
    await sweep();
    const closed = await env.DB.prepare(
      "SELECT closed_at FROM plugin_object WHERE plugin_id = ?1",
    )
      .bind(pluginId)
      .first<{ closed_at: string | null }>();
    expect(closed?.closed_at).not.toBeNull();
    // A frame or a call that reaches the class while off: its this.dx is
    // refused, since the loopback loads the install on every call.
    const whileOff = await host.call({
      install: record,
      activation: 0,
      object: "Room",
      name: "standup",
      method: "settings",
      args: {},
    });
    expect(whileOff).toEqual({ value: { refused: "unavailable" } });

    // On again: the same rows are there.
    await env.DB.prepare("UPDATE trusted_plugin SET enabled = 1 WHERE id = ?1")
      .bind(pluginId)
      .run();
    await sweep();
    expect(
      (
        await runPlan(record, [
          { object: "Room", name: "standup", method: "count", args: {} },
        ])
      )[0],
    ).toEqual({ members: 2 });

    // An update to 1.1.0 while a handler still holds 1.0.0's record: its
    // call reloads the install and runs 1.1.0's code over the same rows,
    // never mounting 1.0.0's code under the new activation.
    await updateTo(
      pluginId,
      {
        ...rooms,
        code: rooms.code.replace(
          "async count() { return { members: this.#count() }; }",
          'async count() { return { members: this.#count(), version: "1.1.0" }; }',
        ),
      },
      target,
      owner,
      "1.1.0",
    );
    const moved = await env.DB.prepare(
      "SELECT activation, active_version FROM trusted_plugin WHERE id = ?1",
    )
      .bind(pluginId)
      .first<{ activation: number; active_version: string }>();
    expect(moved?.active_version).toMatch(/^1\.1\.0/);
    expect(
      (
        await runPlan(record, [
          { object: "Room", name: "standup", method: "count", args: {} },
        ])
      )[0],
    ).toEqual({ members: 2, version: "1.1.0" });
    await sweep();
    const refreshed = await env.DB.prepare(
      "SELECT activation FROM plugin_object WHERE plugin_id = ?1 AND name = 'standup'",
    )
      .bind(pluginId)
      .first<{ activation: number }>();
    expect(refreshed?.activation).toBe(moved?.activation);
    // A host entry that loaded an older activation is refused busy.
    const stale = await host.call({
      install: record,
      activation: 0,
      object: "Room",
      name: "standup",
      method: "count",
      args: {},
    });
    expect(stale).toMatchObject({ refused: "busy" });

    // Removed: the sweep destroys the object; a reinstall starts empty.
    await env.DB.prepare(
      "UPDATE trusted_plugin SET enabled = 0, removed_at = ?2 WHERE id = ?1",
    )
      .bind(pluginId, new Date().toISOString())
      .run();
    await sweep();
    const left = await env.DB.prepare(
      "SELECT count(*) AS n FROM plugin_object WHERE plugin_id = ?1",
    )
      .bind(pluginId)
      .first<{ n: number }>();
    expect(left?.n).toBe(0);
    const destroyed = await env.DB.prepare(
      "SELECT target, json_extract(detail_json, '$.reason') AS reason FROM plugin_audit WHERE plugin_id = ?1 AND action = 'object.destroy'",
    )
      .bind(pluginId)
      .all();
    expect(destroyed.results).toEqual([
      { target: "Room:standup", reason: "install-removed" },
    ]);
    // The removed install's own host, entered again: its facet's database
    // is gone, so the two members are too.
    expect(
      await host.call({
        install: record,
        activation: 0,
        object: "Room",
        name: "standup",
        method: "count",
        args: {},
      }),
    ).toEqual({ value: { members: 0 } });
    await install(rooms, target, owner);
    const again = await recordOf(
      { scope: "workspace", targetId: workspace },
      "rooms",
    );
    expect(again.pluginId).not.toBe(pluginId);
    expect(
      (
        await runPlan(again, [
          { object: "Room", name: "standup", method: "count", args: {} },
        ])
      )[0],
    ).toEqual({ members: 0 });
  });
});
