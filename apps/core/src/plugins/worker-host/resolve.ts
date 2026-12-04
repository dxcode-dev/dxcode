import { getLogger } from "@logtape/logtape";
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
 * The same holds past the Thread's cap (`capThreadCodePlugins`).
 */

export interface ResolvedCodePlugin extends PluginInstallRecord {
  readonly events: PluginCodeDescription["events"];
  readonly tools: PluginCodeDescription["tools"];
  readonly commands: PluginCodeDescription["commands"];
  readonly linkPatterns: PluginCodeDescription["linkPatterns"];
  readonly exports: PluginCodeDescription["exports"];
  readonly agentModes: PluginCodeDescription["agentModes"];
  readonly loadError?: string;
  /** Past the Thread's cap: its code does not run (`loadError` says so). */
  readonly overThreadCap?: true;
}

/** At most this many plugins with code run in one Thread. */
export const MAX_CODE_PLUGINS_PER_THREAD = 16;

const logger = getLogger(["dx", "plugins", "worker-host"]);

/** Its manifest grants `tool.call`: its code may decide on every tool call. */
const gatesToolCalls = (install: Pick<PluginInstallRecord, "code">) =>
  install.code.permissions.hooks.includes("tool.call");

/**
 * Which installs take a Thread's `room` places, in their own order. Those
 * that gate tool calls take places first, so installs that come before a
 * gate (a workspace's, before a person's own; installed ones, before the
 * repository's) never push it out (issue #2395).
 */
const placesFor = <T extends Pick<PluginInstallRecord, "code">>(
  installs: ReadonlyArray<T>,
  room: number,
) => {
  const gates = installs.filter(gatesToolCalls).slice(0, Math.max(room, 0));
  const rest = installs
    .filter((install) => !gatesToolCalls(install))
    .slice(0, Math.max(room - gates.length, 0));
  const placed = new Set<T>([...gates, ...rest]);
  return {
    placed: installs.filter((install) => placed.has(install)),
    over: installs.filter((install) => !placed.has(install)),
  };
};

/**
 * A gate with no place: its code never starts, and it refuses every tool
 * call (agent.ts `decide`), so the cap never lets a call through ungated.
 */
const overCapGate = (install: PluginInstallRecord): ResolvedCodePlugin => ({
  ...install,
  events: install.code.permissions.hooks,
  tools: [],
  commands: [],
  linkPatterns: [],
  exports: [],
  agentModes: [],
  overThreadCap: true,
  loadError: `a Thread runs at most ${MAX_CODE_PLUGINS_PER_THREAD} plugins with code, and other plugins that check tool calls took every place. Turn off plugins this Thread does not need in Settings → Plugins, or ask a workspace admin or the repository to.`,
});

const logOverCap = (
  threadId: string,
  over: ReadonlyArray<PluginInstallRecord>,
) => {
  if (over.length === 0) return;
  logger.warn("Plugins past the Thread's cap did not run.", {
    event: "code_plugins_over_thread_cap",
    threadId,
    most: MAX_CODE_PLUGINS_PER_THREAD,
    plugins: over.map((install) => ({
      pluginId: install.pluginId,
      name: install.name,
      scope: install.scope,
      // A gate with no place refuses every tool call in the Thread.
      refusesToolCalls: gatesToolCalls(install),
    })),
  });
};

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

/** The installs that take the Thread's places; resolving them logs the rest. */
const listCodePluginInstalls = async (
  db: D1Database,
  ownerSql: string,
  key: string,
): Promise<ReadonlyArray<PluginInstallRecord>> =>
  placesFor(
    (await listCodePluginInstallsOwned(db, ownerSql, key)).installs,
    MAX_CODE_PLUGINS_PER_THREAD,
  ).placed;

/**
 * One of a person's installs with code, by its id, as Apps opens it: the
 * same rules as their Threads' installs (it runs for them, and they belong
 * to its workspace), but neither the Thread's cap nor the one-copy-per-name
 * rule, since the person chose this install. Undefined when it does not
 * run for them.
 */
