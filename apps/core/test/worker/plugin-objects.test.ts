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
          { name: "dated", writes: false },
          { name: "big", writes: false },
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
  dated() { return { at: new Date(0), gone: undefined, list: [undefined] }; }
  big() { return { n: 10n }; }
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
    // Refusals before the host write their rows too: an undeclared object,
    // and a Thread the install does not run in.
    expect(audits.results).toEqual(
      expect.arrayContaining([
        {
          action: "object.call",
          target: "Hall:x",
          outcome: "rejected",
          refused: "not_found",
        },
        {
          action: "object.call",
          target: "Seat:thr_nowhere",
          outcome: "rejected",
          refused: "thread_not_found",
        },
      ]),
    );
    expect(audits.results).toHaveLength(7);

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

    // The instance guard (build-order condition 3): Ben's install holds
    // one instance; with the guard at one, a second is refused
    // limit_reached before any host is entered, audited, and not recorded.
    const guarded = {
      ...bindings,
      DX_PLUGIN_GUARDS: JSON.stringify({ "objects.instancesPerInstall": 1 }),
    } as Bindings;
    expect(
      (await runPlan(mineRecord, [join("room-2", "fay")], guarded))[0],
    ).toMatchObject({ refused: "limit_reached" });
    expect(
      (
        await env.DB.prepare(
          "SELECT name FROM plugin_object WHERE plugin_id = ?1 ORDER BY name",
        )
          .bind(mine)
          .all()
      ).results,
    ).toEqual([{ name: "room-1" }]);
    expect(
      (
        await env.DB.prepare(
          `SELECT target, outcome, json_extract(detail_json, '$.refused') AS refused
             FROM plugin_audit WHERE plugin_id = ?1 AND action = 'object.call'`,
        )
          .bind(mine)
          .all()
      ).results,
    ).toEqual([
      { target: "Room:room-2", outcome: "rejected", refused: "limit_reached" },
    ]);
    // Under the default guard the same call goes ahead.
    expect(
      (await runPlan(mineRecord, [join("room-2", "fay")]))[0],
    ).toMatchObject({ members: 1 });

    // A deployment that cannot run objects (here, no object host) refuses them.
    expect(
      await runPlan(record, [join("room-1", "eve")], {
        ...bindings,
        PLUGIN_OBJECT_HOST: undefined,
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

describe("the conditions for turning objects on", () => {
  // From the design's build order: an answer leaves the host as JSON; a
  // host serves only the instance its name says; a call that read an
  // instance's row before its delete mounts no facet.
  it("normalises answers to JSON, refuses an entry for another instance, and mounts nothing for a deleted life", async () => {
    await seedWorkspace();
    const target: PluginTarget = { scope: "workspace", id: workspace as never };
    await install({ ...rooms, name: "rooms-conditions" }, target, owner);
    const record = await recordOf(
      { scope: "workspace", targetId: workspace },
      "rooms-conditions",
    );
    const [dated, big] = await runPlan(record, [
      { object: "Room", name: "c1", method: "dated", args: {} },
      { object: "Room", name: "c1", method: "big", args: {} },
    ]);
    expect(dated).toEqual({ at: "1970-01-01T00:00:00.000Z", list: [null] });
    expect(big).toEqual({ refused: "call_failed" });

    const row = await env.DB.prepare(
      "SELECT created_at, activation FROM plugin_object WHERE plugin_id = ?1 AND name = 'c1'",
    )
      .bind(record.pluginId)
      .first<{ created_at: string; activation: number }>();
    if (row === null) throw new Error("c1 has no row.");
    const hostOf = (name: string) =>
      env.PLUGIN_OBJECT_HOST.get(
        env.PLUGIN_OBJECT_HOST.idFromName(hostName(record, "Room", name)),
      );
    const entry = (name: string, createdAt: string) => ({
      install: record,
      activation: row.activation,
      object: "Room",
      name,
      method: "count",
      args: {},
      createdAt,
    });
    // c1's host, handed an entry for c2: refused, never c2's data here.
    expect(await hostOf("c1").call(entry("c2", row.created_at))).toMatchObject({
      refused: "wrong_context",
    });
    // objects.delete c1, then an entry that read c1's row before it.
    await runPlan(record, [
      { object: "Room", name: "c1", method: "count", args: {} },
    ]);
    const { deleteObject } = await import(
      "../../src/plugins/objects/client.js"
    );
    expect(
      await deleteObject(bindings, env.DB, record, {
        object: "Room",
        name: "c1",
      }),
    ).toEqual({ deleted: true });
    expect(await hostOf("c1").call(entry("c1", row.created_at))).toMatchObject({
      refused: "not_found",
    });
    // A new life of c1 starts empty and works.
    expect(
      (
        await runPlan(record, [
          { object: "Room", name: "c1", method: "count", args: {} },
        ])
      )[0],
    ).toEqual({ members: 0 });
  });
});

describe("a screen's calls into a plugin's objects", () => {
  // objects.call with the runtime "web" (wiki/plugin-objects-design.md, "A
  // plugin's screen", "Who may enter an instance"): ways it could fail,
  // each checked below: a method without `web: true` reached; a `server`
  // object reached; a `thread` object reached from another Thread or from a
  // page; a View-only viewer running a method that writes; a screen
  // creating an `install` instance; an `install` object reached by someone
  // the install does not run for through a Thread they can open; a Thread
  // the viewer cannot open answered as anything but thread_not_found; the
  // class not told who is viewing.
  const panel = {
    name: "panel-rooms",
    block: {
      objects: [
        {
          name: "Room",
          export: "Room",
          access: "thread",
          methods: [
            { name: "join", web: true, writes: true },
            { name: "members", web: true, writes: false },
            { name: "kick", writes: true },
          ],
        },
        {
          name: "Ledger",
          export: "Ledger",
          access: "server",
          methods: [{ name: "total", web: true, writes: false }],
        },
        {
          name: "Inbox",
          export: "Inbox",
          access: "install",
          methods: [{ name: "read", web: true, writes: false }],
        },
      ],
    },
    code: `import { PluginObject } from "@dxcode/plugin";
export class Room extends PluginObject {
  constructor(ctx, env) { super(ctx, env); ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS member (ref TEXT)"); }
  join(_args, call) { this.ctx.storage.sql.exec("INSERT INTO member VALUES (?)", call.caller?.ref ?? "?"); return { via: call.via, caller: call.caller, members: this.ctx.storage.sql.exec("SELECT ref FROM member").toArray().map((row) => row.ref) }; }
  members() { return { members: this.ctx.storage.sql.exec("SELECT ref FROM member").toArray().map((row) => row.ref) }; }
  kick() { return {}; }
}
export class Ledger extends PluginObject { total() { return 0; } }
export class Inbox extends PluginObject { read() { return { notes: ["ada's"] }; } }
export default () => {};`,
  };

  it("reach only web methods, never a server object, a thread object only from its Thread, an install object only when it exists and the install runs for the viewer, and no writing method for a View-only viewer", async () => {
    const { callObject } = await import("../../src/plugins/objects/client.js");
    const { personInstall } = await import(
      "../../src/plugins/objects/admission.js"
    );
    const { resolveThreadCodePlugins } = await import(
      "../../src/plugins/worker-host/resolve.js"
    );
    const { refusalCodeOf } = {
      refusalCodeOf: async (run: () => Promise<unknown>) => {
        try {
          return { value: await run() };
        } catch (error) {
          return { refused: (error as { code?: string }).code };
        }
      },
    };
    const ada = `panel-ada-${crypto.randomUUID().slice(0, 6)}` as UserId;
    await env.DB.prepare(
      'INSERT OR IGNORE INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, 1, 1)',
    )
      .bind(ada, "Ada Panel", `${ada}@example.test`)
      .run();
    await install(panel, { scope: "personal", id: ada as never }, ada);
    const record = await recordOf(
      { scope: "personal", targetId: ada },
      "panel-rooms",
    );
    const threadId = `thr_${crypto.randomUUID()}`;
    const projectId = `prj_${crypto.randomUUID()}`;
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO projects (id, owner_user_id, name, created_at, updated_at) VALUES (?1, ?2, 'Panel', '2026-12-05T00:00:00Z', '2026-12-05T00:00:00Z')",
      ).bind(projectId, ada),
      env.DB.prepare(
        "INSERT INTO threads (id, project_id, owner_user_id, created_at, updated_at) VALUES (?1, ?2, ?3, '2026-12-05T00:00:00Z', '2026-12-05T00:00:00Z')",
      ).bind(threadId, projectId, ada),
    ]);
    type Viewer = NonNullable<Parameters<typeof callObject>[4]>;
    const call = (
      input: { object: string; name: string; method: string },
      viewer: Viewer,
    ) =>
      refusalCodeOf(() =>
        callObject(bindings, env.DB, record, { ...input, args: {} }, viewer),
      );
    // The viewer as each form of the route finds them.
    const found = async (userId: string, route?: string) => {
      const answer = await personInstall(
        (thread) => resolveThreadCodePlugins(bindings, env.DB, thread),
        env.DB,
        {
          userId: userId as UserId,
          credentialScopes: ["personal", "workspace"],
        },
        record.pluginId,
        route,
      );
      if (answer === "thread" || answer === undefined) return answer;
      return answer.viewer;
    };
    const inThread = await found(ada, threadId);
    const onPage = await found(ada);
    if (typeof inThread !== "object" || typeof onPage !== "object")
      throw new Error("Ada's install was not found for her.");
    expect(inThread).toMatchObject({
      runsForViewer: true,
      route: { id: threadId, access: "owner" },
    });
    expect(
      await call({ object: "Room", name: threadId, method: "join" }, inThread),
    ).toEqual({
      value: {
        via: "screen",
        caller: { ref: ada, name: "Ada Panel", handle: ada },
        members: [ada],
      },
    });
    // Not marked web: true.
    expect(
      await call({ object: "Room", name: threadId, method: "kick" }, inThread),
    ).toEqual({ refused: "not_granted" });
    // A server object: never from a screen.
    expect(
      await call({ object: "Ledger", name: "all", method: "total" }, inThread),
    ).toEqual({ refused: "not_granted" });
    // A thread object from another Thread's form, or from a page.
    expect(
      await call(
        { object: "Room", name: "thr_other", method: "members" },
        inThread,
      ),
    ).toEqual({ refused: "thread_not_found" });
    expect(
      await call({ object: "Room", name: threadId, method: "members" }, onPage),
    ).toEqual({ refused: "thread_not_found" });
    // View only: reads, but no method that writes.
    const viewOnly: Viewer = {
      ...inThread,
      route: { id: threadId, access: "view" },
    };
    expect(
      await call(
        { object: "Room", name: threadId, method: "members" },
        viewOnly,
      ),
    ).toEqual({ value: { members: [ada] } });
    expect(
      await call({ object: "Room", name: threadId, method: "join" }, viewOnly),
    ).toEqual({ refused: "read_only" });

    // An install object: a screen creates none, from a page or a panel.
    for (const viewer of [onPage, inThread])
      expect(
        await call({ object: "Inbox", name: "x1", method: "read" }, viewer),
      ).toEqual({ refused: "not_found" });
    const inboxes = () =>
      env.DB.prepare(
        "SELECT count(*) AS n FROM plugin_object WHERE plugin_id = ?1 AND object = 'Inbox'",
      )
        .bind(record.pluginId)
        .first<number>("n");
    expect(await inboxes()).toBe(0);
    // The plugin's own code creates it; then Ada's screen reads it.
    expect(
      await callObject(bindings, env.DB, record, {
        object: "Inbox",
        name: "main",
        method: "read",
        args: {},
      }),
    ).toEqual({ notes: ["ada's"] });
    expect(
      await call({ object: "Inbox", name: "main", method: "read" }, onPage),
    ).toEqual({ value: { notes: ["ada's"] } });
    expect(await inboxes()).toBe(1);
    // Cara, given access to Ada's Thread, does not reach Ada's personal
    // install's Inbox through it: the install does not run for her.
    const cara: Viewer = {
      principal: { userId: "panel-cara" as UserId },
      runsForViewer: false,
      route: { id: threadId, access: "view" },
    };
    expect(
      await call({ object: "Inbox", name: "main", method: "read" }, cara),
    ).toEqual({ refused: "not_found" });
    expect(
      await call(
        { object: "Inbox", name: "main", method: "read" },
        { ...cara, route: { id: threadId, access: "contribute" } },
      ),
    ).toEqual({ refused: "not_found" });
    // Without access to the Thread, the route finds nothing for her: the
    // Thread is refused before any install is looked for.
    expect(await found("panel-cara", threadId)).toBe("thread");
    expect(await found("panel-cara")).toBeUndefined();
  });
});
