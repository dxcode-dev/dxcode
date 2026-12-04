import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { UserId } from "@dx/domain";
import { Effect } from "effect";
import { Hono } from "hono";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import manifest from "../../../migration-manifest.json" with { type: "json" };
import type { AppEnv } from "../../http/types.js";
import { readPluginBundle } from "../../settings/plugins/bundles/read-bundle.js";
import { readZipArchive } from "../../settings/plugins/bundles/zip.js";
import { buildZip } from "../../settings/plugins/bundles/zip-fixture.js";
import { listOwnerAppInstalls } from "../worker-host/resolve.js";
import { pluginDataViewRoutes } from "./data-routes.js";

/*
 * An app's page draws its own install's view (wiki/plugin-screens-design.md,
 * "Apps"): `/launcher/:installId/:tab` reads the view's file by the install
 * and its sha256, and its state and calls with `?installId=`. Two installs
 * may share a name: a workspace's and a member's own copy. On the real
 * migrations in SQLite, through the page routes, as the Release gate's unit
 * tests run them. Ways it could fail, each covered below:
 *
 * 1. A page naming one install draws the other's state, because the route
 *    found the install by name.
 * 2. A page naming an install that does not run for the person (a paused
 *    personal copy, or the workspace copy the person's own replaces) draws
 *    anything but "not found".
 * 3. Each install's view file is not its own.
 * 4. The old address by name (`/plugins/<name>/<view>`, now a redirect) no
 *    longer finds the copy that runs.
 */

const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

const folder = mkdtempSync(join(tmpdir(), "dx-app-page-views-"));
const template = join(folder, "template.db");
beforeAll(() => {
  const sqlite = new DatabaseSync(template);
  for (const migration of manifest.d1)
    sqlite.exec(
      readFileSync(
        new URL(`../../../migrations/${migration.filename}`, import.meta.url),
        "utf8",
      ),
    );
  sqlite.close();
}, 120_000);
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const migrated = () => {
  const copy = join(folder, `${crypto.randomUUID()}.db`);
  copyFileSync(template, copy);
  const sqlite = new DatabaseSync(copy);
  databases.push(sqlite);
  sqlite.exec("PRAGMA foreign_keys = ON");
  return sqlite;
};

/** The parts of D1 these modules use, over SQLite. */
const d1 = (sqlite: DatabaseSync) => {
  const statement = (sql: string, values: SQLInputValue[] = []) => ({
    bind: (...parameters: SQLInputValue[]) => statement(sql, parameters),
    run: async () => {
      const result = sqlite.prepare(sql).run(...values);
      return { success: true, results: [], meta: { changes: result.changes } };
    },
    all: async () => ({
      success: true,
      results: sqlite.prepare(sql).all(...values),
      meta: {},
    }),
    first: async () => sqlite.prepare(sql).get(...values) ?? null,
  });
  return { prepare: statement } as unknown as D1Database;
};

const AT = "2026-12-04T10:00:00.000Z";
const BEN = "usr_ben" as UserId;
const ADA = "usr_ada" as UserId;

/** A plugin named `same` whose `settings` view says `who`. */
const read = async (who: string) => {
  const archive = await Effect.runPromise(
    readZipArchive(
      await buildZip([
        {
          name: "plugin.json",
          content: JSON.stringify({
            $schema:
              "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
            name: "same",
            displayName: "Same",
            version: "1.0.0",
            extensions: {
              "dev.dxcode": {
                apiVersion: 1,
                entry: "dev.dxcode/index.js",
                permissions: { events: [] },
                views: [
                  {
                    id: "setup",
                    title: "Setup",
                    file: "views/setup.json",
                    show: ["settings"],
                  },
                ],
              },
            },
          }),
        },
        { name: "dev.dxcode/index.js", content: "export default () => {};" },
        {
          name: "views/setup.json",
          content: JSON.stringify({
            title: "Setup",
            parts: [{ type: "text", text: `The ${who} copy's setup.` }],
          }),
        },
      ]),
      { maxArchiveBytes: 1_000_000, maxEntries: 100 },
    ),
  );
  return Effect.runPromise(
    readPluginBundle(archive, { root: "", fallbackName: "same" }),
  );
};

