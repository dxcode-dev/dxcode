import type { DatabaseSync } from "node:sqlite";
import type { PluginTarget } from "@dx/domain";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { buildZip } from "../../settings/plugins/bundles/zip-fixture.js";
import {
  memoryBucket,
  migratedTemplate,
  pluginService,
  seedPeople,
  sqliteD1,
} from "../../testing/plugin-web-fixture.js";
import {
  deleteFile,
  deleteFiles,
  type FileLimits,
  getFile,
  hourlyFilesPass,
  installFileKey,
  listFiles,
  pluginFilesPrefix,
  prefixEnd,
  purgeRemovedInstallFiles,
  putFile,
} from "./store.js";

/*
 * An install's files (wiki/plugin-files-design.md), on the real migrations
 * and the real install service, with R2 in memory. Ways the store could
 * fail, each covered below:
 *
 * 1. Two installs of one app share a folder: the same key in both
 *    conflicts, or one reads, lists, or deletes the other's file.
 * 2. The first put of a new install is refused, because nothing created
 *    its counter row.
 * 3. A put on a removed install raises its counter or leaves a row or an
 *    object behind.
 * 4. Two puts at once both pass the counter, past a guard.
 * 5. The same key and bytes again write a second object or count twice;
 *    other bytes under the key replace the file instead of `conflict`.
 * 6. Bytes that do not match their sha256 leave a row, an object, or a
 *    count behind.
 * 7. A write whose Worker died holds its key forever, or a fresh write is
 *    taken over while it is still running.
 * 8. The counter drifts from the rows and nothing repairs it.
 * 9. `prefix` is read as a LIKE pattern; a cursor repeats or skips a key;
 *    a write in progress is listed or read.
 * 10. `deleteMany` loses rows when R2 fails, so objects nobody can name
 *     stay; a retry does not finish; a half-deleted file is read.
 * 11. Removing an install, or deleting its workspace, leaves objects, rows,
 *     or its counter; a purge that fails is never retried.
 * 12. An R2 key carries the plugin's key or name, or anything but the
 *     install's folder.
 * 13. A guard does not refuse at its number: bytes a file, bytes an
 *     install, files an install.
 * 14. A prefix reads every row of the install (10,000 at the guard) instead
 *     of a range of its index, or its range takes a key that only shares a
 *     first character, such as `a0` for `a/`.
 */

const template = migratedTemplate();
afterEach(() => template.close());
afterAll(() => template.remove());

const ACME: PluginTarget = { scope: "workspace", id: "org_acme" } as never;
const GLOBEX: PluginTarget = { scope: "workspace", id: "org_globex" } as never;

const LIMITS: FileLimits = {
  fileBytes: 1_000,
  installBytes: 2_500,
  perInstall: 4,
  writingMs: 15 * 60_000,
};

const filesPackage = (name = "acme.logwatch") =>
  buildZip([
    {
      name: "plugin.json",
      content: JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
        name,
        version: "1.0.0",
        extensions: {
          "dev.dxcode": {
            apiVersion: 1,
            entry: "dev.dxcode/index.js",
            permissions: { files: { uploads: true } },
          },
        },
      }),
    },
    { name: "dev.dxcode/index.js", content: "export default () => {};\n" },
  ]);

const setup = async () => {
  const sqlite = template.copy();
  seedPeople(sqlite);
  const db = sqliteD1(sqlite);
  const r2 = memoryBucket();
  const plugins = pluginService(db, r2.bucket);
  const acme = await plugins.install(ACME, await filesPackage(), "usr_ada");
  const globex = await plugins.install(GLOBEX, await filesPackage(), "usr_cy");
  return { sqlite, db, r2, plugins, acme: acme.id, globex: globex.id };
};

const sha256 = async (bytes: Uint8Array) =>
  [
    ...new Uint8Array(
      await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)),
    ),
  ]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

const bytesOf = (text: string) => new TextEncoder().encode(text);

