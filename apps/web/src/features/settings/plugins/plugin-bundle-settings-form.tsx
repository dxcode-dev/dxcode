import type { PluginBundleSettingData } from "@dx/api";
import type { PluginId, PluginSettingType } from "@dx/domain";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Settings2 } from "lucide-react";
import * as React from "react";
import { Input } from "../../../shared/ui/input.js";
import { Select } from "../../../shared/ui/select.js";
import {
  SettingsFormActions,
  SettingsRow,
  SettingsToggle,
} from "../settings-primitives.js";
import { pluginBundleSettingsMutationOptions } from "./plugin-bundle-mutations.js";
import { errorMessage } from "./plugin-bundle-presentation.js";
import { pluginBundleSettingsQueryOptions } from "./plugin-bundle-queries.js";
import type { PluginsTarget } from "./plugins-queries.js";
import "./plugin-bundle-settings-form.css";

type Value = NonNullable<PluginBundleSettingData["value"]>;

const shown = (setting: PluginBundleSettingData) =>
  setting.value ?? setting.default;

/**
 * The settings a plugin's code declares, filled for this install. Each
 * field starts at the saved value, or the default; saving sends only what
 * changed, and an emptied field goes back to its default.
 */
export function PluginBundleSettingsForm({
  target,
  pluginId,
  canMutate,
}: {
  readonly target: PluginsTarget;
  readonly pluginId: PluginId;
  readonly canMutate: boolean;
}) {
  const query = useQuery(pluginBundleSettingsQueryOptions(target, pluginId));
  if (query.isPending)
    return (
      <section
        className="plugin-bundle-group plugin-bundle-settings"
        aria-label="Settings"
        aria-busy="true"
      >
        <h3>
          <Settings2 aria-hidden="true" />
          <span>Settings</span>
        </h3>
        <p className="plugin-bundle-help">Loading settings…</p>
      </section>
    );
  if (query.isError)
    return (
      <p className="plugin-bundle-error" role="alert">
        {errorMessage(query.error)}
      </p>
    );
  if (query.data.length === 0) return null;
  // The fields start from the first read; after a save they match it.
  return (
    <SettingsFields
      key={pluginId}
      target={target}
      pluginId={pluginId}
      settings={query.data}
      canMutate={canMutate}
    />
  );
}

type Cell = string | number | boolean;
type Rows = Readonly<Record<string, Readonly<Record<string, Cell>>>>;

/**
 * A list's rows as one string, the way the draft holds them: rows and
 * cells in key order, empty ones left out, so two drafts with the same
 * values compare equal.
 */
const listText = (rows: Rows) => {
  const kept: Record<string, Record<string, Cell>> = {};
  for (const place of Object.keys(rows).sort()) {
    const cells: Record<string, Cell> = {};
    for (const key of Object.keys(rows[place] ?? {}).sort()) {
      const cell = rows[place]?.[key];
      if (cell !== undefined && cell !== "" && cell !== false)
        cells[key] = cell;
    }
    if (Object.keys(cells).length > 0) kept[place] = cells;
  }
  return JSON.stringify(kept);
};

/**
 * Text and number fields hold what was typed, checkboxes hold booleans, and
 * a list holds its rows as `listText`.
 */
const fieldsOf = (from: ReadonlyArray<PluginBundleSettingData>) =>
  Object.fromEntries(
    from.map((setting) => {
      const value = shown(setting);
      return [
        setting.key,
        setting.type === "boolean"
          ? value === true
          : setting.type === "list"
            ? listText(
                typeof value === "object" && value !== null
                  ? (value as Rows)
                  : {},
              )
            : value === undefined
              ? ""
              : String(value),
      ];
    }),
  ) as Record<string, string | boolean>;

interface FieldProps {
  readonly setting: PluginBundleSettingData;
  readonly value: string | boolean;
  readonly disabled: boolean;
  readonly set: (next: string | boolean) => void;
  readonly setInvalid: (bad: boolean) => void;
}

