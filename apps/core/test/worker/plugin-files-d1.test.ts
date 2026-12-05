import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  getFile,
  pluginFilesPrefix,
  putFile,
} from "../../src/plugins/files/store.js";

/**
 * The reserving batch of a plugin file's put (wiki/plugin-files-design.md,
 * "The tables and a put") on real D1 in workerd, and its object in R2
 * through FixedLengthStream with its SHA-256. The unit tests run the same
 * batch on node:sqlite; this one proves what only D1 can: that inside a D1
 * batch, `changes()` in the INSERT sees the UPDATE before it.
 *
 * Ways it could fail on D1 and not on SQLite:
 * 1. `changes()` reads the `INSERT OR IGNORE` of the counter row, so the
 *    first put inserts no row, or a put over the ceiling inserts one.
 * 2. A put on a removed install raises its counter.
 * 3. A stream's object is stored though its bytes do not match, or a good
 *    stream is refused.
 */

const LIMITS = {
  fileBytes: 1_000,
  installBytes: 10,
  perInstall: 5,
  writingMs: 15 * 60_000,
};

const hex = async (bytes: Uint8Array) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

const install = async () => {
  const id = `plg_${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO trusted_plugin (
       id, scope, target_id, name, enabled, active_version, health_status,
       kind, created_at, updated_at
     ) VALUES (?, 'personal', 'usr_files_d1', ?, 1, '1.0.0', 'unchecked', 'bundle', ?, ?)`,
  )
    .bind(id, `files-d1-${id.slice(-8)}`, now, now)
    .run();
  return id;
};

const put = async (
  installId: string,
  key: string,
  text: string,
  sha?: string,
) => {
  const bytes = new TextEncoder().encode(text);
  return putFile(
    env.DB,
    env.DX_STORAGE as R2Bucket,
    installId,
    {
      key,
      name: `${key}.txt`,
      mediaType: "text/plain",
      bytes: bytes.byteLength,
      sha256: sha ?? (await hex(bytes)),
      body: new Blob([bytes]).stream(),
    },
    LIMITS,
  );
};

const state = async (installId: string) => ({
  rows: (
    await env.DB.prepare(
      "SELECT key, state FROM plugin_file WHERE plugin_id = ? ORDER BY key",
    )
      .bind(installId)
      .all<{ key: string; state: string }>()
  ).results,
  usage: await env.DB.prepare(
    "SELECT bytes, files FROM plugin_file_usage WHERE plugin_id = ?",
  )
    .bind(installId)
    .first<{ bytes: number; files: number }>(),
  objects: (
    await (env.DX_STORAGE as R2Bucket).list({
      prefix: pluginFilesPrefix(installId),
    })
  ).objects.length,
});

describe("a plugin file's put on real D1", () => {
  it("stores the first put of a new install, and inserts no row over the ceiling (1)", async () => {
    const id = await install();
    const first = await put(id, "a", "hello");
    expect(first).toMatchObject({ repeated: false });
    expect(await state(id)).toEqual({
      rows: [{ key: "a", state: "ready" }],
      usage: { bytes: 5, files: 1 },
      objects: 1,
    });
    // 5 + 6 bytes is over the install's 10.
    expect(await put(id, "b", "world!")).toEqual({ refused: "install_bytes" });
    expect(await state(id)).toEqual({
      rows: [{ key: "a", state: "ready" }],
      usage: { bytes: 5, files: 1 },
      objects: 1,
    });
    const read = await getFile(env.DB, env.DX_STORAGE as R2Bucket, id, {
      key: "a",
    });
    expect(await new Response(read?.body).text()).toBe("hello");
  });

  it("moves no counter for a removed install (2)", async () => {
    const id = await install();
    await put(id, "a", "hi");
    await env.DB.prepare(
      "UPDATE trusted_plugin SET removed_at = ? WHERE id = ?",
    )
      .bind(new Date().toISOString(), id)
      .run();
    expect(await put(id, "b", "hey")).toEqual({ refused: "removed" });
    expect(await state(id)).toEqual({
      rows: [{ key: "a", state: "ready" }],
      usage: { bytes: 2, files: 1 },
      objects: 1,
    });
  });

  it("stores a stream only when its bytes match their SHA-256 (3)", async () => {
    const id = await install();
    expect(await put(id, "bad", "hello", "0".repeat(64))).toEqual({
      refused: "bad_bytes",
    });
    expect(await state(id)).toEqual({
      rows: [],
      usage: { bytes: 0, files: 0 },
      objects: 0,
    });
  });
});
