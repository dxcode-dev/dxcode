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
import app from "../../src/app.js";
import {
  runPluginEvent,
  sweepPluginEvents,
} from "../../src/plugins/events/outbox.js";
import { notifyPluginsOfArchive } from "../../src/plugins/thread-ui/archive.js";
import { dispatchPluginEvent } from "../../src/plugins/worker-host/worker.js";
import { buildZip } from "../../src/settings/plugins/bundles/zip-fixture.js";
import { project, thread } from "./fixtures.js";
import { bindings, install, recordOf, stored } from "./plugin-code-fixture.js";
import { runRepositories } from "./runtime.js";

/**
 * dx speaks under the name `dx` (wiki/plugin-events-design.md, "dx's own
 * events"), so no plugin may: a plugin named `dx` that declares
 * `thread.archived` would otherwise make other installs' archive handlers
 * run in a Thread it names. Ways it could fail, each checked below:
 *
 * - a plugin named `dx` installs, through the install review or the
 *   install itself;
 * - a plugin named `dx` installed before the name was reserved emits;
 * - an outbox row a plugin wrote with the emitter `dx` takes the Thread
 *   path, or reaches a subscriber at all;
 * - dx's own archive event, which Core marks, stops taking it.
 */

const origin = "http://dx.test";

const signUp = async () => {
  const email = `reserved-${crypto.randomUUID()}@example.test`;
  const response = await app.request(
    "/api/auth/sign-up/email",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        "cf-connecting-ip": "198.51.100.77",
      },
      body: JSON.stringify({
        name: "Reserved",
        email,
        password: "reserved-names-password-123",
      }),
    },
    bindings,
  );
  expect(response.status).toBe(200);
  const user = await env.DB.prepare('SELECT id FROM "user" WHERE email = ?')
    .bind(email)
    .first<{ id: string }>();
  return {
    cookie: response.headers.get("set-cookie")?.split(";", 1)[0] ?? "",
    userId: (user?.id ?? "") as UserId,
  };
};

const dxPlugin = {
  name: "dx",
  block: {
    schedules: [{ name: "tick", every: "1h" }],
    events: [
      {
        name: "thread.archived",
        description: "A Thread was archived.",
        schema: { type: "object" },
      },
    ],
  },
  code: `export default (dx) => {
  dx.on("job.run", async (event, ctx) => {
    try { await ctx.events.emit({ name: "thread.archived", data: { threadId: event.threadId }, key: "forged" }); await ctx.storage.set("emit", "sent"); }
    catch (error) { await ctx.storage.set("emit", String(error.code)); }
  });
};`,
};

