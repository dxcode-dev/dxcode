import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { Principal, UserId } from "@dx/domain";
import { Hono } from "hono";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import manifest from "../../../migration-manifest.json" with { type: "json" };
import type { AppEnv, Bindings } from "../../http/types.js";
import { pluginDataViewRoutes } from "./data-routes.js";

/*
 * Who may read a view's file by its address
 * (`GET /v1/plugins/views/definitions/:installId/:integrity`), on the real
 * migrations in SQLite, as the Release gate's unit tests run them. Apps
 * puts install ids and integrities in URLs, so the address is no secret:
 * the file goes to someone who may see the install (their own personal
 * one, or one of a workspace they belong to now), or, with `?threadId=`,
 * to someone who can read a Thread the install runs in. Ways it could fail,
 * each covered below:
 *
 * 1. Someone who left the workspace keeps the URL and still reads the file.
 * 2. The refusal differs from not-found (status, body, or Cache-Control),
 *    which tells the caller the file exists.
 * 3. A 404 is cached as immutable, so the file stays missing after the
 *    person rejoins.
 * 4. A person's own cards stop loading: their personal copy, paused while
 *    the workspace's copy runs (Ben's Personal card), or the workspace's
 *    copy their own replaces with overrides allowed (Ben's card on Acme's
 *    Integrations page).
 * 5. A Thread's viewers lose the panel of the owner's personal plugin, or
 *    `?threadId=` reaches a file through a Thread the caller cannot read,
 *    or through a readable Thread the install does not run in.
 * 6. A malformed or deleted Thread answers 500 or 410 instead of the same
 *    404.
 * 7. The Thread's owner left the install's workspace, and the Thread still
 *    serves its file.
 * 8. Another person's personal install, or a removed one, still reads.
 * 9. A switched-off install's card, a Contribute member's or a shared
 *    Space's panel, or a file an older version of the install holds stops
 *    loading.
 *
 * The web keys the file by source (`dataViewKeys.definition`), so a page's
 * 404 never answers a Thread's panel; a draft's file still reads through
 * the Thread route (`data-view-queries.ts`), which this route never serves.
 */

const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

// Applying every migration takes a second or more, so it runs once into a
// file, and each test opens its own copy.
const folder = mkdtempSync(join(tmpdir(), "dx-view-definition-access-"));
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

/** The parts of D1 the route and Thread authorization use, over SQLite. */
const d1 = (sqlite: DatabaseSync) => {
  const statement = (sql: string, values: SQLInputValue[] = []) => ({
    bind: (...parameters: SQLInputValue[]) => statement(sql, parameters),
    all: async () => ({
      success: true,
      results: sqlite.prepare(sql).all(...values),
      meta: {},
    }),
    raw: async () =>
      (
        sqlite.prepare(sql).all(...values) as Array<Record<string, unknown>>
      ).map((row) => Object.values(row)),
    first: async () => sqlite.prepare(sql).get(...values) ?? null,
  });
  return { prepare: statement } as unknown as D1Database;
};

const AT = "2026-12-04T10:00:00.000Z";
const ADA = "usr_ada" as UserId;
const BEN = "usr_ben" as UserId;
const CY = "usr_cy" as UserId;
const LEO = "usr_leo" as UserId;
const OSCAR = "usr_oscar" as UserId;
const THREAD = "thr_00000000-0000-4000-8000-000000003139";
const PRIVATE_THREAD = "thr_00000000-0000-4000-8000-000000003140";
const DELETED_THREAD = "thr_00000000-0000-4000-8000-000000003141";
const MISSING_THREAD = "thr_00000000-0000-4000-8000-000000009999";

const code = {
  apiVersion: 1,
  host: "worker",
  entry: "index.js",
  modules: [],
  permissions: { hooks: [], network: [], secrets: [], tools: [], ai: false },
  settings: [],
};

