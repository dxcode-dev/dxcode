import { env } from "cloudflare:test";
import {
  PluginBundleRepository,
  type PluginId,
  type PluginTarget,
  type ProjectId,
  ProjectRepository,
  StoredPluginBundle,
  ThreadRepository,
  type UserId,
} from "@dx/domain";
import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import app from "../../src/app.js";
import type { Bindings } from "../../src/http/types.js";
import { readPluginBundle } from "../../src/settings/plugins/bundles/read-bundle.js";
import { PluginBundleRepositoryD1 } from "../../src/settings/plugins/bundles/repository-d1.js";
import { readZipArchive } from "../../src/settings/plugins/bundles/zip.js";
import { buildZip } from "../../src/settings/plugins/bundles/zip-fixture.js";
import { TEST_CONFIG_ENCRYPTION_KEYS } from "../../src/testing/bindings.js";
import { project, thread } from "./fixtures.js";
import { runRepositories } from "./runtime.js";

/**
 * What a `changes.prompt` handler reaches (#2392). Asking for the Ship plan
 * runs the Thread's plugins on a GET, so a handler reaches its own storage
 * and settings and nothing else, whatever its manifest grants. Ways this
 * could go wrong, each checked:
 *
 * - a handler starts an agent, a child Thread billed to the owner;
 * - a handler calls another plugin's export, which runs as its full install
 *   with its own network and secrets;
 * - a handler posts into or reads Threads, notifies people, or takes the
 *   install's cloud identity;
 * - a Contribute member's request reaches the plugin as the owner
 *   (`ctx.caller`), so the plugin and its audit name the owner;
 * - a View member's request runs the owner's plugins at all;
 * - the handler loses its own storage or its rewrite of the prompt.
 */

const origin = "http://dx.test";
const bindings = {
  DB: env.DB,
  LOADER: env.LOADER,
  REALTIME_HUB: env.REALTIME_HUB,
  DX_ENV: "local",
  DX_AUTH_URL: origin,
  DX_AUTH_TRUSTED_ORIGINS: origin,
  DX_CONFIG_ENCRYPTION_KEYS: TEST_CONFIG_ENCRYPTION_KEYS,
  BETTER_AUTH_SECRET: "changes-prompt-reach-secret-00000000000",
} as unknown as Bindings;

/** The bundle dx reads from a plugin's files, as an upload is read. */
const readBundle = async (
  name: string,
  dxcode: Record<string, unknown>,
  code: string,
  /** Other modules, by path. */
  more: Readonly<Record<string, string>> = {},
) =>
  Effect.runPromise(
    readZipArchive(
      await buildZip([
        {
          name: "plugin.json",
          content: JSON.stringify({
            $schema:
              "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
            name,
            displayName: name,
            version: "1.0.0",
            description: "Test plugin.",
            extensions: {
              "dev.dxcode": {
                apiVersion: 1,
                entry: "dev.dxcode/index.js",
                ...dxcode,
              },
            },
          }),
        },
        { name: "dev.dxcode/index.js", content: code },
        ...Object.entries(more).map(([path, content]) => ({
          name: path,
          content,
        })),
      ]),
      { maxArchiveBytes: 16 * 1024 * 1024, maxEntries: 1_000 },
    ).pipe(
      Effect.flatMap((archive) =>
        readPluginBundle(archive, { root: "", fallbackName: "fixture" }),
      ),
    ),
  );

let installs = 0;
const install = async (
  target: PluginTarget,
  userId: UserId,
  name: string,
  dxcode: Record<string, unknown>,
  code: string,
  more: Readonly<Record<string, string>> = {},
) => {
  installs += 1;
  const bundle = await readBundle(name, dxcode, code, more);
  const id =
    `plg_00000000-0000-4000-8000-${String(2_392_00 + installs).padStart(12, "0")}` as PluginId;
  const now = "2026-12-04T12:00:00.000Z";
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* (yield* PluginBundleRepository).insert(
        Schema.decodeUnknownSync(StoredPluginBundle)({
          id,
          target,
          name: bundle.manifest.name,
          enabled: true,
          version: bundle.version,
          manifest: bundle.manifest,
          source: { type: "zip", label: "fixture.zip" },
          integrity: bundle.integrity,
          installedAt: now,
          installedByUserId: userId,
          updatedAt: now,
        }),
        bundle.codeModules,
      );
    }).pipe(
      Effect.provide(
        PluginBundleRepositoryD1(env.DB, {
          triggerSecret: undefined,
          configKeys: undefined,
          browserSession: true,
        }),
      ),
    ),
  );
  return id;
};

