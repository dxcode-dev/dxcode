import type { UserId } from "@dx/domain";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { Bindings } from "../../http/types.js";
import { responseAuthorsOf } from "../../spaces/agent/response-authors.js";
import {
  memoryBucket,
  migratedTemplate,
  pluginService,
  screenPackage,
  seedPeople,
  sqliteD1,
} from "../../testing/plugin-web-fixture.js";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {},
  RpcTarget: class {},
  WorkerEntrypoint: class {},
  env: {},
}));

const { sweepServiceSchedules, syncServiceSchedules } = await import(
  "../services/schedules.js"
);
const { pluginRuntimeForTurn } = await import("./agent.js");
const { personIdentity, pluginCallerIdentity } = await import(
  "./caller-role.js"
);
const { findOwnerCodePluginInstall } = await import("./resolve.js");
const { deliverCodePluginTrigger } = await import("./triggers.js");
const { callPluginExport, callPluginTool, dispatchPluginEvent } = await import(
  "./worker.js"
);

// `ctx.caller.name` and `ctx.caller.handle`: who pressed a screen's or a
// view's button, as dx vouches for it from the person's own account, so a
// plugin shows "acknowledged by @ada" without taking a name from the
// browser, where any member could send another's. A name reaches a plugin
// only on a call the person asked for alone (`personActed`), as `role` is
// read; every other call names nobody.
//
// Ways it could fail, on the real migrations and Core's real entry points
// (only the Dynamic Worker is a stand-in that records the `ctx.caller` it
// was handed):
// - the name or handle of someone else, or a handle made up when the
//   account has none;
// - a function and an object read the same person differently (one the
//   display name, the other the sign-in name; clipped to different lengths);
// - a call nobody asked for names the person it runs as: a manifest
//   schedule, a webhook's delivery, a channel's message (a direct
//   trigger), an install timer, or a tool call in a response someone else's
//   words joined, made for the member it acts for;
// - the gate lives outside the function, so a new caller of it forgets it.
// An object's timer is the object's own: `onTimer` gets no caller at all
// (plugin-object-timers.test.ts, "names nobody").

const template = migratedTemplate();
afterEach(() => {
  template.close();
  seen.length = 0;
});
afterAll(() => template.remove());

const ADA = "usr_ada" as UserId;
const BEN = "usr_ben" as UserId;

/** What each call handed the plugin as `ctx.caller`. */
const seen: Array<{ readonly what: string; readonly caller: unknown }> = [];

/** A Dynamic Worker loader whose worker records its call and answers. */
const LOADER = {
  get: () => ({
    getEntrypoint: () => ({
      dispatch: async (
        event: string,
        _payload: unknown,
        call: { caller: unknown },
      ) => {
        seen.push({ what: event, caller: call.caller });
        return [];
      },
      callTool: async (
        name: string,
        _input: unknown,
        call: { caller: unknown },
      ) => {
        seen.push({ what: `tool ${name}`, caller: call.caller });
        return "ok";
      },
      callExport: async (
        fn: string,
        _args: unknown,
        call: { caller: unknown },
      ) => {
        seen.push({ what: `export ${fn}`, caller: call.caller });
        return { ok: true };
      },
    }),
  }),
};

const setup = async () => {
  const sqlite = template.copy();
  seedPeople(sqlite);
  const account = sqlite.prepare(
    `INSERT OR REPLACE INTO personal_account
       (user_id, display_name, username, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)`,
  );
  account.run(ADA, "Ada Lovelace", "ada", "2026-12-05", "2026-12-05");
  const db = sqliteD1(sqlite);
  const r2 = memoryBucket();
  const installed = await pluginService(db, r2.bucket).install(
    { scope: "personal", id: ADA } as never,
    await screenPackage([{ name: "web/oncall.js", content: "export {};\n" }], {
      exports: ["incident_action"],
      extension: {
        permissions: { hooks: ["job.run", "trigger.received", "timer.fired"] },
        schedules: [{ name: "tick", every: "15m" }],
      },
    }),
    ADA,
  );
  const install = await findOwnerCodePluginInstall(db, ADA, installed.id);
  if (install === undefined) throw new Error("No install.");
  const bindings = {
    DB: db,
    DX_STORAGE: r2.bucket,
    LOADER,
  } as unknown as Bindings;
  /** What every Core entry passes for a call that runs as Ada. */
  const base = { db, bindings, install, ownerUserId: ADA };
  return { sqlite, db, bindings, install, base };
};

const nameless = { userId: ADA, role: "member" } as const;

