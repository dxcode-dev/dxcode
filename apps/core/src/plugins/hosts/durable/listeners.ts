import { getLogger } from "@logtape/logtape";
import type { Bindings } from "../../../http/types.js";
import { pluginRunsForOwnerSql } from "../../../settings/plugins/bundles/overlap.js";
import { sweepAction } from "../../timers/rules.js";
import { durableNamespace } from "./client.js";

/**
 * The minute sweep for an install's Durable Object (object.ts): every
 * install that runs and declares a URL listener gets `ensure`, which opens
 * what is missing and closes what changed. An object whose install is off,
 * waiting, or no longer listens has its listeners closed and keeps its
 * timers (`closeListeners`, marked `purged_at`); an object whose install is
 * removed is emptied (`destroy`, marked `destroyed_at`), as are rows from
 * before listeners kept per Thread. An object whose timers came due while
 * its install did not run (`parked_at`) is woken once it runs again
 * (wiki/plugin-objects-design.md, "Timers
 * without an object"; the decision is `sweepAction` in plugins/timers/rules.ts).
 */

const logger = getLogger(["dx", "plugins", "hosts", "durable"]);

const ENSURE_PER_TICK = 200;
const PURGE_PER_TICK = 25;

const runsSql = pluginRunsForOwnerSql(
  "plugin",
  "CASE WHEN plugin.scope = 'personal' THEN plugin.target_id ELSE version.trusted_by_user_id END",
);

/** Installs that run now and hear their timers. */
const runningSql = `
  SELECT plugin.id FROM trusted_plugin AS plugin
    JOIN trusted_plugin_version AS version
      ON version.plugin_id = plugin.id
     AND version.version = plugin.active_version
   WHERE plugin.kind = 'bundle'
     AND json_type(version.manifest_json, '$.code') = 'object'
     -- Its timers are heard only through timer.fired: a version that
     -- dropped the hook stays parked rather than woken every minute.
     AND EXISTS (
       SELECT 1 FROM json_each(version.manifest_json, '$.code.permissions.hooks')
        WHERE json_each.value = 'timer.fired')
     AND ${runsSql}`;

/** Installs that run now and declare a listener with a URL. */
const listeningSql = `
  SELECT plugin.id FROM trusted_plugin AS plugin
    JOIN trusted_plugin_version AS version
      ON version.plugin_id = plugin.id
     AND version.version = plugin.active_version
   WHERE plugin.kind = 'bundle'
     AND EXISTS (
       SELECT 1 FROM json_each(version.manifest_json, '$.code.listeners') AS listener
        WHERE json_type(listener.value, '$.url') = 'text')
     AND ${runsSql}`;

export const sweepPluginListeners = async (
  bindings: Bindings,
  now: Date,
  waitUntil: (promise: Promise<unknown>) => void,
) => {
  const db = bindings.DB;
  const namespace = durableNamespace(bindings);
  if (db === undefined || namespace === undefined) return;
  const nowIso = now.toISOString();
  const [listening, stale, parked] = await db.batch([
    db.prepare(`${listeningSql} LIMIT ?`).bind(ENSURE_PER_TICK),
    db
      .prepare(
        `SELECT object.name,
                object.thread_id IS NOT NULL AS per_thread,
                NOT EXISTS (
                  SELECT 1 FROM trusted_plugin AS plugin
                   WHERE plugin.id = object.install_id
                     AND plugin.removed_at IS NULL) AS install_removed
           FROM plugin_durable_object AS object
          WHERE object.destroyed_at IS NULL
            AND (object.thread_id IS NOT NULL
              OR NOT EXISTS (
                   SELECT 1 FROM trusted_plugin AS plugin
                    WHERE plugin.id = object.install_id
                      AND plugin.removed_at IS NULL)
              OR (object.purged_at IS NULL
                  AND object.name NOT IN (${listeningSql})))
          LIMIT ?`,
      )
      .bind(PURGE_PER_TICK),
    // Objects whose timers came due while the install was off or waiting,
    // and whose install runs now.
    db
      .prepare(
        `SELECT object.name FROM plugin_durable_object AS object
          WHERE object.parked_at IS NOT NULL
            AND object.destroyed_at IS NULL
            AND object.install_id IN (${runningSql})
          LIMIT ?`,
      )
      .bind(PURGE_PER_TICK),
  ]);
  for (const { name } of (parked?.results ?? []) as ReadonlyArray<{
    name: string;
  }>)
    waitUntil(
      (async () => {
        // Cleared only once the object took the wake-up, so a failed call
        // is tried again by the next sweep.
        await namespace.get(namespace.idFromName(name)).resumeTimers();
        await db
          .prepare(
            "UPDATE plugin_durable_object SET parked_at = NULL WHERE name = ?",
          )
          .bind(name)
          .run();
      })().catch((cause: unknown) =>
        logger.warn("A plugin's parked timers did not resume.", {
          event: "plugin_timers_resume_failed",
          object: name,
          error: cause instanceof Error ? cause.message : String(cause),
        }),
      ),
    );
  for (const { id } of (listening?.results ?? []) as ReadonlyArray<{
    id: string;
  }>)
    waitUntil(
      (async () => {
        await db
          .prepare(
            `INSERT INTO plugin_durable_object (name, install_id, thread_id, created_at)
             VALUES (?1, ?1, NULL, ?2)
             ON CONFLICT (name) DO UPDATE SET purged_at = NULL, destroyed_at = NULL`,
          )
          .bind(id, nowIso)
          .run();
        await namespace.get(namespace.idFromName(id)).ensure(id);
      })().catch((cause: unknown) =>
        logger.warn(
          "A plugin's listeners did not open; the next minute retries.",
          {
            event: "plugin_listener_ensure_failed",
            installId: id,
            error: cause instanceof Error ? cause.message : String(cause),
          },
        ),
      ),
    );
  for (const row of (stale?.results ?? []) as ReadonlyArray<{
    name: string;
    per_thread: number;
    install_removed: number;
  }>) {
    const action = sweepAction({
      installRemoved: row.install_removed === 1,
      perThread: row.per_thread === 1,
    });
    waitUntil(
      (async () => {
        const object = namespace.get(namespace.idFromName(row.name));
        if (action === "destroy") {
          await object.destroy();
          await db
            .prepare(
              `UPDATE plugin_durable_object
                  SET destroyed_at = ?1, purged_at = COALESCE(purged_at, ?1)
                WHERE name = ?2`,
            )
            .bind(nowIso, row.name)
            .run();
        } else {
          await object.closeListeners();
          await db
            .prepare(
              "UPDATE plugin_durable_object SET purged_at = ? WHERE name = ?",
            )
            .bind(nowIso, row.name)
            .run();
        }
        logger.info(
          action === "destroy"
            ? "A plugin Durable Object was emptied."
            : "A plugin Durable Object's listeners were closed; its timers stay.",
          {
            event:
              action === "destroy"
                ? "plugin_durable_object_purged"
                : "plugin_durable_object_closed",
            object: row.name,
          },
        );
      })().catch((cause: unknown) =>
        logger.warn(
          "A plugin Durable Object was not swept; the next minute retries.",
          {
            event: "plugin_durable_purge_failed",
            object: row.name,
            error: cause instanceof Error ? cause.message : String(cause),
          },
        ),
      ),
    );
  }
};
