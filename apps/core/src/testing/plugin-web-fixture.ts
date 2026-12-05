import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { PluginTarget, StoredPluginBundle } from "@dx/domain";
import { Effect, Layer } from "effect";
import manifest from "../../migration-manifest.json" with { type: "json" };
import { SettingsAudit } from "../settings/audit.js";
import { pluginBundleLayers } from "../settings/plugins/bundles/layers.js";
import { PluginBundleService } from "../settings/plugins/bundles/service.js";
import {
  buildZip,
  type FixtureEntry,
} from "../settings/plugins/bundles/zip-fixture.js";

/**
 * Plugin web files on the real migrations in SQLite, with an R2 bucket in
 * memory, for the unit tests the Release gates run: installs go through
 * `PluginBundleService`, as the install routes call it.
 */

export const AT = "2026-12-04T10:00:00.000Z";

/** Every migration applied once into a file; each test opens a copy. */
export const migratedTemplate = (upTo?: string) => {
  // Only a private test names a migration (`*-migration.test.ts`): the
  // public export squashes them, so a name it lacks is a mistake, not "all".
  if (
    upTo !== undefined &&
    !manifest.d1.some(({ filename }) => filename === upTo)
  )
    throw new Error(
      `No migration ${upTo}: name one only in a *-migration.test.ts, which the public export leaves out.`,
    );
  const folder = mkdtempSync(join(tmpdir(), "dx-plugin-web-"));
  const template = join(folder, "template.db");
  const sqlite = new DatabaseSync(template);
  for (const migration of manifest.d1) {
    if (upTo !== undefined && migration.filename > upTo) break;
    sqlite.exec(
      readFileSync(
        new URL(`../../migrations/${migration.filename}`, import.meta.url),
        "utf8",
      ),
    );
  }
  sqlite.close();
  const open: Array<DatabaseSync> = [];
  return {
    copy: () => {
      const path = join(folder, `${crypto.randomUUID()}.db`);
      copyFileSync(template, path);
      const database = new DatabaseSync(path);
      database.exec("PRAGMA foreign_keys = ON");
      open.push(database);
      return database;
    },
    close: () => {
      for (const database of open.splice(0)) database.close();
    },
    remove: () => rmSync(folder, { recursive: true, force: true }),
  };
};

/** The parts of D1 Core uses, over SQLite. */
export const sqliteD1 = (sqlite: DatabaseSync) => {
  const statement = (sql: string, values: SQLInputValue[] = []) => ({
    sql,
    reads: /^\s*(SELECT|WITH)\b/i.test(sql) || /\bRETURNING\b/i.test(sql),
    bind: (...parameters: SQLInputValue[]) => statement(sql, parameters),
    run: async () => {
      const result = sqlite.prepare(sql).run(...values);
      return {
        success: true,
        results: [],
        meta: { changes: Number(result.changes) },
      };
    },
    all: async () => ({
      success: true,
      results: sqlite.prepare(sql).all(...values),
      meta: {},
    }),
    raw: async () =>
      sqlite
        .prepare(sql)
        .all(...values)
        .map((row) => Object.values(row as object)),
    first: async (column?: string) => {
      const row = (sqlite.prepare(sql).get(...values) ?? null) as Record<
        string,
        unknown
      > | null;
      return column === undefined || row === null ? row : row[column];
    },
  });
  return {
    prepare: statement,
    batch: async (statements: Array<ReturnType<typeof statement>>) => {
      sqlite.exec("BEGIN");
      try {
        const results = [];
        for (const item of statements) {
          results.push(item.reads ? await item.all() : await item.run());
        }
        sqlite.exec("COMMIT");
        return results;
      } catch (cause) {
        sqlite.exec("ROLLBACK");
        throw cause;
      }
    },
    exec: async (sql: string) => {
      sqlite.exec(sql);
      return { count: 1, duration: 0 };
    },
  } as unknown as D1Database;
};

