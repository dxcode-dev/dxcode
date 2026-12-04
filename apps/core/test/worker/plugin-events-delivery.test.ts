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
  type RunPluginEvent,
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
 * The architecture Thread's review of step 5, findings 2 to 6, each with its
 * check (wiki/plugin-events-design.md):
 *
 * 2. A delivery runs twice at once when it starts late in a sweep and
 *    outlives the lease the sweep set for all its rows.
 * 3. A claim reads every row a subscriber had in the last 7 days.
 * 4. A manifest stored in an old form (`permissions.events`, a hook list
 *    with `thread.archived`, an export's `inputSchema`) stops working.
 * 5. A plugin with a program and function code, installed with
 *    `thread.archived` as a hook, never hears it: it went to the program.
 * 6. A workspace install stops hearing events when its installer leaves.
 */

const sha256 = async (value: string) =>
  Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
    ),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");

let seq = 0;
const user = async (id: string) => {
  await env.DB.prepare(
    'INSERT OR IGNORE INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, 1, 1)',
  )
    .bind(id, id, `${id}@example.test`)
    .run();
  return id as UserId;
};

/** A Thread the person owns. */
const ownThread = async (owner: UserId) => {
  seq += 1;
  const suffix = String(seq).padStart(12, "0");
  const ownProject = project(
    `prj_00000000-0000-4000-8000-${suffix}`,
    owner,
    "Delivery",
  );
  const own = thread(
    `thr_00000000-0000-4000-9000-${suffix}`,
    ownProject.id as ProjectId,
    owner,
  );
  await runRepositories(
    Effect.gen(function* () {
      yield* (yield* ProjectRepository).insert(ownProject);
      yield* (yield* ThreadRepository).insert(own);
    }),
  );
  return own.id;
};

/**
 * A version stored as an older Worker wrote it, straight into D1: the code
 * layer is the JSON given, not what today's reader would write.
 */
