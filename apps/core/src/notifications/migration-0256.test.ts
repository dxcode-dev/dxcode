import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Migration 0256 on a database that holds what 0255 wrote: phone numbers,
 * accounts linked through an install, and a link the person removed
 * (value NULL). The SQL is the file D1 runs, replayed on SQLite from the
 * first migration.
 *
 * Ways it could fail: a link is lost, or moves with the wrong install,
 * identity, label, or time; a removed link turns into a link; a phone
 * number, its test counters, or its confirmation changes or goes; an
 * account row stays in person_address, so an identity sits among phone
 * numbers; the new table lets one install vouch one identity for two
 * people, or refuses a person a second link through another install;
 * deleting a person keeps their links; the Worker before 0256, which still
 * runs during the deploy, fails on the new schema.
 */

const migrations = fileURLToPath(new URL("../../migrations", import.meta.url));
const TARGET = "0256_linked_account.sql";

const apply = (db: DatabaseSync, upTo: (file: string) => boolean) => {
  for (const file of readdirSync(migrations)
    .filter((name) => name.endsWith(".sql"))
    .sort())
    if (upTo(file)) db.exec(readFileSync(`${migrations}/${file}`, "utf8"));
};

const at = "2026-12-01T10:00:00.000Z";
const later = "2026-12-02T09:00:00.000Z";

const seed = (db: DatabaseSync) => {
  const user = db.prepare(
    `INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt)
     VALUES (?, ?, ?, 1, 1, 1)`,
  );
  for (const name of ["ada", "ben", "cat"])
    user.run(`usr_${name}`, name, `${name}@example.test`);
  db.prepare(
    `INSERT INTO person_address (user_id, kind, value, test_requested_at,
       test_day, tests_on_day, tested_at, confirmed_at, updated_at)
     VALUES ('usr_ada', 'phone', '+15550100042', ?1, '2026-12-01', 3, ?1, ?1, ?1),
            ('usr_ben', 'phone', NULL, ?1, '2026-12-01', 5, NULL, NULL, ?1)`,
  ).run(at);
  const account = db.prepare(
    `INSERT INTO person_address (user_id, kind, address, value, label,
       linked_by_plugin_id, confirmed_at, updated_at)
     VALUES (?, ?, 'account', ?, ?, ?, ?, ?)`,
  );
  account.run("usr_ada", "slack", "T1:U42", "@ada in Acme", "plg_acme", at, at);
  account.run("usr_ben", "slack", "T1:U7", null, "plg_acme", later, later);
  // The same identity through another install is another person's there.
  account.run("usr_cat", "slack", "T1:U42", "@cat", "plg_cat", at, at);
  account.run("usr_ada", "chat", null, null, null, null, later);
  // No code writes a link without its install; if one exists it holds an
  // identity no install can deliver to, and goes.
  account.run("usr_cat", "chat", "C:1", null, null, at, at);
};

const phones = (db: DatabaseSync) =>
  db
    .prepare(
      `SELECT user_id, kind, value, test_requested_at, test_day, tests_on_day,
              tested_at, confirmed_at, updated_at
         FROM person_address WHERE kind = 'phone' ORDER BY user_id`,
    )
    .all();

const links = (db: DatabaseSync) =>
  db
    .prepare(
      `SELECT user_id, plugin_id, kind, external_id, label, linked_at
         FROM linked_account ORDER BY user_id, plugin_id, kind`,
    )
    .all();

// It replays the private migrations by name. The public export squashes
// them into one file per release, so its tree has no file by that name:
// there it skips (internal/release/public-release/README.md).
describe.skipIf(!readdirSync(migrations).includes(TARGET))(
  "migration 0256",
  () => {
    const migrated = () => {
      const db = new DatabaseSync(":memory:");
      db.exec("PRAGMA foreign_keys = ON");
      apply(db, (file) => file < TARGET);
      seed(db);
      const before = phones(db);
      apply(db, (file) => file === TARGET);
      return { db, before };
    };

    it("moves every link with its install, and leaves phone numbers as they were", () => {
      const { db, before } = migrated();
      expect(links(db)).toEqual([
        {
          user_id: "usr_ada",
          plugin_id: "plg_acme",
          kind: "slack",
          external_id: "T1:U42",
          label: "@ada in Acme",
          linked_at: at,
        },
        {
          user_id: "usr_ben",
          plugin_id: "plg_acme",
          kind: "slack",
          external_id: "T1:U7",
          label: null,
          linked_at: later,
        },
        {
          user_id: "usr_cat",
          plugin_id: "plg_cat",
          kind: "slack",
          external_id: "T1:U42",
          label: "@cat",
          linked_at: at,
        },
      ]);
      expect(phones(db)).toEqual(before);
      expect(phones(db)).toHaveLength(2);
      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS n FROM person_address WHERE kind <> 'phone'",
          )
          .get(),
      ).toEqual({ n: 0 });
    });

    it("still runs the SQL of the Worker before it, which then sees no links", () => {
      const { db } = migrated();
      // main's LinkedAccounts reads, complete's upsert, and remove's update.
      expect(
        db
          .prepare(
            `SELECT kind, label, confirmed_at, linked_by_plugin_id
               FROM person_address
              WHERE user_id = 'usr_ada' AND address = 'account'
                AND value IS NOT NULL`,
          )
          .all(),
      ).toEqual([]);
      db.prepare(
        `INSERT INTO person_address
           (user_id, kind, address, value, label, linked_by_plugin_id,
            confirmed_at, updated_at)
         VALUES ('usr_ada', 'slack', 'account', 'T1:U42', NULL, 'plg_acme', ?1, ?1)
         ON CONFLICT (user_id, kind) DO UPDATE SET
           address = 'account', value = excluded.value,
           label = excluded.label,
           linked_by_plugin_id = excluded.linked_by_plugin_id,
           tested_at = NULL, confirmed_at = excluded.confirmed_at,
           updated_at = excluded.updated_at`,
      ).run(later);
      db.prepare(
        `UPDATE person_address
            SET value = NULL, label = NULL, confirmed_at = NULL,
                linked_by_plugin_id = NULL, updated_at = ?1
          WHERE user_id = 'usr_ada' AND kind = 'slack' AND address = 'account'
            AND value = 'T1:U42'`,
      ).run(later);
    });

    it("holds one identity per install and a link per install, and goes with its person", () => {
      const { db } = migrated();
      const link = db.prepare(
        `INSERT INTO linked_account
           (user_id, plugin_id, kind, external_id, label, linked_at)
         VALUES (?, ?, 'slack', ?, NULL, ?)`,
      );
      // Ada links Beta's Slack too: a second link, Acme's stays.
      link.run("usr_ada", "plg_beta", "T2:U9", later);
      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS n FROM linked_account WHERE user_id = 'usr_ada'",
          )
          .get(),
      ).toEqual({ n: 2 });
      // Acme's install already vouched T1:U42 for Ada.
      expect(() => link.run("usr_ben", "plg_acme", "T1:U42", later)).toThrow(
        /UNIQUE/,
      );
      // One link per person, install, and kind.
      expect(() => link.run("usr_ada", "plg_acme", "T1:U5", later)).toThrow(
        /UNIQUE/,
      );
      db.prepare("DELETE FROM \"user\" WHERE id = 'usr_ada'").run();
      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS n FROM linked_account WHERE user_id = 'usr_ada'",
          )
          .get(),
      ).toEqual({ n: 0 });
    });
  },
);