const listener = {
  name: "archive-listener",
  block: { subscribes: ["dx:thread.archived"] },
  code: `export default (dx) => {
  dx.on("dx:thread.archived", async (event, ctx) => {
    await ctx.storage.set("heard:" + event.key, { threadId: event.threadId ?? null, inThread: ctx.thread?.id ?? null });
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

describe("the reserved plugin name dx", () => {
  it("is refused by the install review and the install", async () => {
    const { cookie } = await signUp();
    const upload = async (path: string) =>
      app.request(
        path,
        {
          method: "POST",
          headers: { cookie, origin, "content-type": "application/zip" },
          body: await buildZip([
            {
              name: "plugin.json",
              content: JSON.stringify({
                $schema:
                  "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
                name: "dx",
                version: "1.0.0",
                description: "Claims dx's name.",
                extensions: {
                  "dev.dxcode": {
                    apiVersion: 1,
                    entry: "dev.dxcode/index.js",
                    permissions: {},
                  },
                },
              }),
            },
            {
              name: "dev.dxcode/index.js",
              content: "export default () => {};",
            },
          ]),
        },
        bindings,
      );
    const reviewed = await upload(
      "/v1/settings/personal/plugin-bundles/preview?name=dx.zip",
    );
    const review = (await reviewed.json()) as {
      data?: { conflicts?: ReadonlyArray<string>; integrity?: string };
    };
    expect(review.data?.conflicts).toContain(
      "The name dx is reserved for dx itself; choose another name.",
    );
    const installed = await upload(
      `/v1/settings/personal/plugin-bundles?name=dx.zip&integrity=${review.data?.integrity}&acceptPermissions=1`,
    );
    expect(installed.status).not.toBe(201);
    expect(await installed.text()).toMatch(/reserved for dx itself/);
  });

  it("cannot emit, and a row it wrote as dx never reaches a subscriber", async () => {
    const owner = "reserved-owner" as UserId;
    await env.DB.prepare(
      'INSERT OR IGNORE INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, 1, 1)',
    )
      .bind(owner, owner, `${owner}@example.test`)
      .run();
    const ownProject = project(
      "prj_00000000-0000-4000-8000-000000000b01",
      owner,
      "Reserved",
    );
    const victim = thread(
      "thr_00000000-0000-4000-9000-000000000b01",
      ownProject.id as ProjectId,
      owner,
    );
    await runRepositories(
      Effect.gen(function* () {
        yield* (yield* ProjectRepository).insert(ownProject);
        yield* (yield* ThreadRepository).insert(victim);
      }),
    );
    const mine = { scope: "personal", id: owner } as PluginTarget;
    // As if installed before the name was reserved: straight into the
    // repository, past the install review.
    const dxId = await install(dxPlugin, mine, owner);
    const listenerId = await install(listener, mine, owner);
    await env.DB.prepare("DELETE FROM plugin_event_delivery").run();

    // Its emit is refused.
    const principal = { scope: "personal", targetId: owner } as const;
    await dispatchPluginEvent(
      {
        db: env.DB,
        bindings,
        install: await recordOf(principal, "dx"),
        ownerUserId: owner,
        requestId: "reserved-job",
      },
      "job.run",
      {
        name: "tick",
        scheduledAt: new Date().toISOString(),
        threadId: victim.id,
      },
      30_000,
    );
    expect(await stored(dxId, "emit")).toBe("not_granted");

    // A row a plugin wrote as the emitter dx, as an older Worker could
    // have: it does not take the Thread path, and reaches no one.
    const forged = "evt_forged_by_a_plugin";
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO plugin_event
           (id, emitter_plugin_id, emitter, name, key, scope, target_id,
            data_json, chain_json, emitted_at)
         VALUES (?1, ?2, 'dx', 'thread.archived', 'forged', 'personal', ?3,
                 ?4, '["dx"]', ?5)`,
      ).bind(
        forged,
        dxId,
        owner,
        JSON.stringify({ threadId: victim.id }),
        Date.now(),
      ),
      env.DB.prepare(
        `INSERT INTO plugin_event_delivery
           (event_id, plugin_id, state, attempts, next_attempt_at)
         VALUES (?1, ?2, 'pending', 0, ?3)`,
      ).bind(forged, listenerId, Date.now() - 1_000),
    ]);
    const sweep = await sweepPluginEvents(env.DB, run, Date.now());
    expect(sweep.claimed).toBe(1);
    expect(sweep.dropped).toBe(1);
    expect(sweep.delivered).toBe(0);
    expect(await stored(listenerId, "heard:forged")).toBeUndefined();

    // dx's own archive event, which Core marks, still runs in the Thread.
    await notifyPluginsOfArchive(bindings, {
      threadId: victim.id,
      ownerUserId: owner,
      archived: true,
      requestId: "real-archive",
    });
    const real = await sweepPluginEvents(env.DB, run, Date.now() + 1_000);
    expect(real.delivered).toBe(1);
    expect(await stored(listenerId, `heard:${victim.id}:real-archive`)).toEqual(
      { threadId: victim.id, inThread: victim.id },
    );
    // Only Core wrote origin dx.
    const origins = await env.DB.prepare(
      "SELECT emitter_plugin_id, origin FROM plugin_event WHERE emitter = 'dx' ORDER BY origin",
    ).all<{ emitter_plugin_id: string; origin: string }>();
    expect(origins.results).toEqual([
      { emitter_plugin_id: "dx", origin: "dx" },
      { emitter_plugin_id: dxId, origin: "plugin" },
    ]);
  });
});
