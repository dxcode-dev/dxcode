/**
 * Finds statements whose plan reads a whole table that grows with use.
 *
 * A table with a row per Thread, turn, event, or request costs more to scan
 * every month: the stale-turn sweep read all of thread_activity_submission
 * every minute until it reached 26,000 rows and 34 ms a run on the larger
 * production installation. `growingTableScans` runs EXPLAIN QUERY PLAN on
 * each statement against the migrated schema and returns every such full
 * scan, so a test fails when a hot statement starts scanning one.
 *
 * A scan through a partial index reads only the rows the index keeps, such
 * as working turns, so it is not counted.
 */

/** Tables with a row per Thread, turn, event, or request. */
export const GROWING_TABLES: ReadonlySet<string> = new Set([
  "channel_inbox",
  "channel_reply",
  "channel_thread",
  "github_webhook_delivery",
  "notification",
  "plugin_audit",
  "plugin_thread_key",
  "projects",
  "session",
  "startup_phase_event",
  "thread_activity",
  "thread_activity_submission",
  "thread_changes_capture_lease",
  "thread_changes_mutation_lease",
  "thread_changes_state",
  "thread_context_window",
  "thread_source_snapshot",
  "threads",
  "trusted_plugin_invocation_audit",
  "usage_event",
]);

export interface GrowingTableScan {
  readonly table: string;
  readonly detail: string;
  readonly sql: string;
}

/** Each name a FROM or JOIN gives a table: the table itself and its alias. */
const tablesByName = (sql: string) => {
  const names = new Map<string, string>();
  const reference = /\b(?:FROM|JOIN)\s+"?(\w+)"?(?:\s+(?:AS\s+)?"?(\w+)"?)?/gi;
  for (const [, table, alias] of sql.matchAll(reference)) {
    if (table === undefined) continue;
    names.set(table, table);
    if (
      alias !== undefined &&
      !/^(?:ON|WHERE|JOIN|LEFT|INNER|CROSS|GROUP|ORDER|LIMIT|USING|SET|UNION|AND|OR|WHEN|VALUES|SELECT)$/i.test(
        alias,
      )
    )
      names.set(alias, table);
  }
  return names;
};

/** One NULL per parameter: plans do not depend on the bound values. */
const nullBindings = (sql: string) =>
  Array.from(
    {
      length: Math.max(
        (sql.match(/\?(?!\d)/g) ?? []).length,
        ...[...sql.matchAll(/\?(\d+)/g)].map(([, at]) => Number(at)),
        0,
      ),
    },
    () => null,
  );

export const growingTableScans = async (
  db: D1Database,
  statements: Iterable<string>,
): Promise<ReadonlyArray<GrowingTableScan>> => {
  const partial = new Set(
    (
      await db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND sql LIKE '% WHERE %'",
        )
        .all<{ name: string }>()
    ).results.map(({ name }) => name),
  );
  const scans: GrowingTableScan[] = [];
  for (const sql of new Set(statements)) {
    const plan = await db
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .bind(...nullBindings(sql))
      .all<{ detail: string }>();
    const names = tablesByName(sql);
    for (const { detail } of plan.results) {
      const scanned = /^SCAN (\w+)/.exec(detail)?.[1];
      if (scanned === undefined) continue;
      const table = names.get(scanned) ?? scanned;
      if (!GROWING_TABLES.has(table)) continue;
      const index = /USING (?:COVERING )?INDEX (\w+)/.exec(detail)?.[1];
      if (index !== undefined && partial.has(index)) continue;
      scans.push({ table, detail, sql: sql.replace(/\s+/g, " ").trim() });
    }
  }
  return scans;
};
