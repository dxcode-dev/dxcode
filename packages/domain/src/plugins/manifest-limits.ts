import { PLUGIN_LIMITS } from "@dxcode/plugin-api/limits";

/**
 * A plugin manifest's text, read at install (`PLUGIN_LIMITS.manifest`): dx
 * cuts a longer display name or description, and leaves out a view whose
 * title is longer. Core's install and the API's view lists read these.
 *
 * Example: a 120-character `displayName` installs as its first 96.
 */
export const MAX_PLUGIN_DISPLAY_NAME = PLUGIN_LIMITS.manifest.displayNameChars;
export const MAX_PLUGIN_DESCRIPTION = PLUGIN_LIMITS.manifest.descriptionChars;
export const MAX_DATA_VIEW_TITLE = PLUGIN_LIMITS.manifest.viewTitleChars;