/** A put of `text` under `key`, as the stream form sends it. */
const put = async (
  db: D1Database,
  bucket: R2Bucket,
  installId: string,
  key: string,
  text: string,
  limits: FileLimits = LIMITS,
  options: { sha256?: string; uploadedBy?: string } = {},
) => {
  const bytes = bytesOf(text);
  return putFile(
    db,
    bucket,
    installId,
    {
      key,
      name: `${key.replaceAll("/", "-")}.txt`,
      mediaType: "text/plain",
      bytes: bytes.byteLength,
      sha256: options.sha256 ?? (await sha256(bytes)),
      body: new Blob([bytes]).stream(),
      ...(options.uploadedBy === undefined
        ? {}
        : { uploadedBy: options.uploadedBy }),
    },
    limits,
  );
};

const usage = (sqlite: DatabaseSync, installId: string) =>
  sqlite
    .prepare("SELECT bytes, files FROM plugin_file_usage WHERE plugin_id = ?")
    .get(installId) as { bytes: number; files: number } | undefined;

const rowsOf = (sqlite: DatabaseSync, installId: string) =>
  sqlite
    .prepare(
      "SELECT key, state, bytes FROM plugin_file WHERE plugin_id = ? ORDER BY key",
    )
    .all(installId) as Array<{ key: string; state: string; bytes: number }>;

const read = async (body: ReadableStream | null | undefined) =>
  body === null || body === undefined
    ? undefined
    : new TextDecoder().decode(await new Response(body).arrayBuffer());

describe("one folder per install", () => {
  it("keeps the same key in two installs of one app apart (1, 12)", async () => {
    const { db, r2, acme, globex } = await setup();
    const first = await put(db, r2.bucket, acme, "report", "acme's bytes");
    const second = await put(db, r2.bucket, globex, "report", "globex's bytes");
    expect("stored" in first && first.repeated).toBe(false);
    expect("stored" in second && second.repeated).toBe(false);
    const acmeFile = await getFile(db, r2.bucket, acme, { key: "report" });
    const globexFile = await getFile(db, r2.bucket, globex, { key: "report" });
    expect(await read(acmeFile?.body)).toBe("acme's bytes");
    expect(await read(globexFile?.body)).toBe("globex's bytes");
    expect((await listFiles(db, acme, {})).files.map((f) => f.key)).toEqual([
      "report",
    ]);
    // Each object is in its own install's folder, named by dx's id only.
    const acmeKeys = r2.keys(pluginFilesPrefix(acme));
    const globexKeys = r2.keys(pluginFilesPrefix(globex));
    expect(acmeKeys).toHaveLength(1);
    expect(globexKeys).toHaveLength(1);
    expect(acmeKeys[0]).toMatch(
      new RegExp(`^plugin-files/${acme}/install/pf_[0-9a-f]{32}$`),
    );
    expect(acmeKeys[0]).not.toContain("report");
    // Globex's id under Acme's install reads and deletes nothing.
    const globexId = "stored" in second ? second.stored.id : "";
    expect(
      await getFile(db, r2.bucket, acme, { id: globexId }),
    ).toBeUndefined();
    expect(await deleteFile(db, r2.bucket, acme, { id: globexId })).toBe(false);
    expect(r2.keys(pluginFilesPrefix(globex))).toHaveLength(1);
  });
});

