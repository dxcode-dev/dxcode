import { env } from "cloudflare:test";
import { AppsResponseSchema } from "@dx/api";
import {
  PluginBundleRepository,
  type PluginId,
  type PluginTarget,
  StoredPluginBundle,
  type UserId,
} from "@dx/domain";
import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import app from "../../src/app.js";
import type { Bindings } from "../../src/http/types.js";
import {
  listOwnerAppInstalls,
  MAX_CODE_PLUGINS_PER_THREAD,
} from "../../src/plugins/worker-host/resolve.js";
import { publishPluginsInvalidation } from "../../src/realtime/publication.js";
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
import { countD1Calls } from "./d1-call-counter.js";

/**
 * Apps (`GET /v1/apps`) and `plugins.invalidated`, through dx's HTTP routes
 * and the real Realtime Hub (wiki/plugin-screens-design.md, "Apps"). Ways
 * this could go wrong, each checked below:
 *
 * Who sees which install: a workspace's install reaches someone who is not
 * its member; a person's personal install reaches someone else; an install
 * turned off or removed still lists; a member is told they may change a
 * workspace's plugin (or an admin that they may not); a draft lists.
 *
 * What an app shows: tabs leave out a `page` view, list one that does not
 * show on a page, or change the manifest's order; the `settings` view is
 * not named; a plugin with settings gets About, or one with nothing to set
 * gets Settings. The list takes more than one D1 read.
 *
 * Who hears a change: a member whose home is another workspace is not
 * told; someone the install does not run for is told; a personal install's
 * change reaches anyone but its person; turning an install off through the
 * route tells nobody.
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
  BETTER_AUTH_SECRET: "apps-list-secret-00000000000000000000",
  AI: { run: async () => ({}) },
  DX_RUNNER_PROFILE_CATALOG: TEST_RUNNER_PROFILE_CATALOG,
} as unknown as Bindings;

const view = (title: string) =>
  JSON.stringify({ title, parts: [{ type: "text", text: title }] });

/** A plugin with code, its views, and its settings. */
const plugin = (
  name: string,
  options: {
    readonly views?: ReadonlyArray<{
      readonly id: string;
      readonly show: ReadonlyArray<string>;
    }>;
    readonly settings?: number;
  } = {},
): ReadonlyArray<FixtureEntry> => [
  {
    name: "plugin.json",
    content: JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
      name,
      displayName: `App ${name}`,
      version: "1.0.0",
      description: `The ${name} test plugin.`,
      extensions: {
        "dev.dxcode": {
          apiVersion: 1,
          entry: "dev.dxcode/index.js",
          permissions: { events: [] },
          ...((options.views ?? []).length === 0
            ? {}
            : {
                views: (options.views ?? []).map(({ id, show }) => ({
                  id,
                  title: `View ${id}`,
                  file: `views/${id}.json`,
                  show,
                })),
              }),
          settings: Array.from({ length: options.settings ?? 0 }, (_, i) => ({
            key: `field${i}`,
            label: `Field ${i}`,
            type: "string",
            required: false,
          })),
        },
      },
    }),
  },
  { name: "dev.dxcode/index.js", content: "export default function () {}" },
  ...(options.views ?? []).map(({ id }) => ({
    name: `views/${id}.json`,
    content: view(`View ${id}`),
  })),
];

const read = async (entries: ReadonlyArray<FixtureEntry>) =>
  Effect.runPromise(
    readZipArchive(await buildZip(entries), {
      maxArchiveBytes: 16 * 1024 * 1024,
      maxEntries: 1_000,
    }).pipe(
      Effect.flatMap((archive) =>
        readPluginBundle(archive, { root: "", fallbackName: "fixture" }),
      ),
    ),
  );

