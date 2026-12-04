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
import { describe, expect, it, vi } from "vitest";
import app from "../../src/app.js";
import type { Bindings } from "../../src/http/types.js";
import {
  listOwnerCodePluginInstalls,
  resolveThreadCodePlugins,
} from "../../src/plugins/worker-host/resolve.js";
import { deliverCodePluginTrigger } from "../../src/plugins/worker-host/triggers.js";
import { callPluginTool } from "../../src/plugins/worker-host/worker.js";
import { readPluginBundle } from "../../src/settings/plugins/bundles/read-bundle.js";
import { PluginBundleRepositoryD1 } from "../../src/settings/plugins/bundles/repository-d1.js";
import { readZipArchive } from "../../src/settings/plugins/bundles/zip.js";
import {
  buildZip,
  type FixtureEntry,
} from "../../src/settings/plugins/bundles/zip-fixture.js";
import {
  TEST_CONFIG_ENCRYPTION_KEYS,
  TEST_RUNNER_PROFILE_CATALOG,
} from "../../src/testing/bindings.js";
import { createThreadTools } from "../../src/threads/agent-tools.js";
import { Threads } from "../../src/threads/threads.js";
import { project, thread } from "./fixtures.js";
import { runRepositories } from "./runtime.js";

/**
 * Plugin calls and Thread types, end to end through real Dynamic Workers
 * and dx's HTTP routes. What can go wrong, and where each case is checked:
 *
 * Calls (`ctx.plugins.call`):
 * - a call succeeds without `permissions.plugins` naming the callee.
 * - a call reaches a plugin that is not installed, or is off.
 * - a call reaches a function the callee's manifest does not export.
 * - a personal plugin's call to a workspace plugin is refused for a tier.
 * - a call loops back into the chain (A → B → A), or chains forever.
 * - the callee runs with the caller's permissions, not its own.
 * - a call, allowed or refused, leaves no audit row.
 * - the refusal reaches the caller's code without its code.
 *
 * Thread types (a view described as data with `show: ["app"]`): a Thread
 * starts as a type its owner's plugins do not offer; the type changes after
 * creation; a Thread whose type's plugin is turned off, or that is archived,
 * shows a failing view instead of "unavailable"; a plugin's
 * `ctx.threads.create({ type })` starts a type that is not one of its own
 * app views.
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
  BETTER_AUTH_SECRET: "plugin-views-secret-00000000000000000",
  // A blank Thread's model routing: Workers AI serves the default mode.
  AI: { run: async () => ({}) },
  DX_RUNNER_PROFILE_CATALOG: TEST_RUNNER_PROFILE_CATALOG,
} as unknown as Bindings;

/** A view described as data: the incident room and the board. */
const VIEW = JSON.stringify({
  title: "Incident",
  state: { severity: "none" },
  parts: [{ type: "stat", label: "Severity", bind: "severity" }],
});

/**
 * An incident plugin: a room view that is a Thread type, a board view that
 * is only a page, exports, and a webhook that starts Threads.
 */
const incidentCode = `
export default function (dx) {
  dx.on("trigger.received", async (event, ctx) =>
    ctx.threads.create({ prompt: "Incident " + event.deliveryId, title: event.data.title ?? "Incident", ...(event.data.type === undefined ? {} : { type: event.data.type }) }),
  );
  dx.expose({
    async status(args, ctx) {
      return {
        severity: "sev2",
        args,
        calledBy: ctx.calledBy?.plugin ?? null,
        // Its own grants: incident has no network permission.
        fetch: typeof ctx.fetch,
        setting: (await ctx.settings.get()).region ?? null,
      };
    },
    secret() { return "not exported"; },
  });
  dx.registerTool({
    name: "loop_back",
    description: "Calls deploy, which calls incident again.",
    execute: async (_input, ctx) => ctx.plugins.call("deploy", "ping", {}).catch((error) => ({ name: error.name, code: error.code, message: error.message })),
  });
}
`;