const sha = (text: string) =>
  [...new Uint8Array(new TextEncoder().encode(text))]
    .reduce((hash, byte) => (hash * 31 + byte) % 2 ** 48, 7)
    .toString(16)
    .padStart(64, "0");

/**
 * Acme (owner Ada, members Ben, Cy, and Leo, who leaves in a test) and
 * Globex (admin Oscar). Acme allows personal overrides when a test says so.
 */
const seed = (sqlite: DatabaseSync) => {
  const user = sqlite.prepare(
    `INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt)
     VALUES (?, ?, ?, 1, 1, 1)`,
  );
  for (const id of [ADA, BEN, CY, LEO, OSCAR]) user.run(id, id, `${id}@x.test`);
  const org = sqlite.prepare(
    "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, 1)",
  );
  org.run("org_acme", "Acme", "acme");
  org.run("org_globex", "Globex", "globex");
  const member = sqlite.prepare(
    "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, 1)",
  );
  member.run("mem_ada", "org_acme", ADA, "owner");
  member.run("mem_ben", "org_acme", BEN, "member");
  member.run("mem_cy", "org_acme", CY, "member");
  member.run("mem_leo", "org_acme", LEO, "member");
  member.run("mem_oscar", "org_globex", OSCAR, "admin");
  sqlite
    .prepare(
      `INSERT INTO projects (id, owner_user_id, name, created_at, updated_at, workspace_id)
       VALUES ('prj_api', ?, 'api', ?, ?, 'org_acme')`,
    )
    .run(ADA, AT, AT);
  const thread = sqlite.prepare(
    `INSERT INTO threads (id, project_id, owner_user_id, created_at, updated_at,
       workspace_access, shared_workspace_id, lifecycle_state)
     VALUES (?, 'prj_api', ?, ?, ?, ?, ?, ?)`,
  );
  // Ada's Thread, shared with Acme to view; one she keeps to herself; one
  // she shared and deleted.
  thread.run(THREAD, ADA, AT, AT, "view", "org_acme", "active");
  thread.run(PRIVATE_THREAD, ADA, AT, AT, "none", null, "active");
  thread.run(DELETED_THREAD, ADA, AT, AT, "view", "org_acme", "deleted");
};

/** An install with one view file, as the install path stores them. */
const install = (
  sqlite: DatabaseSync,
  id: string,
  scope: "personal" | "workspace",
  targetId: string,
  name: string,
  state: { readonly removed?: boolean; readonly enabled?: boolean } = {},
) => {
  sqlite
    .prepare(
      `INSERT INTO trusted_plugin (id, scope, target_id, name, enabled, active_version,
         health_status, created_at, updated_at, removed_at, kind)
       VALUES (?, ?, ?, ?, ?, '1.0.0', 'unchecked', ?, ?, ?, 'bundle')`,
    )
    .run(
      id,
      scope,
      targetId,
      name,
      state.enabled === false ? 0 : 1,
      AT,
      AT,
      state.removed === true ? AT : null,
    );
  sqlite
    .prepare(
      `INSERT INTO trusted_plugin_version (plugin_id, version, manifest_json,
         grants_json, source_json, integrity, trusted, trusted_at, trusted_by_user_id)
       VALUES (?, '1.0.0', ?, '{}', '{}', ?, 1, ?, ?)`,
    )
    .run(id, JSON.stringify({ name, code }), sha(id), AT, ADA);
  const content = JSON.stringify({ title: `${id}'s setup`, parts: [] });
  const integrity = sha(content);
  sqlite
    .prepare(
      `INSERT INTO trusted_plugin_file (plugin_id, version, path, media_type,
         content, size_bytes, integrity)
       VALUES (?, '1.0.0', 'views/setup.json', 'application/json', ?, ?, ?)`,
    )
    .run(id, content, content.length, integrity);
  return { id, integrity, content };
};