/** Stores an install, its version, its view file, and its view's state. */
const install = async (
  sqlite: DatabaseSync,
  id: string,
  scope: "personal" | "workspace",
  targetId: string,
  who: string,
) => {
  const bundle = await read(who);
  const view = bundle.manifest.code?.dataViews?.[0];
  if (view === undefined) throw new Error("The view did not install.");
  sqlite
    .prepare(
      `INSERT INTO trusted_plugin (id, scope, target_id, name, enabled, active_version,
         health_status, created_at, updated_at, kind)
       VALUES (?, ?, ?, 'same', 1, '1.0.0', 'unchecked', ?, ?, 'bundle')`,
    )
    .run(id, scope, targetId, AT, AT);
  sqlite
    .prepare(
      `INSERT INTO trusted_plugin_version (plugin_id, version, manifest_json,
         grants_json, source_json, integrity, trusted, trusted_at, trusted_by_user_id)
       VALUES (?, '1.0.0', ?, '{}', '{}', ?, 1, ?, ?)`,
    )
    .run(id, JSON.stringify(bundle.manifest), bundle.integrity, AT, ADA);
  const file = JSON.stringify({
    title: "Setup",
    parts: [{ type: "text", text: `The ${who} copy's setup.` }],
  });
  sqlite
    .prepare(
      `INSERT INTO trusted_plugin_file (plugin_id, version, path, media_type,
         content, size_bytes, integrity)
       VALUES (?, '1.0.0', 'views/setup.json', 'application/json', ?, ?, ?)`,
    )
    .run(id, file, file.length, view.integrity);
  sqlite
    .prepare(
      `INSERT INTO plugin_view_state (plugin_id, view_id, state_json, version, updated_at)
       VALUES (?, 'setup', ?, 1, ?)`,
    )
    .run(id, JSON.stringify({ who }), AT);
  return view.integrity;
};

/** Acme (owner Ada, member Ben), Acme's `same`, and Ben's own `same`. */
const world = async () => {
  const sqlite = migrated();
  const user = sqlite.prepare(
    `INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt)
     VALUES (?, ?, ?, 1, 1, 1)`,
  );
  user.run(ADA, "Ada", "ada@x.test");
  user.run(BEN, "Ben", "ben@x.test");
  sqlite
    .prepare(
      "INSERT INTO organization (id, name, slug, createdAt) VALUES ('org_acme', 'Acme', 'acme', 1)",
    )
    .run();
  const member = sqlite.prepare(
    "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, 'org_acme', ?, ?, 1)",
  );
  member.run("mem_ada", ADA, "owner");
  member.run("mem_ben", BEN, "member");
  const workspaceFile = await install(
    sqlite,
    "plg_acme_same",
    "workspace",
    "org_acme",
    "workspace",
  );
  const personalFile = await install(
    sqlite,
    "plg_ben_same",
    "personal",
    BEN,
    "personal",
  );
  const db = d1(sqlite);
  const app = new Hono<AppEnv>()
    .use("*", async (context, next) => {
      context.set("principal", { userId: BEN });
      context.set("requestId", "req_test");
      await next();
    })
    .route("/v1/plugins/views", pluginDataViewRoutes);
  const get = async (path: string) => {
    const response = await app.request(path, {}, { DB: db } as never);
    return {
      status: response.status,
      body: response.status === 200 ? await response.json() : undefined,
    };
  };
  const state = async (installId?: string) => {
    const answer = await get(
      `/v1/plugins/views/same/data/setup/state${installId === undefined ? "" : `?installId=${installId}`}`,
    );
    return answer.status === 200
      ? (answer.body as { data: { state: { who: string } } }).data.state.who
      : answer.status;
  };
  const file = async (installId: string, integrity: string) => {
    const answer = await app.request(
      `/v1/plugins/views/definitions/${installId}/${integrity}`,
      {},
      { DB: db } as never,
    );
    return answer.status === 200 ? await answer.text() : answer.status;
  };
  const listed = async () =>
    (await listOwnerAppInstalls(db, BEN)).map(({ pluginId }) => pluginId);
  return { sqlite, state, file, listed, workspaceFile, personalFile };
};

describe("An app's page draws its own install's view", () => {
  it("by default Acme's copy runs for Ben: its page draws Acme's view and state, and his paused copy's page draws nothing", async () => {
    const { state, file, listed, workspaceFile, personalFile } = await world();
    expect(await listed()).toEqual(["plg_acme_same"]);
    expect(await state("plg_acme_same")).toBe("workspace");
    expect(await state("plg_ben_same")).toBe(404);
    // The old address by name finds the copy that runs.
    expect(await state()).toBe("workspace");
    expect(await file("plg_acme_same", workspaceFile)).toContain(
      "The workspace copy's setup.",
    );
    expect(await file("plg_ben_same", personalFile)).toContain(
      "The personal copy's setup.",
    );
    // An install's id with the other's file: nothing.
    expect(await file("plg_acme_same", personalFile)).toBe(404);
  });

  it("when Acme lets members override, Ben's own copy runs: its page draws his view and state, and Acme's page draws nothing", async () => {
    const { sqlite, state, listed } = await world();
    sqlite
      .prepare(
        "UPDATE workspace_policy SET allow_personal_plugin_install_overrides = 1 WHERE workspace_id = 'org_acme'",
      )
      .run();
    expect(await listed()).toEqual(["plg_ben_same"]);
    expect(await state("plg_ben_same")).toBe("personal");
    expect(await state("plg_acme_same")).toBe(404);
    expect(await state()).toBe("personal");
  });
});
