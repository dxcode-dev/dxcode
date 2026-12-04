import { Schema } from "effect";
import { StoredProjectId } from "../projects/project-id.js";
import {
  MAX_PLUGIN_SETTING_TEXT,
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
 */

export {
  MAX_PLUGIN_SETTING_TEXT,
  PLUGIN_SETTING_TYPE_NAMES,
  type PluginSettingType,
} from "./plugin-setting-names.js";

const isProjectId = Schema.is(StoredProjectId);

interface PluginSettingTypeSpec {
  /** Whether a stored or default value has this type's shape. */
  readonly accepts: (value: unknown) => boolean;
  /** "<label> must be …": what a value of this type is. */
  readonly sentence: string;
  /** What the install review says the setting asks for. */
  readonly review: string;
  /** Whether the manifest may give a default. */
  readonly takesDefault: boolean;
  /**
   * A value that names a dx object the install must reach, checked on save
   * and on every read: a value it no longer reaches reads as unset.
   */
  readonly reference?: "project";
}

const types = {
  string: {
    accepts: (value) =>
      typeof value === "string" && value.length <= MAX_PLUGIN_SETTING_TEXT,
    sentence: "text of at most 1,024 characters",
    review: "text",
    takesDefault: true,
  },
  number: {
    accepts: (value) => typeof value === "number" && Number.isFinite(value),
    sentence: "a number",
    review: "a number",
    takesDefault: true,
  },
  boolean: {
    accepts: (value) => typeof value === "boolean",
    sentence: "on or off",
    review: "on or off",
    takesDefault: true,
  },
  project: {
    accepts: isProjectId,
    sentence: "a Project this install can reach",
    review: "a Project",
    takesDefault: false,
    reference: "project",
  },
} as const satisfies Record<PluginSettingType, PluginSettingTypeSpec>;

export const PLUGIN_SETTING_TYPES: Readonly<
  Record<PluginSettingType, PluginSettingTypeSpec>
> = types;

/** "string, number, boolean, or project", for a manifest error. */
export const pluginSettingTypeList = () =>
  `${PLUGIN_SETTING_TYPE_NAMES.slice(0, -1).join(", ")}, or ${PLUGIN_SETTING_TYPE_NAMES.at(-1)}`;

/** Whether `value` has the shape of a `type` setting's value. */
export const pluginSettingAccepts = (type: PluginSettingType, value: unknown) =>
  value !== undefined && PLUGIN_SETTING_TYPES[type].accepts(value);