/** An older version's file of the install, kept beside the active one's. */
const olderFile = (sqlite: DatabaseSync, id: string) => {
  const content = JSON.stringify({ title: `${id}'s old setup`, parts: [] });
  const integrity = sha(content);
  sqlite
    .prepare(
      `INSERT INTO trusted_plugin_version (plugin_id, version, manifest_json,
         grants_json, source_json, integrity, trusted, trusted_at, trusted_by_user_id)
       VALUES (?, '0.9.0', '{}', '{}', '{}', ?, 1, ?, ?)`,
    )
    .run(id, sha(`${id}-old`), AT, ADA);
  sqlite
    .prepare(
      `INSERT INTO trusted_plugin_file (plugin_id, version, path, media_type,
         content, size_bytes, integrity)
       VALUES (?, '0.9.0', 'views/setup.json', 'application/json', ?, ?, ?)`,
    )
    .run(id, content, content.length, integrity);
  return { id, integrity, content };
};

const harness = (sqlite: DatabaseSync) => {
  const db = d1(sqlite);
  const app = new Hono<AppEnv>()
    .use(async (context, next) => {
      context.set("requestId", "req_definition_access");
      context.set("principal", {
        userId: context.req.header("x-test-user") as UserId,
      } as Principal);
      await next();
    })
    .route("/v1/plugins/views", pluginDataViewRoutes);
  return async (
    userId: UserId,
    file: { readonly id: string; readonly integrity: string },
    threadId?: string,
  ) => {
    const response = await app.request(
      `http://dx.test/v1/plugins/views/definitions/${file.id}/${file.integrity}${
        threadId === undefined ? "" : `?threadId=${threadId}`
      }`,
      { headers: { "x-test-user": userId } },
      { DB: db } as unknown as Bindings,
    );
    const body = await response.text();
    return {
      status: response.status,
      cache: response.headers.get("cache-control"),
      body,
      // The refusal's body, with the request id every answer carries.
      refusal:
        response.status === 200
          ? undefined
          : (JSON.parse(body) as { data: { code: string } }).data.code,
    };
  };
};

const OK = (content: string) => ({
  status: 200,
  cache: "private, max-age=31536000, immutable",
  body: content,
  refusal: undefined,
});

