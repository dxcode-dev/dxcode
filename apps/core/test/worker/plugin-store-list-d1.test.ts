import { env } from "cloudflare:test";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { PluginStore, type StoreOwner } from "../../src/plugins/store/store.js";
import { countD1Calls } from "./d1-call-counter.js";

/**
 * A plugin's `storage.list` over real D1. It used to match the prefix with
 * `substr(key, 1, length(?2)) = ?2`, which no index serves, so every list
 * read all of a plugin's keys (204 rows a run on a production installation). Ways a
 * key range could fail where the old predicate did not:
 *  1. The empty prefix lists nothing, or not every key.
 *  2. A key whose next character after the prefix is U+10FFFF, or a prefix
 *     ending in it, falls outside an upper bound of `prefix || char(1114111)`.
 *  3. A key equal to the prefix is left out.
 *  4. Keys with characters above the BMP (4-byte UTF-8, surrogate pairs in
 *     JavaScript) sort or match differently, if the collation does not
 *     compare UTF-8 bytes.
 *  5. More keys match than the LIMIT: a different first 1,000, or another
 *     order.
 *  6. A lone surrogate, `%`, or `_` in the prefix matches differently.
 *  7. The plan still reads every key of the plugin, or another plugin's.
 *  8. One of the two tables keeps the old predicate.
 *
 * DX_RECORD_D1_CALLS=<name> writes rows read per list to
 * artifacts/plugin-store-list/<name>.json.
 */

declare const __DX_RECORD_D1_CALLS__: string;