describe("a put", () => {
  it("stores the first file of a new install and counts it (2)", async () => {
    const { sqlite, db, r2, acme } = await setup();
    const answer = await put(db, r2.bucket, acme, "a", "hello");
    expect(answer).toMatchObject({ repeated: false });
    expect(usage(sqlite, acme)).toEqual({ bytes: 5, files: 1 });
    expect(rowsOf(sqlite, acme)).toEqual([
      { key: "a", state: "ready", bytes: 5 },
    ]);
    if (!("stored" in answer)) throw new Error("not stored");
    expect(r2.objects.has(installFileKey(acme, answer.stored.id))).toBe(true);
  });

  it("answers repeated for the same bytes and conflict for others (5)", async () => {
    const { sqlite, db, r2, acme } = await setup();
    await put(db, r2.bucket, acme, "a", "hello");
    const puts = r2.calls.put;
    expect(await put(db, r2.bucket, acme, "a", "hello")).toMatchObject({
      repeated: true,
    });
    expect(await put(db, r2.bucket, acme, "a", "other")).toEqual({
      refused: "conflict",
    });
    expect(r2.calls.put).toBe(puts);
    expect(usage(sqlite, acme)).toEqual({ bytes: 5, files: 1 });
  });

  it("leaves nothing behind when the bytes do not match their sha256 (6)", async () => {
    const { sqlite, db, r2, acme } = await setup();
    const answer = await put(db, r2.bucket, acme, "a", "hello", LIMITS, {
      sha256: "0".repeat(64),
    });
    expect(answer).toEqual({ refused: "bad_bytes" });
    expect(rowsOf(sqlite, acme)).toEqual([]);
    expect(usage(sqlite, acme)).toEqual({ bytes: 0, files: 0 });
    expect(r2.keys(pluginFilesPrefix(acme))).toEqual([]);
  });

  it("refuses at each guard's number (13)", async () => {
    const { sqlite, db, r2, acme } = await setup();
    expect(await put(db, r2.bucket, acme, "big", "x".repeat(1_001))).toEqual({
      refused: "file_bytes",
    });
    expect(
      await put(db, r2.bucket, acme, "one", "x".repeat(1_000)),
    ).toMatchObject({ repeated: false });
    expect(
      await put(db, r2.bucket, acme, "two", "x".repeat(1_000)),
    ).toMatchObject({ repeated: false });
    // 2,000 of 2,500 bytes held: 501 more is over the install's bytes.
    expect(await put(db, r2.bucket, acme, "three", "x".repeat(501))).toEqual({
      refused: "install_bytes",
    });
    expect(await put(db, r2.bucket, acme, "three", "x")).toMatchObject({
      repeated: false,
    });
    expect(await put(db, r2.bucket, acme, "four", "x")).toMatchObject({
      repeated: false,
    });
    // Four files of four.
    expect(await put(db, r2.bucket, acme, "five", "x")).toEqual({
      refused: "file_count",
    });
    expect(usage(sqlite, acme)).toEqual({ bytes: 2_002, files: 4 });
  });

  it("lets only one of two puts at once pass a full counter (4)", async () => {
    const { sqlite, db, r2, acme } = await setup();
    const answers = await Promise.all([
      put(db, r2.bucket, acme, "a", "x".repeat(900), {
        ...LIMITS,
        installBytes: 1_000,
      }),
      put(db, r2.bucket, acme, "b", "x".repeat(900), {
        ...LIMITS,
        installBytes: 1_000,
      }),
    ]);
    expect(answers.filter((answer) => "stored" in answer)).toHaveLength(1);
    expect(answers.filter((answer) => "refused" in answer)).toEqual([
      { refused: "install_bytes" },
    ]);
    expect(usage(sqlite, acme)).toEqual({ bytes: 900, files: 1 });
  });

  it("refuses a removed install, with no count, row, or object (3)", async () => {
    const { sqlite, db, r2, plugins, acme } = await setup();
    await plugins.remove(ACME, acme as never, "usr_ada");
    expect(await put(db, r2.bucket, acme, "a", "hello")).toEqual({
      refused: "removed",
    });
    expect(usage(sqlite, acme)?.bytes ?? 0).toBe(0);
    expect(rowsOf(sqlite, acme)).toEqual([]);
    expect(r2.keys(pluginFilesPrefix(acme))).toEqual([]);
  });

  it("deletes the object of a put whose install was removed while it wrote (3)", async () => {
    const { sqlite, db, r2, plugins, acme } = await setup();
    r2.onPut(async () => {
      r2.onPut(undefined);
      await plugins.remove(ACME, acme as never, "usr_ada");
    });
    expect(await put(db, r2.bucket, acme, "a", "hello")).toEqual({
      refused: "removed",
    });
    expect(r2.keys(pluginFilesPrefix(acme))).toEqual([]);
    expect(rowsOf(sqlite, acme)).toEqual([]);
  });

  it("is busy while a fresh write holds the key, and takes a stale one over (7)", async () => {
    const { sqlite, db, r2, acme } = await setup();
    sqlite
      .prepare(
        `INSERT INTO plugin_file (id, plugin_id, person_id, key, name, media_type, bytes, sha256, state, created_at)
         VALUES (?, ?, '', 'a', 'a.txt', 'text/plain', 5, ?, 'writing', ?)`,
      )
      .run(
        `pf_${"1".repeat(32)}`,
        acme,
        "0".repeat(64),
        new Date().toISOString(),
      );
    sqlite
      .prepare(
        "INSERT INTO plugin_file_usage (plugin_id, bytes, files) VALUES (?, 5, 1)",
      )
      .run(acme);
    expect(await put(db, r2.bucket, acme, "a", "hello")).toEqual({
      refused: "busy",
    });
    sqlite
      .prepare("UPDATE plugin_file SET created_at = ? WHERE plugin_id = ?")
      .run(new Date(Date.now() - 16 * 60_000).toISOString(), acme);
    expect(await put(db, r2.bucket, acme, "a", "hello")).toMatchObject({
      repeated: false,
    });
    expect(rowsOf(sqlite, acme)).toEqual([
      { key: "a", state: "ready", bytes: 5 },
    ]);
    expect(usage(sqlite, acme)).toEqual({ bytes: 5, files: 1 });
  });
});

