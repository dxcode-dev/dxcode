/**
 * The statements that forget event rows when installs or a workspace go,
 * for the caller's batch (as conversations/deletion.ts does for its
 * tables). Only this folder writes `plugin_event` and
 * `plugin_event_delivery`.
 *
 * - A removed install's waiting deliveries go: it would hear nothing.
 *   Events it emitted stay and are delivered, as wiki/plugin-events-design.md
 *   says of an emitter removed while deliveries wait.
 * - A deleted workspace's events go with their deliveries: the principal
 *   they belong to is gone.
 */

type RemovedInstalls =
  | { readonly pluginId: string }
  | { readonly workspaceId: string };

export const deleteEventsOfRemovedInstalls = (
  db: D1Database,
  installs: RemovedInstalls,
  /** The `removed_at` the same batch wrote: only those installs lose theirs. */
  removedAt: string,
): ReadonlyArray<D1PreparedStatement> => {
  const [where, value] =
    "pluginId" in installs
      ? ["id = ?1", installs.pluginId]
      : ["scope = 'workspace' AND target_id = ?1", installs.workspaceId];
  const removed = `SELECT id FROM trusted_plugin
                    WHERE ${where} AND removed_at = ?2`;
  return [
    db
      .prepare(
        `DELETE FROM plugin_event_delivery WHERE plugin_id IN (${removed})`,
      )
      .bind(value, removedAt),
    ...("workspaceId" in installs
      ? [
          db
            .prepare(
              `DELETE FROM plugin_event_delivery WHERE event_id IN
                 (SELECT id FROM plugin_event
                   WHERE scope = 'workspace' AND target_id = ?1)`,
            )
            .bind(installs.workspaceId),
          db
            .prepare(
              "DELETE FROM plugin_event WHERE scope = 'workspace' AND target_id = ?1",
            )
            .bind(installs.workspaceId),
        ]
      : []),
  ];
};
