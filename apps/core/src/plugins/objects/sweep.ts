import { getLogger } from "@logtape/logtape";
import type { Bindings } from "../../http/types.js";
import { runningInstallIds } from "../services/installs.js";
import { auditObject } from "./audit.js";
import { hostName } from "./client.js";

/**
 * The minute sweep for a plugin's own objects (wiki/plugin-objects-design.md,
 * "Loading and versions", "Storage and deletion"): it walks `plugin_object`
 * rows, a few at a time, only when there is work.
 *
 * - **Destroy** an instance whose install is removed (whatever removed it:
 *   a person, a workspace's deletion), or whose Thread is gone.
 * - **Close** an instance whose install is off or no longer runs: its facet
 *   stops, its data stays. Cleared when the install runs again.
 * - **Refresh** an instance whose install moved to a newer activation: its
 *   facet stops, and its next entry runs the new code over the same data.
 */

const logger = getLogger(["dx", "plugins", "objects"]);
const PER_TICK = 50;

interface Row {
  readonly plugin_id: string;
  readonly object: string;
  readonly name: string;
  readonly target_activation: number;
  /** The install, for the audit row; null when its row is gone. */
  readonly plugin_name: string | null;
  readonly version: string | null;
  readonly scope: "personal" | "workspace" | "repository" | null;
  readonly target_id: string | null;
  readonly installed_by: string | null;
  readonly reason: string;
}

/** The audit columns, from `plugin` and `version` (either may be missing). */
const AUDIT_COLUMNS = `plugin.name AS plugin_name, plugin.active_version AS version,
  plugin.scope AS scope, plugin.target_id AS target_id,
  version.trusted_by_user_id AS installed_by`;

const audit = (
  db: D1Database,
  row: Row,
  action: "refresh" | "destroy",
  detail: Readonly<Record<string, unknown>>,
) =>
  row.plugin_name === null ||
  row.version === null ||
  row.scope === null ||
  row.target_id === null
    ? Promise.resolve()
    : auditObject(
        db,
        {
          pluginId: row.plugin_id,
          name: row.plugin_name,
          version: row.version,
          scope: row.scope,
          targetId: row.target_id,
          installedByUserId: row.installed_by ?? undefined,
        },
        {
          action,
          object: row.object,
          name: row.name,
          outcome: "success",
          detail,
        },
      );

/**
 * Instances to destroy: their install is removed (or its row is gone), or
 * their Thread is gone. Exported for the Release gate's test, which runs it
 * on SQLite (rules.test.ts).
 */
export const DESTROY_SQL = `SELECT object.plugin_id, object.object, object.name, 0 AS target_activation,
        ${AUDIT_COLUMNS},
        CASE WHEN plugin.id IS NULL OR plugin.removed_at IS NOT NULL
             THEN 'install-removed' ELSE 'thread-deleted' END AS reason
   FROM plugin_object AS object
   LEFT JOIN trusted_plugin AS plugin ON plugin.id = object.plugin_id
   LEFT JOIN trusted_plugin_version AS version
     ON version.plugin_id = plugin.id
    AND version.version = plugin.active_version
  WHERE plugin.id IS NULL OR plugin.removed_at IS NOT NULL
     OR (object.thread_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM threads WHERE threads.id = object.thread_id))
  LIMIT ?1`;

/**
 * Instances behind their install's activation, except those the destroy
 * statement takes, so a refresh never writes into an emptied host.
 */
export const REFRESH_SQL = `SELECT object.plugin_id, object.object, object.name,
        plugin.activation AS target_activation,
        ${AUDIT_COLUMNS}, 'updated' AS reason
   FROM plugin_object AS object
   JOIN trusted_plugin AS plugin ON plugin.id = object.plugin_id
   LEFT JOIN trusted_plugin_version AS version
     ON version.plugin_id = plugin.id
    AND version.version = plugin.active_version
  WHERE object.activation < plugin.activation
    AND plugin.removed_at IS NULL
    AND (object.thread_id IS NULL
         OR EXISTS (SELECT 1 FROM threads WHERE threads.id = object.thread_id))
  LIMIT ?1`;

