import { getLogger } from "@logtape/logtape";
import type { Bindings } from "../../http/types.js";
import { runningInstallIds } from "../services/installs.js";
import { auditObject } from "./audit.js";
import { deploymentRunsObjects, type ObjectBindings } from "./capability.js";
import { hostName } from "./client.js";

/**
 * The minute sweep for a plugin's own objects (wiki/plugin-objects-design.md,
 * "Loading and versions", "Storage and deletion"). It does nothing on a
 * deployment that runs no objects, and never scans every `plugin_object`
 * row in a minute:
 *
 * - **Installs that changed.** `plugin_object_install` holds, per install
 *   with objects, what the sweep last brought its instances to: the
 *   activation and whether they are open (migration 0288). Each minute the
 *   sweep compares it with each such install (one row an install) and
 *   works through a page of the instances of the few that changed. A pass
 *   over an install's instances reads them a page a minute after its
 *   cursor, in `plugin_object`'s primary-key order, so an instance that
 *   keeps failing never holds back the thousands after it; each install's
 *   page goes to the back of the queue, so no install starves the rest. A
 *   pass records what it brought the instances to only when it ends with
 *   no failure; one with a failure starts again.
 * - **Timers that waited.** An instance whose timers waited while the
 *   install did not run notes it (`parked_at`, plugins/objects/timers.ts),
 *   and once the install runs a pass wakes every instance's timers (a host
 *   whose timers did not wait returns at once), even when the install was
 *   turned off and on between two minutes and nothing else changed.
 * - **One page of the walk.** For what no install change announces (a
 *   deleted Thread), it reads the next page of every instance after where
 *   the last minute stopped, and starts over at the end.
 *
 * What it does to an instance:
 * - **Destroy** one whose install is removed (whatever removed it), or whose
 *   Thread is gone.
 * - **Close** one whose install is off or no longer runs: its facet stops,
 *   its data stays. **Reopen** it when the install runs again, and wake the
 *   timers that waited.
 * - **Refresh** one whose install moved to a newer activation: its facet
 *   stops, and its next entry runs the new code over the same data.
 */

const logger = getLogger(["dx", "plugins", "objects"]);
/** Installs taken from the queue a minute. */
const INSTALLS_PER_TICK = 10;
/** Instances read for one queued install, and by the walk, a minute. */
const PAGE = 100;

/** One instance as the sweep reads it, with its install's state. */
export interface SweptRow {
  readonly plugin_id: string;
  readonly object: string;
  readonly name: string;
  readonly created_at: string;
  readonly activation: number;
  readonly closed_at: string | null;
  /** The install's: null when its row is gone. */
  readonly plugin_activation: number | null;
  readonly removed_at: string | null;
  /** 1 when the instance names a Thread that no longer exists. */
  readonly thread_gone: number;
  readonly plugin_name: string | null;
  readonly version: string | null;
  readonly scope: "personal" | "workspace" | "repository" | null;
  readonly target_id: string | null;
  readonly installed_by: string | null;
}

const ROW_COLUMNS = `object.plugin_id, object.object, object.name, object.created_at,
  object.activation, object.closed_at,
  plugin.activation AS plugin_activation, plugin.removed_at,
  CASE WHEN object.thread_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM threads WHERE threads.id = object.thread_id)
       THEN 1 ELSE 0 END AS thread_gone,
  plugin.name AS plugin_name, plugin.active_version AS version,
  plugin.scope AS scope, plugin.target_id AS target_id,
  version.trusted_by_user_id AS installed_by`;

const ROW_JOINS = `FROM plugin_object AS object
  LEFT JOIN trusted_plugin AS plugin ON plugin.id = object.plugin_id
  LEFT JOIN trusted_plugin_version AS version
    ON version.plugin_id = plugin.id
   AND version.version = plugin.active_version`;

/**
 * A page of one install's instances after the pass's cursor (object,
 * name), through the primary key. Exported
 * for the Release gate's test, which runs it on SQLite (statements.test.ts).
 */
export const INSTALL_PAGE_SQL = `SELECT ${ROW_COLUMNS} ${ROW_JOINS}
  WHERE object.plugin_id = ?1 AND (object.object, object.name) > (?2, ?3)
  ORDER BY object.object, object.name LIMIT ?4`;

