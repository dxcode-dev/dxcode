import { readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { loadMigrationManifest } from "../../scripts/migration-manifest.mjs";
import { WeightedShardSequencer } from "../../scripts/test-shard-sequencer.js";
import { readDeployedRelease } from "./scripts/deployed-release.mjs";
import { prebundledPackageImports } from "./test/prebundled-packages.js";

// Each test file starts a fresh Worker that imports all of Core. Loading every
// dependency module by module cost about 9 s per file, so Vite pre-bundles the
// third-party packages Core and its tests import (test/prebundled-packages.ts),
// never a package of this workspace.

type D1Migration = { readonly name: string; readonly queries: string[] };
type SnapshotStatement = {
  readonly sql: string;
  readonly params: ReadonlyArray<string | number | null>;
};

// Applying every migration took each test file about 1.2 s, a third of its
// setup. The config applies them once, with SQLite in Node, exactly as
// applyD1Migrations would (one transaction per migration, then its
// d1_migrations row), and hands each file the resulting schema and rows as
// one batch. schema-snapshot.test.ts proves the batch matches migrating D1.
const schemaSnapshot = (
  migrations: ReadonlyArray<D1Migration>,
): ReadonlyArray<SnapshotStatement> => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE IF NOT EXISTS "d1_migrations" (
\t\tid         INTEGER PRIMARY KEY AUTOINCREMENT,
\t\tname       TEXT UNIQUE,
\t\tapplied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
\t);`);
  const record = db.prepare('INSERT INTO "d1_migrations" (name) VALUES (?);');
  for (const migration of migrations) {
    db.exec("BEGIN");
    for (const query of migration.queries) db.exec(query);
    record.run(migration.name);
    db.exec("COMMIT");
  }
  const objects = db
    .prepare(
      `SELECT type, name, sql FROM sqlite_master
       WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
       ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1
                WHEN 'view' THEN 2 ELSE 3 END, rowid`,
    )
    .all() as Array<{ type: string; name: string; sql: string }>;
  const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
  const rows = objects
    .filter(({ type }) => type === "table")
    .flatMap(({ name }) =>
      (
        db.prepare(`SELECT * FROM ${quote(name)}`).all() as Array<
          Record<string, unknown>
        >
      ).map((row) => {
        const params = Object.values(row).map((value) => {
          if (
            value === null ||
            typeof value === "string" ||
            typeof value === "number"
          )
            return value;
          throw new Error(
            `Migrated table ${name} holds a ${typeof value} the snapshot cannot carry.`,
          );
        });
        return {
          sql: `INSERT INTO ${quote(name)} (${Object.keys(row).map(quote).join(", ")}) VALUES (${params.map(() => "?").join(", ")})`,
          params,
        };
      }),
    );
  // AUTOINCREMENT counters, including the ones a rebuilt table left at 0.
  const sequences = (
    db.prepare("SELECT name, seq FROM sqlite_sequence").all() as Array<{
      name: string;
      seq: number;
    }>
  ).map(({ name, seq }) => ({
    sql: "INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)",
    params: [name, seq],
  }));
  db.close();
  // Triggers come last, after the rows, so seeding fires none of them.
  return [
    ...objects
      .filter(({ type }) => type !== "trigger")
      .map(({ sql }) => ({ sql, params: [] })),
    ...rows,
    // Seeding rows already counted some; replace the counters wholesale.
    { sql: "DELETE FROM sqlite_sequence", params: [] },
    ...sequences,
    ...objects
      .filter(({ type }) => type === "trigger")
      .map(({ sql }) => ({ sql, params: [] })),
  ];
};

const testMigrations = await (async () => {
  const manifest = await loadMigrationManifest();
  const migrations = await readD1Migrations(
    path.join(import.meta.dirname, "migrations"),
  );
  const migrationsByName = new Map(
    migrations.map((migration) => [migration.name, migration]),
  );
  return manifest.d1.map(({ filename }) => {
    const migration = migrationsByName.get(filename);
    if (migration === undefined) {
      throw new Error(`Canonical D1 migration was not loaded: ${filename}`);
    }
    return migration;
  });
})();

// The Release integration gate runs these tests as `--shard` parts. Vitest's
// equal-count split put the slowest files together (one part took 16.7
// minutes while others took 7.5); this splits by each file's recorded test
// seconds (test/worker/shard-weights.json, from a Release dry run) plus its
// setup, about 22 s per file in the Worker pool.
const workerSeconds: Readonly<Record<string, number>> = JSON.parse(
  readFileSync(
    new URL("./test/worker/shard-weights.json", import.meta.url),
    "utf8",
  ),
);
const WORKER_FILE_SETUP_SECONDS = 22;
class WorkerShardSequencer extends WeightedShardSequencer {
  constructor(ctx: ConstructorParameters<typeof WeightedShardSequencer>[0]) {
    super(ctx, workerSeconds, WORKER_FILE_SETUP_SECONDS);
  }
}

export default defineConfig({
  define: {
    __DX_CORE_DEV_FIXTURES__: "true",
    __DX_RELEASE__: JSON.stringify(readDeployedRelease()),
    // DX_RECORD_SPAN_BASELINE=1 (with -u) rewrites artifacts/message-journey/baseline.json.
    __DX_RECORD_SPAN_BASELINE__: JSON.stringify(
      process.env.DX_RECORD_SPAN_BASELINE === "1",
    ),
    // DX_CAPTURE_USAGE_EVENT_SQL=1 (with -u) writes the usage_event statements
    // each file runs to artifacts/usage-event-statements/ (usage-event-plans.ts).
    // The flag is that folder's name, or "" when not capturing, so the
    // snapshot path names it: check-export-reads.mjs treats only such a
    // snapshot as a recording.
    __DX_CAPTURE_USAGE_EVENT_SQL__: JSON.stringify(
      process.env.DX_CAPTURE_USAGE_EVENT_SQL === "1"
        ? "usage-event-statements"
        : "",
    ),
    // DX_RECORD_D1_CALLS=<name> (with -u) writes artifacts/request-d1-calls/<name>.json.
    __DX_RECORD_D1_CALLS__: JSON.stringify(
      /^[\w-]+$/.test(process.env.DX_RECORD_D1_CALLS ?? "")
        ? process.env.DX_RECORD_D1_CALLS
        : "",
    ),
  },
  plugins: [
    cloudflareTest(async () => ({
      main: "./src/cloudflare.ts",
      wrangler: { configPath: "./test/wrangler.test.jsonc" },
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: testMigrations,
          TEST_SCHEMA_SNAPSHOT: schemaSnapshot(testMigrations),
          // Opt-in: a test that sends one real request with this key.
          ...(process.env.DX_TEST_SARVAM_API_KEY
            ? { DX_TEST_SARVAM_API_KEY: process.env.DX_TEST_SARVAM_API_KEY }
            : {}),
          // Opt-in: Agent37 Orbs created and deleted on a real account.
          ...(process.env.DX_TEST_AGENT37_API_KEY
            ? { DX_TEST_AGENT37_API_KEY: process.env.DX_TEST_AGENT37_API_KEY }
            : {}),
          ...(process.env.DX_TEST_AGENT37_TEMPLATE
            ? { DX_TEST_AGENT37_TEMPLATE: process.env.DX_TEST_AGENT37_TEMPLATE }
            : {}),
        },
      },
    })),
  ],
  test: {
    name: "core-worker-d1",
    include: ["test/worker/**/*.test.ts"],
    sequence: { sequencer: WorkerShardSequencer },
    setupFiles: [
      "./test/worker/network-boundary.ts",
      "./test/worker/apply-migrations.ts",
      "./test/worker/usage-event-plans.ts",
    ],
    fileParallelism: true,
    // Each test drives a workerd isolate and real D1: 1-2 s alone, and a full
    // run on a few cores stretches that past vitest's 5 s unit-test default
    // (spaces-gate ran 7.2 s, claude-plan-pick 5.3 s). Lifecycle tests get
    // the same 30 s.
    testTimeout: 30_000,
    deps: {
      optimizer: {
        ssr: {
          enabled: true,
          include: prebundledPackageImports(import.meta.dirname),
          rolldownOptions: {
            external: [/^(node|cloudflare|workerd):/, ...builtinModules],
          },
        },
      },
    },
  },
});
