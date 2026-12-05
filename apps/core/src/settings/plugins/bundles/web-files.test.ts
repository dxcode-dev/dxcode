import type { DatabaseSync } from "node:sqlite";
import { MAX_WEB_PATH_CHARS, type PluginTarget } from "@dx/domain";
import { Effect, Result } from "effect";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
  memoryBucket,
  migratedTemplate,
  pluginService,
  screenPackage,
  seedPeople,
  sqliteD1,
} from "../../../testing/plugin-web-fixture.js";
import { deleteWorkspace } from "../../workspace/deletion.js";
import { pluginBundleLayers } from "./layers.js";
import { PluginBundleService } from "./service.js";
import {
  pluginWebObjectKey,
  pluginWebPrefix,
  purgeRemovedInstallWebFiles,
} from "./web-files.js";

/*
 * Where an install's web/ files live (wiki/plugin-screens-design.md, "How
 * the code reaches the browser"), on the real migrations and the real
 * install service, with R2 in memory. Ways it could fail, each covered
 * below:
 *
 * 1. A file is not in R2 at plugin-web/<installId>/<sha256>, or its row in
 *    trusted_plugin_web_file is missing or names another version.
 * 2. Identical files are written twice, or one install's files are shared
 *    with another's, so removing one breaks the other.
 * 3. An update loses the files it kept, or rewrites an old version's rows.
 * 4. Removing an install leaves its objects, deletes its rows, or deletes
 *    another install's objects.
 * 5. Deleting a workspace leaves its installs' objects, or deletes a
 *    member's personal install's.
 * 6. An R2 failure during a removal is never retried, or the sweep marks
 *    an install purged though its objects remain.
 * 7. The table can be updated or deleted from, or holds a path outside web/.
 *
 * Migration 0284 over installs removed before it is
 * web-files-migration.test.ts: it replays private migration history.
 */

const template = migratedTemplate();
afterEach(() => template.close());
afterAll(() => template.remove());

const ACME: PluginTarget = { scope: "workspace", id: "org_acme" } as never;
const GLOBEX: PluginTarget = { scope: "workspace", id: "org_globex" } as never;
const ADA_PERSONAL: PluginTarget = {
  scope: "personal",
  id: "usr_ada",
} as never;

const setup = () => {
  const sqlite = template.copy();
  seedPeople(sqlite);
  const db = sqliteD1(sqlite);
  const r2 = memoryBucket();
  return { sqlite, db, r2, plugins: pluginService(db, r2.bucket) };
};

const web = [
  { name: "web/oncall.js", content: "export default {};\n" },
  { name: "web/grid.css", content: "a{}" },
  // The same bytes twice: one object.
  { name: "web/copy.css", content: "a{}" },
];

const rows = (sqlite: DatabaseSync, pluginId: string) =>
  sqlite
    .prepare(
      `SELECT version, path, integrity, bytes, media_type FROM trusted_plugin_web_file
        WHERE plugin_id = ? ORDER BY version, path`,
    )
    .all(pluginId) as Array<{
    version: string;
    path: string;
    integrity: string;
    bytes: number;
    media_type: string;
  }>;