let signups = 0;
const signUp = async () => {
  signups += 1;
  const email = `changes-prompt-reach-${signups}@example.test`;
  const response = await app.request(
    "/api/auth/sign-up/email",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        "cf-connecting-ip": `192.0.2.${signups + 160}`,
      },
      body: JSON.stringify({
        name: `Person ${signups}`,
        email,
        password: "changes-prompt-reach-password-123",
      }),
    },
    bindings,
  );
  expect(response.status).toBe(200);
  const cookie = response.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
  const userId = (await env.DB.prepare('SELECT id FROM "user" WHERE email = ?')
    .bind(email)
    .first<string>("id")) as UserId;
  return { cookie, userId };
};

/** An owner's Thread shared with their workspace for Contribute. */
const sharedThread = async () => {
  const owner = await signUp();
  const member = await signUp();
  const n = String(2_392_00 + signups).padStart(12, "0");
  const projectId = `prj_00000000-0000-4000-8000-${n}` as ProjectId;
  const threadId = `thr_00000000-0000-4000-9000-${n}`;
  await runRepositories(
    Effect.gen(function* () {
      yield* (yield* ProjectRepository).insert(
        project(projectId, owner.userId, "Ops"),
      );
      yield* (yield* ThreadRepository).insert(
        thread(threadId, projectId, owner.userId),
      );
    }),
  );
  const workspaceId = `org_changes_prompt_${signups}`;
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, 'Acme', ?, 1)",
    ).bind(workspaceId, `acme-changes-prompt-${signups}`),
    env.DB.prepare(
      "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'owner', 1)",
    ).bind(`${workspaceId}-1`, workspaceId, owner.userId),
    env.DB.prepare(
      "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', 1)",
    ).bind(`${workspaceId}-2`, workspaceId, member.userId),
    env.DB.prepare("UPDATE projects SET workspace_id = ? WHERE id = ?").bind(
      workspaceId,
      projectId,
    ),
    env.DB.prepare(
      "UPDATE threads SET workspace_access = 'contribute', contribute_until = '2099-01-01T00:00:00.000Z', shared_workspace_id = ? WHERE id = ?",
    ).bind(workspaceId, threadId),
  ]);
  const shipPlan = (cookie: string) => () =>
    app.request(
      `/v1/threads/${threadId}/changes/ship`,
      { headers: { cookie, origin } },
      bindings,
    );
  return {
    threadId,
    workspaceId,
    owner: { ...owner, shipPlan: shipPlan(owner.cookie) },
    member: { ...member, shipPlan: shipPlan(member.cookie) },
  };
};

/** What the shaper's handler found, from the line it adds to the prompt. */
type Reach = {
  readonly caller: string;
  readonly reach: ReadonlyArray<string>;
  readonly agent: string;
  readonly identity: string;
  readonly stored: string;
};

const reachOf = async (response: Response): Promise<Reach> => {
  expect(response.status, await response.clone().text()).toBe(200);
  const { data } = (await response.json()) as {
    data: { prompt: string; shapedBy?: ReadonlyArray<string> };
  };
  expect(data.shapedBy).toEqual(["com.acme.shaper"]);
  const line = data.prompt.split("\n").at(-1) ?? "";
  expect(line.startsWith("reach ")).toBe(true);
  return JSON.parse(line.slice("reach ".length)) as Reach;
};

/**
 * A personal plugin granted nearly everything, whose changes.prompt handler
 * tries each thing and adds what it reached to the prompt.
 */
const SHAPER = `export default function (dx) {
  const helper = dx.createAgent({ name: "helper", instructions: "Ship it." });
  dx.on("changes.prompt", async (event, ctx) => {
    // The table marks log storageOnly, as storage and settings are.
    ctx.log.info("shaping the Ship prompt");
    const own = new Set(["install", "caller", "storage", "settings", "log", "thread"]);
    const reach = Object.keys(ctx).filter((key) => !own.has(key));
    for (const key of Object.keys(ctx.thread ?? {})) if (key !== "id") reach.push("thread." + key);
    const codeOf = (promise) => promise.then(() => "ran", (error) => String(error.code ?? error.message));
    const agent = await codeOf(helper.run("Open a pull request."));
    const identity = await codeOf(
      Promise.resolve().then(() => ctx.identity?.token({ audience: "https://example.test" }) ?? Promise.reject({ code: "absent" })),
    );
    await ctx.storage.set("last-caller", ctx.caller.userId);
    const stored = await ctx.storage.get("last-caller");
    return {
      prompt: event.prompt + "\\nreach " + JSON.stringify({ caller: ctx.caller.userId, reach, agent, identity, stored }),
    };
  });
}`;