const deployCode = `
export default function (dx) {
  const attempt = (ctx, plugin, fn, args) =>
    ctx.plugins.call(plugin, fn, args).then(
      (value) => ({ ok: value }),
      (error) => ({ name: error.name, code: error.code, message: error.message }),
    );
  dx.expose({
    async ping(_args, ctx) {
      return attempt(ctx, "incident", "status", { from: "ping" });
    },
  });
  dx.registerTool({
    name: "deploy",
    description: "Deploys, asking other plugins first.",
    async execute(_input, ctx) {
      return {
        allowed: await attempt(ctx, "incident", "status", { service: "api" }),
        notExported: await attempt(ctx, "incident", "secret", {}),
        notPermitted: await attempt(ctx, "secrets", "get", {}),
        notInstalled: await attempt(ctx, "ghost", "run", {}),
        workspacePlugin: await attempt(ctx, "cloud", "provision", {}),
        hasFetch: typeof ctx.fetch,
      };
    },
  });
}
`;

const cloudCode = `
export default function (dx) {
  dx.expose({ provision: () => ({ provisioned: true }) });
}
`;

const manifest = (
  name: string,
  dxcode: Record<string, unknown>,
): ReadonlyArray<FixtureEntry> => [
  {
    name: "plugin.json",
    content: JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
      name,
      displayName: `${name[0]?.toUpperCase()}${name.slice(1)}`,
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
];

const incidentFiles = (extra: Record<string, unknown> = {}) => [
  ...manifest("incident", {
    permissions: {
      events: ["trigger.received"],
      network: ["status.example.com"],
      plugins: ["deploy"],
      threads: ["create"],
    },
    settings: [{ key: "region", label: "Region", default: "eu" }],
    views: [
      {
        id: "room",
        title: "Incident room",
        icon: "lucide:siren",
        file: "views/incident.json",
        show: ["app"],
      },
      {
        id: "board",
        title: "Incidents",
        file: "views/incident.json",
        show: ["page"],
      },
    ],
    exports: [{ name: "status", description: "The incident's status." }],
    ...extra,
  }),
  { name: "dev.dxcode/index.js", content: incidentCode },
  { name: "views/incident.json", content: VIEW },
];

const deployFiles = (extra: Record<string, unknown> = {}) => [
  ...manifest("deploy", {
    permissions: {
      events: [],
      plugins: ["incident", "cloud", "ghost"],
    },
    exports: [{ name: "ping", description: "Pings incident." }],
    ...extra,
  }),
  { name: "dev.dxcode/index.js", content: deployCode },
];

const cloudFiles = () => [
  ...manifest("cloud", {
    permissions: { events: [] },
    exports: [{ name: "provision", description: "Provisions." }],
  }),
  { name: "dev.dxcode/index.js", content: cloudCode },
];

let installs = 0;
const install = async (
  target: PluginTarget,
  userId: UserId,
  entries: ReadonlyArray<FixtureEntry>,
) => {
  installs += 1;
  const bundle = await Effect.runPromise(
    readZipArchive(await buildZip(entries), {
      maxArchiveBytes: 16 * 1024 * 1024,
      maxEntries: 1_000,
    }).pipe(
      Effect.flatMap((archive) =>
        readPluginBundle(archive, { root: "", fallbackName: "fixture" }),
      ),
    ),
  );
  expect(bundle.manifest.skipped).toEqual([]);
  const id =
    `plg_00000000-0000-4000-8000-${String(1_500 + installs).padStart(12, "0")}` as PluginId;
  const now = "2026-11-12T12:00:00.000Z";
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
/** A signed-in person with a Project, a Thread, and a workspace. */
const person = async (ownWorkspace = true) => {
  signups += 1;
  const email = `plugin-views-${signups}@example.test`;
  const signedUp = await app.request(
    "/api/auth/sign-up/email",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        "cf-connecting-ip": `198.51.100.${signups + 40}`,
      },
      body: JSON.stringify({
        name: "Views Owner",
        email,
        password: "plugin-views-password-123",
      }),
    },
    bindings,
  );
  expect(signedUp.status).toBe(200);
  const cookie = signedUp.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
  const userId = (await env.DB.prepare('SELECT id FROM "user" WHERE email = ?')
    .bind(email)
    .first<string>("id")) as UserId;
  const suffix = String(1_500 + signups).padStart(12, "0");
  const ownProject = project(
    `prj_00000000-0000-4000-8000-${suffix}`,
    userId,
    "Views",
  );
  const ownThread = thread(
    `thr_00000000-0000-4000-9000-${suffix}`,
    ownProject.id as ProjectId,
    userId,
  );
  await runRepositories(
    Effect.gen(function* () {
      yield* (yield* ProjectRepository).insert(ownProject);
      yield* (yield* ThreadRepository).insert(ownThread);
    }),
  );
  const workspaceId = `org_plugin_views_${signups}`;
  if (ownWorkspace)
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, 'Acme', ?, 1)",
      ).bind(workspaceId, `acme-views-${signups}`),
      env.DB.prepare(
        "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'owner', 1)",
      ).bind(`${workspaceId}-1`, workspaceId, userId),
    ]);
  const call = (path: string, init: RequestInit = {}) =>
    app.request(
      path,
      {
        ...init,
        headers: {
          cookie,
          origin,
          ...(init.body === undefined
            ? {}
            : { "content-type": "application/json" }),
          ...(init.headers as Record<string, string> | undefined),
        },
      },
      bindings,
    );
  return {
    userId,
    projectId: ownProject.id,
    threadId: ownThread.id as string,
    workspaceId,
    call,
    personal: { scope: "personal", id: userId } as PluginTarget,
    workspace: { scope: "workspace", id: workspaceId } as PluginTarget,
  };
};

