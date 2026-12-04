import { Context } from "effect";
import {
  brandGuardOverride,
  PLUGIN_GUARD_NAMES,
  PLUGIN_GUARDS,
  type PluginGuardName,
  type PluginLimit,
} from "@dxcode/plugin-api/limits";

/**
 * The one reader of `DX_PLUGIN_GUARDS` (wiki/plugin-objects-design.md,
 * "Limits: ceilings and guards"). A guard is dx's own number against a
 * mistake, with a default in `limits.ts`; the operator raises or lowers it
 * with one JSON object, such as `{ "timers.perInstall": 1024 }`. Every guard
 * check in Core calls `guard(bindings, name)`, never the table, so the
 * operator's number always applies. A name that is not a guard, or a value
 * that is not a positive whole number, makes the setting invalid: readiness
 * reports it, and each guard then answers its default.
 */

export interface GuardBindings {
  readonly DX_PLUGIN_GUARDS?: string;
}

export type GuardSettings =
  | {
      readonly valid: true;
      readonly overrides: Partial<Record<PluginGuardName, number>>;
    }
  | { readonly valid: false; readonly problem: string };

const isGuardName = (name: string): name is PluginGuardName =>
  (PLUGIN_GUARD_NAMES as ReadonlyArray<string>).includes(name);

/** Reads and checks the setting; an unset or empty one changes nothing. */
export const readGuardSettings = (raw: string | undefined): GuardSettings => {
  const text = raw?.trim() ?? "";
  if (text === "") return { valid: true, overrides: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      valid: false,
      problem:
        "DX_PLUGIN_GUARDS must be a JSON object of guard names to numbers.",
    };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
    return {
      valid: false,
      problem:
        "DX_PLUGIN_GUARDS must be a JSON object of guard names to numbers.",
    };
  const overrides: Partial<Record<PluginGuardName, number>> = {};
  for (const [name, value] of Object.entries(parsed)) {
    if (!isGuardName(name))
      return {
        valid: false,
        problem: `DX_PLUGIN_GUARDS names ${name.slice(0, 64)}, which is not a guard. The guards are ${PLUGIN_GUARD_NAMES.join(", ")}.`,
      };
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
      return {
        valid: false,
        problem: `DX_PLUGIN_GUARDS sets ${name} to ${JSON.stringify(value)?.slice(0, 32)}; a guard is a positive whole number.`,
      };
    const ceiling = PLUGIN_GUARDS[name].ceiling;
    if (ceiling !== undefined && value > ceiling)
      return {
        valid: false,
        problem: `DX_PLUGIN_GUARDS sets ${name} to ${value}; it is at most ${ceiling}, the most a stored plugin version holds.`,
      };
    overrides[name] = value;
  }
  return { valid: true, overrides };
};

let cached:
  | { readonly raw: string | undefined; readonly settings: GuardSettings }
  | undefined;

const settingsOf = (bindings: GuardBindings) => {
  if (cached === undefined || cached.raw !== bindings.DX_PLUGIN_GUARDS)
    cached = {
      raw: bindings.DX_PLUGIN_GUARDS,
      settings: readGuardSettings(bindings.DX_PLUGIN_GUARDS),
    };
  return cached.settings;
};

/** The deployment's setting, checked: what readiness reports. */
export const guardSettingsOf = (bindings: GuardBindings) =>
  settingsOf(bindings);

/** The guard's number for this deployment: the operator's, else its default. */
export const guard = (
  bindings: GuardBindings,
  name: PluginGuardName,
): PluginLimit => {
  const settings = settingsOf(bindings);
  return brandGuardOverride(
    name,
    settings.valid ? settings.overrides[name] : undefined,
  );
};

/** What a guard protects, for a refusal or a log line. */
export const guardProtects = (name: PluginGuardName) =>
  PLUGIN_GUARDS[name].protects;

/**
 * The end of a refusal for a guard: which setting to raise. Example:
 * "… (the deployment's timers.perInstall). Your operator can raise it."
 */
export const guardHint = (name: PluginGuardName) =>
  `(the deployment's ${name}). Your operator can raise it in DX_PLUGIN_GUARDS.`;

/**
 * The deployment's guard setting, for code deep in an Effect that cannot be
 * handed it as a parameter, such as the plugin bundle reader. The routes
 * that install a plugin provide the Worker's bindings; anywhere else it
 * answers every guard's default.
 */
export const PluginGuardBindings = Context.Reference<GuardBindings>(
  "@dx/core/plugins/PluginGuardBindings",
  { defaultValue: () => ({}) },
);
