import { Schema } from "effect";

/**
 * A channel a plugin provides (`extensions["dev.dxcode"].channels`): the
 * plugin delivers dx's notifications to one kind of address, `phone` first.
 * The kind is dx's vocabulary (the address format, its settings row, how a
 * person opts in); the plugin is the provider behind it, swappable without
 * anyone's choices changing. dx keeps the address and decides who gets
 * what; each delivery reaches the code as `notification.deliver`, and the
 * code reports what happened with `ctx.notifications.outcome`. See
 * wiki/plugin-platform-direction.md ("Channels").
 */

export const CHANNEL_DELIVER_EVENT = "notification.deliver";

/** The kinds of address a plugin may deliver to. */
export const PluginChannelKind = Schema.Literals(["phone"]);

export type PluginChannelKind = typeof PluginChannelKind.Type;

export const PluginChannel = Schema.Struct({ kind: PluginChannelKind });

export type PluginChannel = typeof PluginChannel.Type;

/** One per kind. */
export const MAX_PLUGIN_CHANNELS = 1;
