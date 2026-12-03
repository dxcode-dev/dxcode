import type { TriggerPluginCapabilityData } from "@dx/api";
import { DIRECT_TRIGGER_EVENT, type PluginTarget } from "@dx/domain";
import { Context, Effect, Layer, Option } from "effect";
import type { Bindings } from "../../http/types.js";
import { pluginRunsForOwnerSql } from "../../settings/plugins/bundles/overlap.js";
import { storedIconSet } from "../icons/icons.js";
import type { PluginInstallRecord } from "./host.js";
import { decodePluginCode, dispatchPluginEvent } from "./worker.js";

/**
 * Webhook triggers for plugins with code. A person creates a trigger for an
 * installed plugin whose code handles `trigger.received` (Settings →
 * Triggers); its capability URL takes deliveries into the trigger's durable
 * delivery object, which sends each one to the install's Dynamic Worker as
 * a `trigger.received` event. No Thread exists yet: the handler gets no
 * `ctx.thread`, and may start Threads with `ctx.threads.create` when the
 * manifest grants `permissions.threads`. The trigger runs as its owner.
 */

/** The trigger capability a plugin with code offers. */
export const CODE_TRIGGER_CAPABILITY = "webhook";
export const CODE_TRIGGER_EVENT = "trigger.received";

interface InstallRow {
  readonly id: string;
  readonly scope: string;
  readonly target_id: string;
  readonly name: string;
  readonly version: string;
  readonly integrity: string;
  readonly manifest_json: string;
  readonly source_json: string;
  readonly trusted_by_user_id: string;
}

const installOf = (row: InstallRow): PluginInstallRecord | undefined => {
  let manifest: { code?: unknown; displayName?: unknown; iconSet?: unknown };
  try {
    manifest = JSON.parse(row.manifest_json) as typeof manifest;
  } catch {
    return undefined;
  }
  const code = decodePluginCode(manifest.code, row);
  // Code that takes webhook deliveries, or answers direct triggers.
  if (
    Option.isNone(code) ||
    (!code.value.permissions.events.includes(CODE_TRIGGER_EVENT) &&
      (code.value.triggers?.length ?? 0) === 0)
  )
    return undefined;
  const scope = row.scope === "workspace" ? "workspace" : "personal";
  return {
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
    // Install actions (ctx.threads.open, ctx.identity) run as the installer.
    installedByUserId: row.trusted_by_user_id,
    ...(storedIconSet(manifest) === undefined
      ? {}
      : { iconSet: storedIconSet(manifest) }),
  };
};

const installSelect = `
  SELECT plugin.id, plugin.scope, plugin.target_id, plugin.name,
         version.version, version.integrity, version.manifest_json,
         version.source_json, version.trusted_by_user_id
    FROM trusted_plugin plugin
    JOIN trusted_plugin_version version
      ON version.plugin_id = plugin.id
     AND version.version = plugin.active_version
   WHERE plugin.kind = 'bundle'
     AND plugin.enabled = 1
     AND plugin.removed_at IS NULL
     AND json_type(version.manifest_json, '$.code') = 'object'`;

/**
 * An install that runs for the owner, by the overlap rule Threads use
 * (bundles/overlap.ts). Delivery and the capability list share it.
 */
const reachable = (owner: string) => pluginRunsForOwnerSql("plugin", owner);

/** The install a code plugin's trigger delivers to: its active version. */
export const findCodePluginTriggerInstall = async (
  db: D1Database,
  pluginId: string,
  ownerUserId: string,
) => {
  const row = await db
    .prepare(
      `${installSelect} AND plugin.id = ?2 AND ${reachable("?1")} LIMIT 1`,
    )
    .bind(ownerUserId, pluginId)
    .first<InstallRow>();
  return row === null ? undefined : installOf(row);
};

/**
 * Code plugins the owner may create a webhook trigger for: their personal
 * installs and their workspaces' installs whose code handles
 * `trigger.received`. A personal copy of a plugin a workspace also installs
 * is left out, as in Thread resolution.
 */
export const listCodePluginTriggerCapabilities = async (
  db: D1Database,
  ownerUserId: string,
): Promise<ReadonlyArray<TriggerPluginCapabilityData>> => {
  const rows = await db
    .prepare(
      `${installSelect}
         AND ${reachable("?1")}
       ORDER BY CASE plugin.scope WHEN 'workspace' THEN 0 ELSE 1 END,
                plugin.name, plugin.id`,
    )
    .bind(ownerUserId)
    .all<InstallRow>();
  return capabilitiesOf(rows.results);
};

/**
 * A workspace's own installs' trigger capabilities, for the triggers its
 * admins manage in its settings.
 */
