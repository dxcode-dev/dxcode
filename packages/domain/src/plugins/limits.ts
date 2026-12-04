/**
 * The plugin operations' limits, written once in `@dxcode/plugin-api`
 * (`limits.ts`) and read here without the operation table, so the web app's
 * first load stays small.
 */
export {
  MAX_WEB_PATH_CHARS,
  PLUGIN_GUARDS,
  PLUGIN_LIMITS,
  type PluginLimit,
  type PluginLimits,
} from "@dxcode/plugin-api/limits";
