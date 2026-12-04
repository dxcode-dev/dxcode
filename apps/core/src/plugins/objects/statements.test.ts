import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { installRunsInThread } from "../services/installs.js";
import { DESTROY_SQL, REFRESH_SQL } from "./sweep.js";

// The Release gate's check of the statements that decide a plugin object's
// life (wiki/plugin-objects-design.md, "Who may enter an instance",
// "Storage and deletion"), on SQLite with every migration applied. Ways
// they could fail:
// - a `thread` object admitted for a Thread whose owner the install does
//   not run for (another person's Thread, a workspace the owner left, a
//   Thread that does not exist), or for an install that is off or removed;
// - the removal sweep missing an instance of a removed install, of an
//   install whose row is gone, or of a deleted Thread, or taking one whose
//   install and Thread are still there;
// - the refresh sweep writing into an instance the destroy sweep takes.

const migrations = fileURLToPath(
  new URL("../../../migrations", import.meta.url),
);

/** D1, as far as these statements use it, over node:sqlite. */
const d1Over = (db: DatabaseSync) =>
  ({
    prepare: (query: string) => ({
      bind: (...values: Array<unknown>) => ({
        first: async () =>
          (db.prepare(query).get(...(values as Array<string | number>)) ??
            null) as unknown,
        all: async () => ({
          results: db.prepare(query).all(...(values as Array<string | number>)),
        }),
      }),
    }),
  }) as unknown as D1Database;

const seeded = () => {
  const db = new DatabaseSync(":memory:");
  for (const file of readdirSync(migrations)
    .filter((name) => name.endsWith(".sql"))
    .sort())
    db.exec(readFileSync(`${migrations}/${file}`, "utf8"));
  // Rows only these statements read: no Project behind a Thread.
  db.exec("PRAGMA foreign_keys = OFF");
  const now = "2026-12-04T00:00:00.000Z";
  db.exec(`
    INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES
      ('usr_ada', 'Ada', 'ada@example.test', 1, 1, 1),
      ('usr_ben', 'Ben', 'ben@example.test', 1, 1, 1),
      ('usr_cara', 'Cara', 'cara@example.test', 1, 1, 1);
    INSERT INTO organization (id, name, slug, createdAt) VALUES
      ('org_acme', 'Acme', 'acme', 1);
    INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES
      ('mem_1', 'org_acme', 'usr_ada', 'owner', 1),
      ('mem_2', 'org_acme', 'usr_ben', 'member', 1);
  `);
  const plugin = (
    id: string,
    scope: string,
    target: string,
    extra = "",
    name = "rooms",
  ) =>
    db.exec(`
      INSERT INTO trusted_plugin (id, scope, target_id, name, enabled, active_version,
        created_at, updated_at, kind)
      VALUES ('${id}', '${scope}', '${target}', '${name}', ${extra === "off" ? 0 : 1},
        '1.0.0', '${now}', '${now}', 'bundle');
      INSERT INTO trusted_plugin_version (plugin_id, version, manifest_json, grants_json,
        source_json, integrity, trusted, trusted_at, trusted_by_user_id)
      VALUES ('${id}', '1.0.0', '{}', '{}', '{}', '${createHash("sha256").update(id).digest("hex")}', 1, '${now}', 'usr_ada');
    `);
  plugin("plg_acme", "workspace", "org_acme");
  plugin("plg_ada", "personal", "usr_ada");
  // Off; a name of its own, since one target holds one install of a name.
  plugin("plg_off", "workspace", "org_acme", "off", "rooms-old");
  const thread = (id: string, owner: string) =>
    db.exec(`
      INSERT INTO threads (id, project_id, owner_user_id, created_at, updated_at)
      VALUES ('${id}', 'prj_x', '${owner}', '${now}', '${now}');
    `);
  thread("thr_ada", "usr_ada");
  thread("thr_ben", "usr_ben");
  thread("thr_cara", "usr_cara");
  return db;
};

describe("which Threads a thread object may be named for", () => {
  it("admits a Thread whose owner the install runs for, and no other", async () => {
    const db = d1Over(seeded());
    // Acme's workspace install runs for its members' Threads.
    expect(await installRunsInThread(db, "plg_acme", "thr_ada")).toBe(true);
    expect(await installRunsInThread(db, "plg_acme", "thr_ben")).toBe(true);
    // Cara does not belong to Acme; a Thread that does not exist.
    expect(await installRunsInThread(db, "plg_acme", "thr_cara")).toBe(false);
    expect(await installRunsInThread(db, "plg_acme", "thr_none")).toBe(false);
    // Ada's personal install runs only in Ada's Threads.
    expect(await installRunsInThread(db, "plg_ada", "thr_ben")).toBe(false);
    // An install that is off runs nowhere.
    expect(await installRunsInThread(db, "plg_off", "thr_ada")).toBe(false);
  });

  it("stops admitting a member's Thread once they leave the workspace", async () => {
    const sqlite = seeded();
    sqlite.exec("DELETE FROM member WHERE userId = 'usr_ben'");
    expect(
      await installRunsInThread(d1Over(sqlite), "plg_acme", "thr_ben"),
    ).toBe(false);
  });
});

describe("the minute sweep's statements", () => {
  const instances = (db: DatabaseSync) => {
    const now = "2026-12-04T00:00:00.000Z";
    db.exec(`
      INSERT INTO plugin_object (plugin_id, object, name, thread_id, created_at, activation) VALUES
        ('plg_acme', 'Room', 'standup', NULL, '${now}', 0),
        ('plg_acme', 'Room', 'thr_ada', 'thr_ada', '${now}', 0),
        ('plg_acme', 'Room', 'thr_gone', 'thr_gone', '${now}', 0),
        ('plg_off', 'Room', 'old', NULL, '${now}', 0),
        ('plg_vanished', 'Room', 'lost', NULL, '${now}', 0);
      UPDATE trusted_plugin SET removed_at = '${now}' WHERE id = 'plg_off';
    `);
  };
  const taken = (db: DatabaseSync, sql: string) =>
    (
      db.prepare(sql).all(50) as unknown as ReadonlyArray<{
        plugin_id: string;
        name: string;
        reason: string;
      }>
    )
      .map(({ plugin_id, name, reason }) => `${plugin_id}/${name}/${reason}`)
      .sort();

  it("destroys instances of a removed install, a vanished install, and a deleted Thread, and no other", () => {
    const db = seeded();
    instances(db);
    expect(taken(db, DESTROY_SQL)).toEqual([
      "plg_acme/thr_gone/thread-deleted",
      "plg_off/old/install-removed",
      "plg_vanished/lost/install-removed",
    ]);
  });

  it("refreshes only instances behind their install's activation that the destroy sweep leaves", () => {
    const db = seeded();
    instances(db);
    db.exec("UPDATE trusted_plugin SET activation = 3 WHERE id = 'plg_acme'");
    expect(taken(db, REFRESH_SQL)).toEqual([
      "plg_acme/standup/updated",
      "plg_acme/thr_ada/updated",
    ]);
  });
});
