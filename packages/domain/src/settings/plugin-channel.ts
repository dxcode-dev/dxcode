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

/**
 * A channel also hears that a delivery's ask ended, so it can stop asking,
 * such as hanging up a call still ringing.
 */
export const CHANNEL_WITHDRAW_EVENT = "notification.withdraw";

/**
 * What dx tells a plugin that notifies people (`permissions.notifications`)
 * about the asks it opened: answered, past its deadline, expired, and how
 * each delivery ended. Notifying grants them.
 */
export const ASK_SENDER_EVENTS = [
  "ask.answered",
  "ask.deadline",
  "ask.expired",
  "notification.outcome",
] as const;

/** The kinds of address a plugin may deliver to. */
export const PluginChannelKind = Schema.Literals(["phone"]);

export type PluginChannelKind = typeof PluginChannelKind.Type;

export const PluginChannel = Schema.Struct({ kind: PluginChannelKind });

export type PluginChannel = typeof PluginChannel.Type;

/** One per kind. */
export const MAX_PLUGIN_CHANNELS = 1;
