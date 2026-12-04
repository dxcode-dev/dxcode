import { Schema } from "effect";

/**
 * A Thread type as stored on a Thread: `<plugin name>/<type id>`.
 *
 * A module of its own: the Thread page's first load reads it through the
 * Thread schema, and importing it from `plugin-bundle.ts` would bring the
 * whole plugin manifest schema (code layer, events, subscriptions) into
 * that load (internal/web/bundle-budget.mjs).
 */
export const PluginThreadTypeRef = Schema.String.check(
  Schema.isMaxLength(130),
  Schema.isPattern(/^[a-z0-9][a-z0-9.-]{0,63}\/[a-z][a-z0-9-]{0,47}$/),
);

export type PluginThreadTypeRef = typeof PluginThreadTypeRef.Type;