describe("reading and listing", () => {
  it("lists by a plain prefix, page by page, never a write in progress (9)", async () => {
    const { sqlite, db, r2, acme } = await setup();
    for (const key of ["a%b", "a_c", "ab", "b"])
      await put(db, r2.bucket, acme, key, key, {
        ...LIMITS,
        perInstall: 10,
      });
    sqlite
      .prepare(
        `INSERT INTO plugin_file (id, plugin_id, person_id, key, name, media_type, bytes, sha256, state, created_at)
         VALUES (?, ?, '', 'a%z', 'w.txt', 'text/plain', 1, ?, 'writing', ?)`,
      )
      .run(
        `pf_${"2".repeat(32)}`,
        acme,
        "0".repeat(64),
        new Date().toISOString(),
      );
    // `%` and `_` are ordinary characters.
    expect(
      (await listFiles(db, acme, { prefix: "a%" })).files.map((f) => f.key),
    ).toEqual(["a%b"]);
    expect(
      (await listFiles(db, acme, { prefix: "a_" })).files.map((f) => f.key),
    ).toEqual(["a_c"]);
    const first = await listFiles(db, acme, { limit: 2 });
    const second = await listFiles(db, acme, {
      limit: 2,
      ...(first.cursor === undefined ? {} : { cursor: first.cursor }),
    });
    expect([...first.files, ...second.files].map((f) => f.key)).toEqual([
      "a%b",
      "a_c",
      "ab",
      "b",
    ]);
    expect(second.cursor).toBeUndefined();
    // The write in progress was put in by hand, outside the counter.
    expect(first.usage).toEqual({ bytes: 3 + 3 + 2 + 1, files: 4 });
    expect(await getFile(db, r2.bucket, acme, { key: "a%z" })).toBeUndefined();
  });

  it("answers a range of a file's bytes", async () => {
    const { db, r2, acme } = await setup();
    await put(db, r2.bucket, acme, "a", "0123456789");
    const file = await getFile(
      db,
      r2.bucket,
      acme,
      { key: "a" },
      { offset: 2, length: 3 },
    );
    expect(await read(file?.body)).toBe("234");
  });
});

