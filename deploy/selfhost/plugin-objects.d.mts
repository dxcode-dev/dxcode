/**
 * `"off"` for DX_PLUGIN_OBJECTS=off, undefined when unset or empty; throws
 * on any other value.
 */
export declare const pluginObjectsSwitch: (
  value: string | null | undefined,
) => "off" | undefined;