describe("an install's web/ files", () => {
  it("are in R2 under the install, each distinct file once, and listed with the version", async () => {
    const { sqlite, r2, plugins } = setup();
    const installed = await plugins.install(
      ACME,
      await screenPackage(web),
      "usr_ada",
    );
    const listed = rows(sqlite, installed.id);
    expect(
      listed.map(({ path, bytes, media_type }) => [path, bytes, media_type]),
    ).toEqual([
      ["web/copy.css", 3, "text/css; charset=utf-8"],
      ["web/grid.css", 3, "text/css; charset=utf-8"],
      ["web/oncall.js", 19, "text/javascript; charset=utf-8"],
    ]);
    expect(new Set(listed.map(({ version }) => version))).toEqual(
      new Set([installed.version]),
    );
    expect(r2.keys(pluginWebPrefix(installed.id))).toEqual(
      [
        ...new Set(
          listed.map(({ integrity }) =>
            pluginWebObjectKey(installed.id, integrity),
          ),
        ),
      ].sort(),
    );
    expect(r2.keys("plugin-web/")).toHaveLength(2);
    const css = listed.find(({ path }) => path === "web/grid.css");
    expect(
      new TextDecoder().decode(
        r2.objects.get(pluginWebObjectKey(installed.id, css?.integrity ?? ""))
          ?.bytes,
      ),
    ).toBe("a{}");
    expect(installed.manifest.code?.webTree).toMatch(/^[0-9a-f]{64}$/);
  });

  it("keep an old version's rows on update; the new version lists its own", async () => {
    const { sqlite, r2, plugins } = setup();
    const first = await plugins.install(
      ACME,
      await screenPackage(web),
      "usr_ada",
    );
    const second = await plugins.update(
      ACME,
      first.id,
      await screenPackage(
        [
          { name: "web/oncall.js", content: "export default { v: 2 };\n" },
          web[1] as never,
        ],
        { version: "1.5.1" },
      ),
      "usr_ada",
    );
    expect(second.version).not.toBe(first.version);
    expect(second.manifest.code?.webTree).not.toBe(
      first.manifest.code?.webTree,
    );
    const listed = rows(sqlite, first.id);
    expect(
      listed.filter(({ version }) => version === first.version),
    ).toHaveLength(3);
    expect(
      listed
        .filter(({ version }) => version === second.version)
        .map(({ path }) => path),
    ).toEqual(["web/grid.css", "web/oncall.js"]);
    // The kept file is one object; the changed module replaced the old
    // one, which only the first version named (web-files-cleanup.test.ts).
    expect(r2.keys(pluginWebPrefix(first.id))).toEqual(
      [
        ...new Set(
          listed
            .filter(({ version }) => version === second.version)
            .map(({ integrity }) => pluginWebObjectKey(first.id, integrity)),
        ),
      ].sort(),
    );
    expect(r2.keys(pluginWebPrefix(first.id))).toHaveLength(2);
  });

  it("leave R2 with the install; its rows stay; another workspace's copy stays", async () => {
    const { sqlite, r2, plugins } = setup();
    const acme = await plugins.install(
      ACME,
      await screenPackage(web),
      "usr_ada",
    );
    const globex = await plugins.install(
      GLOBEX,
      await screenPackage(web),
      "usr_cy",
    );
    const before = r2.keys("plugin-web/");
    expect(r2.keys(pluginWebPrefix(acme.id))).toHaveLength(2);
    expect(r2.keys(pluginWebPrefix(globex.id))).toHaveLength(2);

    await plugins.remove(GLOBEX, globex.id, "usr_cy");

    expect(r2.keys(pluginWebPrefix(globex.id))).toEqual([]);
    expect(r2.keys(pluginWebPrefix(acme.id))).toHaveLength(2);
    expect(rows(sqlite, globex.id)).toHaveLength(3);
    const marked = sqlite
      .prepare(
        "SELECT removed_at, web_purged_at FROM trusted_plugin WHERE id = ?",
      )
      .get(globex.id) as {
      removed_at: string | null;
      web_purged_at: string | null;
    };
    expect(marked.removed_at).not.toBeNull();
    expect(marked.web_purged_at).not.toBeNull();
    expect(before).toHaveLength(4);
  });

  it("leave R2 when the workspace is deleted; a member's personal install stays", async () => {
    const { sqlite, db, r2, plugins } = setup();
    const workspace = await plugins.install(
      ACME,
      await screenPackage(web),
      "usr_ada",
    );
    const personal = await plugins.install(
      ADA_PERSONAL,
      await screenPackage(web, { name: "acme.personal" }),
      "usr_ada",
    );
    await deleteWorkspace(
      db,
      {
        workspaceId: "org_acme",
        displayName: "Acme",
        shortName: "acme",
        role: "owner",
        userId: "usr_ada",
      },
      { confirmShortName: "acme", threads: [] } as never,
    );
    // The route's waitUntil, then the sweep: both run this.
    expect(
      await purgeRemovedInstallWebFiles(db, r2.bucket, {
        workspaceId: "org_acme",
      }),
    ).toBe(1);
    expect(r2.keys(pluginWebPrefix(workspace.id))).toEqual([]);
    expect(rows(sqlite, workspace.id)).toHaveLength(3);
    expect(r2.keys(pluginWebPrefix(personal.id))).toHaveLength(2);
  });

  it("are deleted by the sweep when the removal's delete failed", async () => {
    const { sqlite, db, r2, plugins } = setup();
    const installed = await plugins.install(
      ACME,
      await screenPackage(web),
      "usr_ada",
    );
    r2.failNextDeletes(1);
    await plugins.remove(ACME, installed.id, "usr_ada");
    // The removal stands; the objects wait for the sweep.
    expect(r2.keys(pluginWebPrefix(installed.id))).toHaveLength(2);
    expect(
      (
        sqlite
          .prepare("SELECT web_purged_at FROM trusted_plugin WHERE id = ?")
          .get(installed.id) as {
          web_purged_at: string | null;
        }
      ).web_purged_at,
    ).toBeNull();
    expect(
      await purgeRemovedInstallWebFiles(db, r2.bucket, { limit: 20 }),
    ).toBe(1);
    expect(r2.keys(pluginWebPrefix(installed.id))).toEqual([]);
    // Nothing left to do: the sweep lists it no more.
    const deletes = r2.calls.delete;
    expect(
      await purgeRemovedInstallWebFiles(db, r2.bucket, { limit: 20 }),
    ).toBe(0);
    expect(r2.calls.delete).toBe(deletes);
  });
});

