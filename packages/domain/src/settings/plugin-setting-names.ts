/**
 * The names of the setting types and the sizes a schema needs, with nothing
 * else: cheap to import anywhere (the web app's first load reads it). Each
 * type's rules are `PLUGIN_SETTING_TYPES` in `plugin-setting-types.ts`,
 * which fails to compile when the two disagree.
 */

/** The longest text a `string` setting holds. */
export const MAX_PLUGIN_SETTING_TEXT = 1_024;
/** The longest stored JSON of one setting that is not a list. */
export const MAX_PLUGIN_SETTING_JSON = 2_048;
/** The most columns a `list` setting declares. */
export const MAX_PLUGIN_SETTING_COLUMNS = 6;
/** The longest stored JSON of a `list`: every place, every column. */
export const MAX_PLUGIN_SETTING_LIST_JSON = 128 * 1_024;

/** The type names, in the order Settings and messages list them. */
export const PLUGIN_SETTING_TYPE_NAMES = [
  "string",
  "number",
  "boolean",
  "project",
  "list",
] as const;

export type PluginSettingType = (typeof PLUGIN_SETTING_TYPE_NAMES)[number];

/** The types a list's column may have: every type but `list`. */
export const PLUGIN_SETTING_COLUMN_TYPE_NAMES = [
  "string",
  "number",
  "boolean",
  "project",
] as const satisfies ReadonlyArray<PluginSettingType>;
