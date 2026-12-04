import { recordPluginHostUsage } from "../hosts/usage.js";
import { actingUserOf, loadInstallRecord } from "../services/installs.js";
import { objectRowStatement } from "../timers/client.js";
import type { ObjectUsageReport } from "./host.js";

/**
 * A plugin's objects' usage, summed per install
 * (wiki/plugin-objects-design.md, "Usage"): each busy instance reports to
 * its install's `PluginDurableHostObject` at most once an hour, and that
 * per-install object writes one `plugin_host_usage` row for the install at
 * most once an hour. No idle instance is woken to be measured, and nothing
 * reads or writes D1 per instance.
 */

const KEY = "objects:usage";
const WRITE_MS = 3_600_000;

interface InstallUsage {
  entries: number;
  callMs: number;
  /** Each instance's last reported database size. */
  bytes: Record<string, number>;
  since: number;
  writtenAt: number;
}

export const addObjectUsage = async (
  storage: DurableObjectStorage,
  db: D1Database | undefined,
  installId: string,
  report: ObjectUsageReport,
  now = Date.now(),
) => {
  const held = await storage.get<InstallUsage>(KEY);
  // The first usage this object holds gives it a plugin_durable_object row,
  // so the removal sweep destroys it with its install, as it does timers.
  if (held === undefined && db !== undefined)
    await objectRowStatement(db, installId, now).run();
  const usage = held ?? {
    entries: 0,
    callMs: 0,
    bytes: {},
    since: now,
    writtenAt: 0,
  };
  usage.entries += report.entries;
  usage.callMs += report.callMs;
  if (report.databaseBytes !== undefined)
    usage.bytes[report.instance] = report.databaseBytes;
  if (db !== undefined && now - usage.writtenAt >= WRITE_MS) {
    const install = await loadInstallRecord(db, installId);
    if (install !== undefined) {
      const owner = actingUserOf(install);
      if (owner !== undefined)
        await recordPluginHostUsage(db, {
          pluginId: install.pluginId,
          pluginName: install.name,
          scope: install.scope,
          ...(install.scope === "workspace"
            ? { workspaceId: install.targetId }
            : {}),
          ownerUserId: owner,
          host: "durable",
          instance: "objects",
          unitsMs: usage.callMs,
          requests: usage.entries,
          storageBytes: Object.values(usage.bytes).reduce(
            (sum, bytes) => sum + bytes,
            0,
          ),
          costMicroUsd: 0,
          outcome: "success",
          periodStart: usage.since,
          periodEnd: now,
        });
    }
    usage.entries = 0;
    usage.callMs = 0;
    usage.since = now;
    usage.writtenAt = now;
  }
  await storage.put(KEY, usage);
};