describe("an install or update that fails", () => {
  it.each([true, false])(
    "leaves no objects when R2 fails midway (held-back writes: %s)",
    async (deferWrites) => {
      const { sqlite, db, r2 } = setup();
      const plugins = pluginService(db, r2.bucket, {}, deferWrites);
      r2.failPutsAfter(1);
      await expect(
        plugins.install(ACME, await screenPackage(web), "usr_ada"),
      ).rejects.toThrow();
      r2.failPutsAfter(undefined);
      expect(r2.keys("plugin-web/")).toEqual([]);
      expect(
        sqlite.prepare("SELECT count(*) AS n FROM trusted_plugin").get(),
      ).toEqual({ n: 0 });
    },
  );

  it("never deletes a live install's files after its rows committed", async () => {
    const { db, r2, plugins } = setup();
    const installed = await plugins.install(
      ACME,
      await screenPackage(web),
      "usr_ada",
    );
    // As after a commit whose answer was lost: the purge finds the row live.
    const { PluginWebStore } = await import("./web-files.js");
    const { Effect } = await import("effect");
    await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* PluginWebStore;
        yield* store.purge(installed.id, { failedInstall: true });
      }).pipe(Effect.provide(PluginWebStore.r2(db, r2.bucket))),
    );
    expect(r2.keys(pluginWebPrefix(installed.id))).toHaveLength(2);
  });

  it("writes only the files the active version lacks on update", async () => {
    const { r2, plugins } = setup();
    const first = await plugins.install(
      ACME,
      await screenPackage(web),
      "usr_ada",
    );
    const puts = r2.calls.put;
    await plugins.update(
      ACME,
      first.id,
      await screenPackage([...web, { name: "web/new.css", content: "b{}" }], {
        version: "1.5.1",
      }),
      "usr_ada",
    );
    expect(r2.calls.put - puts).toBe(1);
  });

  it("stores more than one statement's rows: 2,500 files", async () => {
    const { sqlite, r2, plugins } = setup();
    const many = Array.from({ length: 2_500 }, (_, index) => ({
      name: `web/f/${index}.js`,
      content: `export const n = ${index};\n`,
    }));
    const installed = await plugins.install(
      ACME,
      await screenPackage([web[0] as never, ...many]),
      "usr_ada",
    );
    expect(rows(sqlite, installed.id)).toHaveLength(2_501);
    expect(r2.keys(pluginWebPrefix(installed.id))).toHaveLength(2_501);
  }, 60_000);
});

