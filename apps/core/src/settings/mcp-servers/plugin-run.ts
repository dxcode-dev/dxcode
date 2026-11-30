import type { McpServerRunnerData, SettingsFieldError } from "@dx/api";
import {
  MAX_PLUGIN_MCP_ARGS,
  MAX_PLUGIN_MCP_ENV,
  MAX_PLUGIN_MCP_INSTALL,
  MAX_PLUGIN_MCP_SECRETS,
  MAX_PLUGIN_MCP_VALUE,
  MAX_PLUGIN_SERVICE_COMMAND,
  McpServerEndpoint,
  type McpServerId,
  type McpServerTarget,
  PLUGIN_MCP_ENV_NAME,
  PLUGIN_SERVICE_HTTP_TOKEN_PREFIX,
  type PluginId,
  type PluginMcpServerRun,
  pluginMcpServerPath,
} from "@dx/domain";
import { Option, Schema } from "effect";
import { pluginServiceHttpUrl } from "../../plugins/services/http-url.js";
import { decodePluginCode } from "../../plugins/worker-host/worker.js";

/**
 * MCP servers a plugin's program runs (`service.mcp`; wiki
 * plugin-platform-direction.md "Plugin services"). Someone adds one in the
 * MCP servers settings at the install's scope; dx stores it as an ordinary
 * `mcp_server` row with `plugin_id` set to the install and its run
 * configuration in `plugin_run_json`, generates its bearer token, keeps the
 * token encrypted like any server's, and writes the token's SHA-256 into the
 * install's state as `http-token:<hex>` = `{ path: "/mcp/<server id>" }`, so
 * the program's address opens for that one path. The program learns the
 * list from dx (plugins/services/mcp-servers.ts) and runs each server.
 */

/** Every install at the scope whose program runs MCP servers. */
export const pluginMcpRunners = async (
  db: D1Database,
  target: McpServerTarget,
): Promise<ReadonlyArray<McpServerRunnerData>> => {
  const { results } = await db
    .prepare(
      `SELECT plugin.id, plugin.name, plugin.enabled, version.manifest_json
         FROM trusted_plugin AS plugin
         JOIN trusted_plugin_version AS version
           ON version.plugin_id = plugin.id
          AND version.version = plugin.active_version
        WHERE plugin.scope = ? AND plugin.target_id = ?
          AND plugin.kind = 'bundle' AND plugin.removed_at IS NULL
          AND json_type(version.manifest_json, '$.code.service.mcp') = 'object'
        ORDER BY plugin.name`,
    )
    .bind(target.scope, target.id)
    .all<{
      id: string;
      name: string;
      enabled: number;
      manifest_json: string;
    }>();
  return results.flatMap((row) => {
    let manifest: { code?: unknown; displayName?: unknown };
    try {
      manifest = JSON.parse(row.manifest_json) as typeof manifest;
    } catch {
      return [];
    }
    const code = decodePluginCode(manifest.code, row);
    const mcp = Option.isSome(code) ? code.value.service?.mcp : undefined;
    if (Option.isNone(code) || mcp === undefined) return [];
    return [
      {
        pluginId: row.id as PluginId,
        name:
          typeof manifest.displayName === "string"
            ? manifest.displayName
            : row.name,
        enabled: row.enabled === 1,
        presets: mcp.presets ?? [],
        secrets: code.value.permissions.secrets,
      },
    ];
  });
};

/** What the settings page sent for how a server runs. */
export interface PluginMcpRunInput {
  readonly command: string;
  readonly args?: ReadonlyArray<string> | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly secrets?: Readonly<Record<string, string>> | undefined;
  readonly install?: string | undefined;
}

const fieldError = (field: string, message: string): SettingsFieldError => ({
  field: `run.${field}`,
  message,
});

/**
 * The run configuration, trimmed and checked against the runner: a
 * command, variable names, and secrets the plugin may read.
 */
