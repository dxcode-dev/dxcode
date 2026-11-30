import {
  type BundledPluginId,
  bundledPlugin,
  bundledPluginContributions,
  type PluginToolSet,
} from "@dx/domain";
import type { ToolDefinition } from "@flue/runtime";
import { createArtifactTools } from "../thread-artifacts/agent-tools.js";
import type { ThreadToolsContext } from "../threads/agent-tools.js";

/**
 * Core's side of the bundled plugins (`@dx/domain` `BUNDLED_PLUGINS`): the
 * code behind each agent tool a manifest's `contributes.tools` names,
 * registered here at build time and run in the Worker. Whether a plugin is
 * on comes from the submission's plugin tool set, which resolution fills
 * from the plugin settings rows it already reads (`resolution.ts`), so a
 * bundled plugin adds no D1 read.
 */
type ToolFactory = (
  threadId: string,
  getContext: () => ThreadToolsContext,
  submissionId: string | undefined,
) => ReadonlyArray<ToolDefinition>;

const AGENT_TOOLS: Readonly<Record<BundledPluginId, ToolFactory>> = {
  artifacts: createArtifactTools,
};

/** Fails the build's tests if a manifest and its tools disagree. */
export const bundledToolNames = (id: BundledPluginId) =>
  (bundledPluginContributions(bundledPlugin(id)).tools ?? []).map(
    ({ name }) => name,
  );

/**
 * The agent tools of the bundled plugins on for this submission. With no
 * resolved tool set (a turn outside a prompt submission, such as a render
 * with no Worker), none mount: a bundled plugin is on only when resolution
 * said so.
 */
export const bundledPluginTools = (
  toolSet: PluginToolSet | undefined,
  threadId: string,
  getContext: () => ThreadToolsContext,
  submissionId: string | undefined,
): ToolDefinition[] =>
  (toolSet ?? []).flatMap((entry) =>
    entry.kind === "bundled"
      ? [...AGENT_TOOLS[entry.pluginId](threadId, getContext, submissionId)]
      : [],
  );