const json = async <T>(response: Response) => {
  expect(response.status, await response.clone().text()).toBe(200);
  return ((await response.json()) as { data: T }).data;
};

const dependenciesOf = async (
  threadId: string,
  userId: UserId,
  name: string,
) => {
  const plugins = await resolveThreadCodePlugins(bindings, env.DB, threadId);
  const install = plugins.find((plugin) => plugin.name === name);
  if (install === undefined) throw new Error(`${name} did not resolve.`);
  return { db: env.DB, bindings, install, threadId, ownerUserId: userId };
};

const callAudit = (pluginName: string) =>
  env.DB.prepare(
    `SELECT target, outcome, detail_json FROM plugin_audit
      WHERE plugin_name = ? AND action = 'plugin.call' ORDER BY created_at, id`,
  )
    .bind(pluginName)
    .all<{ target: string; outcome: string; detail_json: string }>();

describe("plugin-to-plugin calls", () => {
  it("calls an exported function through dx, and refuses each blocked case with an audit row", async () => {
    const owner = await person();
    await install(owner.personal, owner.userId, incidentFiles());
    await install(owner.personal, owner.userId, deployFiles());
    // A workspace install a personal one may call.
    await install(owner.workspace, owner.userId, cloudFiles());

    const result = (await callPluginTool(
      await dependenciesOf(owner.threadId, owner.userId, "deploy"),
      "deploy",
      {},
    )) as Record<
      string,
      { ok?: unknown; name?: string; code?: string; message?: string }
    >;

    // Allowed: incident runs with its own grants and settings, and learns
    // who called it.
    expect(result.allowed?.ok).toEqual({
      severity: "sev2",
      args: { service: "api" },
      calledBy: "deploy",
      fetch: "function",
      setting: "eu",
    });
    // deploy itself has no network grant.
    expect(result.hasFetch).toBe("undefined");
    expect(result.notExported).toMatchObject({
      name: "PluginCallRefused",
      code: "not-exported",
    });
    expect(result.notPermitted).toMatchObject({
      name: "PluginCallRefused",
      code: "not-permitted",
    });
    expect(result.notInstalled).toMatchObject({
      name: "PluginCallRefused",
      code: "not-installed",
    });
    // No tiers: a personal plugin reaches a workspace plugin it lists.
    expect(result.workspacePlugin).toEqual({ ok: { provisioned: true } });

    const rows = (await callAudit("deploy")).results.map((row) => [
      row.target,
      row.outcome,
      (JSON.parse(row.detail_json) as { code?: string }).code ?? null,
    ]);
    expect(rows).toEqual(
      expect.arrayContaining([
        ["incident.status", "success", null],
        ["incident.secret", "rejected", "not-exported"],
        ["secrets.get", "rejected", "not-permitted"],
        ["ghost.run", "rejected", "not-installed"],
        ["cloud.provision", "success", null],
      ]),
    );
  });

  it("refuses a call that loops back into its own chain", async () => {
    const owner = await person();
    await install(owner.personal, owner.userId, incidentFiles());
    await install(owner.personal, owner.userId, deployFiles());
    // incident → deploy.ping → incident.status: incident is already in the chain.
    const looped = (await callPluginTool(
      await dependenciesOf(owner.threadId, owner.userId, "incident"),
      "loop_back",
      {},
    )) as { code?: string; name?: string };
    // deploy.ping catches the refusal and hands it back as its answer.
    expect(looped).toMatchObject({
      name: "PluginCallRefused",
      code: "cycle",
    });
    const rows = (await callAudit("deploy")).results;
    expect(
      rows.some(
        (row) =>
          row.target === "incident.status" &&
          row.outcome === "rejected" &&
          row.detail_json.includes('"cycle"'),
      ),
    ).toBe(true);
  });
});

