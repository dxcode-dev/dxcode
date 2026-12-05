/**
 * How many instances an install keeps of each named object, for the update
 * review's line on each object an update drops (settings/plugins/bundles,
 * `noteDroppedInstances`): their data stays until the plugin is removed or
 * objects.delete runs, and the person deciding should see how much.
 */
export const instanceCounts = async (
  db: D1Database,
  pluginId: string,
  objects: ReadonlyArray<string>,
): Promise<ReadonlyMap<string, number>> => {
  if (objects.length === 0) return new Map();
  const { results } = await db
    .prepare(
      `SELECT object, count(*) AS n FROM plugin_object
        WHERE plugin_id = ?1 AND object IN (SELECT value FROM json_each(?2))
        GROUP BY object`,
    )
    .bind(pluginId, JSON.stringify(objects))
    .all<{ object: string; n: number }>();
  return new Map(results.map(({ object, n }) => [object, n]));
};