/** An R2 bucket in memory: what it holds, and the calls it took. */
export const memoryBucket = () => {
  const objects = new Map<
    string,
    { bytes: Uint8Array; contentType: string | undefined }
  >();
  const calls = { put: 0, delete: 0, list: 0, get: 0 };
  let failDeletes = 0;
  let failPutsAfter: number | undefined;
  // Gates that hold puts or deletes until released, to order two requests.
  const gates: Record<
    "put" | "delete",
    { held: Promise<void> | undefined; waiting: number }
  > = {
    put: { held: undefined, waiting: 0 },
    delete: { held: undefined, waiting: 0 },
  };
  const pass = async (kind: "put" | "delete") => {
    const gate = gates[kind];
    if (gate.held === undefined) return;
    gate.waiting += 1;
    await gate.held;
    gate.waiting -= 1;
  };
  let onDelete: ((keys: ReadonlyArray<string>) => void) | undefined;
  let onPut: ((key: string) => Promise<void> | void) | undefined;
  let onGet: ((key: string) => Promise<void> | void) | undefined;
  const bucket = {
    head: async (key: string) => (objects.has(key) ? { key } : null),
    put: async (
      key: string,
      value: Uint8Array | ReadableStream<Uint8Array>,
      options?: {
        httpMetadata?: { contentType?: string };
        sha256?: string;
      },
    ) => {
      await pass("put");
      await onPut?.(key);
      calls.put += 1;
      if (failPutsAfter !== undefined && calls.put > failPutsAfter)
        throw new Error("R2 is unavailable.");
      // A stream is read whole, as R2 reads the body it is handed.
      const bytes =
        value instanceof ReadableStream
          ? new Uint8Array(await new Response(value).arrayBuffer())
          : new Uint8Array(value);
      // R2 refuses bytes whose SHA-256 is not the one given.
      if (options?.sha256 !== undefined) {
        const actual = [
          ...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
        ]
          .map((byte) => byte.toString(16).padStart(2, "0"))
          .join("");
        if (actual !== options.sha256)
          throw new Error(
            "put: The SHA-256 checksum you specified did not match what we received.",
          );
      }
      objects.set(key, {
        bytes,
        contentType: options?.httpMetadata?.contentType,
      });
      return { key, size: bytes.byteLength };
    },
    get: async (
      key: string,
      options?: { range?: { offset?: number; length?: number } },
    ) => {
      await onGet?.(key);
      calls.get += 1;
      const object = objects.get(key);
      if (object === undefined) return null;
      const offset = options?.range?.offset ?? 0;
      const length = options?.range?.length ?? object.bytes.byteLength - offset;
      const part = object.bytes.slice(offset, offset + length);
      return {
        key,
        size: object.bytes.byteLength,
        ...(options?.range === undefined ? {} : { range: { offset, length } }),
        body: new Blob([part]).stream(),
        arrayBuffer: async () => part.slice().buffer,
      };
    },
    list: async (options: {
      prefix?: string;
      limit?: number;
      cursor?: string;
    }) => {
      calls.list += 1;
      const keys = [...objects.keys()]
        .filter((key) => key.startsWith(options.prefix ?? ""))
        .sort();
      const limit = options.limit ?? 1_000;
      const from = options.cursor === undefined ? 0 : Number(options.cursor);
      const page = keys.slice(from, from + limit);
      const truncated = keys.length > from + limit;
      return {
        objects: page.map((key) => ({ key })),
        truncated,
        ...(truncated ? { cursor: String(from + limit) } : {}),
      };
    },
    delete: async (keys: string | ReadonlyArray<string>) => {
      await pass("delete");
      calls.delete += 1;
      if (failDeletes > 0) {
        failDeletes -= 1;
        throw new Error("R2 is unavailable.");
      }
      const list = typeof keys === "string" ? [keys] : keys;
      onDelete?.(list);
      for (const key of list) objects.delete(key);
    },
  };
  return {
    bucket: bucket as unknown as R2Bucket,
    objects,
    calls,
    /** Keys under a prefix, sorted. */
    keys: (prefix: string) =>
      [...objects.keys()].filter((key) => key.startsWith(prefix)).sort(),
    /** Every put after the next `count` fails, until reset with undefined. */
    failPutsAfter: (count: number | undefined) => {
      failPutsAfter = count === undefined ? undefined : calls.put + count;
    },
    /** The next `count` deletes fail. */
    failNextDeletes: (count: number) => {
      failDeletes = count;
    },
    /** Runs before each get reads, with its key. */
    onGet: (hook: ((key: string) => Promise<void> | void) | undefined) => {
      onGet = hook;
    },
    /** Runs before each put takes effect, with its key. */
    onPut: (hook: ((key: string) => Promise<void> | void) | undefined) => {
      onPut = hook;
    },
    /** Runs before each delete call takes effect, with its keys. */
    onDelete: (hook: ((keys: ReadonlyArray<string>) => void) | undefined) => {
      onDelete = hook;
    },
    /**
     * Holds every put or delete until the returned release runs; `waiting`
     * answers whether a call is held, so a test knows it got that far.
     */
    hold: (kind: "put" | "delete") => {
      let release = () => {};
      gates[kind].held = new Promise<void>((resolve) => {
        release = resolve;
      });
      return {
        waiting: () => gates[kind].waiting > 0,
        /** How many calls are held. */
        count: () => gates[kind].waiting,
        release: () => {
          gates[kind].held = undefined;
          release();
        },
      };
    },
  };
};