export const listWorkspaceCodePluginTriggerCapabilities = async (
  db: D1Database,
  workspaceId: string,
): Promise<ReadonlyArray<TriggerPluginCapabilityData>> => {
  const rows = await db
    .prepare(
      `${installSelect}
         AND plugin.scope = 'workspace' AND plugin.target_id = ?1
       ORDER BY plugin.name, plugin.id`,
    )
    .bind(workspaceId)
    .all<InstallRow>();
  return capabilitiesOf(rows.results);
};

const capabilitiesOf = (
  rows: ReadonlyArray<InstallRow>,
): ReadonlyArray<TriggerPluginCapabilityData> => {
  const capabilities: Array<TriggerPluginCapabilityData> = [];
  for (const row of rows) {
    const install = installOf(row);
    if (install === undefined) continue;
    let label = "Plugin";
    try {
      const source = JSON.parse(row.source_json) as {
        type?: string;
        label?: string;
        repository?: string;
      };
      label =
        source.type === "github"
          ? `GitHub: ${source.repository ?? ""}`
          : (source.label ?? label);
    } catch {}
    // Direct triggers: dx made them with the install; listed so the
    // Triggers page names their plugin, never offered for a person to make.
    for (const trigger of install.code.triggers ?? [])
      capabilities.push({
        pluginId: install.pluginId,
        pluginName: install.name,
        pluginDisplayName: install.displayName,
        version: install.version,
        source: "webhook",
        sourceLabel: label,
        capabilityName: trigger.name,
        description: `${install.displayName} answers each request to this URL itself.`,
        event: DIRECT_TRIGGER_EVENT,
        action: trigger.name,
        permission: "trigger-delivery",
        idempotent: false,
        deliveryMode: "direct",
      } as unknown as TriggerPluginCapabilityData);
    if (!install.code.permissions.events.includes(CODE_TRIGGER_EVENT)) continue;
    capabilities.push({
      pluginId: install.pluginId,
      pluginName: install.name,
      pluginDisplayName: install.displayName,
      version: install.version,
      source: "webhook",
      sourceLabel: label,
      capabilityName: CODE_TRIGGER_CAPABILITY,
      description: `Sends each webhook delivery to ${install.displayName}'s code as a trigger.received event.`,
      event: CODE_TRIGGER_EVENT,
      action: CODE_TRIGGER_CAPABILITY,
      permission: "trigger-delivery",
      idempotent: false,
    } as unknown as TriggerPluginCapabilityData);
  }
  return capabilities;
};

/** A delivery's lease (settings/triggers/durable-object.ts): 30 seconds. */
const TRIGGER_LEASE_MS = 30_000;

/** Sends one delivery to the install's worker as `trigger.received`. */
export const deliverCodePluginTrigger = (
  bindings: Bindings,
  db: D1Database,
  input: {
    readonly install: PluginInstallRecord;
    readonly ownerUserId: string;
    readonly triggerId: string;
    readonly deliveryId: string;
    readonly eventId: string;
    readonly idempotencyKey: string;
    readonly attempt: number;
    readonly payload: unknown;
  },
) =>
  dispatchPluginEvent(
    {
      db,
      bindings,
      install: input.install,
      ownerUserId: input.ownerUserId,
      // The delivery ID ties its log lines together.
      requestId: input.deliveryId,
      deliveryId: input.deliveryId,
      ...(input.install.scope === "workspace"
        ? { workspaceId: input.install.targetId }
        : {}),
    },
    CODE_TRIGGER_EVENT,
    {
      trigger: { id: input.triggerId },
      data: input.payload,
      eventId: input.eventId,
      deliveryId: input.deliveryId,
      idempotencyKey: input.idempotencyKey,
      attempt: input.attempt,
    },
    // Inside the delivery's lease, so a delivery never outlives it.
    TRIGGER_LEASE_MS - 5_000,
  );

/** Where the trigger service finds code plugins' webhook capabilities. */
export class CodePluginTriggerCapabilities extends Context.Service<
  CodePluginTriggerCapabilities,
  {
    /** A person's reachable installs, or a workspace's own. */
    readonly list: (
      target: PluginTarget,
    ) => Effect.Effect<ReadonlyArray<TriggerPluginCapabilityData>, unknown>;
  }
>()("@dx/core/plugins/worker-host/CodePluginTriggerCapabilities") {
  static readonly layer = (db: D1Database) =>
    Layer.succeed(
      CodePluginTriggerCapabilities,
      CodePluginTriggerCapabilities.of({
        list: (target) =>
          Effect.tryPromise(() =>
            target.scope === "workspace"
              ? listWorkspaceCodePluginTriggerCapabilities(db, target.id)
              : listCodePluginTriggerCapabilities(db, target.id),
          ),
      }),
    );
}