describe("deleting", () => {
  it("deletes each key or fails, and a retry finishes (10)", async () => {
    const { sqlite, db, r2, acme } = await setup();
    for (const key of ["a", "b"]) await put(db, r2.bucket, acme, key, key);
    r2.failNextDeletes(1);
    await expect(
      deleteFiles(db, r2.bucket, acme, { keys: ["a", "b", "nope"] }),
    ).rejects.toThrow();
    // Rows stay when R2 fails, so the files can still be named.
    expect(rowsOf(sqlite, acme).map((row) => row.key)).toEqual(["a", "b"]);
    // R2 removed one object before failing: that row reads as not found.
    const [first] = r2.keys(pluginFilesPrefix(acme));
    if (first !== undefined) r2.objects.delete(first);
    const gone = await Promise.all([
      getFile(db, r2.bucket, acme, { key: "a" }),
      getFile(db, r2.bucket, acme, { key: "b" }),
    ]);
    expect(gone.filter((file) => file === undefined)).toHaveLength(1);
    expect(
      await deleteFiles(db, r2.bucket, acme, { keys: ["a", "b", "nope"] }),
    ).toEqual({ deleted: ["a", "b"], missing: ["nope"] });
    expect(rowsOf(sqlite, acme)).toEqual([]);
    expect(usage(sqlite, acme)).toEqual({ bytes: 0, files: 0 });
    expect(r2.keys(pluginFilesPrefix(acme))).toEqual([]);
  });

  it("deletes by prefix a page at a time, following the cursor", async () => {
    const { sqlite, db, r2, acme } = await setup();
    const wide = { ...LIMITS, perInstall: 10 };
    for (const key of ["x/1", "x/2", "x/3", "y"])
      await put(db, r2.bucket, acme, key, key, wide);
    const first = await deleteFiles(db, r2.bucket, acme, {
      prefix: "x/",
      perCall: 2,
    });
    expect(first.deleted).toEqual(["x/1", "x/2"]);
    expect(first.cursor).toBeDefined();
    const second = await deleteFiles(db, r2.bucket, acme, {
      prefix: "x/",
      perCall: 2,
      ...(first.cursor === undefined ? {} : { cursor: first.cursor }),
    });
    expect(second).toEqual({ deleted: ["x/3"], missing: [] });
    expect(rowsOf(sqlite, acme).map((row) => row.key)).toEqual(["y"]);
  });
});

describe("removal and the hourly pass", () => {
  it("purges a removed install's objects, rows, and counter, retrying a failure (11)", async () => {
    const { sqlite, db, r2, plugins, acme, globex } = await setup();
    await put(db, r2.bucket, acme, "a", "hello");
    await put(db, r2.bucket, globex, "a", "hello");
    // The removal's own purge fails; the minute's retry finishes it.
    r2.failNextDeletes(1);
    await plugins.remove(ACME, acme as never, "usr_ada");
    await purgeRemovedInstallFiles(db, r2.bucket, { limit: 20 });
    expect(r2.keys(pluginFilesPrefix(acme))).toEqual([]);
    expect(rowsOf(sqlite, acme)).toEqual([]);
    expect(usage(sqlite, acme)).toBeUndefined();
    // Another install's files stay.
    expect(r2.keys(pluginFilesPrefix(globex))).toHaveLength(1);
  });

  it("purges every install of a deleted workspace (11)", async () => {
    const { sqlite, db, r2, acme } = await setup();
    await put(db, r2.bucket, acme, "a", "hello");
    sqlite
      .prepare("UPDATE trusted_plugin SET removed_at = ? WHERE id = ?")
      .run(new Date().toISOString(), acme);
    expect(
      await purgeRemovedInstallFiles(db, r2.bucket, {
        workspaceId: "org_acme",
      }),
    ).toBe(1);
    expect(r2.keys(pluginFilesPrefix(acme))).toEqual([]);
  });

  it("repairs a counter set wrong and deletes stale writes (7, 8)", async () => {
    const { sqlite, db, r2, acme } = await setup();
    await put(db, r2.bucket, acme, "a", "hello");
    sqlite
      .prepare(
        "UPDATE plugin_file_usage SET bytes = 999, files = 9 WHERE plugin_id = ?",
      )
      .run(acme);
    sqlite
      .prepare(
        `INSERT INTO plugin_file (id, plugin_id, person_id, key, name, media_type, bytes, sha256, state, created_at)
         VALUES (?, ?, '', 'stale', 's.txt', 'text/plain', 3, ?, 'writing', ?)`,
      )
      .run(
        `pf_${"3".repeat(32)}`,
        acme,
        "0".repeat(64),
        new Date(Date.now() - 16 * 60_000).toISOString(),
      );
    await r2.bucket.put(
      installFileKey(acme, `pf_${"3".repeat(32)}`),
      bytesOf("abc"),
    );
    const pass = await hourlyFilesPass(db, r2.bucket, {
      limit: 50,
      writingMs: LIMITS.writingMs,
    });
    expect(pass).toEqual({ staleDeleted: 1, countersRepaired: 1 });
    expect(rowsOf(sqlite, acme).map((row) => row.key)).toEqual(["a"]);
    expect(usage(sqlite, acme)).toEqual({ bytes: 5, files: 1 });
    expect(r2.keys(pluginFilesPrefix(acme))).toHaveLength(1);
  });
});

