import { PluginSettingValue } from "@dxcode/plugin-api";
import { PLUGIN_LIMITS } from "@dxcode/plugin-api/limits";
import { Schema } from "effect";
import { StoredProjectId } from "../projects/project-id.js";
import {
  MAX_PLUGIN_SETTING_JSON,
  MAX_PLUGIN_SETTING_LIST_JSON,
  MAX_PLUGIN_SETTING_TEXT,
  PLUGIN_SETTING_COLUMN_TYPE_NAMES,
  PLUGIN_SETTING_TYPE_NAMES,
  type PluginSettingType,
} from "./plugin-setting-names.js";

export {
  MAX_PLUGIN_SETTING_COLUMNS,
  MAX_PLUGIN_SETTING_JSON,
  MAX_PLUGIN_SETTING_LIST_JSON,
  MAX_PLUGIN_SETTING_TEXT,
  PLUGIN_SETTING_COLUMN_TYPE_NAMES,
  PLUGIN_SETTING_TYPE_NAMES,
  type PluginSettingType,
} from "./plugin-setting-names.js";

/**
 * The types a plugin's install-time setting can have, defined once. The
 * manifest reader, the save check, the value the code reads, the install
 * review, the settings API, and the form Settings draws all take a type's
 * rules from here, so a new type is one entry in this table, and the web
 * form fails to compile until it draws it.
 *
 * Example: `{ "key": "project", "label": "Project for new Threads", "type":
 * "project" }` asks the installer for one of the Projects the install can
 * reach; the code reads its id, or nothing once that Project is deleted.
 *
 * A `list` holds one row per place of a channel kind the plugin receives
 * (`places`), such as each Slack channel the bot is in, with a value per
 * column; each column has one of the other types. Example:
 * `{ "C0123": { "project": "prj_…", "connect": false } }`.
 */

const PLACES = PLUGIN_LIMITS["conversation.places"];
const isProjectId = Schema.is(StoredProjectId);

const isColumnType = (type: PluginSettingType) =>
  (PLUGIN_SETTING_COLUMN_TYPE_NAMES as ReadonlyArray<string>).includes(type);

/** What a type's checks need from the setting's declaration. */
export interface PluginSettingShape {
  readonly type: PluginSettingType;
  readonly columns?: ReadonlyArray<{
    readonly key: string;
    readonly type: PluginSettingType;
  }>;
}

