import { CORE_AUDIT_ACTIONS } from "@dxcode/plugin-api";
import { insertPluginAudit } from "../audit/audit.js";
import { actingUserOf } from "../services/installs.js";

/**
 * The audit rows of a plugin's own objects (wiki/plugin-objects-design.md,
 * "The host's entry", Audit): what changes the install's footprint or
 * fails. An instance created, moved to a new version, or destroyed, and a
 * refused call. A call that works writes no row.
 */

export interface AuditedInstall {
  readonly pluginId: string;
  readonly name: string;
  readonly version: string;
  readonly scope: "personal" | "workspace" | "repository";
  readonly targetId: string;
  readonly installedByUserId?: string | undefined;
}

/**
 * The person the install acts as, as the timers decide it (`actingUserOf`):
 * its owner, or a workspace install's installer. An install that acts as
 * nobody writes no row, rather than one naming a workspace as a person.
 */
const ownerOf = (install: AuditedInstall) =>
  install.scope === "repository"
    ? undefined
    : actingUserOf({
        scope: install.scope,
        targetId: install.targetId,
        installedByUserId: install.installedByUserId,
      });

const OBJECT_ACTIONS = {
  create: CORE_AUDIT_ACTIONS.objectCreate.action,
  refresh: CORE_AUDIT_ACTIONS.objectRefresh.action,
  destroy: CORE_AUDIT_ACTIONS.objectDestroy.action,
  call: CORE_AUDIT_ACTIONS.objectCall.action,
};

export const auditObject = async (
  db: D1Database,
  install: AuditedInstall,
  row: {
    readonly action: keyof typeof OBJECT_ACTIONS;
    readonly object: string;
    readonly name: string;
    readonly outcome: "success" | "rejected" | "failed";
    readonly detail?: Readonly<Record<string, unknown>>;
  },
) => {
  const owner = ownerOf(install);
  if (owner === undefined) return;
  await insertPluginAudit(db, {
    pluginId: install.pluginId,
    pluginName: install.name,
    pluginVersion: install.version,
    scope: install.scope,
    ownerUserId: owner,
    action: OBJECT_ACTIONS[row.action],
    target: `${row.object}:${row.name}`,
    outcome: row.outcome,
    ...(row.detail === undefined ? {} : { detail: row.detail }),
  });
};