describe("Thread types from views described as data", () => {
  it("starts a Thread as a plugin type, keeps it, and falls back to a chat when archived or off", async () => {
    const owner = await person();
    const pluginId = await install(
      owner.personal,
      owner.userId,
      incidentFiles(),
    );
    // A page-only view is not a Thread type, and neither is a missing one.
    for (const ref of ["incident/board", "incident/war-room"]) {
      const refused = await owner.call("/v1/threads", {
        method: "POST",
        body: JSON.stringify({
          projectId: owner.projectId,
          title: "Nope",
          pluginThreadType: ref,
        }),
      });
      expect(refused.status).toBe(422);
      expect(await refused.json()).toMatchObject({
        data: { code: "PLUGIN_THREAD_TYPE_UNAVAILABLE" },
      });
    }
    const created = await owner.call("/v1/threads", {
      method: "POST",
      body: JSON.stringify({
        projectId: owner.projectId,
        title: "API outage",
        pluginThreadType: "incident/room",
      }),
    });
    expect(created.status, await created.clone().text()).toBe(201);
    const { id } = ((await created.json()) as { data: { id: string } }).data;
    const detail = await json<{ pluginThreadType?: string }>(
      await owner.call(`/v1/threads/${id}`),
    );
    expect(detail.pluginThreadType).toBe("incident/room");
    const typed = await json<{ threadType?: Record<string, unknown> }>(
      await owner.call(`/v1/threads/${id}/plugin-ui`),
    );
    expect(typed.threadType).toEqual({
      ref: "incident/room",
      plugin: "incident",
      type: "room",
      title: "Incident room",
      pluginTitle: "Incident",
      icon: "lucide:siren",
      view: "room",
      chat: "side",
      available: true,
    });
    // Archived: the type's view goes away.
    await env.DB.prepare(
      "UPDATE threads SET lifecycle_state = 'archived' WHERE id = ?",
    )
      .bind(id)
      .run();
    const archived = await json<{ threadType?: { available: boolean } }>(
      await owner.call(`/v1/threads/${id}/plugin-ui`),
    );
    expect(archived.threadType?.available).toBe(false);
    await env.DB.prepare(
      "UPDATE threads SET lifecycle_state = 'active' WHERE id = ?",
    )
      .bind(id)
      .run();
    // Turned off: the Thread keeps its type and opens as a chat.
    await env.DB.prepare("UPDATE trusted_plugin SET enabled = 0 WHERE id = ?")
      .bind(pluginId)
      .run();
    const off = await json<{ threadType?: Record<string, unknown> }>(
      await owner.call(`/v1/threads/${id}/plugin-ui`),
    );
    expect(off.threadType).toEqual({
      ref: "incident/room",
      plugin: "incident",
      type: "room",
      title: "Room",
      available: false,
    });
    expect(
      (
        await json<{ pluginThreadType?: string }>(
          await owner.call(`/v1/threads/${id}`),
        )
      ).pluginThreadType,
    ).toBe("incident/room");
  });

  it("lets a plugin's ctx.threads.create start only its own app views as Thread types", async () => {
    const owner = await person();
    await install(owner.personal, owner.userId, incidentFiles());
    const incident = (
      await listOwnerCodePluginInstalls(env.DB, owner.userId)
    ).find(({ name }) => name === "incident");
    if (incident === undefined) throw new Error("incident did not resolve.");
    const deliver = (deliveryId: string, data: Record<string, unknown>) =>
      deliverCodePluginTrigger(bindings, env.DB, {
        install: incident,
        ownerUserId: owner.userId,
        triggerId: "trg_incident",
        deliveryId,
        eventId: `evt_${deliveryId}`,
        idempotencyKey: `key_${deliveryId}`,
        attempt: 1,
        payload: data,
      });
    // A queued trigger builds one Threads service for its call, and its
    // Thread opens on it (no second service for createThread).
    const built = vi.spyOn(Threads, "fromEnv");
    await deliver("dlv_typed", { title: "Typed room", type: "room" });
    expect(built).toHaveBeenCalledTimes(1);
    built.mockRestore();
    // A queued trigger has no request to keep the first message's delivery
    // alive, so the call waits for it: when it returns the delivery has
    // finished, admitted (the row is gone) or after every attempt it makes
    // before the sweep takes over. Here Flue's runtime is absent, so each
    // of its three attempts fails and is counted.
    const firstMessage = await env.DB.prepare(
      `SELECT d.attempts FROM thread_initial_dispatch d
         JOIN threads t ON t.id = d.thread_id
        WHERE t.owner_user_id = ? AND t.title = 'Typed room'`,
    )
      .bind(owner.userId)
      .first<{ attempts: number }>();
    expect(firstMessage === null || firstMessage.attempts === 3).toBe(true);
    const typed = await env.DB.prepare(
      "SELECT plugin_thread_type FROM threads WHERE owner_user_id = ? AND title = 'Typed room'",
    )
      .bind(owner.userId)
      .first<string | null>("plugin_thread_type");
    expect(typed).toBe("incident/room");
    // The board shows only as a page, so it is no Thread type.
    await expect(
      deliver("dlv_board", { title: "Board room", type: "board" }),
    ).rejects.toThrow(/no view board that shows as an app/);
    const board = await env.DB.prepare(
      "SELECT count(*) AS n FROM threads WHERE owner_user_id = ? AND title = 'Board room'",
    )
      .bind(owner.userId)
      .first<number>("n");
    expect(board).toBe(0);
  });
});