function TextField({ setting, value, disabled, set, setInvalid }: FieldProps) {
  return (
    <Input
      aria-label={setting.label}
      className="plugin-bundle-setting-input"
      type={setting.type === "number" ? "number" : "text"}
      value={String(value)}
      required={setting.required && setting.default === undefined}
      placeholder={
        setting.default === undefined ? undefined : String(setting.default)
      }
      disabled={disabled}
      onChange={(event) => {
        // A half-typed number reads as empty; it must not save as "use the
        // default".
        setInvalid(event.currentTarget.validity.badInput);
        set(event.currentTarget.value);
      }}
    />
  );
}

/**
 * A list: one row per place the plugin listed, then any it no longer lists
 * that still hold values; each row draws its columns with the column type's
 * own control, named beside it. Example: `#infra (private) · Project ▾ ·
 * Slack Connect ○`.
 */
function ListField({ setting, value, disabled, set }: FieldProps) {
  const rows = JSON.parse(String(value || "{}")) as Rows;
  const put = (place: string, key: string, cell: Cell) =>
    set(
      listText({
        ...rows,
        [place]: { ...(rows[place] ?? {}), [key]: cell },
      }),
    );
  return (
    <div className="plugin-bundle-setting-list">
      {setting.placesUnavailable === true ? (
        <p className="plugin-bundle-help">
          The plugin did not list its places just now; these are the saved rows.
        </p>
      ) : null}
      {(setting.rows ?? []).length === 0 ? (
        <p className="plugin-bundle-help">Nothing to set up yet.</p>
      ) : null}
      {(setting.rows ?? []).map((row) => (
        <SettingsRow
          key={row.id}
          title={row.name}
          {...(row.private
            ? { badge: "Private" }
            : row.listed
              ? {}
              : { badge: "Not listed" })}
          control={
            <div className="plugin-bundle-setting-columns">
              {(setting.columns ?? []).map((column) => {
                const Field = FIELDS[column.type];
                const cell = rows[row.id]?.[column.key];
                // The column's name beside its control: a switch alone does
                // not say what it turns on. The control names the row too.
                return (
                  <div
                    key={column.key}
                    className="plugin-bundle-setting-column"
                  >
                    <span
                      className="plugin-bundle-setting-column-label"
                      aria-hidden="true"
                    >
                      {column.label}
                    </span>
                    <Field
                      setting={{
                        key: `${row.id}.${column.key}`,
                        label: `${column.label}, ${row.name}`,
                        type: column.type,
                        required: false,
                        ...(column.options === undefined
                          ? {}
                          : { options: column.options }),
                      }}
                      value={
                        column.type === "boolean"
                          ? cell === true
                          : cell === undefined
                            ? ""
                            : String(cell)
                      }
                      disabled={disabled}
                      set={(next) =>
                        put(
                          row.id,
                          column.key,
                          column.type === "number" && next !== ""
                            ? Number(next)
                            : next,
                        )
                      }
                      setInvalid={() => undefined}
                    />
                  </div>
                );
              })}
            </div>
          }
        />
      ))}
    </div>
  );
}

/**
 * One control per setting type (`PLUGIN_SETTING_TYPES` in @dx/domain): a
 * type added there does not compile here until it has one.
 */
const FIELDS: Record<
  PluginSettingType,
  (props: FieldProps) => React.ReactNode
> = {
  string: TextField,
  number: TextField,
  boolean: ({ setting, value, disabled, set }) => (
    <SettingsToggle
      label={setting.label}
      checked={value === true}
      disabled={disabled}
      onCheckedChange={set}
    />
  ),
  // The Projects this install reaches, as dx listed them; a saved one it
  // no longer reaches already reads as unset.
  project: ({ setting, value, disabled, set }) => (
    <Select
      aria-label={setting.label}
      className="plugin-bundle-setting-input"
      value={String(value)}
      required={setting.required}
      disabled={disabled}
      onValueChange={set}
      options={[
        ["", "No Project"],
        ...(setting.options ?? []).map(
          ({ value: id, label }) => [id, label] as const,
        ),
      ]}
    />
  ),
  list: ListField,
};

