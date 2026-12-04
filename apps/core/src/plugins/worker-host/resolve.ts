import { Option } from "effect";
import type { Bindings } from "../../http/types.js";
import { activeMemberSql } from "../../settings/members/membership-sql.js";
import { pluginRunsForOwnerSql } from "../../settings/plugins/bundles/overlap.js";
import { manifestIconSet } from "../icons/icons.js";
import { mapPluginsLimited } from "./concurrency.js";
import type { PluginInstallRecord } from "./host.js";
import {
  decodePluginCode,
  describePlugin,
  logPluginFailure,
  type PluginCodeDescription,
} from "./worker.js";

/**
 * The plugins with code that one submission of a Thread runs: the owner's
 * enabled personal installs and the enabled installs of the workspaces they
 * belong to. When both scopes install the same plugin name, the overlap rule
 * in `settings/plugins/bundles/overlap.ts` picks one copy; the two never run
 * in one Thread. Order is fixed: workspace installs first, then personal,
 * then by name.
 *
 * Each install's worker is started (or reused) and describes its code. A
 * plugin whose code fails to start is kept with `loadError`, so a plugin
 * that gates tool calls still fails closed instead of silently vanishing.
 */

export interface ResolvedCodePlugin extends PluginInstallRecord {
  readonly events: PluginCodeDescription["events"];
  readonly tools: PluginCodeDescription["tools"];
  readonly commands: PluginCodeDescription["commands"];
  readonly linkPatterns: PluginCodeDescription["linkPatterns"];
  readonly exports: PluginCodeDescription["exports"];
  readonly agentModes: PluginCodeDescription["agentModes"];
  readonly loadError?: string;
}

/** At most this many plugins with code run in one Thread. */
export const MAX_CODE_PLUGINS_PER_THREAD = 16;

interface InstallRow {
  readonly id: string;
  readonly scope: string;
  readonly target_id: string;
  readonly name: string;
  readonly version: string;
  readonly integrity: string;
  readonly manifest_json: string;
}

export const listThreadCodePluginInstalls = (
  db: D1Database,
  threadId: string,
): Promise<ReadonlyArray<PluginInstallRecord>> =>
  listCodePluginInstalls(
    db,
    "SELECT owner_user_id AS id FROM threads WHERE id = ?1",
    threadId,
  );

/** The same installs for a person, before they have a Thread. */
export const listOwnerCodePluginInstalls = (
  db: D1Database,
  ownerUserId: string,
): Promise<ReadonlyArray<PluginInstallRecord>> =>
  listCodePluginInstalls(db, "SELECT ?1 AS id", ownerUserId);

const listCodePluginInstalls = async (
  db: D1Database,
  ownerSql: string,
  key: string,
): Promise<ReadonlyArray<PluginInstallRecord>> =>
  (await listCodePluginInstallsOwned(db, ownerSql, key)).installs;

const listCodePluginInstallsOwned = async (
  db: D1Database,
  ownerSql: string,
  key: string,
): Promise<{
  readonly installs: ReadonlyArray<PluginInstallRecord>;
  readonly ownerUserId: string | undefined;
}> => {
  const rows = await db
    .prepare(
      `WITH owner AS (${ownerSql})
       SELECT (SELECT id FROM owner) AS owner_id,
              plugin.id, plugin.scope, plugin.target_id, plugin.name,
              version.trusted_by_user_id,
              version.version, version.integrity, version.manifest_json
         FROM trusted_plugin plugin
         JOIN trusted_plugin_version version
           ON version.plugin_id = plugin.id
          AND version.version = plugin.active_version
        WHERE plugin.kind = 'bundle'
          AND json_type(version.manifest_json, '$.code') = 'object'
          AND ${pluginRunsForOwnerSql("plugin", "(SELECT id FROM owner)")}
          AND (plugin.scope = 'personal'
            OR ${activeMemberSql("plugin.target_id", "(SELECT id FROM owner)")})
        ORDER BY CASE plugin.scope WHEN 'workspace' THEN 0 ELSE 1 END,
                 plugin.name, plugin.id`,
    )
    .bind(key)
    .all<
      InstallRow & {
        readonly owner_id: string;
        readonly trusted_by_user_id: string | null;
      }
    >();
  return {
    installs: await installRecords(db, rows.results),
    ownerUserId: rows.results[0]?.owner_id,
  };
};

/**
 * One principal's installs with code (wiki/plugin-events-design.md, "Who
 * receives an event"): a workspace's, or one person's own personal ones,
 * never a member's for a workspace or a workspace's for a person. The
 * installs an event reaches, and the installs its handler may call.
 */
