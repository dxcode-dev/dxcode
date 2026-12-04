/**
 * The names around dx's own events and events between plugins, with no
 * schema: what a manifest check needs, cheap to import anywhere (the web
 * app's first load reads it through `@dx/domain`). `events.ts` defines each
 * of dx's events and fails to compile when the two disagree.
 */

/** `dx` names dx's own events in `subscribes`: `dx:<name>`. */
export const DX_EVENT_EMITTER = "dx";

/** An event's name: lowercase words joined by dots, such as `alert.raised`. */
export const PLUGIN_EVENT_NAME = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/;

/**
 * dx's own events. Each was a hook before step 5 (`thread.archived`,
 * `thread.unarchived`); a manifest that lists one as a hook, and a handler
 * registered under its bare name, are read as the event.
 */
export const PLUGIN_EVENT_NAMES = [
  "thread.archived",
  "thread.unarchived",
] as const;

export type PluginEventName = (typeof PLUGIN_EVENT_NAMES)[number];
