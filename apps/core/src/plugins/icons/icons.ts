/**
 * plugins/icons/'s one way in: what code outside plugins/icons/ imports
 * statically today, and nothing more (entry-bypass). A lazy import() may
 * keep reaching an inner file.
 */
export { lucideIconExists } from "./lucide.js";
export {
  manifestIconSet,
  pluginIconStatements,
  readPluginIcon,
  storedIconSet,
} from "./store.js";
