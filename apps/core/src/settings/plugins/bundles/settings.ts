import type { PluginBundleSettingData } from "@dx/api";
import {
  PLUGIN_SETTING_TYPES,
  type PluginCodeSetting,
  pluginSettingAccepts,
  pluginSettingProjects,
  type StoredPluginBundle,
  withoutUnreachedProjects,
} from "@dx/domain";
import { PLUGIN_LIMITS } from "@dxcode/plugin-api";
import {
  installProjects,
  installReachedProjects,
} from "../../../projects/reach/reach.js";
import { PluginBundleRejected } from "./errors.js";
import type { ListedPlace } from "./places.js";

/**
 * Install-time settings of a plugin's code: the manifest declares them
 * (`extensions["dev.dxcode"].settings`), and the install's owner, or a
 * workspace admin for a workspace install, fills them on the Plugins page.
 * Values live in `plugin_install_setting`, keyed by install; the code reads
 * them with `ctx.settings.get()`, each declared default filled in. Each
 * type's rules are `PLUGIN_SETTING_TYPES` in @dx/domain.
 */

type SettingValue = PluginBundleSettingData["value"];

/** The places of a `list` setting's kind, from the plugin; see places.ts. */
export type PlacesOf = (
  kind: string,
) => Promise<ReadonlyArray<ListedPlace> | undefined>;

const namesProjects = (setting: PluginCodeSetting) =>
  PLUGIN_SETTING_TYPES[setting.type].reference === "project" ||
  (setting.columns ?? []).some(
    ({ type }) => PLUGIN_SETTING_TYPES[type].reference === "project",
  );

/**
 * The install's settings as `viewer` may see them. Only a person who may
 * change the plugin (`manages`) gets values, defaults, the Projects to pick
 * from, and a list's places, which the plugin is asked for here. Anyone
 * else who may list the plugin gets each setting's key, label, and type,
 * and a list's row count. Example: a workspace member sees
 * "Channels · 4 rows"; an admin sees `#oncall (private) · Project:
 * api-server`.
 */
export const readPluginSettings = async (
  db: D1Database,
  bundle: StoredPluginBundle,
  viewer: { readonly manages: boolean },
  placesOf: PlacesOf = async () => undefined,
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
  // A Project setting or column offers the Projects the install reaches; a
  // saved one it no longer reaches (deleted, or moved out) reads as unset.
  const projects =
    viewer.manages && declared.some(namesProjects)
      ? await installProjects(
          db,
          bundle.target,
          PLUGIN_LIMITS["settings.get"].projectChoices,
        )
      : [];
  const options = projects.map(({ id, name }) => ({ value: id, label: name }));
  const reached = new Set(projects.map(({ id }) => id));
  const places = new Map(
    viewer.manages
      ? await Promise.all(
          [...new Set(declared.flatMap(({ places }) => places ?? []))].map(
            async (kind) => [kind, await placesOf(kind)] as const,
          ),
        )
      : [],
  );
  return declared.map((setting) => {
    const saved = stored.get(setting.key);
    const value =
      saved !== undefined && pluginSettingAccepts(setting, saved)
        ? withoutUnreachedProjects(setting, saved, reached)
        : undefined;
    const base = {
      key: setting.key,
      label: setting.label,
      type: setting.type,
      required: setting.required,
      ...(setting.default === undefined ? {} : { default: setting.default }),
      ...(value === undefined ? {} : { value: value as SettingValue }),
    };
    // A setting's value goes only to someone who may change the plugin
    // (architecture Thread, 12-04): any type may hold what members should
    // not see, such as private channel ids in text. Others get its key,
    // label, and type, and a list's row count. Example: a member sees
    // "Project per channel" and "Channels · 4 rows", no ids.
    if (!viewer.manages)
      return {
        key: setting.key,
        label: setting.label,
        type: setting.type,
        required: setting.required,
        restricted: true,
        ...(setting.type === "list"
          ? {
              count: Object.keys(
                (value ?? {}) as Readonly<Record<string, unknown>>,
              ).length,
            }
          : {}),
      };
    if (setting.type === "project") return { ...base, options };
    if (setting.type !== "list") return base;
    const listed = places.get(setting.places ?? "");
    const kept = Object.keys(
      (value ?? {}) as Readonly<Record<string, unknown>>,
    ).filter((id) => !(listed ?? []).some((place) => place.id === id));
    return {
      ...base,
      columns: (setting.columns ?? []).map((column) =>
        column.type === "project" ? { ...column, options } : column,
      ),
      rows: [
        ...(listed ?? []).map((place) => ({ ...place, listed: true })),
        ...kept.map((id) => ({
          id,
          name: id,
          private: false,
          listed: false,
        })),
      ],
      ...(listed === undefined ? { placesUnavailable: true } : {}),
    };
  });
};

/**
 * Saves the given values; null clears one back to its default. Every key
 * must be declared and every value of its type, each Project one the
 * install reaches, and a required setting with no default cannot be
 * cleared. A list's row with no cells left is dropped.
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
  const named: Array<{
    setting: PluginCodeSetting;
    ids: ReadonlyArray<string>;
  }> = [];
  const now = new Date().toISOString();
  for (const [key, raw] of Object.entries(values)) {
    const setting = declared.get(key);
    if (setting === undefined)
      throw new PluginBundleRejected({
        reason: `The plugin has no setting named ${key.slice(0, 64)}.`,
      });
    const value =
      setting.type === "list" && raw !== null && typeof raw === "object"
        ? Object.fromEntries(
            Object.entries(raw).filter(
              ([, cells]) => Object.keys(cells).length > 0,
            ),
          )
        : raw;
    if (
      value === null ||
      (setting.type === "list" && Object.keys(value as object).length === 0)
    ) {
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
    if (!pluginSettingAccepts(setting, value))
      throw new PluginBundleRejected({
        reason: `${setting.label} must be ${PLUGIN_SETTING_TYPES[setting.type].sentence}.`,
      });
    const ids = pluginSettingProjects(setting, value);
    if (ids.length > 0) named.push({ setting, ids });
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
  if (named.length > 0) {
    const reached = await installReachedProjects(
      db,
      bundle.target,
      named.flatMap(({ ids }) => ids),
    );
    const outside = named.find(({ ids }) => ids.some((id) => !reached.has(id)));
    if (outside !== undefined)
      throw new PluginBundleRejected({
        reason: `${outside.setting.label}: each Project must be ${PLUGIN_SETTING_TYPES.project.sentence}.`,
      });
  }
  if (statements.length > 0) await db.batch(statements);
};
