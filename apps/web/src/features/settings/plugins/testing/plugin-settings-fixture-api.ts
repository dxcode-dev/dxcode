import type { PluginBundleSettingData } from "@dx/api";

/**
 * An install's settings read, answered from memory for the settings form's
 * Storybook stories; every other request goes out as usual.
 */
export const installSettingsApi = (
  pluginId: string,
  settings: ReadonlyArray<PluginBundleSettingData>,
) => {
  const original = window.fetch;
  window.fetch = async (input, init) => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
      window.location.origin,
    );
    if (url.pathname.endsWith(`/plugin-bundles/${pluginId}/settings`))
      return Response.json({ status: "success", data: { settings } });
    return original(input, init);
  };
  return () => {
    window.fetch = original;
  };
};
