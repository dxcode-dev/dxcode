import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { UserId } from "@dx/domain";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import manifest from "../../../migration-manifest.json" with { type: "json" };
import { publishPluginsInvalidation } from "../../realtime/publication.js";
import { pluginRunsForOwnerSql } from "../../settings/plugins/bundles/overlap.js";
import { listOwnerAppInstalls } from "./resolve.js";

/*
 * Apps' list (`listOwnerAppInstalls`) and who hears `plugins.invalidated`
 * (`publishPluginsInvalidation`), on the real migrations in SQLite, as the
 * Release gate's unit tests run them (wiki/plugin-screens-design.md,
 * "Apps"). Ways it could fail, each covered below:
 *
 * 1. Another workspace's install, or another person's personal install,
 *    lists for someone it does not run for.
 * 2. An install that is off, or removed, still lists.
 * 3. A personal copy a workspace's copy pauses lists beside it.
 * 4. The query reads every install on the deployment: its plan scans
 *    `trusted_plugin` instead of searching it by the person and their
 *    workspace.
 * 5. The event reaches someone the install does not run for, misses a
 *    member, or goes to a hub other than each person's home.
 * 6. A member's own copy replaces their workspace's copy (overrides
 *    allowed), and the shared rule every Thread's plugins run through
 *    (`pluginRunsForOwnerSql`) runs both copies for them, runs neither, or
 *    takes the workspace's copy away from the other members too.
 */

const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

// Applying every migration takes a second or more, so it runs once into a
// file, and each test opens its own copy.
const folder = mkdtempSync(join(tmpdir(), "dx-app-installs-"));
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

/** The parts of D1 these modules use, over SQLite; it keeps each query. */
const d1 = (sqlite: DatabaseSync) => {
  const queries: Array<{ sql: string; values: SQLInputValue[] }> = [];
  const statement = (sql: string, values: SQLInputValue[] = []) => ({
    bind: (...parameters: SQLInputValue[]) => statement(sql, parameters),
    all: async () => {
      queries.push({ sql, values });
      return {
        success: true,
        results: sqlite.prepare(sql).all(...values),
        meta: {},
      };
    },
    first: async () => {
      queries.push({ sql, values });
      return sqlite.prepare(sql).get(...values) ?? null;
    },
  });
  return {
    db: { prepare: statement } as unknown as D1Database,
    queries,
  };
};

const AT = "2026-12-04T10:00:00.000Z";
const ADA = "usr_ada" as UserId;
const BEN = "usr_ben" as UserId;
const OSCAR = "usr_oscar" as UserId;
const UMA = "usr_uma" as UserId;

const manifestJson = (name: string) =>
  JSON.stringify({ name, displayName: `App ${name}`, version: "1.0.0" });

/**
 * Acme (owner Ada, member Ben) and Globex (admin Oscar); Uma belongs to no
 * workspace. A person belongs to at most one (`member_userId_uidx`).
 */
const seed = (sqlite: DatabaseSync) => {
  const user = sqlite.prepare(
    `INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt)
     VALUES (?, ?, ?, 1, 1, 1)`,
  );
  for (const id of [ADA, BEN, OSCAR, UMA]) user.run(id, id, `${id}@x.test`);
  const org = sqlite.prepare(
    "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, 1)",
  );
  org.run("org_acme", "Acme", "acme");
  org.run("org_globex", "Globex", "globex");
  const member = sqlite.prepare(
    "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)",
  );
  member.run("mem_ada", "org_acme", ADA, "owner", 1);
  member.run("mem_ben", "org_acme", BEN, "member", 2);
  member.run("mem_oscar", "org_globex", OSCAR, "admin", 1);
};

let installs = 0;
/** An install and its active version, as the install path stores them. */
const install = (
  sqlite: DatabaseSync,
  scope: "personal" | "workspace",
  targetId: string,
  name: string,
  state: { readonly enabled?: boolean; readonly removed?: boolean } = {},
) => {
  installs += 1;
  const id = `plg_${String(installs).padStart(4, "0")}`;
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
    .run(id, manifestJson(name), "a".repeat(63) + (installs % 10), AT, ADA);
  return id;
};

/** What SQLite does to answer a query: one line per step. */
const plan = (
  sqlite: DatabaseSync,
  query: { sql: string; values: SQLInputValue[] },
) =>
  (
    sqlite
      .prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
      .all(...query.values) as Array<{ detail: string }>
  ).map(({ detail }) => detail);

