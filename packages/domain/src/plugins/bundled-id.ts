import { Schema } from "effect";

/**
 * The bundled plugins' ids (`bundled.ts` holds their manifests). Kept apart
 * from the manifests and their schemas, which only Core and the Plugins
 * page read, so the web app's first load carries only these few words.
 */
export const BUNDLED_PLUGIN_IDS = ["artifacts"] as const;

export const BundledPluginId = Schema.Literals(BUNDLED_PLUGIN_IDS);

export type BundledPluginId = typeof BundledPluginId.Type;

/**
 * Whether a bundled plugin is on for the person, from the bundled plugins
 * their workspace turned off (the settings context's `pluginsOff`).
 */
export const bundledPluginOn = (
  pluginsOff: ReadonlyArray<string> | undefined,
  id: BundledPluginId,
) => pluginsOff?.includes(id) !== true;
