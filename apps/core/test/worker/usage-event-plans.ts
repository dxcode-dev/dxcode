import { env } from "cloudflare:test";
import { afterAll, afterEach } from "vitest";
import { growingTableScans } from "./query-plans.js";

/**
 * Plans every statement Core sends that names usage_event, in every worker
 * test file, and fails the file when one scans the table.
 *
 * usage_event gets a row per model call, tool call, and turn, and keeps 10
 * B-trees up to date on each insert, so an index that no statement needs is
 * pure write cost; dropping one is safe only while no reader falls back to a
 * scan. This setup wraps `env.DB` so each statement prepared from
 * `apps/core/src/` (not a test's own seeding SQL) is noted by its text, and
 * after the file runs `growingTableScans` plans each one on the migrated
 * schema. A statement the tests never run is not checked: a new reader needs
 * a worker test that runs it.
 *
 * DX_CAPTURE_USAGE_EVENT_SQL=1 (with -u) also writes each file's statements
 * to artifacts/usage-event-statements/<file>.jsonl, one `{ sql }` per line,
 * the input internal/d1-query-plans/index-usage.mjs reads.
 */

/** "usage-event-statements" while capturing, else "". */
declare const __DX_CAPTURE_USAGE_EVENT_SQL__: string;

const statements = new Set<string>();
const namesUsageEvent = /\busage_event\b/i;
/**
 * A frame in Core's own source, not a test file or a dependency. The file
 * names come from V8's call sites directly: a formatted `stack` goes through
 * Vitest's source maps, which made the rollup matrix tests 15 times slower.
 */
const fromCore = () => {
  const format = Error.prepareStackTrace;
  Error.prepareStackTrace = (_error, sites) =>
    sites.map((site) => site.getFileName() ?? "").join("\n");
  try {
    return /\/apps\/core\/src\//.test(new Error().stack ?? "");
  } finally {
    Error.prepareStackTrace = format;
  }
};

const noting = <T extends D1Database | D1DatabaseSession>(target: T): T =>
  new Proxy(target, {
    get(inner, property) {
      const value = Reflect.get(inner, property, inner);
      if (property === "prepare")
        return (sql: string) => {
          if (!statements.has(sql) && namesUsageEvent.test(sql) && fromCore())
            statements.add(sql);
          return inner.prepare(sql);
        };
      if (property === "withSession" && "withSession" in inner)
        return (constraint?: string) => noting(inner.withSession(constraint));
      return typeof value === "function" ? value.bind(inner) : value;
    },
  });

const database = env.DB;
env.DB = noting(database);

// The statements so far, after each test: a file snapshot needs a test.
afterEach(async ({ expect, task }) => {
  if (__DX_CAPTURE_USAGE_EVENT_SQL__ === "" || statements.size === 0) return;
  const file = task.file.name
    .split("/")
    .at(-1)
    ?.replace(/\.test\.ts$/, "");
  await expect(
    `${[...statements].map((sql) => JSON.stringify({ sql })).join("\n")}\n`,
  ).toMatchFileSnapshot(
    `../../../../artifacts/${__DX_CAPTURE_USAGE_EVENT_SQL__}/${file}.jsonl`,
  );
});

afterAll(async () => {
  if (statements.size === 0) return;
  const scans = (await growingTableScans(database, statements)).filter(
    ({ table }) => table === "usage_event",
  );
  if (scans.length > 0)
    throw new Error(
      `These statements scan usage_event:\n${scans.map(({ detail, sql }) => `  ${detail}: ${sql}`).join("\n")}`,
    );
});