export const checkPluginMcpRun = (
  input: PluginMcpRunInput,
  runner: Pick<McpServerRunnerData, "secrets">,
):
  | { readonly ok: true; readonly value: PluginMcpServerRun }
  | { readonly ok: false; readonly error: SettingsFieldError } => {
  const failed = (field: string, message: string) =>
    ({ ok: false, error: fieldError(field, message) }) as const;
  const command = input.command.trim();
  if (command === "")
    return failed("command", "Enter the command that starts the server.");
  if (command.length > MAX_PLUGIN_SERVICE_COMMAND)
    return failed(
      "command",
      `Use at most ${MAX_PLUGIN_SERVICE_COMMAND} characters.`,
    );
  const args = (input.args ?? []).filter((arg) => arg !== "");
  if (args.length > MAX_PLUGIN_MCP_ARGS)
    return failed("args", `Use at most ${MAX_PLUGIN_MCP_ARGS} arguments.`);
  const env: Record<string, string> = {};
  for (const [rawName, value] of Object.entries(input.env ?? {})) {
    const name = rawName.trim();
    if (!PLUGIN_MCP_ENV_NAME.test(name))
      return failed(
        "env",
        `${name || "(empty)"} is not a variable name: use letters, digits, and _, not starting with a digit.`,
      );
    if (value.length > MAX_PLUGIN_MCP_VALUE)
      return failed(
        "env",
        `${name} is longer than ${MAX_PLUGIN_MCP_VALUE} characters.`,
      );
    env[name] = value;
  }
  if (Object.keys(env).length > MAX_PLUGIN_MCP_ENV)
    return failed("env", `Use at most ${MAX_PLUGIN_MCP_ENV} variables.`);
  const secrets: Record<string, string> = {};
  for (const [rawName, rawSecret] of Object.entries(input.secrets ?? {})) {
    const name = rawName.trim();
    const secret = rawSecret.trim();
    if (!PLUGIN_MCP_ENV_NAME.test(name))
      return failed(
        "secrets",
        `${name || "(empty)"} is not a variable name: use letters, digits, and _, not starting with a digit.`,
      );
    if (!runner.secrets.includes(secret))
      return failed(
        "secrets",
        runner.secrets.length === 0
          ? "This plugin may not read any secrets."
          : `${name} reads ${secret || "(empty)"}, which this plugin may not read. Use one listed below.`,
      );
    if (Object.hasOwn(env, name))
      return failed(
        "secrets",
        `${name} is also set in the environment; keep one.`,
      );
    secrets[name] = secret;
  }
  if (Object.keys(secrets).length > MAX_PLUGIN_MCP_SECRETS)
    return failed("secrets", `Use at most ${MAX_PLUGIN_MCP_SECRETS} secrets.`);
  const install = input.install?.trim() ?? "";
  if (install.length > MAX_PLUGIN_MCP_INSTALL)
    return failed(
      "install",
      `Use at most ${MAX_PLUGIN_MCP_INSTALL} characters.`,
    );
  return {
    ok: true,
    value: {
      command,
      args,
      env,
      secrets,
      ...(install === "" ? {} : { install }),
    },
  };
};

/**
 * The address dx calls a plugin-run server at: the program's `service.http`
 * address under `/mcp/<server id>`. Undefined on a deployment with no https
 * address, where an MCP server cannot be reached.
 */
export const pluginMcpEndpoint = (
  bindings: { readonly DX_AUTH_URL?: string | undefined },
  pluginId: string,
  serverId: McpServerId,
) => {
  const base = pluginServiceHttpUrl(bindings, pluginId);
  if (base === undefined) return undefined;
  return Option.getOrUndefined(
    Schema.decodeOption(McpServerEndpoint)(
      `${base}${pluginMcpServerPath(serverId)}`,
    ),
  );
};

/** A new bearer token for a plugin-run server: 32 random bytes. */
export const newPluginMcpToken = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return `dxmcp_${btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "")}`;
};

const sha256Hex = async (text: string) =>
  [
    ...new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
    ),
  ]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

/**
 * Opens the program's address for one server: the token's SHA-256 as a
 * state key of the install, limited to the server's path.
 */
export const storePluginMcpToken = async (
  db: D1Database,
  pluginId: string,
  serverId: McpServerId,
  token: string,
  now: string,
) => {
  await db
    .prepare(
      `INSERT INTO plugin_install_storage (plugin_id, key, value_json, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (plugin_id, key) DO UPDATE SET
         value_json = excluded.value_json, updated_at = excluded.updated_at`,
    )
    .bind(
      pluginId,
      `${PLUGIN_SERVICE_HTTP_TOKEN_PREFIX}${await sha256Hex(token)}`,
      JSON.stringify({ path: pluginMcpServerPath(serverId) }),
      now,
    )
    .run();
};
