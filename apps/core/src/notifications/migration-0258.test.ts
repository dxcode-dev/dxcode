import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Migration 0258 on a database where 0256 ran and the Worker before it
 * then wrote links into person_address during the deploy, as it can.
 *
 * Ways it could fail: a link the old Worker wrote is lost, so its person
 * must link again; it overwrites a link the person made since through the
 * same install, or takes an identity that install vouched for someone
 * else; an account row stays among phone numbers; a phone row changes;
 * the index is left, or the columns go and rewrite every phone row.
 */

const migrations = fileURLToPath(new URL("../../migrations", import.meta.url));
const TARGET = "0258_linked_account_contract.sql";

const apply = (db: DatabaseSync, upTo: (file: string) => boolean) => {
  for (const file of readdirSync(migrations)
    .filter((name) => name.endsWith(".sql"))
    .sort())
    if (upTo(file)) db.exec(readFileSync(`${migrations}/${file}`, "utf8"));
};

const at = "2026-12-02T10:00:00.000Z";
const newer = "2026-12-02T10:05:00.000Z";

describe.skipIf(!readdirSync(migrations).includes(TARGET))(
  "migration 0258",
  () => {
    it("moves links written during the deploy, keeps newer ones, and drops only the index", () => {
      const db = new DatabaseSync(":memory:");
      db.exec("PRAGMA foreign_keys = ON");
      apply(db, (file) => file < TARGET);
      const user = db.prepare(
        `INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt)
         VALUES (?, ?, ?, 1, 1, 1)`,
      );
      for (const name of ["arjun", "ben", "cat", "dev"])
        user.run(`usr_${name}`, name, `${name}@example.test`);
      db.prepare(
        `INSERT INTO person_address (user_id, kind, value, tests_on_day,
           tested_at, confirmed_at, updated_at)
         VALUES ('usr_dev', 'phone', '+15550100042', 2, ?1, ?1, ?1)`,
      ).run(at);
      const phone = () =>
        db.prepare("SELECT * FROM person_address WHERE kind = 'phone'").all();
      const before = phone();
      // What the old Worker wrote after 0256.
      const old = db.prepare(
        `INSERT INTO person_address (user_id, kind, address, value, label,
           linked_by_plugin_id, confirmed_at, updated_at)
         VALUES (?, 'slack', 'account', ?, ?, ?, ?, ?)`,
      );
      old.run("usr_arjun", "T1:U42", "@arjun", "plg_acme", at, at);
      old.run("usr_ben", "T1:U7", null, "plg_acme", at, at);
      old.run("usr_cat", "T1:U9", null, "plg_acme", at, at);
      // What the new Worker wrote meanwhile: Ben linked again through the
      // same install, and Acme vouched T1:U9 for Dev.
      const link = db.prepare(
        `INSERT INTO linked_account
           (user_id, plugin_id, kind, external_id, label, linked_at)
         VALUES (?, 'plg_acme', 'slack', ?, NULL, ?)`,
      );
      link.run("usr_ben", "T1:U8", newer);
      link.run("usr_dev", "T1:U9", newer);

      apply(db, (file) => file === TARGET);

      expect(
        db
          .prepare(
            "SELECT user_id, external_id, label, linked_at FROM linked_account ORDER BY user_id",
          )
          .all(),
      ).toEqual([
        {
          user_id: "usr_arjun",
          external_id: "T1:U42",
          label: "@arjun",
          linked_at: at,
        },
        {
          user_id: "usr_ben",
          external_id: "T1:U8",
          label: null,
          linked_at: newer,
        },
        {
          user_id: "usr_dev",
          external_id: "T1:U9",
          label: null,
          linked_at: newer,
        },
      ]);
      expect(phone()).toEqual(before);
      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS n FROM person_address WHERE kind <> 'phone'",
          )
          .get(),
      ).toEqual({ n: 0 });
      expect(
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE name = 'person_address_account_idx'",
          )
          .get(),
      ).toBeUndefined();
      expect(
        db
          .prepare("SELECT name FROM pragma_table_info('person_address')")
          .all()
          .map((row) => (row as { name: string }).name),
      ).toEqual(
        expect.arrayContaining(["address", "label", "linked_by_plugin_id"]),
      );
    });
  },
);