/**
 * Each install with objects beside what the sweep last brought its
 * instances to, the ones it tried longest ago first.
 */
export const INSTALL_STATE_SQL = `SELECT state.plugin_id, state.activation AS applied_activation,
        state.running AS applied_running, state.tried_at,
        state.after_object, state.after_name, state.pass_activation,
        state.pass_running, state.pass_started_at, state.pass_failed,
        state.parked_at,
        plugin.activation, plugin.id IS NULL OR plugin.removed_at IS NOT NULL AS removed
   FROM plugin_object_install AS state
   LEFT JOIN trusted_plugin AS plugin ON plugin.id = state.plugin_id
  ORDER BY state.tried_at IS NOT NULL, state.tried_at`;

/** An install with objects, as the sweep compares it each minute. */
export interface InstallState {
  readonly plugin_id: string;
  readonly applied_activation: number;
  readonly applied_running: number;
  readonly tried_at: string | null;
  /** Where the pass over its instances stands: '' and '' at the start. */
  readonly after_object: string;
  readonly after_name: string;
  /** What the pass under way brings its instances to, since when. */
  readonly pass_activation: number | null;
  readonly pass_running: number | null;
  readonly pass_started_at: string | null;
  /** 1 when an instance failed in the pass under way. */
  readonly pass_failed: number;
  /** When an instance's timers last waited while the install did not run. */
  readonly parked_at: string | null;
  readonly activation: number | null;
  readonly removed: number;
}

/** A pass over the install's instances is under way. */
const midPass = (state: InstallState) =>
  state.after_object !== "" || state.after_name !== "";

/**
 * Whether an install's instances need the sweep this minute: it was
 * removed, updated, turned off or on, its timers waited and it runs now, or
 * a pass over them is under way.
 */
export const installChanged = (state: InstallState, runs: boolean) =>
  state.removed === 1 ||
  state.applied_activation !== state.activation ||
  (state.applied_running === 1) !== runs ||
  (runs && state.parked_at !== null) ||
  midPass(state);

/** The walk's next page after (plugin, object, name), in primary-key order. */
export const WALK_PAGE_SQL = `SELECT ${ROW_COLUMNS} ${ROW_JOINS}
  WHERE (object.plugin_id, object.object, object.name) > (?1, ?2, ?3)
  ORDER BY object.plugin_id, object.object, object.name LIMIT ?4`;

export type SweepAction = "destroy" | "close" | "reopen" | "refresh";

/** How the log names each thing the sweep does to an instance. */
const DONE: Readonly<Record<SweepAction | "wake", string>> = {
  destroy: "destroyed",
  close: "closed",
  reopen: "opened again",
  refresh: "refreshed",
  wake: "woken",
};

/** What the sweep does to one instance, if anything. */
export const sweepAction = (
  row: SweptRow,
  running: ReadonlySet<string>,
): SweepAction | undefined => {
  if (
    row.plugin_activation === null ||
    row.removed_at !== null ||
    row.thread_gone === 1
  )
    return "destroy";
  const runs = running.has(row.plugin_id);
  if (!runs) return row.closed_at === null ? "close" : undefined;
  if (row.closed_at !== null) return "reopen";
  if (row.activation < row.plugin_activation) return "refresh";
  return undefined;
};

