import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Migration 0251 on a database that already holds triggers: every column
 * of every trigger and audit row is the same afterwards, old rows are
 * personal and queued, and the new unique index keeps one live trigger per
 * capability for each person and for each workspace. The SQL is the file
 * D1 runs, replayed on SQLite from the first migration. A queued trigger's
 * delivery history lives in its delivery object, not D1, so the migration
 * cannot touch it.
 *
 * Ways it could fail: the ALTERs reject rows already there; a column or a
 * row changes or goes; old rows read as workspace or direct triggers; the
 * rebuilt index refuses rows that exist (a revoked duplicate) or lets two
 * live triggers share a capability.
 */

const migrations = fileURLToPath(
  new URL("../../../migrations", import.meta.url),
);
const TARGET = "0251_plugin_trigger_delivery.sql";

const apply = (db: DatabaseSync, upTo: (file: string) => boolean) => {
  for (const file of readdirSync(migrations)
    .filter((name) => name.endsWith(".sql"))
    .sort())
    if (upTo(file)) db.exec(readFileSync(`${migrations}/${file}`, "utf8"));
};

const at = "2026-11-01T10:00:00.000Z";
const hash = (n: number) => n.toString(16).padStart(64, "0");

const seed = (db: DatabaseSync) => {
  for (const id of ["usr_a", "usr_b"])
    db.prepare(
      `INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt)
       VALUES (?, ?, ?, 1, 1, 1)`,
    ).run(id, id, `${id}@example.test`);
  db.prepare(
    `INSERT INTO trusted_plugin (id, scope, target_id, name, enabled,
       active_version, health_status, created_at, updated_at, kind)
     VALUES ('plg_1', 'personal', 'usr_a', 'com.example.ci', 1, '1.0.0',
       'unchecked', ?, ?, 'bundle')`,
  ).run(at, at);
  db.prepare(
    `INSERT INTO trusted_plugin_version (plugin_id, version, manifest_json,
       grants_json, source_json, integrity, trusted, trusted_at,
       trusted_by_user_id)
     VALUES ('plg_1', '1.0.0', '{}', '{}', '{"type":"zip","label":"ci.zip"}',
       ?, 1, ?, 'usr_a')`,
  ).run(hash(99), at);
  const trigger = db.prepare(
    `INSERT INTO plugin_trigger (id, owner_user_id, plugin_id, plugin_version,
       capability_name, source, event_type, action_name, idempotent, status,
       capability_hash, hmac_reference_json, created_at, updated_at,
       rotated_at, revoked_at)
     VALUES (?, ?, 'plg_1', '1.0.0', 'webhook', 'webhook', 'trigger.received',
       'webhook', ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const id = (n: number) =>
    `trg_00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  // Person A: an active signed trigger and two revoked ones before it.
  trigger.run(id(1), "usr_a", 1, "revoked", hash(1), null, at, at, at, at);
  trigger.run(id(2), "usr_a", 0, "revoked", hash(2), null, at, at, at, at);
  trigger.run(
    id(3),
    "usr_a",
    1,
    "active",
    hash(3),
    '{"id":"env_signing","scope":"personal"}',
    at,
    at,
    at,
    null,
  );
  // Person B: a paused trigger for the same capability.
  trigger.run(id(4), "usr_b", 0, "paused", hash(4), null, at, at, at, null);
  const audit = db.prepare(
    `INSERT INTO plugin_trigger_audit (audit_id, trigger_id, owner_user_id,
       action, outcome, request_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  audit.run(
    "taud_1",
    id(1),
    "usr_a",
    "plugin_trigger.create",
    "success",
    "req_1",
    at,
  );
  audit.run(
    "taud_2",
    id(1),
    "usr_a",
    "plugin_trigger.revoke",
    "success",
    "req_2",
    at,
  );
  audit.run(
    "taud_3",
    id(3),
    "usr_a",
    "plugin_trigger.delivery_succeeded",
    "success",
    "tdl_1",
    at,
  );
  audit.run(
    "taud_4",
    id(4),
    "usr_b",
    "plugin_trigger.paused",
    "success",
    "req_3",
    at,
  );
  audit.run(
    "taud_5",
    id(4),
    "usr_b",
    "plugin_trigger.delivery_refused",
    "rejected",
    "taud_5",
    at,
  );
  return id;
};

const all = (db: DatabaseSync, table: string) =>
  db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();

// The public export squashes migrations, so it has no file by this name:
// there it skips (see migration-0254.test.ts).
describe.skipIf(!readdirSync(migrations).includes(TARGET))(
  "migration 0251: trigger delivery and scope",
  () => {
    it("keeps every trigger and audit row as it was, personal and queued", () => {
      const db = new DatabaseSync(":memory:");
      db.exec("PRAGMA foreign_keys = ON");
      apply(db, (file) => file < TARGET);
      const id = seed(db);
      const triggers = all(db, "plugin_trigger");
      const audits = all(db, "plugin_trigger_audit");

      apply(db, (file) => file === TARGET);

      const after = all(db, "plugin_trigger");
      expect(after).toEqual(
        triggers.map((row) => ({
          ...row,
          delivery: "queued",
          scope: "personal",
          workspace_id: null,
        })),
      );
      expect(all(db, "plugin_trigger_audit")).toEqual(audits);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(db.prepare("PRAGMA integrity_check").get()).toEqual({
        integrity_check: "ok",
      });

      // One live trigger per capability, per person, as before.
      const insert = db.prepare(
        `INSERT INTO plugin_trigger (id, owner_user_id, plugin_id,
         plugin_version, capability_name, source, event_type, action_name,
         idempotent, status, capability_hash, created_at, updated_at,
         rotated_at, scope, workspace_id, delivery)
       VALUES (?, ?, 'plg_1', '1.0.0', 'webhook', 'webhook',
         'trigger.received', 'webhook', 0, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      expect(() =>
        insert.run(
          id(5),
          "usr_a",
          "active",
          hash(5),
          at,
          at,
          at,
          "personal",
          null,
          "queued",
        ),
      ).toThrow(/UNIQUE/);
      expect(() =>
        insert.run(
          id(6),
          "usr_b",
          "active",
          hash(6),
          at,
          at,
          at,
          "personal",
          null,
          "queued",
        ),
      ).toThrow(/UNIQUE/);
      // A workspace's trigger is its own: person A's live one does not block it.
      db.prepare(
        "INSERT INTO organization (id, name, slug, createdAt) VALUES ('org_1', 'Acme', 'acme', 1)",
      ).run();
      insert.run(
        id(7),
        "usr_a",
        "active",
        hash(7),
        at,
        at,
        at,
        "workspace",
        "org_1",
        "queued",
      );
      expect(() =>
        insert.run(
          id(8),
          "usr_b",
          "active",
          hash(8),
          at,
          at,
          at,
          "workspace",
          "org_1",
          "queued",
        ),
      ).toThrow(/UNIQUE/);
      expect(() =>
        insert.run(
          id(9),
          "usr_a",
          "active",
          hash(9),
          at,
          at,
          at,
          "personal",
          null,
          "sideways",
        ),
      ).toThrow(/CHECK/);
      expect(() =>
        insert.run(
          id(10),
          "usr_a",
          "revoked",
          hash(10),
          at,
          at,
          at,
          "team",
          null,
          "queued",
        ),
      ).toThrow(/CHECK/);
    });
  },
);