export const sweepPluginObjects = async (
  bindings: Pick<Bindings, "DB" | "PLUGIN_OBJECT_HOST">,
  now: Date,
  waitUntil: (promise: Promise<unknown>) => void,
) => {
  const db = bindings.DB;
  const namespace = bindings.PLUGIN_OBJECT_HOST;
  if (db === undefined || namespace === undefined) return;
  const nowIso = now.toISOString();
  const [destroy, open, closed, refresh] = await db.batch([
    db.prepare(DESTROY_SQL).bind(PER_TICK),
    // Installs with open instances, and with closed ones: which run is
    // asked of plugins/services/installs.ts, with values. A random page
    // each minute, so installs that keep running never crowd out one that
    // stopped or started again.
    db
      .prepare(
        `SELECT DISTINCT object.plugin_id FROM plugin_object AS object
           JOIN trusted_plugin AS plugin ON plugin.id = object.plugin_id
          WHERE object.closed_at IS NULL AND plugin.removed_at IS NULL
          ORDER BY random() LIMIT ?1`,
      )
      .bind(PER_TICK),
    db
      .prepare(
        `SELECT DISTINCT object.plugin_id FROM plugin_object AS object
           JOIN trusted_plugin AS plugin ON plugin.id = object.plugin_id
          WHERE object.closed_at IS NOT NULL AND plugin.removed_at IS NULL
          ORDER BY random() LIMIT ?1`,
      )
      .bind(PER_TICK),
    db.prepare(REFRESH_SQL).bind(PER_TICK),
  ]);
  const idsOf = (result: D1Result | undefined) =>
    ((result?.results ?? []) as ReadonlyArray<{ plugin_id: string }>).map(
      ({ plugin_id }) => plugin_id,
    );
  const openIds = idsOf(open);
  const closedIds = idsOf(closed);
  const running = await runningInstallIds(db, [
    ...new Set([...openIds, ...closedIds]),
  ]);
  const stopped = openIds.filter((id) => !running.has(id));
  const restarted = closedIds.filter((id) => running.has(id));
  const [close, opened] =
    stopped.length === 0 && restarted.length === 0
      ? []
      : await db.batch([
          db
            .prepare(
              `SELECT object.plugin_id, object.object, object.name, 0 AS target_activation,
                ${AUDIT_COLUMNS}, 'off' AS reason
           FROM plugin_object AS object
           JOIN trusted_plugin AS plugin ON plugin.id = object.plugin_id
           LEFT JOIN trusted_plugin_version AS version
             ON version.plugin_id = plugin.id
            AND version.version = plugin.active_version
          WHERE object.closed_at IS NULL
            AND object.plugin_id IN (SELECT value FROM json_each(?1))
          LIMIT ?2`,
            )
            .bind(JSON.stringify(stopped), PER_TICK),
          // Reopened, a page at a time: the facet mounts again on the next
          // entry, and timers that waited while the install was off are
          // looked at at once (the rest wait for their host's own look
          // within the hour).
          db
            .prepare(
              `UPDATE plugin_object SET closed_at = NULL
          WHERE (plugin_id, object, name) IN (
            SELECT plugin_id, object, name FROM plugin_object
             WHERE closed_at IS NOT NULL
               AND plugin_id IN (SELECT value FROM json_each(?1))
             LIMIT ?2)
          RETURNING plugin_id, object, name`,
            )
            .bind(JSON.stringify(restarted), PER_TICK),
        ]);
  const stubOf = (row: Row) =>
    namespace.get(
      namespace.idFromName(
        hostName({ pluginId: row.plugin_id }, row.object, row.name),
      ),
    );
  const each = (
    rows: ReadonlyArray<Row>,
    action: string,
    run: (row: Row) => Promise<unknown>,
  ) => {
    for (const row of rows)
      waitUntil(
        run(row).catch((cause: unknown) =>
          logger.warn(
            `A plugin object was not ${action}; the sweep, or the host's own look within the hour, tries again.`,
            {
              event: "plugin_object_sweep_failed",
              action,
              installId: row.plugin_id,
              object: row.object,
              error: cause instanceof Error ? cause.message : String(cause),
            },
          ),
        ),
      );
  };
  each(
    (destroy?.results ?? []) as ReadonlyArray<Row>,
    "destroyed",
    async (row) => {
      await stubOf(row).destroy();
      await db
        .prepare(
          "DELETE FROM plugin_object WHERE plugin_id = ?1 AND object = ?2 AND name = ?3",
        )
        .bind(row.plugin_id, row.object, row.name)
        .run();
      await audit(db, row, "destroy", { reason: row.reason });
    },
  );
  each((close?.results ?? []) as ReadonlyArray<Row>, "closed", async (row) => {
    await stubOf(row).close();
    await db
      .prepare(
        "UPDATE plugin_object SET closed_at = ?4 WHERE plugin_id = ?1 AND object = ?2 AND name = ?3",
      )
      .bind(row.plugin_id, row.object, row.name, nowIso)
      .run();
  });
  // A resume that fails only waits for the host's own look within the hour
  // (the row is open already, so the sweep does not try it again).
  each(
    (opened?.results ?? []) as ReadonlyArray<Row>,
    "resumed",
    async (row) => {
      await stubOf(row).resumeTimers();
    },
  );
  each(
    (refresh?.results ?? []) as ReadonlyArray<Row>,
    "refreshed",
    async (row) => {
      await stubOf(row).refresh(row.target_activation);
      const moved = await db
        .prepare(
          `UPDATE plugin_object SET activation = ?4
          WHERE plugin_id = ?1 AND object = ?2 AND name = ?3 AND activation < ?4`,
        )
        .bind(row.plugin_id, row.object, row.name, row.target_activation)
        .run();
      if (moved.meta.changes > 0)
        await audit(db, row, "refresh", {
          activation: row.target_activation,
        });
    },
  );
};
