import { Plus } from "lucide-react";
import { Button } from "../../../shared/ui/button.js";
import {
  MenuItem,
  MenuItemText,
  MenuPopup,
  MenuRoot,
  MenuTrigger,
} from "../../../shared/ui/menu.js";
import {
  emptyMcpPluginRunFields,
  type McpPluginRunFields,
  type McpPluginServerSubmit,
} from "./mcp-plugin-run-fields.js";
import { McpPluginServerDialog } from "./mcp-plugin-run-form.js";
import type { McpServerRunnerData } from "./mcp-queries.js";

/**
 * MCP servers an installed plugin's program runs, on the Integrations & MCP
 * page: where a server runs, the plugin's presets under Suggested, and
 * adding one.
 */

/** A server being added on a plugin, empty or from a preset. */
export interface McpPluginAdding {
  readonly runner: McpServerRunnerData;
  readonly key: string;
  readonly fields: McpPluginRunFields;
}

/** Add by URL, or run it on an installed plugin that runs MCP servers. */
export function AddServerButton({
  runners,
  onAdd,
  onRun,
}: {
  readonly runners: ReadonlyArray<McpServerRunnerData>;
  readonly onAdd: () => void;
  readonly onRun: (runner: McpServerRunnerData) => void;
}) {
  const available = runners.filter((runner) => runner.enabled);
  if (available.length === 0)
    return (
      <Button size="xs" onClick={onAdd}>
        <Plus /> Add MCP Server
      </Button>
    );
  return (
    <MenuRoot>
      <MenuTrigger render={<Button size="xs" />}>
        <Plus /> Add MCP Server
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuItem onClick={onAdd}>
          <MenuItemText
            title="Connect by URL"
            description="A server that runs somewhere else."
          />
        </MenuItem>
        {available.map((runner) => (
          <MenuItem key={runner.pluginId} onClick={() => onRun(runner)}>
            <MenuItemText
              title={`Run on ${runner.name}`}
              description="A command such as npx or uvx, run by the plugin."
            />
          </MenuItem>
        ))}
      </MenuPopup>
    </MenuRoot>
  );
}

export function McpPluginAddDialog({
  adding,
  busy,
  onSubmit,
  onDirtyChange,
  onClose,
}: {
  readonly adding?: McpPluginAdding;
  readonly busy: boolean;
  readonly onSubmit: McpPluginServerSubmit;
  readonly onDirtyChange: (dirty: boolean) => void;
  readonly onClose: () => void;
}) {
  return (
    <McpPluginServerDialog
      key={
        adding === undefined
          ? "idle"
          : `${adding.runner.pluginId}-${adding.key}`
      }
      runner={adding?.runner}
      initial={adding?.fields ?? emptyMcpPluginRunFields}
      open={adding !== undefined}
      busy={busy}
      onSubmit={(fields, onErrors) =>
        adding === undefined
          ? Promise.resolve()
          : onSubmit(adding.runner, fields, onErrors)
      }
      onDirtyChange={onDirtyChange}
      onClose={onClose}
    />
  );
}
