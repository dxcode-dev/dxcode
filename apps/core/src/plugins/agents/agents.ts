/**
 * plugins/agents/'s one way in: what code outside plugins/agents/ imports
 * statically today, and nothing more (entry-bypass). A lazy import() may
 * keep reaching an inner file.
 */

export type { PluginAgentDefinition, ReasoningEffort } from "./definition.js";
export {
  agentKeepsTool,
  agentPromptSection,
  modelGranted,
  pluginAgentDefinitionOf,
  REASONING_EFFORTS,
  runsOnClaudePlan,
  selectionForModel,
} from "./definition.js";
export { findPluginAgentMode, listPluginAgentModes } from "./modes.js";
export {
  bindPluginAgentMode,
  PluginAgentModeNotOffered,
  pluginAgentThreadOf,
  startAgentThread,
  threadPluginAgentData,
  threadPluginAgentStatement,
  waitForAgentAnswer,
} from "./threads.js";