function SettingsFields({
  target,
  pluginId,
  settings,
  canMutate,
}: {
  readonly target: PluginsTarget;
  readonly pluginId: PluginId;
  readonly settings: ReadonlyArray<PluginBundleSettingData>;
  readonly canMutate: boolean;
}) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = React.useState(() => fieldsOf(settings));
  const [invalid, setInvalid] = React.useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [saved, setSaved] = React.useState(false);
  const initial = fieldsOf(settings);
  const changes: Record<string, Value | null> = {};
  for (const setting of settings) {
    const next = draft[setting.key] ?? "";
    if (next === initial[setting.key]) continue;
    changes[setting.key] =
      typeof next === "boolean"
        ? next
        : setting.type === "list"
          ? next === "{}"
            ? null
            : (JSON.parse(next) as Rows)
          : next === ""
            ? null
            : setting.type === "number"
              ? Number(next)
              : next;
  }
  const changed = Object.keys(changes).length > 0 && invalid.size === 0;
  const save = useMutation(
    pluginBundleSettingsMutationOptions(queryClient, target, pluginId),
  );
  const formId = `plugin-settings-${pluginId}`;
  return (
    <section
      className="plugin-bundle-group plugin-bundle-settings"
      aria-label="Settings"
    >
      <h3>
        <Settings2 aria-hidden="true" />
        <span>Settings</span>
      </h3>
      <p className="plugin-bundle-help">
        Anyone who can see this plugin can read these values; keep secrets in
        Secrets &amp; Env Vars.
      </p>
      <form
        id={formId}
        onSubmit={(event) => {
          event.preventDefault();
          setSaved(false);
          save.mutate(changes, {
            // The fields show what the server saved, defaults included.
            onSuccess: (next) => {
              setDraft(fieldsOf(next));
              setSaved(true);
            },
          });
        }}
      >
        {settings.map((setting) => {
          const value = draft[setting.key] ?? "";
          const Field = FIELDS[setting.type];
          const set = (next: string | boolean) => {
            setSaved(false);
            setDraft((current) => ({ ...current, [setting.key]: next }));
          };
          // Only those who may change the plugin see a Project's or a
          // list's value and choices; others see the setting and a count.
          if (setting.restricted === true)
            return (
              <SettingsRow
                key={setting.key}
                title={setting.label}
                description={
                  setting.count === undefined
                    ? "Set by the plugin's admins."
                    : `${setting.count} ${setting.count === 1 ? "row" : "rows"}, set by the plugin's admins.`
                }
              />
            );
          const field = (
            <Field
              key={setting.key}
              setting={setting}
              value={value}
              disabled={!canMutate}
              set={set}
              setInvalid={(bad) =>
                setInvalid((current) => {
                  const next = new Set(current);
                  if (bad) next.add(setting.key);
                  else next.delete(setting.key);
                  return next;
                })
              }
            />
          );
          // A list's rows take the row's whole width, under its title.
          return setting.type === "list" ? (
            <SettingsRow
              key={setting.key}
              title={setting.label}
              {...(setting.required ? { badge: "Required" } : {})}
              description={field}
            />
          ) : (
            <SettingsRow
              key={setting.key}
              title={setting.label}
              {...(setting.required ? { badge: "Required" } : {})}
              {...(setting.default === undefined || setting.type === "boolean"
                ? {}
                : { description: `Default: ${String(setting.default)}` })}
              control={field}
            />
          );
        })}
      </form>
      {canMutate ? (
        <SettingsFormActions
          form={formId}
          dirty={changed || invalid.size > 0}
          saving={save.isPending}
          saveLabel="Save settings"
          {...(saved && !changed ? { message: "Saved" } : {})}
          {...(save.isError ? { error: errorMessage(save.error) } : {})}
          onSave={() => undefined}
          onReset={() => {
            save.reset();
            setInvalid(new Set());
            setDraft(initial);
          }}
        />
      ) : null}
    </section>
  );
}