const storeOld = async (
  owner: UserId,
  name: string,
  code: Readonly<Record<string, unknown>>,
  source: string,
) => {
  seq += 1;
  const pluginId = `plg_00000000-0000-4000-8000-${String(800 + seq).padStart(12, "0")}`;
  const entry = "dev.dxcode/index.js";
  const moduleIntegrity = await sha256(source);
  const integrity = await sha256(`${name}:${moduleIntegrity}`);
  const version = `1.0.0+${integrity.slice(0, 12)}`;
  const manifest = {
    format: "agent-plugins",
    name,
    displayName: name,
    description: "Stored in an old form.",
    version: "1.0.0",
    skills: [],
    mcpServers: [],
    code: {
      apiVersion: 1,
      host: "worker",
      entry,
      modules: [
        {
          path: entry,
          bytes: new TextEncoder().encode(source).byteLength,
          integrity: moduleIntegrity,
        },
      ],
      settings: [],
      ...code,
    },
    skipped: [],
  };
  const at = "2026-12-01T00:00:00.000Z";
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO trusted_plugin (id, scope, target_id, name, enabled, active_version,
         health_status, created_at, updated_at, kind)
       VALUES (?, 'personal', ?, ?, 1, ?, 'unchecked', ?, ?, 'bundle')`,
    ).bind(pluginId, owner, name, version, at, at),
    env.DB.prepare(
      `INSERT INTO trusted_plugin_version (plugin_id, version, manifest_json, grants_json,
         source_json, integrity, trusted, trusted_at, trusted_by_user_id)
       VALUES (?, ?, ?, '{}', ?, ?, 1, ?, ?)`,
    ).bind(
      pluginId,
      version,
      JSON.stringify(manifest),
      JSON.stringify({ type: "zip", label: "old.zip" }),
      integrity,
      at,
      owner,
    ),
    env.DB.prepare(
      `INSERT INTO trusted_plugin_file (plugin_id, version, path, media_type, content,
         size_bytes, integrity)
       VALUES (?, ?, ?, 'text/javascript', ?, ?, ?)`,
    ).bind(
      pluginId,
      version,
      entry,
      source,
      new TextEncoder().encode(source).byteLength,
      moduleIntegrity,
    ),
  ]);
  return pluginId;
};

/** An event a plugin emitted, and its deliveries, written as emit writes them. */
const queue = async (
  input: {
    readonly emitter: string;
    readonly name: string;
    readonly key: string;
    readonly scope: "workspace" | "personal";
    readonly targetId: string;
    readonly data: unknown;
    readonly emittedAt: number;
  },
  subscribers: ReadonlyArray<string>,
) => {
  const id = `evt_${crypto.randomUUID()}`;
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO plugin_event (id, emitter_plugin_id, emitter, name, key, scope, target_id,
         data_json, chain_json, emitted_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
    ).bind(
      id,
      `plg_emitter-${input.emitter}`,
      input.emitter,
      input.name,
      input.key,
      input.scope,
      input.targetId,
      JSON.stringify(input.data),
      JSON.stringify([input.emitter]),
      input.emittedAt,
    ),
    ...subscribers.map((pluginId) =>
      env.DB.prepare(
        `INSERT INTO plugin_event_delivery (event_id, plugin_id, state, attempts, next_attempt_at)
         VALUES (?1, ?2, 'pending', 0, ?3)`,
      ).bind(id, pluginId, input.emittedAt),
    ),
  ]);
  return id;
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

const listener = (name: string, subscription: string) => ({
  name,
  block: { subscribes: [subscription] },
  code: `export default (dx) => {
  dx.on(${JSON.stringify(subscription)}, async (event, ctx) => ctx.storage.set("heard:" + event.key, true));
};`,
});

describe("delivering events, after the review of step 5", () => {
  it("2: renews the lease as a try starts, so a later sweep does not run it twice", async () => {
    await env.DB.prepare("DELETE FROM plugin_event_delivery").run();
    const owner = await user("delivery-lease");
    const subscriber = await install(
      listener("lease-listener", "src:ping.sent"),
      { scope: "personal", id: owner } as PluginTarget,
      owner,
    );
    const t0 = Date.now();
    for (const key of ["a", "b", "c", "d"])
      await queue(
        {
          emitter: "src",
          name: "ping.sent",
          key,
          scope: "personal",
          targetId: owner,
          data: {},
          emittedAt: t0 - 1_000,
        },
        [subscriber],
      );
    let time = t0;
    const runs = new Map<string, number>();
    const gates = new Map<string, () => void>();
    const started = new Map<string, () => void>();
    // The first three hold their slots; the fourth waits in the sweep's
    // queue, behind them, and starts late.
    const slow: RunPluginEvent = async (_install, envelope) => {
      runs.set(envelope.key, (runs.get(envelope.key) ?? 0) + 1);
      started.get(envelope.key)?.();
      await new Promise<void>((release) => gates.set(envelope.key, release));
    };
    const first = sweepPluginEvents(env.DB, slow, t0, () => time);
    while (gates.size < 3) await new Promise((r) => setTimeout(r, 10));
    // The one that waits in the sweep's queue, behind the three that run.
    const late = ["a", "b", "c", "d"].find((key) => !gates.has(key)) as string;
    const lateStarted = new Promise<void>((resolve) =>
      started.set(late, resolve),
    );
    const early = [...gates.keys()];
    const sweepLease = (
      await env.DB.prepare(
        "SELECT max(next_attempt_at) AS lease FROM plugin_event_delivery",
      ).first<{ lease: number }>()
    )?.lease as number;
    // Just before that lease ends, the three finish and the fourth starts.
    time = sweepLease - 1_000;
    for (const key of early) gates.get(key)?.();
    await lateStarted;
    // A sweep after the lease the first sweep set claims nothing: the
    // fourth's lease was renewed when it started.
    const later = await sweepPluginEvents(
      env.DB,
      slow,
      sweepLease + 1,
      () => sweepLease + 1,
    );
    expect(later.claimed).toBe(0);
    expect(runs.get(late)).toBe(1);
    gates.get(late)?.();
    const done = await first;
    expect(done.delivered).toBe(4);
    expect([...runs.values()]).toEqual([1, 1, 1, 1]);
  });

  it("3: a claim reads near the rows it claims, not every row the subscriber had", async () => {
    await env.DB.prepare("DELETE FROM plugin_event_delivery").run();
    const owner = await user("delivery-reads");
    const subscriber = await install(
      listener("reads-listener", "src:ping.sent"),
      { scope: "personal", id: owner } as PluginTarget,
      owner,
    );
    const now = Date.now();
    const finished = [];
    for (let index = 0; index < 1_000; index += 1)
      finished.push(
        env.DB.prepare(
          `INSERT INTO plugin_event_delivery (event_id, plugin_id, state, attempts,
             next_attempt_at, finished_at)
           VALUES (?1, ?2, 'delivered', 1, ?3, ?3)`,
        ).bind(`evt_done_${index}`, subscriber, now - 60_000),
      );
    await env.DB.batch(finished);
    await queue(
      {
        emitter: "src",
        name: "ping.sent",
        key: "one",
        scope: "personal",
        targetId: owner,
        data: {},
        emittedAt: now - 1_000,
      },
      [subscriber],
    );
    const sweep = await sweepPluginEvents(env.DB, run, now);
    expect(sweep.claimed).toBe(1);
    expect(sweep.delivered).toBe(1);
    console.log(
      `PLUGIN_EVENTS_CLAIM_ROWS ${JSON.stringify({ finishedRowsForSubscriber: 1_000, claimed: sweep.claimed, rowsRead: sweep.rowsRead })}`,
    );
    expect(sweep.rowsRead).toBeLessThan(20);
  });

  it("4: manifests stored in the old forms still run", async () => {
    await env.DB.prepare("DELETE FROM plugin_event_delivery").run();
    const owner = await user("delivery-old-forms");
    const threadId = await ownThread(owner);
    const oldId = await storeOld(
      owner,
      "old-forms",
      {
        // The hook list's name before #2982, with a hook that became one
        // of dx's events in #3000.
        permissions: {
          events: ["job.run", "thread.archived"],
          network: [],
          secrets: [],
          tools: [],
          ai: false,
        },
        schedules: [{ name: "tick", every: "1h" }],
        // input's name before #2996.
        exports: [
          {
            name: "echo",
            description: "Echoes a word.",
            inputSchema: {
              type: "object",
              required: ["word"],
              properties: { word: { type: "string" } },
            },
          },
        ],
      },
      `export default (dx) => {
  dx.on("job.run", async (event, ctx) => ctx.storage.set("ran", true));
  dx.on("thread.archived", async (event, ctx) => ctx.storage.set("archived:" + event.threadId, true));
  dx.expose({ echo: async (args) => ({ echoed: args.word }) });
};`,
    );
    const caller = await install(
      {
        name: "old-forms-caller",
        block: {
          schedules: [{ name: "tick", every: "1h" }],
          permissions: { plugins: ["old-forms"] },
        },
        code: `export default (dx) => {
  dx.on("job.run", async (event, ctx) => {
    const out = [];
    for (const args of [{ word: "hi" }, {}]) {
      try { out.push(await ctx.plugins.call("old-forms", "echo", args)); }
      catch (error) { out.push(String(error.code)); }
    }
    await ctx.storage.set("answers", out);
  });
};`,
      },
      { scope: "personal", id: owner } as PluginTarget,
      owner,
    );
    const principal = { scope: "personal", targetId: owner } as const;
    // permissions.events is read as hooks: job.run runs.
    await runJob(await recordOf(principal, "old-forms"), owner, []);
    expect(await stored(oldId, "ran")).toBe(true);
    // inputSchema is read as input: a good call answers, a bad one is refused.
    await runJob(await recordOf(principal, "old-forms-caller"), owner, []);
    expect(await stored(caller, "answers")).toEqual([
      { echoed: "hi" },
      "bad-input",
    ]);
    // thread.archived in the old hook list is heard as dx's event.
    await notifyPluginsOfArchive(bindings, {
      threadId,
      ownerUserId: owner,
      archived: true,
      requestId: "old-forms-archive",
    });
    const sweep = await sweepPluginEvents(env.DB, run, Date.now());
    expect(sweep.delivered).toBe(1);
    expect(await stored(oldId, `archived:${threadId}`)).toBe(true);
  });

  it("5: a plugin with a program and function code, installed before #3000, hears thread.archived in its function code", async () => {
    await env.DB.prepare("DELETE FROM plugin_event_delivery").run();
    const owner = await user("delivery-program");
    const threadId = await ownThread(owner);
    const pluginId = await storeOld(
      owner,
      "program-and-function",
      {
        permissions: {
          hooks: ["thread.archived"],
          network: [],
          secrets: [],
          tools: [],
          ai: false,
        },
        service: { run: "node server.js", orb: "shared", keepRunning: false },
      },
      `export default (dx) => {
  dx.on("thread.archived", async (event, ctx) => ctx.storage.set("archived:" + event.threadId, true));
};`,
    );
    const programCalls: Array<string> = [];
    const withProgram = runPluginEvent(env.DB, {
      dispatch: (dependencies, name, envelope, timeoutMs) =>
        dispatchPluginEvent(
          { db: env.DB, bindings, ...dependencies },
          name,
          envelope,
          timeoutMs,
        ),
      callProgram: async (_install, request) => {
        programCalls.push(request.path);
        return { ok: false, message: "The program is asleep." };
      },
    });
    await notifyPluginsOfArchive(bindings, {
      threadId,
      ownerUserId: owner,
      archived: true,
      requestId: "program-archive",
    });
    const sweep = await sweepPluginEvents(env.DB, withProgram, Date.now());
    expect(sweep.delivered).toBe(1);
    expect(programCalls).toEqual([]);
    expect(await stored(pluginId, `archived:${threadId}`)).toBe(true);
  });

  it("6: a workspace install hears events after its installer leaves the workspace", async () => {
    await env.DB.prepare("DELETE FROM plugin_event_delivery").run();
    const installer = await user("delivery-installer");
    const workspace = "org_delivery_left";
    await env.DB.batch([
      env.DB.prepare(
        "INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, 'Left', 'delivery-left', 1)",
      ).bind(workspace),
      env.DB.prepare(
        "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES ('mem_delivery_left', ?, ?, 'owner', 1)",
      ).bind(workspace, installer),
    ]);
    const subscriber = await install(
      listener("left-listener", "src:ping.sent"),
      { scope: "workspace", id: workspace } as PluginTarget,
      installer,
    );
    await env.DB.prepare(
      "DELETE FROM member WHERE id = 'mem_delivery_left'",
    ).run();
    await queue(
      {
        emitter: "src",
        name: "ping.sent",
        key: "after-leaving",
        scope: "workspace",
        targetId: workspace,
        data: {},
        emittedAt: Date.now() - 1_000,
      },
      [subscriber],
    );
    const sweep = await sweepPluginEvents(env.DB, run, Date.now());
    expect(sweep.delivered).toBe(1);
    expect(await stored(subscriber, "heard:after-leaving")).toBe(true);
  });

  it("6: a failed delivery is audited, as the install when no person stands behind it", async () => {
    await env.DB.prepare("DELETE FROM plugin_event_delivery").run();
    const installer = await user("delivery-nobody");
    const workspace = "org_delivery_nobody";
    await env.DB.batch([
      env.DB.prepare(
        "INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, 'Nobody', 'delivery-nobody', 1)",
      ).bind(workspace),
      env.DB.prepare(
        "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES ('mem_delivery_nobody', ?, ?, 'owner', 1)",
      ).bind(workspace, installer),
    ]);
    const subscriber = await install(
      listener("nobody-listener", "src:ping.sent"),
      { scope: "workspace", id: workspace } as PluginTarget,
      installer,
    );
    // The installer leaves: no person stands behind the install now.
    await env.DB.prepare(
      "DELETE FROM member WHERE id = 'mem_delivery_nobody'",
    ).run();
    // Emitted long ago: dx gives up instead of starting a try.
    await queue(
      {
        emitter: "src",
        name: "ping.sent",
        key: "given-up",
        scope: "workspace",
        targetId: workspace,
        data: {},
        emittedAt: Date.now() - 2 * 3_600_000,
      },
      [subscriber],
    );
    const sweep = await sweepPluginEvents(env.DB, run, Date.now());
    expect(sweep.failed).toBe(1);
    const row = await env.DB.prepare(
      `SELECT owner_user_id, outcome, detail_json FROM plugin_audit
        WHERE plugin_id = ?1 AND action = 'event.deliver'`,
    )
      .bind(subscriber)
      .first<{ owner_user_id: string; outcome: string; detail_json: string }>();
    expect(row?.owner_user_id).toBe(subscriber);
    expect(row?.outcome).toBe("failed");
    expect(JSON.parse(row?.detail_json ?? "{}")).toMatchObject({
      actor: "install",
    });
  });
});