describe("long Thread titles", () => {
  const LONG_TITLE =
    `Incident ${"checkout latency spike in eu-west ".repeat(6)}`.slice(0, 200);
  const titleOf = (threadId: string) =>
    env.DB.prepare("SELECT title FROM threads WHERE id = ?")
      .bind(threadId)
      .first<string>("title");

  it("shortens a plugin's ctx.threads.create title instead of failing", async () => {
    const owner = await person();
    await install(owner.personal, owner.userId, incidentFiles());
    const incident = (
      await listOwnerCodePluginInstalls(env.DB, owner.userId)
    ).find(({ name }) => name === "incident");
    if (incident === undefined) throw new Error("incident did not resolve.");
    expect(LONG_TITLE.length).toBe(200);
    await deliverCodePluginTrigger(bindings, env.DB, {
      install: incident,
      ownerUserId: owner.userId,
      triggerId: "trg_titles",
      deliveryId: "dlv_titles",
      eventId: "evt_titles",
      idempotencyKey: "key_titles",
      attempt: 1,
      payload: { title: LONG_TITLE },
    });
    const started = await env.DB.prepare(
      "SELECT id FROM threads WHERE owner_user_id = ? AND title LIKE 'Incident checkout%'",
    )
      .bind(owner.userId)
      .first<string>("id");
    const title = await titleOf(started ?? "");
    expect(title?.length).toBeLessThanOrEqual(80);
    expect(title?.endsWith("…")).toBe(true);
    expect(LONG_TITLE.startsWith(title?.slice(0, -1).trimEnd() ?? "x")).toBe(
      true,
    );
  });

  it("shortens the agent's create_thread title instead of failing", async () => {
    const owner = await person();
    // The calling Thread, made as a person makes one.
    const parent = await owner.call("/v1/threads", {
      method: "POST",
      body: JSON.stringify({ title: "Parent" }),
    });
    expect(parent.status, await parent.clone().text()).toBe(201);
    const parentId = ((await parent.json()) as { data: { id: string } }).data
      .id;
    const kept: Array<Promise<unknown>> = [];
    const tools = Object.fromEntries(
      createThreadTools(
        parentId as never,
        () => ({
          db: env.DB,
          bindings,
          waitUntil: (promise: Promise<unknown>) => {
            kept.push(promise.catch(() => undefined));
          },
        }),
        "sub_long_title",
      ).map((tool) => [
        tool.name,
        tool as unknown as {
          run: (input: {
            data: Record<string, unknown>;
            toolCallId: string;
          }) => Promise<{ output: Record<string, unknown> }>;
        },
      ]),
    );
    const created = await tools.create_thread?.run({
      data: { prompt: "Long title check.", title: LONG_TITLE },
      toolCallId: "long-title",
    });
    const childId = created?.output.threadId as string;
    expect(childId).toMatch(/^thr_/);
    const title = await titleOf(childId);
    expect(title?.length).toBeLessThanOrEqual(80);
    expect(title?.endsWith("…")).toBe(true);
    await Promise.all(kept);
  });
});