const audit = (
  db: D1Database,
  row: SweptRow,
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

export const sweepPluginObjects = async (
  bindings: Pick<Bindings, "DB"> & ObjectBindings,
  now: Date,
  waitUntil: (promise: Promise<unknown>) => void,
) => {
  const db = bindings.DB;
  const namespace = bindings.PLUGIN_OBJECT_HOST;
  // A deployment that runs no objects has nothing to sweep.
  if (db === undefined || namespace === undefined) return;
  if (!deploymentRunsObjects(bindings)) return;
  const nowIso = now.toISOString();
  const stubOf = (row: SweptRow) =>
    namespace.get(
      namespace.idFromName(
        hostName({ pluginId: row.plugin_id }, row.object, row.name),
      ),
    );

  /** Acts on one instance. */
  const act = async (row: SweptRow, action: SweepAction | "wake") => {
    switch (action) {
      case "wake":
        // Its timers waited while the install did not run: look at once.
        // A host whose timers did not wait returns before its SQLite.
        await stubOf(row).resumeTimers();
        return;
      case "destroy": {
        await stubOf(row).destroy(row.created_at);
        const gone = await db
          .prepare(
            "DELETE FROM plugin_object WHERE plugin_id = ?1 AND object = ?2 AND name = ?3 AND created_at = ?4",
          )
          .bind(row.plugin_id, row.object, row.name, row.created_at)
          .run();
        // Audited once, by whichever pass deleted the row.
        if (gone.meta.changes > 0)
          await audit(db, row, "destroy", {
            reason:
              row.plugin_activation === null || row.removed_at !== null
                ? "install-removed"
                : "thread-deleted",
          });
        return;
      }
      case "close":
        await stubOf(row).close();
        await db
          .prepare(
            "UPDATE plugin_object SET closed_at = ?4 WHERE plugin_id = ?1 AND object = ?2 AND name = ?3",
          )
          .bind(row.plugin_id, row.object, row.name, nowIso)
          .run();
        return;
      case "reopen":
        // The facet mounts again on the next entry; timers that waited are
        // looked at at once (a failed resume waits for the host's own look
        // within the hour).
        await db
          .prepare(
            "UPDATE plugin_object SET closed_at = NULL WHERE plugin_id = ?1 AND object = ?2 AND name = ?3",
          )
          .bind(row.plugin_id, row.object, row.name)
          .run();
        await stubOf(row).resumeTimers();
        return;
      case "refresh": {
        const target = row.plugin_activation ?? 0;
        await stubOf(row).refresh(target);
        const moved = await db
          .prepare(
            `UPDATE plugin_object SET activation = ?4
              WHERE plugin_id = ?1 AND object = ?2 AND name = ?3 AND activation < ?4`,
          )
          .bind(row.plugin_id, row.object, row.name, target)
          .run();
        if (moved.meta.changes > 0)
          await audit(db, row, "refresh", { activation: target });
        return;
      }
    }
  };

  /**
   * Acts on a page; answers how many rows needed work and how many failed.
   * With `wake`, an instance with nothing else to do has its timers woken.
   */
  const settle = async (rows: ReadonlyArray<SweptRow>, wake = false) => {
    const running = await runningInstallIds(db, [
      ...new Set(rows.map(({ plugin_id }) => plugin_id)),
    ]);
    let work = 0;
    let failed = 0;
    await Promise.all(
      rows.map(async (row) => {
        const action = sweepAction(row, running) ?? (wake ? "wake" : undefined);
        if (action === undefined) return;
        work += 1;
        try {
          await act(row, action);
        } catch (cause) {
          failed += 1;
          logger.warn(
            `A plugin object was not ${DONE[action]}; the sweep tries it again.`,
            {
              event: "plugin_object_sweep_failed",
              action,
              installId: row.plugin_id,
              object: row.object,
              error: cause instanceof Error ? cause.message : String(cause),
            },
          );
        }
      }),
    );
    return { work, failed };
  };

  // Installs that changed: one row each, the longest untried first.
  const states = (await db.prepare(INSTALL_STATE_SQL).all<InstallState>())
    .results;
  const runningNow = await runningInstallIds(
    db,
    states
      .filter(({ removed }) => removed !== 1)
      .map(({ plugin_id }) => plugin_id),
  );
  const changed = states
    .filter((state) => installChanged(state, runningNow.has(state.plugin_id)))
    .slice(0, INSTALLS_PER_TICK);
  for (const state of changed)
    waitUntil(
      (async () => {
        const runs = runningNow.has(state.plugin_id);
        const activation = state.activation ?? 0;
        const running = runs ? 1 : 0;
        // A pass starts at the first instance, and again when what it
        // brings the instances to changed under it.
        const fresh =
          !midPass(state) ||
          state.pass_activation !== activation ||
          state.pass_running !== running;
        const pass = fresh
          ? { object: "", name: "", startedAt: nowIso, failed: false }
          : {
              object: state.after_object,
              name: state.after_name,
              startedAt: state.pass_started_at ?? nowIso,
              failed: state.pass_failed === 1,
            };
        // Timers that waited are woken once the install runs.
        const wake = runs && state.parked_at !== null;
        const page = await db
          .prepare(INSTALL_PAGE_SQL)
          .bind(state.plugin_id, pass.object, pass.name, PAGE)
          .all<SweptRow>();
        const { failed } = await settle(page.results, wake);
        const passFailed = pass.failed || failed > 0;
        const last = page.results.at(-1);
        const ended = page.results.length !== PAGE || last === undefined;
        if (ended && !passFailed && state.removed === 1) {
          // Every instance of a removed install is gone: so is its row.
          const gone = await db
            .prepare(
              `DELETE FROM plugin_object_install WHERE plugin_id = ?1
                AND NOT EXISTS (SELECT 1 FROM plugin_object WHERE plugin_id = ?1)`,
            )
            .bind(state.plugin_id)
            .run();
          if (gone.meta.changes > 0) return;
        }
        // To the back of the queue, and the cursor moved on. A pass that
        // ended with no failure records what its instances run now, and
        // that their timers were woken (unless one waited again since the
        // pass began); one with a failure starts again next minute.
        const recorded = ended && !passFailed;
        await db
          .prepare(
            `UPDATE plugin_object_install
                SET tried_at = ?2,
                    after_object = ?3, after_name = ?4,
                    pass_activation = ?5, pass_running = ?6,
                    pass_started_at = ?7, pass_failed = ?8,
                    activation = CASE WHEN ?9 = 1 THEN ?5 ELSE activation END,
                    running = CASE WHEN ?9 = 1 THEN ?6 ELSE running END,
                    parked_at = CASE WHEN ?9 = 1 AND ?10 = 1 AND parked_at <= ?11
                                     THEN NULL ELSE parked_at END
              WHERE plugin_id = ?1`,
          )
          .bind(
            state.plugin_id,
            nowIso,
            ended ? "" : (last?.object ?? ""),
            ended ? "" : (last?.name ?? ""),
            activation,
            running,
            ended ? null : pass.startedAt,
            !ended && passFailed ? 1 : 0,
            recorded ? 1 : 0,
            wake ? 1 : 0,
            pass.startedAt,
          )
          .run();
      })().catch((cause: unknown) =>
        logger.warn(
          "A plugin's objects were not swept; the next minute retries.",
          {
            event: "plugin_object_sweep_failed",
            installId: state.plugin_id,
            error: cause instanceof Error ? cause.message : String(cause),
          },
        ),
      ),
    );

  // One page of the walk over every instance.
  waitUntil(
    (async () => {
      const at = await db
        .prepare(
          "SELECT after_plugin, after_object, after_name FROM plugin_object_sweep WHERE id = 1",
        )
        .first<{
          after_plugin: string;
          after_object: string;
          after_name: string;
        }>();
      const page = await db
        .prepare(WALK_PAGE_SQL)
        .bind(
          at?.after_plugin ?? "",
          at?.after_object ?? "",
          at?.after_name ?? "",
          PAGE,
        )
        .all<SweptRow>();
      // Installs the first pass works on this minute are its alone.
      const working = new Set(changed.map(({ plugin_id }) => plugin_id));
      await settle(
        page.results.filter(({ plugin_id }) => !working.has(plugin_id)),
      );
      const last = page.results.at(-1);
      // At the end, start over.
      const next =
        page.results.length !== PAGE || last === undefined
          ? { plugin: "", object: "", name: "" }
          : { plugin: last.plugin_id, object: last.object, name: last.name };
      // Written only when it moved: an idle deployment writes nothing.
      const moved =
        next.plugin !== (at?.after_plugin ?? "") ||
        next.object !== (at?.after_object ?? "") ||
        next.name !== (at?.after_name ?? "");
      if (moved)
        await db
          .prepare(
            `INSERT INTO plugin_object_sweep (id, after_plugin, after_object, after_name)
           VALUES (1, ?1, ?2, ?3)
           ON CONFLICT (id) DO UPDATE SET after_plugin = excluded.after_plugin,
             after_object = excluded.after_object, after_name = excluded.after_name`,
          )
          .bind(next.plugin, next.object, next.name)
          .run();
    })().catch((cause: unknown) =>
      logger.warn(
        "The walk over plugin objects failed; the next minute retries.",
        {
          event: "plugin_object_walk_failed",
          error: cause instanceof Error ? cause.message : String(cause),
        },
      ),
    ),
  );
};