export const listPrincipalCodePluginInstalls = async (
  db: D1Database,
  principal: {
    readonly scope: "workspace" | "personal";
    readonly targetId: string;
  },
): Promise<ReadonlyArray<PluginInstallRecord>> => {
  const rows = await db
    .prepare(
      `SELECT plugin.id, plugin.scope, plugin.target_id, plugin.name,
              version.trusted_by_user_id,
              version.version, version.integrity, version.manifest_json
         FROM trusted_plugin plugin
         JOIN trusted_plugin_version version
           ON version.plugin_id = plugin.id
          AND version.version = plugin.active_version
        WHERE plugin.kind = 'bundle'
          AND plugin.scope = ?1 AND plugin.target_id = ?2
          AND json_type(version.manifest_json, '$.code') = 'object'
          AND ${
            // A person's own copy runs unless a workspace provides it;
            // a workspace's install runs for the workspace itself.
            principal.scope === "personal"
              ? pluginRunsForOwnerSql("plugin", "?2")
              : "plugin.enabled = 1 AND plugin.removed_at IS NULL"
          }
        ORDER BY plugin.name, plugin.id`,
    )
    .bind(principal.scope, principal.targetId)
    .all<InstallRow & { readonly trusted_by_user_id: string | null }>();
  // Every one: a Thread's cap of 16 is not a principal's.
  return installRecords(db, rows.results, rows.results.length);
};

const installRecords = async (
  db: D1Database,
  rows: ReadonlyArray<
    InstallRow & { readonly trusted_by_user_id: string | null }
  >,
  most: number = MAX_CODE_PLUGINS_PER_THREAD,
): Promise<ReadonlyArray<PluginInstallRecord>> => {
  const installs: Array<PluginInstallRecord> = [];
  const names = new Set<string>();
  for (const row of rows) {
    // The overlap rule already left out one of a workspace and a personal
    // copy; two workspaces installing the same plugin run the first one.
    if (names.has(row.name)) continue;
    let manifest: {
      code?: unknown;
      displayName?: unknown;
      iconSet?: unknown;
      icon?: unknown;
      package?: { sha256?: unknown; size?: unknown };
    };
    try {
      manifest = JSON.parse(row.manifest_json) as typeof manifest;
    } catch {
      continue;
    }
    const code = decodePluginCode(manifest.code, row);
    if (Option.isNone(code)) continue;
    names.add(row.name);
    const scope = row.scope === "workspace" ? "workspace" : "personal";
    const iconSet = await manifestIconSet(db, manifest);
    installs.push({
      ...(iconSet === undefined ? {} : { iconSet }),
      pluginId: row.id,
      name: row.name,
      displayName:
        typeof manifest.displayName === "string"
          ? manifest.displayName
          : row.name,
      scope,
      targetId: row.target_id,
      version: row.version,
      integrity: row.integrity,
      code: code.value,
      ...(row.trusted_by_user_id === null
        ? {}
        : { installedByUserId: row.trusted_by_user_id }),
      ...(typeof manifest.package?.sha256 === "string" &&
      typeof manifest.package.size === "number"
        ? {
            package: {
              sha256: manifest.package.sha256,
              size: manifest.package.size,
            },
          }
        : {}),
    });
    if (installs.length >= most) break;
  }
  return installs;
};

export const resolveThreadCodePlugins = async (
  bindings: Bindings,
  db: D1Database,
  threadId: string,
  /** Keeps background work alive past the response. */
  _waitUntil?: (promise: Promise<unknown>) => void,
): Promise<ReadonlyArray<ResolvedCodePlugin>> => {
  const { installs } = await listCodePluginInstallsOwned(
    db,
    "SELECT owner_user_id AS id FROM threads WHERE id = ?1",
    threadId,
  );
  return describeCodePlugins(bindings, db, installs);
};

/** Starts (or reuses) each install's worker and asks what its code handles. */
export const describeCodePlugins = (
  bindings: Bindings,
  db: D1Database,
  installs: ReadonlyArray<PluginInstallRecord>,
): Promise<ReadonlyArray<ResolvedCodePlugin>> =>
  // Under the per-request Dynamic Worker limit: past it, the plugins
  // described last failed to start and dropped out of the Thread.
  mapPluginsLimited(installs, async (install): Promise<ResolvedCodePlugin> => {
    try {
      const description = await describePlugin(bindings, db, install);
      return { ...install, ...description };
    } catch (error) {
      logPluginFailure(install, "start", error);
      return {
        ...install,
        events: install.code.permissions.hooks,
        tools: [],
        commands: [],
        linkPatterns: [],
        exports: [],
        agentModes: [],
        loadError:
          error instanceof Error && error.message !== ""
            ? error.message.slice(0, 500)
            : "Its code did not start.",
      };
    }
  });