const pluginId = (n: number) =>
  `plg_00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
/** An install and a repository plugin, seeded with the same keys. */
const bothOwners = (id: string): ReadonlyArray<StoreOwner> => [
  { pluginId: id, repository: false },
  { pluginId: `repository:${id}`, repository: true },
];
const tableOf = (owner: StoreOwner) =>
  owner.repository ? "repository_plugin_storage" : "plugin_install_storage";

/** 1,000 keys, the most a plugin stores: 5 under `m/`, sorted mid-table. */
const BEFORE = 500;
const UNDER = ["m/0", "m/1", "m/2", "m/3", "m/4"];
const AFTER = 1_000 - BEFORE - UNDER.length;

const EDGE_KEYS = [
  "a",
  "a%",
  "aa\u{10FFFF}",
  "ab",
  "ab\u{10FFFF}",
  "ab\u{10FFFF}x",
  "ab\u{10FFFF}\u{10FFFF}",
  "ab\u{FFFF}",
  "ab\uFFFD",
  "ab\u{E000}",
  "ab\u{1F600}",
  "ab\u{1F600}z",
  "abc",
  "ac",
  "b",
  "_x",
  "%",
  "\u{1F600}",
  "\u{10FFFF}",
  "\u{10FFFF}\u{10FFFF}",
  "\u{10FFFF}a",
];
const EDGE_PREFIXES = [
  "",
  "a",
  "ab",
  "ab\u{10FFFF}",
  "ab\u{FFFF}",
  "ab\u{1F600}",
  "abc",
  "abcd",
  "ac",
  "\u{10FFFF}",
  "\u{10FFFF}\u{10FFFF}",
  "\u{1F600}",
  "%",
  "_",
  "a%",
  "\uD800",
  "ab\uD83D",
];

const seedTable = (owner: StoreOwner, keys: ReadonlyArray<string>) =>
  env.DB.prepare(
    `INSERT INTO ${tableOf(owner)} (plugin_id, key, value_json, updated_at)
     SELECT ?1, value, '1', '2026-12-01T00:00:00.000Z' FROM json_each(?2)`,
  ).bind(owner.pluginId, JSON.stringify(keys));

const seed = async (
  plugins: ReadonlyArray<[string, ReadonlyArray<string>]>,
) => {
  const timestamp = "2026-12-01T00:00:00.000Z";
  await env.DB.batch([
    ...plugins.map(([id]) =>
      env.DB.prepare(
        `INSERT INTO trusted_plugin (
           id, scope, target_id, name, enabled, active_version, health_status,
           kind, created_at, updated_at
         ) VALUES (?, 'personal', 'store-owner', ?, 1, '1.0.0', 'unchecked', 'bundle', ?, ?)`,
      ).bind(id, `kit-${id}`, timestamp, timestamp),
    ),
    ...plugins.flatMap(([id, keys]) => [
      seedTable({ pluginId: id, repository: false }, keys),
      seedTable({ pluginId: `repository:${id}`, repository: true }, keys),
    ]),
  ]);
};

const list = (db: D1Database, owner: StoreOwner, prefix: string) =>
  Effect.runPromise(
    Effect.flatMap(PluginStore, (store) => store.list(owner, prefix)).pipe(
      Effect.provide(PluginStore.layer(db)),
    ),
  );

/** The predicate before the range: the reference every list must match. */
const oldList = async (owner: StoreOwner, prefix: string) =>
  (
    await env.DB.prepare(
      `SELECT key FROM ${tableOf(owner)}
        WHERE plugin_id = ? AND substr(key, 1, length(?2)) = ?2
        ORDER BY key LIMIT 1000`,
    )
      .bind(owner.pluginId, prefix)
      .all<{ key: string }>()
  ).results.map(({ key }) => key);

const pad = (n: number) => String(n).padStart(4, "0");

describe("plugin storage list in workerd with real D1", () => {
  it("reads only the keys under the prefix, in order, from both tables", async () => {
    const big = [
      ...Array.from({ length: BEFORE }, (_, i) => `a/${pad(i)}`),
      ...UNDER,
      ...Array.from({ length: AFTER }, (_, i) => `z/${pad(i)}`),
    ];
    // Another plugin's keys under the same prefix are not read or listed.
    const installId = pluginId(1);
    const otherId = pluginId(2);
    await seed([
      [installId, big],
      [otherId, ["m/0", "m/9"]],
    ]);
    const lists = [];
    for (const owner of bothOwners(installId)) {
      const counter = countD1Calls(env.DB);
      const keys = await list(counter.db, owner, "m/");
      const [call] = counter.calls;
      if (call === undefined) throw new Error("Expected the list's read");
      lists.push({ owner, keys, call });
    }
    const measured = Object.fromEntries(
      lists.map(({ owner, keys, call }) => [
        tableOf(owner),
        { keys: big.length, listed: keys.length, rowsRead: call.rowsRead },
      ]),
    );
    if (__DX_RECORD_D1_CALLS__ !== "")
      await expect(
        `${JSON.stringify(measured, null, 2)}\n`,
      ).toMatchFileSnapshot(
        `../../../../artifacts/plugin-store-list/${__DX_RECORD_D1_CALLS__}.json`,
      );

    for (const { owner, keys, call } of lists) {
      expect(keys).toEqual(UNDER);
      expect(call.rowsRead).toBeLessThanOrEqual(UNDER.length + 1);

      const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN ${call.source[0]}`)
        .bind(null, null, null)
        .all<{ detail: string }>();
      expect(plan.results.map(({ detail }) => detail)).toEqual([
        `SEARCH ${tableOf(owner)} USING COVERING INDEX sqlite_autoindex_${tableOf(owner)}_1 (plugin_id=? AND key>? AND key<?)`,
      ]);
    }
  });

  it("lists the same keys as the old predicate for every edge prefix", async () => {
    const installId = pluginId(3);
    await seed([[installId, EDGE_KEYS]]);
    const owner: StoreOwner = { pluginId: installId, repository: false };
    for (const o of bothOwners(installId))
      for (const prefix of EDGE_PREFIXES)
        expect(
          await list(env.DB, o, prefix),
          `${tableOf(o)} ${JSON.stringify(prefix)}`,
        ).toEqual(await oldList(o, prefix));

    // The cases a `char(1114111)` bound gets wrong, spelled out.
    expect(await list(env.DB, owner, "ab")).toEqual([
      "ab",
      "abc",
      "ab\u{E000}",
      "ab\uFFFD",
      "ab\u{FFFF}",
      "ab\u{1F600}",
      "ab\u{1F600}z",
      "ab\u{10FFFF}",
      "ab\u{10FFFF}x",
      "ab\u{10FFFF}\u{10FFFF}",
    ]);
    expect(await list(env.DB, owner, "\u{10FFFF}")).toEqual([
      "\u{10FFFF}",
      "\u{10FFFF}a",
      "\u{10FFFF}\u{10FFFF}",
    ]);
    expect(await list(env.DB, owner, "")).toHaveLength(EDGE_KEYS.length);
  });

  it("returns the first 1,000 matching keys in order past the limit", async () => {
    const keys = Array.from({ length: 1_005 }, (_, i) => `p/${pad(i)}`);
    const installId = pluginId(4);
    await seed([[installId, [...keys, "q"]]]);
    for (const owner of bothOwners(installId)) {
      expect(await list(env.DB, owner, "p/")).toEqual(keys.slice(0, 1_000));
      expect(await list(env.DB, owner, "")).toEqual(keys.slice(0, 1_000));
      expect(await list(env.DB, owner, "p/")).toEqual(
        await oldList(owner, "p/"),
      );
    }
  });
});