let installs = 0;
const install = async (
  target: PluginTarget,
  userId: UserId,
  entries: ReadonlyArray<FixtureEntry>,
  state: { readonly enabled?: boolean; readonly removed?: boolean } = {},
) => {
  installs += 1;
  const bundle = await read(entries);
  const id =
    `plg_00000000-0000-4000-8000-${String(5_100 + installs).padStart(12, "0")}` as PluginId;
  const now = "2026-12-04T12:00:00.000Z";
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* (yield* PluginBundleRepository).insert(
        Schema.decodeUnknownSync(StoredPluginBundle)({
          id,
          target,
          name: bundle.manifest.name,
          enabled: state.enabled ?? true,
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
        PluginBundleRepositoryD1(env.DB, { triggerSecret: undefined }),
      ),
    ),
  );
  if (state.removed === true)
    await env.DB.prepare(
      "UPDATE trusted_plugin SET enabled = 0, removed_at = ?2 WHERE id = ?1",
    )
      .bind(id, now)
      .run();
  return id;
};

let signups = 0;
const signUp = async () => {
  signups += 1;
  const email = `apps-list-${signups}@example.test`;
  const response = await app.request(
    "/api/auth/sign-up/email",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        "cf-connecting-ip": `203.0.113.${signups + 120}`,
      },
      body: JSON.stringify({
        name: `Person ${signups}`,
        email,
        password: "apps-list-password-123",
      }),
    },
    bindings,
  );
  expect(response.status).toBe(200);
  const cookie = response.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
  const userId = (await env.DB.prepare('SELECT id FROM "user" WHERE email = ?')
    .bind(email)
    .first<string>("id")) as UserId;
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
        },
      },
      bindings,
    );
  const apps = async () => {
    const answer = await call("/v1/apps");
    expect(answer.status).toBe(200);
    expect(answer.headers.get("cache-control")).toBe("no-store");
    return Schema.decodeUnknownSync(AppsResponseSchema)(await answer.json())
      .data.apps;
  };
  return { userId, call, apps };
};

let workspaces = 0;
const workspace = async (
  name: string,
  people: ReadonlyArray<{
    readonly userId: UserId;
    readonly role: string;
    readonly joined: number;
  }>,
) => {
  workspaces += 1;
  const id = `org_apps_${workspaces}`;
  const slug = `apps-${name.toLowerCase()}-${workspaces}`;
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, 1)",
    ).bind(id, name, slug),
    ...people.map(({ userId, role, joined }, index) =>
      env.DB.prepare(
        "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)",
      ).bind(`${id}-${index}`, id, userId, role, joined),
    ),
  ]);
  return { id, slug, name };
};

/** A person's browser on their home hub: the frames it receives. */
const listen = async (audience: string, userId: UserId) => {
  const response = await env.REALTIME_HUB.getByName(audience).fetch(
    "https://realtime.internal/subscribe",
    {
      headers: {
        upgrade: "websocket",
        "x-dx-realtime-audience": audience,
        "x-dx-realtime-participant": userId,
        "x-dx-realtime-client": crypto.randomUUID(),
      },
    },
  );
  const socket = response.webSocket;
  if (socket === null) throw new Error("Expected realtime WebSocket.");
  const frames: Array<Record<string, unknown>> = [];
  socket.addEventListener("message", (event) => {
    const frame = JSON.parse(event.data as string);
    if (frame.type !== "ready") frames.push(frame);
  });
  socket.accept();
  return {
    drain: async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return frames.splice(0).map(({ type }) => type);
    },
    close: () => socket.close(),
  };
};

/**
 * Acme (owner Ada, member Priya) and Globex (admin Oscar). Uma belongs to
 * no workspace, so her home is her own hub. A person belongs to at most
 * one workspace (`member.userId` is unique), so each home is the one
 * workspace they are in.
 */
const world = async () => {
  const ada = await signUp();
  const priya = await signUp();
  const oscar = await signUp();
  const uma = await signUp();
  const acme = await workspace("Acme", [
    { userId: ada.userId, role: "owner", joined: 1 },
    { userId: priya.userId, role: "member", joined: 2 },
  ]);
  const globex = await workspace("Globex", [
    { userId: oscar.userId, role: "admin", joined: 1 },
  ]);
  return { ada, priya, oscar, uma, acme, globex };
};