describe("host review items", () => {
  it("starts one Thread for a webhook delivery that is retried after it started it", async () => {
    const owner = await person();
    await install(owner.personal, owner.userId, [
      ...manifest("pager", {
        permissions: { events: ["trigger.received"], threads: ["create"] },
      }),
      {
        name: "dev.dxcode/index.js",
        // Starts two Threads, then fails, as a handler whose later step
        // throws: the trigger service retries the whole delivery.
        content: `export default function (dx) {
  dx.on("trigger.received", async (event, ctx) => {
    await ctx.threads.create({ prompt: "Page " + event.deliveryId, title: "Page one " + event.deliveryId });
    await ctx.threads.create({ prompt: "Page " + event.deliveryId, title: "Page two " + event.deliveryId });
    if (event.data.fail) throw new Error("the pager's API timed out");
  });
}`,
      },
    ]);
    const pager = (
      await listOwnerCodePluginInstalls(env.DB, owner.userId)
    ).find(({ name }) => name === "pager");
    if (pager === undefined) throw new Error("pager did not resolve.");
    const deliver = (deliveryId: string, attempt: number, fail: boolean) =>
      deliverCodePluginTrigger(bindings, env.DB, {
        install: pager,
        ownerUserId: owner.userId,
        triggerId: "trg_pager",
        deliveryId,
        eventId: `evt_${deliveryId}`,
        idempotencyKey: `key_${deliveryId}`,
        attempt,
        payload: { fail },
      });
    const started = (deliveryId: string) =>
      env.DB.prepare(
        "SELECT id, title FROM threads WHERE owner_user_id = ? AND title LIKE ? ORDER BY title",
      )
        .bind(owner.userId, `% ${deliveryId}`)
        .all<{ id: string; title: string }>();

    // Two failed attempts and the one that succeeds start each Thread once.
    await expect(deliver("dlv_retried", 1, true)).rejects.toThrow("timed out");
    await expect(deliver("dlv_retried", 2, true)).rejects.toThrow("timed out");
    await deliver("dlv_retried", 3, false);
    const once = (await started("dlv_retried")).results;
    expect(once.map(({ title }) => title)).toEqual([
      "Page one dlv_retried",
      "Page two dlv_retried",
    ]);
    // Another delivery starts its own.
    await deliver("dlv_other", 1, false);
    const other = (await started("dlv_other")).results;
    expect(other).toHaveLength(2);
    expect(other.map(({ id }) => id)).not.toContain(once[0]?.id);
  });
});
