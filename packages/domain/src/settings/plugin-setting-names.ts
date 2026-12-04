/**
 * The names of the setting types, with nothing else: what a schema needs,
 * cheap to import anywhere (the web app's first load reads it). Each
 * type's rules are `PLUGIN_SETTING_TYPES` in `plugin-setting-types.ts`,
 * which fails to compile when the two disagree.
 */
export const PLUGIN_SETTING_TYPE_NAMES = [
  "string",
  "number",
  "boolean",
  "project",
] as const;

export type PluginSettingType = (typeof PLUGIN_SETTING_TYPE_NAMES)[number];

/** The longest text a `string` setting holds. */
export const MAX_PLUGIN_SETTING_TEXT = 1_024;