describe("ctx.caller's name and handle", () => {
  it("names the person from their own account on their own click: display name and handle", async () => {
    const { base } = await setup();
    // A view's button or a screen's exports.call (plugins/views/view-call.ts).
    await callPluginExport(
      { ...base, personActed: true },
      "incident_action",
      {},
      5_000,
    );
    expect(seen).toEqual([
      {
        what: "export incident_action",
        caller: {
          userId: ADA,
          role: "owner",
          name: "Ada Lovelace",
          handle: "ada",
        },
      },
    ]);
  });

  it("is the sign-in name alone without an account, and nothing for a stranger", async () => {
    const { sqlite, db } = await setup();
    // Ben has no personal account yet: his sign-in name, and no handle.
    sqlite.prepare("DELETE FROM personal_account WHERE user_id = ?").run(BEN);
    expect(await personIdentity(db, BEN)).toEqual({ name: "Ben" });
    expect(await personIdentity(db, "usr_nobody")).toEqual({});
  });

  it("clips a long sign-in name to 128 characters, for a function and an object alike", async () => {
    const { sqlite, db } = await setup();
    sqlite.prepare("DELETE FROM personal_account WHERE user_id = ?").run(BEN);
    sqlite
      .prepare(`UPDATE "user" SET name = ? WHERE id = ?`)
      .run("B".repeat(300), BEN);
    expect((await personIdentity(db, BEN)).name).toBe("B".repeat(128));
  });

  it("names nobody, and reads nothing, when the person did not ask for the call alone", async () => {
    const { db } = await setup();
    const reads = { count: 0 };
    const counted = {
      prepare: (sql: string) => {
        reads.count += 1;
        return db.prepare(sql);
      },
    } as unknown as D1Database;
    expect(
      await pluginCallerIdentity(counted, { userId: ADA, personActed: false }),
    ).toEqual({});
    expect(reads.count).toBe(0);
  });
});

describe("a call nobody asked for alone names nobody", () => {
  it("a manifest schedule's run", async () => {
    const { db, bindings, install } = await setup();
    // Its row, as the install writes it, an occurrence ago.
    await syncServiceSchedules(db, install as never, Date.parse("2026-01-01"));
    const running: Array<Promise<unknown>> = [];
    await sweepServiceSchedules(bindings, new Date(), (promise) =>
      running.push(promise),
    );
    await Promise.all(running);
    expect(seen).toEqual([{ what: "job.run", caller: nameless }]);
  });

  it("a webhook's delivery", async () => {
    const { db, bindings, install } = await setup();
    await deliverCodePluginTrigger(bindings, db, {
      install,
      ownerUserId: ADA,
      triggerId: "trg_1",
      deliveryId: "dlv_1",
      eventId: "evt_1",
      idempotencyKey: "key_1",
      attempt: 1,
      payload: { ok: true },
    });
    expect(seen).toEqual([{ what: "trigger.received", caller: nameless }]);
  });

  it("a channel's message, through a direct trigger", async () => {
    const { base } = await setup();
    // As settings/triggers/direct-ingress.ts dispatches a Slack event.
    await dispatchPluginEvent(
      { ...base, requestId: "req_slack" },
      "trigger.request",
      {
        trigger: { id: "trg_slack", name: "events" },
        method: "POST",
        url: "https://dx.test/t/slack",
        headers: {},
        body: "{}",
      },
    );
    expect(seen).toEqual([{ what: "trigger.request", caller: nameless }]);
  });

  it("an install timer", async () => {
    const { base } = await setup();
    // As plugins/hosts/durable/object.ts fires one.
    await dispatchPluginEvent(
      { ...base, requestId: "timer_1" },
      "timer.fired",
      {
        timer: "page",
        data: null,
      },
    );
    expect(seen).toEqual([{ what: "timer.fired", caller: nameless }]);
  });

  it("a tool call made for someone else: Ben's request joined by Ada's words", async () => {
    const { base } = await setup();
    // The turn acts for Ben, a contributor, but read Ada's words too.
    const runtime = pluginRuntimeForTurn(
      {
        threadId: "thr_ada",
        ownerUserId: ADA,
        plugins: [],
        host: () => {
          throw new Error("No host here.");
        },
      },
      responseAuthorsOf([BEN, ADA], { byAutomation: false, relayed: false }),
    );
    expect(runtime).toMatchObject({ actorUserId: BEN });
    // As agent.ts calls a plugin tool for the turn.
    await callPluginTool(
      {
        ...base,
        actorUserId: BEN,
        ...(runtime.personActed === true ? { personActed: true } : {}),
      },
      "who",
      {},
    );
    expect(seen).toEqual([
      { what: "tool who", caller: { userId: BEN, role: "member" } },
    ]);
  });
});