describe("Apps' installs", () => {
  it("lists each install that runs for the person, and no one else's", async () => {
    const sqlite = migrated();
    seed(sqlite);
    const acmeBoard = install(sqlite, "workspace", "org_acme", "board");
    install(sqlite, "workspace", "org_acme", "switched-off", {
      enabled: false,
    });
    install(sqlite, "workspace", "org_acme", "taken-out", { removed: true });
    const globexTool = install(sqlite, "workspace", "org_globex", "tool");
    const benNotes = install(sqlite, "personal", BEN, "notes");
    // Ada's own copy of a plugin Acme installs is paused by it.
    install(sqlite, "personal", ADA, "board");
    const umaQuiet = install(sqlite, "personal", UMA, "quiet");
    const { db } = d1(sqlite);
    const ids = async (userId: UserId) =>
      (await listOwnerAppInstalls(db, userId)).map(({ pluginId }) => pluginId);

    expect(await ids(BEN)).toEqual([acmeBoard, benNotes]);
    expect(await ids(ADA)).toEqual([acmeBoard]);
    expect(await ids(OSCAR)).toEqual([globexTool]);
    expect(await ids(UMA)).toEqual([umaQuiet]);
    const [board] = await listOwnerAppInstalls(db, BEN);
    expect(board?.workspace).toEqual({
      id: "org_acme",
      slug: "acme",
      name: "Acme",
      role: "member",
    });
  });

  it("searches trusted_plugin by the person and their workspace, never scans it", async () => {
    const sqlite = migrated();
    seed(sqlite);
    install(sqlite, "workspace", "org_acme", "board");
    // Another workspace gains fifty installs.
    for (let i = 0; i < 50; i += 1)
      install(sqlite, "workspace", "org_globex", `globex-${i}`);
    const { db, queries } = d1(sqlite);
    await listOwnerAppInstalls(db, BEN);
    const [query] = queries;
    if (query === undefined) throw new Error("No query ran.");
    // Before and after SQLite has statistics: the order holds either way.
    for (const analyzed of [false, true]) {
      if (analyzed) sqlite.exec("ANALYZE");
      const steps = plan(sqlite, query);
      // No step reads trusted_plugin by scope alone (every workspace's).
      expect(
        steps.filter((step) =>
          /^(SCAN (plugin|provider|own_copy)\b|SEARCH \w+ USING INDEX trusted_plugin_\w+ \(scope=\?\)$)/.test(
            step,
          ),
        ),
        steps.join("\n"),
      ).toEqual([]);
      expect(
        steps.filter((step) => /^SCAN plugin\b/.test(step)),
        steps.join("\n"),
      ).toEqual([]);
      expect(
        steps.some((step) =>
          /^SEARCH plugin USING INDEX \w+ \(.*scope=\? AND target_id=\?/.test(
            step,
          ),
        ),
        steps.join("\n"),
      ).toBe(true);
      if (process.env.DX_PRINT_PLAN === "1")
        console.log(`analyzed=${analyzed}\n${steps.join("\n")}`);
    }
  });

  it("runs and lists a member's own copy in place of the workspace's, for that member only", async () => {
    const sqlite = migrated();
    seed(sqlite);
    sqlite
      .prepare(
        `UPDATE workspace_policy SET allow_personal_plugin_install_overrides = 1
          WHERE workspace_id = ?`,
      )
      .run("org_acme");
    const acmeBoard = install(sqlite, "workspace", "org_acme", "board");
    const benBoard = install(sqlite, "personal", BEN, "board");
    const { db } = d1(sqlite);
    const ids = async (userId: UserId) =>
      (await listOwnerAppInstalls(db, userId)).map(({ pluginId }) => pluginId);
    /** The ids of `board` installs the shared rule runs in `owner`'s Threads. */
    const runs = (owner: UserId) =>
      (
        sqlite
          .prepare(
            `SELECT plugin.id FROM trusted_plugin plugin
              WHERE plugin.name = 'board'
                AND ${pluginRunsForOwnerSql("plugin", "?1")}
              ORDER BY plugin.id`,
          )
          .all(owner) as Array<{ id: string }>
      ).map(({ id }) => id);

    // Ben's own copy runs and lists; Acme's copy is replaced for him.
    expect(runs(BEN)).toEqual([benBoard]);
    expect(await ids(BEN)).toEqual([benBoard]);
    // Ada, another member, still gets Acme's copy, never Ben's.
    expect(runs(ADA)).toEqual([acmeBoard]);
    expect(await ids(ADA)).toEqual([acmeBoard]);
    // Oscar, outside Acme, gets neither.
    expect(runs(OSCAR)).toEqual([]);

    // Ben turns his copy off: Acme's copy runs and lists for him again.
    sqlite
      .prepare("UPDATE trusted_plugin SET enabled = 0 WHERE id = ?")
      .run(benBoard);
    expect(runs(BEN)).toEqual([acmeBoard]);
    expect(await ids(BEN)).toEqual([acmeBoard]);

    // With overrides off, Acme's copy pauses Ben's even when his is on.
    sqlite
      .prepare("UPDATE trusted_plugin SET enabled = 1 WHERE id = ?")
      .run(benBoard);
    sqlite
      .prepare(
        `UPDATE workspace_policy SET allow_personal_plugin_install_overrides = 0
          WHERE workspace_id = ?`,
      )
      .run("org_acme");
    expect(runs(BEN)).toEqual([acmeBoard]);
    expect(await ids(BEN)).toEqual([acmeBoard]);
    expect(runs(ADA)).toEqual([acmeBoard]);
  });

  it("tells each person an install runs for, in their home hub, and nobody else", async () => {
    const sqlite = migrated();
    seed(sqlite);
    const { db } = d1(sqlite);
    const told: Array<{ audience: string; body: unknown }> = [];
    const hub = {
      getByName: (audience: string) => ({
        fetch: async (_url: string, init: RequestInit) => {
          told.push({ audience, body: JSON.parse(String(init.body)) });
          return new Response(null, { status: 200 });
        },
      }),
    };
    const bindings = { DB: db, REALTIME_HUB: hub } as never;

    await publishPluginsInvalidation(bindings, {
      scope: "workspace",
      id: "org_acme",
    });
    expect(told.splice(0)).toEqual([
      {
        audience: "workspace:org_acme",
        body: { type: "plugins.invalidated", userIds: [ADA, BEN] },
      },
    ]);
    await publishPluginsInvalidation(bindings, {
      scope: "personal",
      id: BEN,
    });
    expect(told.splice(0)).toEqual([
      {
        audience: "workspace:org_acme",
        body: { type: "plugins.invalidated", userIds: [BEN] },
      },
    ]);
    // No workspace: her own hub.
    await publishPluginsInvalidation(bindings, {
      scope: "personal",
      id: UMA,
    });
    expect(told.splice(0)).toEqual([
      {
        audience: `user:${UMA}`,
        body: { type: "plugins.invalidated", userIds: [UMA] },
      },
    ]);
  });
});