describe("the operator's guards", () => {
  // Built as the install routes build it: pluginBundleLayers alone carries
  // DX_PLUGIN_GUARDS to the reader, with nothing provided beside it.
  const preview =
    (db: D1Database, bucket: R2Bucket, DX_PLUGIN_GUARDS?: string) =>
    async (bytes: Uint8Array) =>
      Effect.runPromise(
        Effect.result(
          Effect.gen(function* () {
            const service = yield* PluginBundleService;
            return yield* service.preview(ACME, {
              type: "zip",
              bytes,
              label: "plugin.zip",
            });
          }),
        ).pipe(
          Effect.provide(
            pluginBundleLayers(db, bucket, {
              deferWrites: true,
              triggerSecret: undefined,
              configKeys: undefined,
              browserSession: true,
              installsChanged: async () => undefined,
              objects: false,
              guards:
                DX_PLUGIN_GUARDS === undefined ? {} : { DX_PLUGIN_GUARDS },
            }),
          ),
        ),
      );

  it("reach the reader through pluginBundleLayers: lowered refuses, raised lets in", async () => {
    const { db, r2 } = setup();
    const bytes = await screenPackage(web);
    // Three files: in under the default (5,000) and a raised number.
    for (const guards of [undefined, '{"web.files":3}', '{"web.files":6000}'])
      expect(
        Result.isSuccess(await preview(db, r2.bucket, guards)(bytes)),
        guards,
      ).toBe(true);
    const lowered = await preview(db, r2.bucket, '{"web.files":2}')(bytes);
    expect(Result.isFailure(lowered) && lowered.failure).toMatchObject({
      reason: expect.stringMatching(
        /^web\/ holds 3 files; a plugin's web\/ holds at most 2 .*web\.files/,
      ),
    });
    // Past the default: 5,002 files pass only with the raised setting.
    const many = await screenPackage(
      Array.from({ length: 5_001 }, (_, index) => ({
        name: `web/f${index}.js`,
        content: "",
      })).concat(web.slice(0, 1)),
    );
    expect(Result.isFailure(await preview(db, r2.bucket)(many))).toBe(true);
    expect(
      Result.isSuccess(
        await preview(db, r2.bucket, '{"web.files":6000}')(many),
      ),
    ).toBe(true);
  }, 60_000);
});

describe("migration 0284", () => {
  it("keeps web file rows immutable and under web/", async () => {
    const { sqlite, plugins } = setup();
    const installed = await plugins.install(
      ACME,
      await screenPackage(web),
      "usr_ada",
    );
    expect(() =>
      sqlite
        .prepare(
          "UPDATE trusted_plugin_web_file SET bytes = 0 WHERE plugin_id = ?",
        )
        .run(installed.id),
    ).toThrow(/immutable/);
    expect(() =>
      sqlite
        .prepare("DELETE FROM trusted_plugin_web_file WHERE plugin_id = ?")
        .run(installed.id),
    ).toThrow(/immutable/);
    expect(() =>
      sqlite
        .prepare(
          `INSERT INTO trusted_plugin_web_file (plugin_id, version, path, integrity, bytes, media_type)
           VALUES (?, ?, 'dev.dxcode/x.js', ?, 1, 'text/javascript')`,
        )
        .run(installed.id, installed.version, "a".repeat(64)),
    ).toThrow(/CHECK/);
    // A row names a version that exists.
    expect(() =>
      sqlite
        .prepare(
          `INSERT INTO trusted_plugin_web_file (plugin_id, version, path, integrity, bytes, media_type)
           VALUES (?, '9.9.9+none', 'web/x.js', ?, 1, 'text/javascript')`,
        )
        .run(installed.id, "a".repeat(64)),
    ).toThrow(/FOREIGN KEY/);
  });

  it("holds a path of MAX_WEB_PATH_CHARS and refuses one character more, as the reader does", async () => {
    const { sqlite, plugins } = setup();
    const installed = await plugins.install(
      ACME,
      await screenPackage(web),
      "usr_ada",
    );
    const insert = (path: string) =>
      sqlite
        .prepare(
          `INSERT INTO trusted_plugin_web_file (plugin_id, version, path, integrity, bytes, media_type)
           VALUES (?, ?, ?, ?, 1, 'text/javascript')`,
        )
        .run(installed.id, installed.version, path, "b".repeat(64));
    const pathOf = (chars: number) =>
      `web/${"a".repeat(chars - "web/".length - ".js".length)}.js`;
    expect(() => insert(pathOf(MAX_WEB_PATH_CHARS))).not.toThrow();
    expect(() => insert(pathOf(MAX_WEB_PATH_CHARS + 1))).toThrow(/CHECK/);
  });
});
