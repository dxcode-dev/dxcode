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

type Value = string | number | boolean;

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

/** Text and number fields hold what was typed; checkboxes hold booleans. */
const fieldsOf = (from: ReadonlyArray<PluginBundleSettingData>) =>
  Object.fromEntries(
    from.map((setting) => {
      const value = shown(setting);
      return [
        setting.key,
        setting.type === "boolean"
          ? value === true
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
          return (
            <SettingsRow
              key={setting.key}
              title={setting.label}
              {...(setting.required ? { badge: "Required" } : {})}
              {...(setting.default === undefined || setting.type === "boolean"
                ? {}
                : { description: `Default: ${String(setting.default)}` })}
              control={
                <Field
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
              }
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
