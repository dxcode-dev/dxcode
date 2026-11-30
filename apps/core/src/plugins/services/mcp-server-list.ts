import { PluginMcpServerRun } from "@dx/domain";
import { Option, Schema } from "effect";

/**
 * The server list an install's program runs (`service.mcp`), read from
 * D1 alone, for the program's `GET /mcp/servers` and Core's
 * `POST /mcp/servers` (mcp-servers.ts).
 */

export interface PluginMcpServerEntry extends PluginMcpServerRun {
  readonly id: string;
  readonly name: string;
  readonly enabled: boolean;
}

const decodeRun = (json: string) => {
  try {
    return Schema.decodeUnknownOption(PluginMcpServerRun)(JSON.parse(json));
  } catch {
    return Option.none();
  }
};

/** The servers an install's program runs, by name. */
export const pluginMcpServerEntries = async (
  db: D1Database,
  pluginId: string,
): Promise<ReadonlyArray<PluginMcpServerEntry>> => {
  const { results } = await db
    .prepare(
      `SELECT id, name, enabled, plugin_run_json FROM mcp_server
        WHERE plugin_id = ? AND plugin_run_json IS NOT NULL
        ORDER BY name, id`,
    )
    .bind(pluginId)
    .all<{
      id: string;
      name: string;
      enabled: number;
      plugin_run_json: string;
    }>();
  return results.flatMap((row) => {
    const run = decodeRun(row.plugin_run_json);
    if (Option.isNone(run)) return [];
    return [
      { id: row.id, name: row.name, enabled: row.enabled === 1, ...run.value },
    ];
  });
};
