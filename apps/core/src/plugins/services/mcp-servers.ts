import type { Bindings } from "../../http/types.js";
import { callService } from "./host.js";
import { loadServiceInstall, type ServiceInstall } from "./installs.js";
import { pluginServiceLogger } from "./log.js";
import { pluginMcpServerEntries } from "./mcp-server-list.js";

/**
 * The MCP servers an install's program runs (`service.mcp`), as dx tells
 * the program about them. dx owns the list: people add, edit, turn off, and
 * delete servers in the MCP servers settings, and after each change Core
 * sends the program the whole list (`POST /mcp/servers`). The program reads
 * the same list at start (`GET /mcp/servers` to `DX_API`). Each entry is
 * `{ id, name, enabled, command, args, env, secrets, install? }`; `secrets`
 * maps a variable to a secret the plugin may read, which reaches the
 * program as an environment variable of that name. dx reaches server `id`
 * at the program's address under `/mcp/<id>`.
 */

export type PluginMcpSyncOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string };

const SYNC_TIMEOUT_MS = 2 * 60_000;

/**
 * Sends the install's program its whole server list, waking its Orb. The
 * settings change is already saved: on a failure the program reads the
 * list when it next starts.
 */
export const syncPluginMcpServers = async (
  bindings: Bindings,
  pluginId: string,
  known?: { readonly install?: ServiceInstall },
): Promise<PluginMcpSyncOutcome> => {
  const db = bindings.DB;
  if (db === undefined)
    return { ok: false, message: "dx's database is unavailable." };
  const install = known?.install ?? (await loadServiceInstall(db, pluginId));
  if (install === undefined || install.code.service?.mcp === undefined)
    return {
      ok: false,
      message: "The plugin that runs this server is off or removed.",
    };
  const servers = await pluginMcpServerEntries(db, pluginId);
  const started = Date.now();
  const outcome = await callService(bindings, install, {
    path: "/mcp/servers",
    body: { servers },
    timeoutMs: SYNC_TIMEOUT_MS,
  });
  const result: PluginMcpSyncOutcome = !outcome.ok
    ? { ok: false, message: outcome.message }
    : outcome.value.status >= 400
      ? {
          ok: false,
          message: `${install.displayName}'s program answered ${outcome.value.status}.`,
        }
      : { ok: true };
  pluginServiceLogger.info("Plugin MCP servers sent.", {
    event: "plugin_mcp_sync",
    installId: install.pluginId,
    plugin: install.name,
    servers: servers.length,
    outcome: result.ok ? "success" : "failed",
    ms: Date.now() - started,
  });
  return result;
};
