import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Migration 0254 on a database that already holds notifications and their
 * deliveries, as production does since #2717: email, push, and phone
 * deliveries, phone outcomes of every kind, and none. The SQL is the file
 * D1 runs, replayed on SQLite from the first migration.
 *
 * Ways it could fail: the rebuild drops or changes a delivery row or a
 * column; a pickup recorded as 'answered' stays 'answered' (and then the
 * new CHECK would have refused the copy) or turns into something else; the
 * new outcome 'voicemail' is refused; the old name 'answered' is still
 * accepted, so two names mean one thing; deleting a notification no
 * longer deletes its deliveries; the index the urgent cap reads is gone;
 * notifications gain an ask they never had.
 */

const migrations = fileURLToPath(new URL("../../migrations", import.meta.url));
const TARGET = "0254_asks.sql";

const apply = (db: DatabaseSync, upTo: (file: string) => boolean) => {
  for (const file of readdirSync(migrations)
    .filter((name) => name.endsWith(".sql"))
    .sort())
    if (upTo(file)) db.exec(readFileSync(`${migrations}/${file}`, "utf8"));
};

const at = "2026-11-30T10:00:00.000Z";
const notificationId = (n: number) => `ntf_${n.toString(16).padStart(32, "0")}`;

const seed = (db: DatabaseSync) => {
  db.prepare(
    `INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt)
     VALUES ('usr_a', 'Ada', 'ada@example.test', 1, 1, 1)`,
  ).run();
  const notification = db.prepare(
    `INSERT INTO notification (id, recipient_user_id, topic, source_key,
       thread_id, excerpt, created_at)
     VALUES (?, 'usr_a', 'alert', ?, 'thr_1', 'p95 over 5 s', ?)`,
  );
  const delivery = db.prepare(
    `INSERT INTO notification_delivery (notification_id, channel, status,
       error, attempted_at, outcome, outcome_at, provider_plugin_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const outcomes = [null, "answered", "not_answered", "failed"] as const;
  for (let n = 1; n <= 8; n++) {
    notification.run(notificationId(n), `plugin:plg_1:${n}`, at);
    delivery.run(
      notificationId(n),
      "email",
      "sent",
      null,
      at,
      null,
      null,
      null,
    );
    delivery.run(
      notificationId(n),
      "push",
      n % 2 === 0 ? "failed" : "sent",
      n % 2 === 0 ? "push_send_failed" : null,
      at,
      null,
      null,
      null,
    );
    const outcome = outcomes[n % outcomes.length] ?? null;
    delivery.run(
      notificationId(n),
      "phone",
      "sent",
      null,
      at,
      outcome,
      outcome === null ? null : at,
      "plg_1",
    );
  }
};

const deliveries = (db: DatabaseSync) =>
  db
    .prepare(
      `SELECT notification_id, channel, status, error, attempted_at, outcome,
              outcome_at, provider_plugin_id
         FROM notification_delivery ORDER BY notification_id, channel`,
    )
    .all();

// It replays the private migrations by name. The public export squashes
// them into one file per release, so its tree has no file by that name and
// "before 0254" would mean every migration: there it skips. It stays in the
// export, unlike an excluded file, so the release's unit shards stay as
// they are (internal/release/public-release/README.md).
describe.skipIf(!readdirSync(migrations).includes(TARGET))(
  "migration 0254",
  () => {
    it("keeps every delivery and renames a pickup to picked_up", () => {
      const db = new DatabaseSync(":memory:");
      db.exec("PRAGMA foreign_keys = ON");
      apply(db, (file) => file < TARGET);
      seed(db);
      const before = deliveries(db);
      apply(db, (file) => file === TARGET);
      const after = deliveries(db);

      expect(after).toHaveLength(before.length);
      expect(after).toEqual(
        before.map((row) => ({
          ...row,
          outcome: row.outcome === "answered" ? "picked_up" : row.outcome,
        })),
      );
      expect(after.filter((row) => row.outcome === "picked_up")).toHaveLength(
        2,
      );
      expect(after.some((row) => row.outcome === "answered")).toBe(false);
    });

    it("accepts voicemail, refuses the old name, and keeps the cascade and index", () => {
      const db = new DatabaseSync(":memory:");
      db.exec("PRAGMA foreign_keys = ON");
      apply(db, (file) => file < TARGET);
      seed(db);
      apply(db, (file) => file === TARGET);

      db.prepare(
        "UPDATE notification_delivery SET outcome = 'voicemail' WHERE notification_id = ? AND channel = 'phone'",
      ).run(notificationId(4));
      expect(() =>
        db
          .prepare(
            "UPDATE notification_delivery SET outcome = 'answered' WHERE notification_id = ? AND channel = 'phone'",
          )
          .run(notificationId(5)),
      ).toThrow(/CHECK/);

      db.prepare("DELETE FROM notification WHERE id = ?").run(
        notificationId(1),
      );
      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS n FROM notification_delivery WHERE notification_id = ?",
          )
          .get(notificationId(1)),
      ).toEqual({ n: 0 });
      expect(
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'notification_delivery_channel_recent_idx'",
          )
          .get(),
      ).toEqual({ name: "notification_delivery_channel_recent_idx" });
      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS n FROM notification WHERE ask_id IS NOT NULL",
          )
          .get(),
      ).toEqual({ n: 0 });
    });
  },
);