describe("a view file by its address", () => {
  it("serves members now, refuses a person who left exactly as a missing file, and never caches the refusal", async () => {
    const sqlite = migrated();
    seed(sqlite);
    const board = install(
      sqlite,
      "plg_acme_board",
      "workspace",
      "org_acme",
      "board",
    );
    const read = harness(sqlite);

    expect(await read(LEO, board)).toEqual(OK(board.content));
    const missing = await read(LEO, {
      id: board.id,
      integrity: "0".repeat(64),
    });
    expect(missing.status).toBe(404);
    expect(missing.cache).toBe("no-store");

    sqlite.prepare("DELETE FROM member WHERE id = 'mem_leo'").run();
    const left = await read(LEO, board);
    expect(left).toEqual(missing);
    expect(left.refusal).toBe("PLUGIN_VIEW_NOT_FOUND");
    // A workspace closed is left by everyone in it.
    expect(await read(BEN, board)).toEqual(OK(board.content));
    sqlite
      .prepare(
        "UPDATE organization SET lifecycleState = 'deletion-pending' WHERE id = 'org_acme'",
      )
      .run();
    expect(await read(BEN, board)).toEqual(missing);
    sqlite
      .prepare(
        "UPDATE organization SET lifecycleState = 'active' WHERE id = 'org_acme'",
      )
      .run();

    // Rejoining reads it again: no 404 was kept.
    sqlite
      .prepare(
        "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES ('mem_leo2', 'org_acme', ?, 'member', 2)",
      )
      .run(LEO);
    expect(await read(LEO, board)).toEqual(OK(board.content));
    // Another workspace's file is not Leo's.
    const tool = install(
      sqlite,
      "plg_globex_tool",
      "workspace",
      "org_globex",
      "tool",
    );
    expect(await read(OSCAR, tool)).toEqual(OK(tool.content));
    expect(await read(LEO, tool)).toEqual(missing);
  });

  it("serves a person's own personal install, never another's or a removed one", async () => {
    const sqlite = migrated();
    seed(sqlite);
    const notes = install(sqlite, "plg_ben_notes", "personal", BEN, "notes");
    const gone = install(sqlite, "plg_ben_gone", "personal", BEN, "gone", {
      removed: true,
    });
    const oldBoard = install(
      sqlite,
      "plg_acme_old",
      "workspace",
      "org_acme",
      "old",
      {
        removed: true,
      },
    );
    const read = harness(sqlite);
    expect(await read(BEN, notes)).toEqual(OK(notes.content));
    expect((await read(CY, notes)).status).toBe(404);
    expect((await read(ADA, notes)).status).toBe(404);
    expect((await read(BEN, gone)).status).toBe(404);
    expect((await read(BEN, oldBoard)).status).toBe(404);
  });

  it("keeps both of Ben's Slack cards: his paused personal copy, and Acme's copy his own replaces", async () => {
    const sqlite = migrated();
    seed(sqlite);
    const acme = install(
      sqlite,
      "plg_acme_slack",
      "workspace",
      "org_acme",
      "slack",
    );
    const own = install(sqlite, "plg_ben_slack", "personal", BEN, "slack");
    const read = harness(sqlite);

    // Acme's copy runs, so his own is paused; his Personal card still loads.
    expect(await read(BEN, own)).toEqual(OK(own.content));
    expect(await read(BEN, acme)).toEqual(OK(acme.content));

    // Acme allows overrides: his copy runs and replaces Acme's for him; his
    // card on Acme's Integrations page still loads.
    sqlite
      .prepare(
        `INSERT INTO workspace_policy (workspace_id, allow_personal_plugin_install_overrides, updated_at)
         VALUES ('org_acme', 1, ?)
         ON CONFLICT (workspace_id) DO UPDATE
           SET allow_personal_plugin_install_overrides = 1`,
      )
      .run(AT);
    expect(await read(BEN, acme)).toEqual(OK(acme.content));
    expect(await read(BEN, own)).toEqual(OK(own.content));
    // Neither is Cy's own: Acme's is, Ben's is not.
    expect(await read(CY, acme)).toEqual(OK(acme.content));
    expect((await read(CY, own)).status).toBe(404);
  });

  it("serves a Thread's viewer the owner's personal panel only through a Thread they can read that runs it", async () => {
    const sqlite = migrated();
    seed(sqlite);
    const panel = install(sqlite, "plg_ada_panel", "personal", ADA, "panel");
    const elsewhere = install(sqlite, "plg_oscar_x", "personal", OSCAR, "x");
    const read = harness(sqlite);
    const missing = await read(BEN, {
      id: panel.id,
      integrity: "0".repeat(64),
    });

    // Without the Thread, Ada's personal install is not Ben's.
    expect(await read(BEN, panel)).toEqual(missing);
    expect(await read(BEN, panel, THREAD)).toEqual(OK(panel.content));
    expect(await read(ADA, panel, THREAD)).toEqual(OK(panel.content));

    // A Thread he cannot read, one deleted, one malformed, one missing: the
    // same 404, never THREAD_DELETED, 410, or 500.
    for (const thread of [
      PRIVATE_THREAD,
      DELETED_THREAD,
      MISSING_THREAD,
      "not-a-thread",
      "",
    ])
      expect(await read(BEN, panel, thread)).toEqual(missing);
    // Her own deleted Thread answers its owner the same 404, not 410.
    expect(await read(ADA, elsewhere, DELETED_THREAD)).toEqual(
      await read(ADA, { id: elsewhere.id, integrity: "0".repeat(64) }),
    );
    // A readable Thread does not reach an install that does not run in it.
    expect(await read(BEN, elsewhere, THREAD)).toEqual(missing);

    // Ada stops sharing it: Ben's panel goes.
    sqlite
      .prepare("UPDATE threads SET workspace_access = 'none' WHERE id = ?")
      .run(THREAD);
    expect(await read(BEN, panel, THREAD)).toEqual(missing);
  });

  it("refuses a Thread whose owner left the install's workspace", async () => {
    const sqlite = migrated();
    seed(sqlite);
    const board = install(
      sqlite,
      "plg_acme_board",
      "workspace",
      "org_acme",
      "board",
    );
    const read = harness(sqlite);
    expect(await read(ADA, board, THREAD)).toEqual(OK(board.content));
    const missing = await read(ADA, {
      id: board.id,
      integrity: "0".repeat(64),
    });

    sqlite.prepare("DELETE FROM member WHERE id = 'mem_ada'").run();
    // Her own Thread no longer runs Acme's plugin, and she is not a member.
    expect(await read(ADA, board, THREAD)).toEqual(missing);
    expect(await read(ADA, board, PRIVATE_THREAD)).toEqual(missing);
    // Ben, still a member, reads it as his own, Thread or not.
    expect(await read(BEN, board, THREAD)).toEqual(OK(board.content));
  });

  it("serves a switched-off install to its people, as Settings still lists it", async () => {
    const sqlite = migrated();
    seed(sqlite);
    const off = install(
      sqlite,
      "plg_acme_off",
      "workspace",
      "org_acme",
      "off",
      {
        enabled: false,
      },
    );
    const mine = install(sqlite, "plg_ben_off", "personal", BEN, "mine", {
      enabled: false,
    });
    const read = harness(sqlite);
    expect(await read(CY, off)).toEqual(OK(off.content));
    expect(await read(BEN, mine)).toEqual(OK(mine.content));
    expect((await read(OSCAR, off)).status).toBe(404);
    // Off, it runs in no Thread, so a Thread reaches it for no one else.
    expect((await read(CY, mine, THREAD)).status).toBe(404);
  });

  it("serves a Contribute member and an older version's file through the Thread, and refuses a Space it is not shared from", async () => {
    const sqlite = migrated();
    seed(sqlite);
    const panel = install(sqlite, "plg_ada_panel", "personal", ADA, "panel");
    const older = olderFile(sqlite, panel.id);
    const read = harness(sqlite);
    const missing = await read(CY, { id: panel.id, integrity: "0".repeat(64) });
    sqlite
      .prepare(
        "UPDATE threads SET workspace_access = 'contribute', contribute_until = '9999-12-31T23:59:59.999Z' WHERE id = ?",
      )
      .run(THREAD);
    expect(await read(CY, panel, THREAD)).toEqual(OK(panel.content));
    // The address names the file, whichever version of the install holds it.
    expect(await read(CY, older, THREAD)).toEqual(OK(older.content));
    expect(await read(CY, older)).toEqual(missing);

    // A Space of Ada's, not shared: the same 404 for Cy.
    const SPACE = "thr_00000000-0000-4000-8000-000000003142";
    sqlite
      .prepare(
        `INSERT INTO threads (id, project_id, owner_user_id, created_at, updated_at, kind)
         VALUES (?, 'prj_api', ?, ?, ?, 'space')`,
      )
      .run(SPACE, ADA, AT, AT);
    expect(await read(ADA, panel, SPACE)).toEqual(OK(panel.content));
    expect(await read(CY, panel, SPACE)).toEqual(missing);
    // Shared with Acme, the Space reaches its panel like any Thread.
    sqlite
      .prepare(
        "UPDATE threads SET workspace_access = 'view', shared_workspace_id = 'org_acme' WHERE id = ?",
      )
      .run(SPACE);
    expect(await read(CY, panel, SPACE)).toEqual(OK(panel.content));
  });
});
