import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  PLUGIN_CALL_ID_MAX_CHARS,
  PLUGIN_ID_COLUMNS_HELD_SHORTER,
} from "@dx/domain";
import { describe, expect, it } from "vitest";

/**
 * Every `plugin_id` column the migrations leave behind allows a whole call
 * id (`PLUGIN_CALL_ID_MAX_CHARS`), or is listed in
 * `PLUGIN_ID_COLUMNS_HELD_SHORTER` with its own length and the ids it
 * holds. The schema is read from a database every migration ran on, so a
 * table rebuilt, renamed, or dropped counts as it ends up.
 *
 * Ways it could fail: a new table caps plugin ids shorter than a call id
 * with nobody choosing it, and a long id (a repository's plugin) is
 * refused there at runtime; the list names a table that no longer exists,
 * or a length the table no longer has, so it stops describing the schema.
 */

const migrations = fileURLToPath(new URL("../../migrations", import.meta.url));

/** Each table's `plugin_id` length check, once every migration ran. */
const pluginIdLengths = () => {
  const db = new DatabaseSync(":memory:");
  for (const file of readdirSync(migrations)
    .filter((name) => name.endsWith(".sql"))
    .sort())
    db.exec(readFileSync(`${migrations}/${file}`, "utf8"));
  const tables = db
    .prepare(
      "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND sql IS NOT NULL",
    )
    .all() as unknown as ReadonlyArray<{ name: string; sql: string }>;
  db.close();
  return Object.fromEntries(
    tables.flatMap(({ name, sql }) => {
      const check =
        /length\(\s*plugin_id\s*\)\s+BETWEEN\s+1\s+AND\s+(\d+)/i.exec(sql);
      return check === null ? [] : [[name, Number(check[1])] as const];
    }),
  );
};

describe("plugin_id columns", () => {
  const lengths = pluginIdLengths();

  it("allow a whole call id, or are listed with the length they hold", () => {
    const unlisted = Object.entries(lengths).filter(
      ([table, max]) =>
        max !== PLUGIN_CALL_ID_MAX_CHARS &&
        (
          PLUGIN_ID_COLUMNS_HELD_SHORTER as Readonly<
            Record<string, { readonly maxChars: number }>
          >
        )[table]?.maxChars !== max,
    );
    expect(unlisted).toEqual([]);
  });

  it("list only tables that exist with that length", () => {
    const stale = Object.entries(PLUGIN_ID_COLUMNS_HELD_SHORTER).filter(
      ([table, { maxChars }]) => lengths[table] !== maxChars,
    );
    expect(stale).toEqual([]);
    expect(Object.keys(lengths)).toEqual(
      expect.arrayContaining([
        "channel_thread",
        "channel_inbox",
        "plugin_audit",
      ]),
    );
  });
});
