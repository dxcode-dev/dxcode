import {
  BUNDLED_PLUGIN_IDS,
  type BundledPluginId,
  bundledPlugin,
} from "@dx/domain";
import { ownerWorkspaceIdSql } from "../settings/workspace-policy/repository-d1.js";

/**
 * A bundled plugin's API refuses requests while the workspace an object
 * belongs to has the plugin off (wiki/plugin-platform-direction.md
 * "Bundled plugins"). The check is a column of the read each request already
 * makes to authorize it, never a read of its own: these fragments go into
 * that read's SQL. The workspace is the one its owner belongs to, as plugin
 * resolution finds it (`resolution.ts`), so the API, the agent's tools, and
 * the places in the web app agree. Another workspace's objects are never
 * affected.
 */

const offRows = (user: string) => `
  FROM plugin_setting AS bundled_off
 WHERE bundled_off.scope = 'workspace'
   AND bundled_off.enablement = 'disabled'
   AND bundled_off.target_id = ${ownerWorkspaceIdSql(user)}`;

/**
 * SQL: 1 when the workspace `user` (an SQL expression) belongs to has
 * `plugin` off, else 0.
 */
export const bundledPluginOffSql = (plugin: BundledPluginId, user: string) =>
  `EXISTS (SELECT 1 ${offRows(user)} AND bundled_off.plugin_id = '${plugin}')`;

/**
 * SQL: a JSON array of the bundled plugins the workspace `user` belongs to
 * has off; `[]` when none is.
 */
export const bundledPluginsOffSql = (user: string) =>
  `(SELECT json_group_array(bundled_off.plugin_id) ${offRows(user)}
       AND bundled_off.plugin_id IN (${BUNDLED_PLUGIN_IDS.map((id) => `'${id}'`).join(", ")}))`;

/** The bundled plugins in a `bundledPluginsOffSql` column. */
export const decodeBundledPluginsOff = (
  value: string | null | undefined,
): ReadonlyArray<BundledPluginId> => {
  if (value === null || value === undefined) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed)
      ? BUNDLED_PLUGIN_IDS.filter((id) => parsed.includes(id))
      : [];
  } catch {
    return [];
  }
};

/**
 * What every route of a built-in feature answers, with `PLUGIN_OFF`, while
 * the workspace has it off.
 */
export const pluginOffMessage = (id: BundledPluginId) =>
  `${bundledPlugin(id).manifest.displayName} is off for this workspace. Nothing in it is deleted, and a workspace admin turns it back on in Settings → Plugins.`;