describe("Apps", () => {
  it("lists each install that runs for the person, with its tabs and Settings, and only theirs", async () => {
    const { ada, priya, oscar, acme, globex } = await world();
    const board = await install(
      { scope: "workspace", id: acme.id },
      ada.userId,
      plugin("board", {
        views: [
          { id: "second", show: ["panel", "page"] },
          { id: "card-only", show: ["card"] },
          { id: "first", show: ["page"] },
          { id: "setup", show: ["settings"] },
        ],
        settings: 2,
      }),
    );
    await install(
      { scope: "workspace", id: acme.id },
      ada.userId,
      plugin("switched-off"),
      { enabled: false },
    );
    await install(
      { scope: "workspace", id: acme.id },
      ada.userId,
      plugin("taken-out"),
      { removed: true },
    );
    const globexTool = await install(
      { scope: "workspace", id: globex.id },
      oscar.userId,
      plugin("globex-tool", { settings: 1 }),
    );
    const notes = await install(
      { scope: "personal", id: priya.userId },
      priya.userId,
      plugin("notes", { settings: 1 }),
    );
    const quiet = await install(
      { scope: "personal", id: priya.userId },
      priya.userId,
      plugin("quiet"),
    );
    // Ada's personal copy of a plugin Acme also installs is paused.
    await install(
      { scope: "personal", id: ada.userId },
      ada.userId,
      plugin("board"),
    );

    const seen = await priya.apps();
    expect(seen.map(({ installId }) => installId).sort()).toEqual(
      [board, notes, quiet].sort(),
    );
    const boardApp = seen.find(({ installId }) => installId === board);
    expect(boardApp).toMatchObject({
      plugin: "board",
      title: "App board",
      description: "The board test plugin.",
      scope: "workspace",
      workspace: { id: acme.id, slug: acme.slug, name: "Acme" },
      version: "1.0.0",
      role: "member",
      draft: false,
      screensAccepted: false,
      settings: "view",
      settingsView: { id: "setup" },
      hasSettings: true,
      kinds: [],
      unmet: [],
    });
    expect(boardApp?.tabs.map(({ id, kind }) => [id, kind])).toEqual([
      ["second", "data"],
      ["first", "data"],
    ]);
    expect(boardApp?.tabs[0]?.integrity).toMatch(/^[0-9a-f]{64}$/);
    expect(seen.find(({ installId }) => installId === notes)).toMatchObject({
      scope: "personal",
      role: "owner",
      tabs: [],
      settings: "default",
    });
    expect(
      seen.find(({ installId }) => installId === notes),
    ).not.toHaveProperty("workspace");
    expect(seen.find(({ installId }) => installId === quiet)).toMatchObject({
      tabs: [],
      settings: "about",
    });

    // Ada administers Acme and has no personal installs that run.
    const adas = await ada.apps();
    expect(adas.map(({ installId }) => installId)).toEqual([board]);
    expect(adas[0]?.role).toBe("admin");

    // Oscar is in Globex, not Acme, and never sees Priya's own installs;
    // as Globex's `admin`, not its owner, he may change its tool.
    const oscars = await oscar.apps();
    expect(oscars.map(({ installId }) => installId)).toEqual([globexTool]);
    expect(oscars[0]?.role).toBe("admin");

    // One read of the installs, whatever their number.
    const counter = countD1Calls(env.DB);
    await listOwnerAppInstalls(counter.db, priya.userId);
    expect(counter.calls.length).toBe(1);
  });

  it("reads the same rows when another workspace gains fifty installs", async () => {
    const { ada, priya, oscar, acme, globex } = await world();
    await install(
      { scope: "workspace", id: acme.id },
      ada.userId,
      plugin("board", { settings: 1 }),
    );
    await install(
      { scope: "personal", id: priya.userId },
      priya.userId,
      plugin("notes"),
    );
    const rowsRead = async () => {
      const counter = countD1Calls(env.DB);
      await listOwnerAppInstalls(counter.db, priya.userId);
      return counter.calls.reduce((sum, call) => sum + (call.rowsRead ?? 0), 0);
    };
    const before = await rowsRead();
    for (let i = 0; i < 50; i += 1)
      await install(
        { scope: "workspace", id: globex.id },
        oscar.userId,
        plugin(`globex-${i}`),
      );
    const fifty = await rowsRead();
    for (let i = 50; i < 100; i += 1)
      await install(
        { scope: "workspace", id: globex.id },
        oscar.userId,
        plugin(`globex-${i}`),
      );
    const hundred = await rowsRead();
    // The index's range ends at the next workspace's first row once it
    // exists: one row, however many it holds.
    expect(fifty).toBeLessThanOrEqual(before + 1);
    expect(hundred).toBe(fifty);
  });

  it("tells every person an install runs for, in their own home hub, and nobody else", async () => {
    const { ada, priya, oscar, uma, acme, globex } = await world();
    const adaHears = await listen(`workspace:${acme.id}`, ada.userId);
    const priyaHears = await listen(`workspace:${acme.id}`, priya.userId);
    const oscarHears = await listen(`workspace:${globex.id}`, oscar.userId);
    const umaHears = await listen(`user:${uma.userId}`, uma.userId);
    const everyone = async () => ({
      ada: await adaHears.drain(),
      priya: await priyaHears.drain(),
      oscar: await oscarHears.drain(),
      uma: await umaHears.drain(),
    });
    const told = ["plugins.invalidated"];

    await publishPluginsInvalidation(bindings, {
      scope: "workspace",
      id: acme.id,
    });
    expect(await everyone()).toEqual({
      ada: told,
      priya: told,
      oscar: [],
      uma: [],
    });

    // A personal install: its person alone, in Acme's hub or her own.
    await publishPluginsInvalidation(bindings, {
      scope: "personal",
      id: priya.userId,
    });
    expect(await everyone()).toEqual({
      ada: [],
      priya: told,
      oscar: [],
      uma: [],
    });
    await publishPluginsInvalidation(bindings, {
      scope: "personal",
      id: uma.userId,
    });
    expect(await everyone()).toEqual({
      ada: [],
      priya: [],
      oscar: [],
      uma: told,
    });

    // Turning Acme's install off through the route tells its runners.
    const board = await install(
      { scope: "workspace", id: acme.id },
      ada.userId,
      plugin("board"),
    );
    expect((await priya.apps()).map(({ installId }) => installId)).toEqual([
      board,
    ]);
    const off = await ada.call(
      `/v1/settings/workspaces/${acme.slug}/plugin-bundles/${board}`,
      { method: "PATCH", body: JSON.stringify({ enabled: false }) },
    );
    expect(off.status).toBe(200);
    expect(await everyone()).toEqual({
      ada: told,
      priya: told,
      oscar: [],
      uma: [],
    });
    expect(await priya.apps()).toEqual([]);

    // A member may not turn it on, and nobody is told.
    const refused = await priya.call(
      `/v1/settings/workspaces/${acme.slug}/plugin-bundles/${board}`,
      { method: "PATCH", body: JSON.stringify({ enabled: true }) },
    );
    expect(refused.status).toBe(403);
    expect(await everyone()).toEqual({
      ada: [],
      priya: [],
      oscar: [],
      uma: [],
    });

    // The personal plugin overrides policy decides which copy runs, so
    // saving the workspace's policy tells its members too.
    const policy = await ada.call(
      `/v1/settings/workspaces/${acme.slug}/policy`,
    );
    expect(policy.status).toBe(200);
    const current = (await policy.json()) as {
      data: { revision: number; restrictions: object };
    };
    const saved = await ada.call(
      `/v1/settings/workspaces/${acme.slug}/policy`,
      {
        method: "PUT",
        body: JSON.stringify({
          expectedRevision: current.data.revision,
          restrictions: {
            ...current.data.restrictions,
            allowPersonalPluginInstallOverrides: true,
          },
        }),
      },
    );
    expect(saved.status).toBe(200);
    expect(await everyone()).toEqual({
      ada: told,
      priya: told,
      oscar: [],
      uma: [],
    });

    adaHears.close();
    priyaHears.close();
    oscarHears.close();
    umaHears.close();
  });

  it("draws and acts on the install an app's page names, past a Thread's cap, and on no one else's", async () => {
    const { ada, oscar } = await world();
    // One more plugin with code than a Thread runs: the last by name is past
    // the cap, yet its app opens.
    const ids: Array<string> = [];
    for (let i = 0; i <= MAX_CODE_PLUGINS_PER_THREAD; i += 1)
      ids.push(
        await install(
          { scope: "personal", id: ada.userId },
          ada.userId,
          plugin(`capped-${String(i).padStart(2, "0")}`, {
            views: [{ id: "board", show: ["page"] }],
          }),
        ),
      );
    const last = ids.at(-1) ?? "";
    const lastName = `capped-${String(MAX_CODE_PLUGINS_PER_THREAD).padStart(2, "0")}`;
    const state = (who: typeof ada, name: string, installId?: string) =>
      who.call(
        `/v1/plugins/views/${name}/data/board/state${installId === undefined ? "" : `?installId=${installId}`}`,
      );
    // By name, as a Thread's page would: the cap leaves it out.
    expect((await state(ada, lastName)).status).toBe(404);
    // By the install Apps names: it opens.
    expect((await state(ada, lastName, last)).status).toBe(200);
    expect((await ada.apps()).some(({ installId }) => installId === last)).toBe(
      true,
    );
    // Another person naming Ada's install, or a name that is not the
    // install's, gets nothing.
    expect((await state(oscar, lastName, last)).status).toBe(404);
    expect((await state(ada, "capped-00", last)).status).toBe(404);
  });

  it("refuses an app's page by installId once the person no longer runs the install", async () => {
    const { ada, priya, oscar, acme } = await world();
    const page = (name: string) =>
      plugin(name, { views: [{ id: "board", show: ["page"] }] });
    const acmeTarget = { scope: "workspace", id: acme.id } as const;
    const board = await install(acmeTarget, ada.userId, page("board"));
    const off = await install(acmeTarget, ada.userId, page("off"), {
      enabled: false,
    });
    const gone = await install(acmeTarget, ada.userId, page("gone"), {
      removed: true,
    });
    const state = (who: typeof ada, name: string, installId: string) =>
      who
        .call(
          `/v1/plugins/views/${name}/data/board/state?installId=${installId}`,
        )
        .then(({ status }) => status);
    const lists = async (who: typeof ada, installId: string) =>
      (await who.apps()).some((app) => app.installId === installId);

    // Both members open Acme's install; another workspace's admin does not.
    expect(await state(ada, "board", board)).toBe(200);
    expect(await state(priya, "board", board)).toBe(200);
    expect(await state(oscar, "board", board)).toBe(404);
    // Off or removed: no one opens it, and it is not listed.
    expect(await state(ada, "off", off)).toBe(404);
    expect(await state(ada, "gone", gone)).toBe(404);
    expect(await lists(ada, off)).toBe(false);
    expect(await lists(ada, gone)).toBe(false);

    // Priya leaves Acme: she no longer opens or lists its install.
    await env.DB.prepare(
      "DELETE FROM member WHERE organizationId = ? AND userId = ?",
    )
      .bind(acme.id, priya.userId)
      .run();
    expect(await state(priya, "board", board)).toBe(404);
    expect(await lists(priya, board)).toBe(false);
    expect(await state(ada, "board", board)).toBe(200);

    // Acme is being deleted: its owner no longer opens or lists it either.
    await env.DB.prepare(
      "UPDATE organization SET lifecycleState = 'deletion-pending' WHERE id = ?",
    )
      .bind(acme.id)
      .run();
    expect(await state(ada, "board", board)).toBe(404);
    expect(await lists(ada, board)).toBe(false);
  });
});
