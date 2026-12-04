import type { PluginBundleSettingData } from "@dx/api";
import {
  PLUGIN_SETTING_TYPES,
  type PluginCodeSetting,
  pluginSettingAccepts,
  type StoredPluginBundle,
} from "@dx/domain";
import {
  installProjects,
  installReachedProjects,
} from "../../../projects/reach/reach.js";
import { PluginBundleRejected } from "./errors.js";

/**
 * Install-time settings of a plugin's code: the manifest declares them
 * (`extensions["dev.dxcode"].settings`), and the install's owner, or a
 * workspace admin for a workspace install, fills them on the Plugins page.
 * Values live in `plugin_install_setting`, keyed by install; the code reads
 * them with `ctx.settings.get()`, each declared default filled in. Each
 * type's rules are `PLUGIN_SETTING_TYPES` in @dx/domain.
 */

type SettingValue = string | number | boolean;

/** The stored JSON's own limit. */
const MAX_VALUE_JSON = 2_048;

const ofType = (setting: PluginCodeSetting, value: unknown) =>
  pluginSettingAccepts(setting.type, value) &&
  JSON.stringify(value).length <= MAX_VALUE_JSON;

const referencesProject = (setting: PluginCodeSetting) =>
  PLUGIN_SETTING_TYPES[setting.type].reference === "project";

export const readPluginSettings = async (
  db: D1Database,
  bundle: StoredPluginBundle,
): Promise<ReadonlyArray<PluginBundleSettingData>> => {
  const declared = bundle.manifest.code?.settings ?? [];
  if (declared.length === 0) return [];
  const rows = await db
    .prepare(
      "SELECT key, value_json FROM plugin_install_setting WHERE plugin_id = ?",
    )
    .bind(bundle.id)
    .all<{ key: string; value_json: string }>();
  const stored = new Map(
    rows.results.map(({ key, value_json }) => [
      key,
      JSON.parse(value_json) as unknown,
    ]),
  );
  // A Project setting offers the Projects the install reaches; a saved one
  // it no longer reaches (deleted, or moved out) reads as unset.
  const projects = declared.some(referencesProject)
    ? await installProjects(db, bundle.target)
    : [];
  const options = projects.map(({ id, name }) => ({ value: id, label: name }));
  const reached = new Set(projects.map(({ id }) => id));
  return declared.map((setting) => {
    const value = stored.get(setting.key);
    const kept =
      value !== undefined &&
      ofType(setting, value) &&
      (!referencesProject(setting) || reached.has(value as string));
    return {
      key: setting.key,
      label: setting.label,
      type: setting.type,
      required: setting.required,
      ...(setting.default === undefined ? {} : { default: setting.default }),
      ...(kept ? { value: value as SettingValue } : {}),
      ...(referencesProject(setting) ? { options } : {}),
    };
  });
};

/**
 * Saves the given values; null clears one back to its default. Every key
 * must be declared and every value of its type, a Project one the install
 * reaches, and a required setting with no default cannot be cleared.
 */
export const writePluginSettings = async (
  db: D1Database,
  bundle: StoredPluginBundle,
  values: Readonly<Record<string, SettingValue | null>>,
  userId: string,
) => {
  const declared = new Map(
    (bundle.manifest.code?.settings ?? []).map((setting) => [
      setting.key,
      setting,
    ]),
  );
  const statements: Array<D1PreparedStatement> = [];
  const projectValues: Array<{ setting: PluginCodeSetting; id: string }> = [];
  const now = new Date().toISOString();
  for (const [key, value] of Object.entries(values)) {
    const setting = declared.get(key);
    if (setting === undefined)
      throw new PluginBundleRejected({
        reason: `The plugin has no setting named ${key.slice(0, 64)}.`,
      });
    if (value === null) {
      if (setting.required && setting.default === undefined)
        throw new PluginBundleRejected({
          reason: `${setting.label} is required.`,
        });
      statements.push(
        db
          .prepare(
            "DELETE FROM plugin_install_setting WHERE plugin_id = ? AND key = ?",
          )
          .bind(bundle.id, key),
      );
      continue;
    }
    if (!ofType(setting, value))
      throw new PluginBundleRejected({
        reason: `${setting.label} must be ${PLUGIN_SETTING_TYPES[setting.type].sentence}.`,
      });
    if (referencesProject(setting))
      projectValues.push({ setting, id: value as string });
    statements.push(
      db
        .prepare(
          `INSERT INTO plugin_install_setting
             (plugin_id, key, value_json, updated_at, updated_by_user_id)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (plugin_id, key) DO UPDATE
             SET value_json = excluded.value_json,
                 updated_at = excluded.updated_at,
                 updated_by_user_id = excluded.updated_by_user_id`,
        )
        .bind(bundle.id, key, JSON.stringify(value), now, userId),
    );
  }
  if (projectValues.length > 0) {
    const reached = await installReachedProjects(
      db,
      bundle.target,
      projectValues.map(({ id }) => id),
    );
    const outside = projectValues.find(({ id }) => !reached.has(id));
    if (outside !== undefined)
      throw new PluginBundleRejected({
        reason: `${outside.setting.label} must be ${PLUGIN_SETTING_TYPES.project.sentence}.`,
      });
  }
  if (statements.length > 0) await db.batch(statements);
};