interface PluginSettingTypeSpec {
  /** Whether a stored or default value has this type's shape. */
  readonly accepts: (value: unknown, setting: PluginSettingShape) => boolean;
  /** "<label> must be …": what a value of this type is. */
  readonly sentence: string;
  /** What the install review says the setting asks for. */
  readonly review: string;
  /** Whether the manifest may give a default. */
  readonly takesDefault: boolean;
  /** The longest stored JSON of the value. */
  readonly maxJson: number;
  /**
   * A value that names a dx object the install must reach, checked on save
   * and on every read: a value it no longer reaches reads as unset.
   */
  readonly reference?: "project";
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const types: Readonly<Record<PluginSettingType, PluginSettingTypeSpec>> = {
  string: {
    accepts: (value) =>
      typeof value === "string" && value.length <= MAX_PLUGIN_SETTING_TEXT,
    sentence: "text of at most 1,024 characters",
    review: "text",
    takesDefault: true,
    maxJson: MAX_PLUGIN_SETTING_JSON,
  },
  number: {
    accepts: (value) => typeof value === "number" && Number.isFinite(value),
    sentence: "a number",
    review: "a number",
    takesDefault: true,
    maxJson: MAX_PLUGIN_SETTING_JSON,
  },
  boolean: {
    accepts: (value) => typeof value === "boolean",
    sentence: "on or off",
    review: "on or off",
    takesDefault: true,
    maxJson: MAX_PLUGIN_SETTING_JSON,
  },
  project: {
    accepts: isProjectId,
    sentence: "a Project this install can reach",
    review: "a Project",
    takesDefault: false,
    maxJson: MAX_PLUGIN_SETTING_JSON,
    reference: "project",
  },
  list: {
    // Each row a place id; each value one of its declared columns, of that
    // column's type.
    accepts: (value, setting) => {
      if (!isRecord(value)) return false;
      const rows = Object.entries(value);
      if (rows.length > PLACES.places) return false;
      const columns = new Map(
        (setting.columns ?? []).map((column) => [column.key, column.type]),
      );
      return rows.every(
        ([place, cells]) =>
          place.length > 0 &&
          place.length <= PLACES.idChars &&
          isRecord(cells) &&
          Object.entries(cells).every(([key, cell]) => {
            const type = columns.get(key);
            return (
              type !== undefined &&
              isColumnType(type) &&
              types[type].accepts(cell, { type })
            );
          }),
      );
    },
    sentence: "a value per place, each of its column's type",
    review: "a value per place",
    takesDefault: false,
    maxJson: MAX_PLUGIN_SETTING_LIST_JSON,
  },
};

export const PLUGIN_SETTING_TYPES = types;

/** "string, number, boolean, project, or list", for a manifest error. */
export const pluginSettingTypeList = (
  names: ReadonlyArray<string> = PLUGIN_SETTING_TYPE_NAMES,
) => `${names.slice(0, -1).join(", ")}, or ${names.at(-1)}`;

/** Whether `value` has the shape of `setting`'s value, within its size. */
export const pluginSettingAccepts = (
  setting: PluginSettingShape,
  value: unknown,
) =>
  value !== undefined &&
  PLUGIN_SETTING_TYPES[setting.type].accepts(value, setting) &&
  JSON.stringify(value).length <= PLUGIN_SETTING_TYPES[setting.type].maxJson;

/**
 * The Project ids a value names, by where they sit: the value itself for a
 * `project` setting, each row's project columns for a `list`.
 */
export const pluginSettingProjects = (
  setting: PluginSettingShape,
  value: unknown,
): ReadonlyArray<string> => {
  if (PLUGIN_SETTING_TYPES[setting.type].reference === "project")
    return typeof value === "string" ? [value] : [];
  if (setting.type !== "list" || !isRecord(value)) return [];
  const projectColumns = (setting.columns ?? []).filter(
    ({ type }) => PLUGIN_SETTING_TYPES[type].reference === "project",
  );
  return Object.values(value).flatMap((cells) =>
    isRecord(cells)
      ? projectColumns.flatMap(({ key }) =>
          typeof cells[key] === "string" ? [cells[key]] : [],
        )
      : [],
  );
};

/**
 * The value with every Project the install no longer reaches taken out: a
 * `project` setting becomes unset, a list's cell is dropped.
 */
export const withoutUnreachedProjects = (
  setting: PluginSettingShape,
  value: unknown,
  reached: ReadonlySet<string>,
): unknown => {
  if (PLUGIN_SETTING_TYPES[setting.type].reference === "project")
    return typeof value === "string" && reached.has(value) ? value : undefined;
  if (setting.type !== "list" || !isRecord(value)) return value;
  const projectColumns = new Set(
    (setting.columns ?? [])
      .filter(({ type }) => PLUGIN_SETTING_TYPES[type].reference === "project")
      .map(({ key }) => key),
  );
  return Object.fromEntries(
    Object.entries(value).map(([place, cells]) => [
      place,
      isRecord(cells)
        ? Object.fromEntries(
            Object.entries(cells).filter(
              ([key, cell]) =>
                !projectColumns.has(key) ||
                (typeof cell === "string" && reached.has(cell)),
            ),
          )
        : cells,
    ]),
  );
};

/**
 * A setting's value, as stored and as the plugin reads it: the one shape
 * every layer uses (`PluginSettingValue` in @dxcode/plugin-api).
 */
export const PluginSettingValueShape = PluginSettingValue;