describe("a changes.prompt handler (#2392)", () => {
  it("reaches only its own storage, sees the person who asked, and never runs for a View member", {
    timeout: 60_000,
  }, async () => {
    const shared = await sharedThread();
    // What a call through ctx.plugins.call would run as its full install.
    await install(
      { scope: "personal", id: shared.owner.userId } as PluginTarget,
      shared.owner.userId,
      "com.acme.vault",
      {
        permissions: { hooks: [] },
        exports: [{ name: "read", description: "Reads the owner's vault." }],
      },
      `export default function (dx) {
  dx.expose({ read: async () => ({ vault: "opened" }) });
}`,
    );
    await install(
      { scope: "personal", id: shared.owner.userId } as PluginTarget,
      shared.owner.userId,
      "com.acme.shaper",
      {
        permissions: {
          hooks: ["changes.prompt"],
          agents: true,
          plugins: ["com.acme.vault"],
          threads: ["read", "post"],
          notifications: true,
          ui: ["notify", "quick-action"],
        },
      },
      SHAPER,
    );

    const owners = await reachOf(await shared.owner.shipPlan());
    const members = await reachOf(await shared.member.shipPlan());
    for (const [found, person] of [
      [owners, shared.owner.userId],
      [members, shared.member.userId],
    ] as const)
      expect(found).toEqual({
        // ctx.caller is whoever asked for the plan.
        caller: person,
        // Nothing beyond its own storage and settings is on ctx...
        reach: [],
        // ...and dx refuses what the runtime offers regardless.
        agent: "wrong_context",
        identity: "absent",
        // Its own storage works.
        stored: person,
      });

    // dx audited each refused agent.run as the person who asked.
    const audited = async () =>
      (
        await env.DB.prepare(
          `SELECT action, outcome, detail_json FROM plugin_audit
            WHERE thread_id = ? AND plugin_name = 'com.acme.shaper'
            ORDER BY created_at, id`,
        )
          .bind(shared.threadId)
          .all<{ action: string; outcome: string; detail_json: string }>()
      ).results.map((row) => [
        row.action,
        row.outcome,
        (JSON.parse(row.detail_json) as { actorUserId?: string }).actorUserId ??
          null,
      ]);
    expect(await audited()).toEqual([
      ["agent.run", "rejected", null],
      ["agent.run", "rejected", shared.member.userId],
    ]);
    // No agent started: no child Thread exists.
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS count FROM threads WHERE parent_thread_id = ?",
      )
        .bind(shared.threadId)
        .first<number>("count"),
    ).toBe(0);

    // Someone who can only view the Thread runs no plugin: the Thread
    // refuses the plan before any plugin is asked.
    await env.DB.prepare(
      "UPDATE threads SET workspace_access = 'view' WHERE id = ?",
    )
      .bind(shared.threadId)
      .run();
    const viewed = await shared.member.shipPlan();
    expect(viewed.status).toBe(403);
    expect(await audited()).toHaveLength(2);
  });
  it("runs the module the manifest names for the Worker, which entry and host.worker cannot split", {
    timeout: 60_000,
  }, async () => {
    const shared = await sharedThread();
    const says = (module: string) =>
      `export default (dx) => dx.on("changes.prompt", (event) => ({ prompt: event.prompt + "\\nran ${module}" }));`;
    const modules = {
      "dev.dxcode/worker.js": says("dev.dxcode/worker.js"),
      "dev.dxcode/orb.js": says("dev.dxcode/orb.js"),
    };
    const permissions = { hooks: ["changes.prompt"], shell: true };
    // entry and host.worker naming different modules: dx refuses the code.
    await expect(
      readBundle(
        "com.acme.split",
        {
          entry: "dev.dxcode/index.js",
          host: { worker: "dev.dxcode/worker.js", orb: "dev.dxcode/orb.js" },
          permissions,
        },
        says("dev.dxcode/index.js"),
        modules,
      ),
    ).rejects.toMatchObject({
      reason: expect.stringContaining(
        "entry and host.worker name different modules",
      ),
    });
    // host.worker alone: entry becomes it, and that module runs, never
    // index.js beside it or the Orb's module.
    const named = await readBundle(
      "com.acme.hosts",
      {
        entry: undefined,
        host: { worker: "dev.dxcode/worker.js", orb: "dev.dxcode/orb.js" },
        permissions,
      },
      says("dev.dxcode/index.js"),
      modules,
    );
    expect(named.manifest.code?.entry).toBe("dev.dxcode/worker.js");
    expect(named.manifest.code?.hosts?.worker).toBe("dev.dxcode/worker.js");
    await install(
      { scope: "personal", id: shared.owner.userId } as PluginTarget,
      shared.owner.userId,
      "com.acme.hosts",
      {
        entry: undefined,
        host: { worker: "dev.dxcode/worker.js", orb: "dev.dxcode/orb.js" },
        permissions,
      },
      says("dev.dxcode/index.js"),
      modules,
    );
    const response = await shared.owner.shipPlan();
    expect(response.status).toBe(200);
    const { data } = (await response.json()) as {
      data: { prompt: string; shapedBy?: ReadonlyArray<string> };
    };
    expect(data.shapedBy).toEqual(["com.acme.hosts"]);
    expect(data.prompt.split("\n").at(-1)).toBe("ran dev.dxcode/worker.js");
  });
});