export const findOwnerCodePluginInstall = async (
  db: D1Database,
  ownerUserId: string,
  installId: string,
): Promise<PluginInstallRecord | undefined> =>
  (
    await listCodePluginInstallsOwned(
      db,
      "SELECT ?1 AS id",
      ownerUserId,
      installId,
    )
  ).installs[0];

const listCodePluginInstallsOwned = async (
  db: D1Database,
  ownerSql: string,
  key: string,
  /** Only this install. */
  installId?: string,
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
          AND (?2 IS NULL OR plugin.id = ?2)
        ORDER BY CASE plugin.scope WHEN 'workspace' THEN 0 ELSE 1 END,
                 plugin.name, plugin.id`,
    )
    .bind(key, installId ?? null)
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
  return installRecords(db, rows.results);
};

/** One install that runs for a person, as Apps lists it. */
export interface AppInstallRow {
  readonly pluginId: string;
  readonly name: string;
  readonly scope: "personal" | "workspace";
  readonly version: string;
  /** The active version's manifest, parsed; `{}` when it does not parse. */
  readonly manifest: Readonly<Record<string, unknown>>;
  readonly workspace?: {
    readonly id: string;
    readonly slug: string;
    readonly name: string;
    /** The person's role in it: `owner`, `admin`, `auditor`, `member`. */
    readonly role: string;
  };
}

/**
 * Every install that runs for a person, with code or without, in one D1
 * read (wiki/plugin-screens-design.md, "Apps"): their personal installs
 * that are not paused by a workspace's copy, and the enabled installs of
 * each workspace they actively belong to, with that workspace's name and
 * their role in it. Unlike a Thread, two workspaces' installs of one
 * plugin are both listed: a person may open either. Repository plugins
 * are not installs and never listed.
 */
export const listOwnerAppInstalls = async (
  db: D1Database,
  ownerUserId: string,
): Promise<ReadonlyArray<AppInstallRow>> => {
  const rows = await db
    .prepare(
      // The person's own installs and their workspace's: the rows start from
      // those targets (CROSS JOIN keeps that order) and read the index on
      // (scope, target_id), never every install. INDEXED BY holds it when
      // SQLite's statistics would rather scan a small table.
      `WITH mine (scope, target_id) AS (
         SELECT 'personal', ?1
         UNION ALL
         SELECT 'workspace', home.organizationId
           FROM member home WHERE home.userId = ?1)
       SELECT plugin.id, plugin.scope, plugin.target_id, plugin.name,
              version.version, version.manifest_json,
              organization.slug AS workspace_slug,
              organization.name AS workspace_name,
              member.role AS member_role
         FROM mine
        CROSS JOIN trusted_plugin plugin INDEXED BY trusted_plugin_target_idx
           ON plugin.scope = mine.scope AND plugin.target_id = mine.target_id
         JOIN trusted_plugin_version version
           ON version.plugin_id = plugin.id
          AND version.version = plugin.active_version
         LEFT JOIN organization
           ON plugin.scope = 'workspace' AND organization.id = plugin.target_id
         LEFT JOIN member
           ON plugin.scope = 'workspace'
          AND member.organizationId = plugin.target_id
          AND member.userId = ?1
        WHERE plugin.kind = 'bundle'
          AND ${pluginRunsForOwnerSql("plugin", "?1")}
          AND (plugin.scope = 'personal'
            OR ${activeMemberSql("plugin.target_id", "?1")})
        ORDER BY CASE plugin.scope WHEN 'workspace' THEN 0 ELSE 1 END,
                 plugin.name, plugin.id`,
    )
    .bind(ownerUserId)
    .all<{
      readonly id: string;
      readonly scope: string;
      readonly target_id: string;
      readonly name: string;
      readonly version: string;
      readonly manifest_json: string;
      readonly workspace_slug: string | null;
      readonly workspace_name: string | null;
      readonly member_role: string | null;
    }>();
  return rows.results.map((row) => {
    let manifest: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(row.manifest_json);
      if (typeof parsed === "object" && parsed !== null)
        manifest = parsed as Record<string, unknown>;
    } catch {
      // A manifest that does not parse lists as an app with nothing to show.
    }
    return {
      pluginId: row.id,
      name: row.name,
      scope: row.scope === "workspace" ? "workspace" : "personal",
      version: row.version,
      manifest,
      ...(row.scope === "workspace"
        ? {
            workspace: {
              id: row.target_id,
              slug: row.workspace_slug ?? "",
              name: row.workspace_name ?? "",
              role: row.member_role ?? "member",
            },
          }
        : {}),
    };
  });
};

const installRecords = async (
  db: D1Database,
  rows: ReadonlyArray<
    InstallRow & { readonly trusted_by_user_id: string | null }
  >,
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
  const { placed, over } = placesFor(installs, MAX_CODE_PLUGINS_PER_THREAD);
  logOverCap(threadId, over);
  return [
    ...(await describeCodePlugins(bindings, db, placed)),
    ...over.filter(gatesToolCalls).map(overCapGate),
  ];
};

/**
 * The repository's installs that fit beside `taken` installed ones, to
 * start, and the gates with no place, kept to refuse tool calls.
 */
export const repositoryCodePluginPlaces = (
  threadId: string,
  installs: ReadonlyArray<PluginInstallRecord>,
  taken: number,
) => {
  const { placed, over } = placesFor(
    installs,
    MAX_CODE_PLUGINS_PER_THREAD - taken,
  );
  logOverCap(threadId, over);
  return { placed, refusing: over.filter(gatesToolCalls).map(overCapGate) };
};

/**
 * One Thread's installed and repository plugins together, under the cap:
 * gates take places first, a gate with no place is kept to refuse tool
 * calls, and every other install with no place is left out and logged.
 * Gates already past the cap keep no place and stay as they are.
 */
export const capThreadCodePlugins = (
  threadId: string,
  plugins: ReadonlyArray<ResolvedCodePlugin>,
): ReadonlyArray<ResolvedCodePlugin> => {
  const { over } = placesFor(
    plugins.filter(({ overThreadCap }) => overThreadCap !== true),
    MAX_CODE_PLUGINS_PER_THREAD,
  );
  if (over.length === 0) return plugins;
  logOverCap(threadId, over);
  const left = new Set(over);
  return plugins.flatMap((plugin) =>
    !left.has(plugin)
      ? [plugin]
      : gatesToolCalls(plugin)
        ? [overCapGate(plugin)]
        : [],
  );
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

/**
 * A view file of an install the person may see, by its sha256
 * (wiki/plugin-screens-design.md): their own personal install, or an
 * install of a workspace they actively belong to now. Paused and replaced
 * copies count, since Settings still draws their cards; a removed install,
 * someone else's personal one, and a workspace's after its member left do
 * not. A switched-off install counts too: Settings still lists it. One
 * read, whether or not the person may see it.
 *
 * `userId` is a person signed in. An application's principal carries its
 * creator's id, and `/v1/plugins/views` grants applications no scope
 * today; one that did would need its workspace checked here as well.
 */
export const readInstallViewFileFor = async (
  db: D1Database,
  file: {
    readonly userId: string;
    readonly installId: string;
    readonly integrity: string;
  },
): Promise<string | undefined> => {
  const row = await db
    .prepare(
      `SELECT file.content FROM trusted_plugin_file file
         JOIN trusted_plugin plugin ON plugin.id = file.plugin_id
        WHERE file.plugin_id = ?1 AND file.integrity = ?2
          AND file.media_type = 'application/json'
          AND plugin.removed_at IS NULL
          AND ((plugin.scope = 'personal' AND plugin.target_id = ?3)
            OR (plugin.scope = 'workspace'
              AND ${activeMemberSql("plugin.target_id", "?3")}))
        LIMIT 1`,
    )
    .bind(file.installId, file.integrity, file.userId)
    .first<{ content: string }>();
  return row?.content;
};