/** People and workspaces: Ada owns Acme, Ben is a member, Cy is neither. */
export const seedPeople = (sqlite: DatabaseSync) => {
  const user = sqlite.prepare(
    `INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt)
     VALUES (?, ?, ?, 1, 1, 1)`,
  );
  user.run("usr_ada", "Ada", "ada@example.test");
  user.run("usr_ben", "Ben", "ben@example.test");
  user.run("usr_cy", "Cy", "cy@example.test");
  const org = sqlite.prepare(
    "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, 1)",
  );
  org.run("org_acme", "Acme", "acme");
  org.run("org_globex", "Globex", "globex");
  const member = sqlite.prepare(
    "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, 1)",
  );
  member.run("mem_ada", "org_acme", "usr_ada", "owner");
  member.run("mem_ben", "org_acme", "usr_ben", "member");
  member.run("mem_cy", "org_globex", "usr_cy", "owner");
};

const PLUGIN_SCHEMA =
  "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json";

/** A plugin package with one screen and the given `web/` files. */
export const screenPackage = (
  web: ReadonlyArray<FixtureEntry>,
  options: {
    readonly name?: string;
    readonly version?: string;
    /** Exported functions a screen may call with `exports.call`. */
    readonly exports?: ReadonlyArray<string>;
    /** More of the screen's manifest entry, such as `allow`. */
    readonly screen?: Readonly<Record<string, unknown>>;
    /** More of the `dev.dxcode` block, such as `objects`. */
    readonly extension?: Readonly<Record<string, unknown>>;
  } = {},
) =>
  buildZip([
    {
      name: "plugin.json",
      content: JSON.stringify({
        $schema: PLUGIN_SCHEMA,
        name: options.name ?? "acme.oncall",
        version: options.version ?? "1.5.0",
        extensions: {
          "dev.dxcode": {
            apiVersion: 1,
            entry: "dev.dxcode/index.js",
            ...(options.exports === undefined
              ? {}
              : {
                  exports: options.exports.map((name) => ({
                    name,
                    description: `Runs ${name}.`,
                  })),
                }),
            views: [
              {
                id: "oncall",
                title: "On-call schedule",
                module: "web/oncall.js",
                ...options.screen,
              },
            ],
            ...options.extension,
          },
        },
      }),
    },
    { name: "dev.dxcode/index.js", content: "export default () => {};\n" },
    ...web,
  ]);

/** The plugin service as the install routes build it. */
export const pluginService = (
  db: D1Database,
  bucket: R2Bucket,
  options: {
    readonly DX_PLUGIN_GUARDS?: string;
    /** The deployment runs plugin objects; off unless a test says so. */
    readonly objects?: boolean;
  } = {},
  /** Held-back writes, as the install, update, and files routes run. */
  deferWrites = true,
) => {
  const layerFor = (held: boolean) =>
    pluginBundleLayers(db, bucket, {
      deferWrites: held,
      triggerSecret: undefined,
      configKeys: undefined,
      browserSession: true,
      installsChanged: async () => undefined,
      objects: options.objects === true,
      guards:
        options.DX_PLUGIN_GUARDS === undefined
          ? {}
          : { DX_PLUGIN_GUARDS: options.DX_PLUGIN_GUARDS },
    }).pipe(Layer.provide(SettingsAudit.layer));
  // Install and update hold their writes back; removal does not.
  const run = <A, E>(
    effect: Effect.Effect<A, E, PluginBundleService>,
    held = deferWrites,
  ): Promise<A> =>
    Effect.runPromise(
      effect.pipe(Effect.provide(layerFor(held))) as Effect.Effect<A, E>,
    );
  const audit = (userId: string) => ({ userId, requestId: "req_test" });
  return {
    /** Previews and installs a ZIP into the target, as the person. */
    install: (target: PluginTarget, bytes: Uint8Array, userId: string) =>
      run(
        Effect.gen(function* () {
          const service = yield* PluginBundleService;
          const input = { type: "zip", bytes, label: "plugin.zip" } as const;
          const preview = yield* service.preview(target, input);
          return yield* service.install(
            target,
            input,
            preview.bundle.integrity,
            audit(userId) as never,
          );
        }),
      ),
    /** Previews and applies an update from a ZIP. */
    update: (
      target: PluginTarget,
      id: StoredPluginBundle["id"],
      bytes: Uint8Array,
      userId: string,
    ) =>
      run(
        Effect.gen(function* () {
          const service = yield* PluginBundleService;
          const input = { type: "zip", bytes, label: "plugin.zip" } as const;
          const preview = yield* service.previewUpdate(target, id, input);
          return yield* service.update(
            target,
            id,
            input,
            preview.bundle.integrity,
            audit(userId) as never,
            true,
          );
        }),
      ),
    remove: (
      target: PluginTarget,
      id: StoredPluginBundle["id"],
      userId: string,
    ) =>
      run(
        Effect.gen(function* () {
          const service = yield* PluginBundleService;
          yield* service.remove(target, id, audit(userId) as never);
        }),
        false,
      ),
  };
};
