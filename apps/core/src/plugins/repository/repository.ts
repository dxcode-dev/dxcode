/**
 * plugins/repository/'s one way in: what code outside plugins/repository/ imports
 * statically today, and nothing more (entry-bypass). A lazy import() may
 * keep reaching an inner file.
 */
export {
  clearRepositoryLocalMcpServers,
  recordRepositoryLocalMcpServers,
} from "./repository-local-mcp.js";
export {
  clearRepositoryMcpServers,
  discoverRepositoryMcpServers,
  readRepositoryMcpConnection,
} from "./repository-mcp.js";
export type {
  RepositoryPluginSandbox,
  RepositoryPluginSkill,
} from "./repository-plugins.js";
export {
  readRepositoryPlugins,
  resolveRepositoryPlugins,
} from "./repository-plugins.js";
