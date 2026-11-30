import type { PluginMcpPreset } from "@dx/domain";
import { DEFAULT_MCP_TIMEOUT_MS } from "@dx/domain";
import { ApiError } from "../../../shared/api/client.js";
import type {
  McpPluginRunInput,
  McpPluginServerInput,
  McpServerData,
  McpServerRunnerData,
} from "./mcp-queries.js";
import { mcpTemplateForEndpoint } from "./mcp-server-fields.js";

/**
 * The form for a server a plugin's program runs. Arguments, environment,
 * and secrets are edited as lines: one argument, one `KEY=value`, or one
 * `VARIABLE=SECRET` per line.
 */
export interface McpPluginRunFields {
  readonly name: string;
  readonly command: string;
  readonly args: string;
  readonly env: string;
  readonly secrets: string;
  readonly install: string;
}

export const emptyMcpPluginRunFields: McpPluginRunFields = {
  name: "",
  command: "",
  args: "",
  env: "",
  secrets: "",
  install: "",
};

const pairLines = (values: Readonly<Record<string, string>>) =>
  Object.entries(values)
    .map(([name, value]) => `${name}=${value}`)
    .join("\n");

const fieldsOf = (
  name: string,
  run: Omit<McpPluginRunInput, "install"> & { readonly install?: string },
): McpPluginRunFields => ({
  name,
  command: run.command,
  args: run.args.join("\n"),
  env: pairLines(run.env),
  secrets: pairLines(run.secrets),
  install: run.install ?? "",
});

export const mcpPluginRunFieldsForPreset = (preset: PluginMcpPreset) =>
  fieldsOf(preset.name, preset);

export const mcpPluginRunFieldsFor = (
  server: McpServerData,
): McpPluginRunFields =>
  server.run === undefined
    ? { ...emptyMcpPluginRunFields, name: server.name }
    : fieldsOf(server.name, server.run);

const lines = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));

/** `KEY=value` lines; a line without `=` is a name with an empty value. */
const pairs = (text: string) =>
  Object.fromEntries(
    lines(text).map((line) => {
      const at = line.indexOf("=");
      return at < 0
        ? [line, ""]
        : [line.slice(0, at).trim(), line.slice(at + 1).trim()];
    }),
  );

export const mcpPluginRunInput = (
  fields: McpPluginRunFields,
): McpPluginRunInput => ({
  command: fields.command.trim(),
  args: lines(fields.args),
  env: pairs(fields.env),
  secrets: pairs(fields.secrets),
  install: fields.install.trim(),
});

export const mcpPluginServerInput = (
  fields: McpPluginRunFields,
  runner: Pick<McpServerRunnerData, "pluginId">,
): McpPluginServerInput => ({
  name: fields.name.trim(),
  timeoutMs: DEFAULT_MCP_TIMEOUT_MS,
  run: { pluginId: runner.pluginId, ...mcpPluginRunInput(fields) },
});

/** Only what changed, so saving a rename does not restart the server. */
export const mcpPluginServerUpdate = (
  fields: McpPluginRunFields,
  server: McpServerData,
) => {
  const run = mcpPluginRunInput(fields);
  const before = server.run;
  const runChanged =
    before === undefined ||
    JSON.stringify(run) !==
      JSON.stringify({
        command: before.command,
        args: before.args,
        env: before.env,
        secrets: before.secrets,
        install: before.install ?? "",
      });
  return {
    ...(fields.name.trim() === server.name ? {} : { name: fields.name.trim() }),
    ...(runChanged ? { run } : {}),
  };
};

export const mcpPluginRunFieldsComplete = (fields: McpPluginRunFields) =>
  fields.name.trim() !== "" && fields.command.trim() !== "";

/** Server validation errors by the field they name. */
export type McpPluginRunErrors = Partial<
  Record<keyof McpPluginRunFields | "form", string>
>;

const FIELDS: Readonly<Record<string, keyof McpPluginRunErrors>> = {
  name: "name",
  "run.command": "command",
  "run.args": "args",
  "run.env": "env",
  "run.secrets": "secrets",
  "run.install": "install",
};

export const mcpPluginRunErrors = (
  error: unknown,
): McpPluginRunErrors | undefined => {
  const fieldErrors =
    error instanceof ApiError ? (error.fieldErrors ?? []) : [];
  if (fieldErrors.length === 0) return undefined;
  const errors: Record<string, string> = {};
  for (const { field, message } of fieldErrors) {
    const key = FIELDS[field] ?? "form";
    errors[key] =
      errors[key] === undefined ? message : `${errors[key]} ${message}`;
  }
  return errors;
};

/** Keeps only the errors of fields not edited since. */
export const mcpPluginRunErrorsAfterEdit = (
  errors: McpPluginRunErrors,
  before: McpPluginRunFields,
  after: McpPluginRunFields,
): McpPluginRunErrors =>
  Object.fromEntries(
    Object.entries(errors).filter(
      ([key]) =>
        key !== "form" &&
        before[key as keyof McpPluginRunFields] ===
          after[key as keyof McpPluginRunFields],
    ),
  );

/** Presets of a runner not yet added here, matched by their command. */
export const unusedMcpPresets = (
  runner: McpServerRunnerData,
  servers: ReadonlyArray<McpServerData>,
) =>
  runner.presets.filter(
    (preset) =>
      !servers.some(
        (server) =>
          server.run?.pluginId === runner.pluginId &&
          server.run.command === preset.command &&
          JSON.stringify(server.run.args) === JSON.stringify(preset.args),
      ),
  );

/** Where a server runs: its URL's template or host, or the plugin. */
export const mcpServerPlace = (
  server: McpServerData,
  runners: ReadonlyArray<McpServerRunnerData>,
) => {
  if (server.run === undefined) {
    const template = mcpTemplateForEndpoint(server.endpoint);
    return {
      template,
      runner: undefined,
      where: template?.description ?? new URL(server.endpoint).host,
    };
  }
  const runner = runners.find(
    ({ pluginId }) => pluginId === server.run?.pluginId,
  );
  return {
    template: undefined,
    runner,
    where: `Runs on ${runner?.name ?? "a plugin"}`,
  };
};

/** What the add form calls with a runner, its fields, and where errors go. */
export type McpPluginServerSubmit = (
  runner: McpServerRunnerData,
  fields: McpPluginRunFields,
  onErrors: (errors: McpPluginRunErrors) => void,
) => Promise<void>;