describe("a prefix", () => {
  /** The database, recording each statement the store prepares and binds. */
  const recording = (db: D1Database) => {
    const statements: Array<{ sql: string; values: Array<unknown> }> = [];
    const wrapped = {
      ...db,
      prepare: (sql: string) => {
        const entry = { sql, values: [] as Array<unknown> };
        statements.push(entry);
        const statement = db.prepare(sql);
        return {
          ...statement,
          bind: (...values: Array<unknown>) => {
            entry.values = values;
            return statement.bind(...values);
          },
        };
      },
    } as unknown as D1Database;
    return { wrapped, statements };
  };

  it("is a range: a/ takes a/b, never a, a0, or b (14)", async () => {
    const { db, r2, acme } = await setup();
    const wide = { ...LIMITS, perInstall: 10 };
    for (const key of ["a", "a/b", "a0", "b"])
      await put(db, r2.bucket, acme, key, key, wide);
    expect(prefixEnd("a/")).toBe("a0");
    expect(
      (await listFiles(db, acme, { prefix: "a/" })).files.map((f) => f.key),
    ).toEqual(["a/b"]);
    expect(
      await deleteFiles(db, r2.bucket, acme, { prefix: "a/", perCall: 10 }),
    ).toEqual({ deleted: ["a/b"], missing: [] });
    expect((await listFiles(db, acme, {})).files.map((f) => f.key)).toEqual([
      "a",
      "a0",
      "b",
    ]);
  });

  it("is read as a search on the unique index, with both bounds (14)", async () => {
    const { sqlite, db, r2, acme } = await setup();
    await put(db, r2.bucket, acme, "a/b", "x");
    const { wrapped, statements } = recording(db);
    await listFiles(wrapped, acme, { prefix: "a/", cursor: "a/a" });
    await deleteFiles(wrapped, r2.bucket, acme, { prefix: "a/", perCall: 10 });
    const reads = statements.filter(({ sql }) =>
      /FROM plugin_file\s+WHERE[\s\S]*key >= \?/.test(sql),
    );
    expect(reads).toHaveLength(2);
    for (const { sql, values } of reads) {
      const plan = (
        sqlite
          .prepare(`EXPLAIN QUERY PLAN ${sql}`)
          .all(...(values as Array<string | number>)) as Array<{
          detail: string;
        }>
      ).map(({ detail }) => detail);
      const search =
        /SEARCH plugin_file USING INDEX (\S+) \(plugin_id=\? AND person_id=\? AND key>\? AND key<\?\)/.exec(
          plan.join(" | "),
        );
      expect(search, plan.join(" | ")).not.toBeNull();
      // The index is the one UNIQUE (plugin_id, person_id, key) makes.
      expect(
        (
          sqlite.prepare(`PRAGMA index_info(${search?.[1]})`).all() as Array<{
            name: string;
          }>
        ).map(({ name }) => name),
      ).toEqual(["plugin_id", "person_id", "key"]);
      expect(plan.join(" | ")).not.toMatch(/SCAN plugin_file/);
    }
  });

  it("ends after the last code point, or has no end (14)", () => {
    expect(prefixEnd("")).toBeUndefined();
    expect(prefixEnd("export:")).toBe("export;");
    expect(prefixEnd(`a${String.fromCodePoint(0x10ffff)}`)).toBe("b");
    expect(prefixEnd(String.fromCodePoint(0xd7ff))).toBe(
      String.fromCodePoint(0xe000),
    );
    expect(prefixEnd(String.fromCodePoint(0x10ffff))).toBeUndefined();
  });
});
