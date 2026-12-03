import { Schema } from "effect";

/**
 * A channel a plugin provides (`extensions["dev.dxcode"].channels`): the
 * plugin declares a kind, such as `phone` or `slack`, and delivers dx's
 * notifications to the addresses people keep for it. The kind is data: an
 * id, a title, and the kind of address it uses. People's choices belong to
 * the kind; the plugin is the provider behind it, swappable without anyone's
 * choices changing. dx keeps the address and decides who gets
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
 * A person pressed Connect for a kind on `account` in Settings: the plugin
 * answers where to send them to sign in, or a code to send its bot.
 */
export const ACCOUNT_LINK_EVENT = "account.link";

/** A person removed the account they linked for a kind. */
export const ACCOUNT_UNLINKED_EVENT = "account.unlinked";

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

/**
 * The kinds of address Core keeps for a person, which a declared channel
 * kind names (wiki/plugin-api-design.md, "Channels"):
 * - `phone`: their confirmed number, which a call or a text reaches. Only
 *   the kind `phone` uses it, so a person has one number.
 * - `account`: their identity on an outside service, which they link in
 *   Settings through the plugin, such as a Slack user.
 */
export const PluginChannelAddress = Schema.Literals(["phone", "account"]);

export type PluginChannelAddress = typeof PluginChannelAddress.Type;

/**
 * Kinds dx itself delivers on, or names elsewhere: a plugin may not
 * declare them.
 */
export const RESERVED_CHANNEL_KINDS: ReadonlySet<string> = new Set([
  "email",
  "push",
  "web",
  "sender",
  "inbox",
  "dx",
]);

/**
 * A channel kind's id: dx's noun for one way to reach people, such as
 * `phone` or `slack`. It names the settings rows and each person's choices,
 * so another plugin can provide the same kind without anyone choosing again.
 */
export const PluginChannelKind = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9-]{1,31}$/),
);

export type PluginChannelKind = typeof PluginChannelKind.Type;

/**
 * One channel kind a plugin declares, as the manifest says it:
 * `{ "kind": "slack", "title": "Slack", "address": "account" }`. A version
 * published before kinds were declared says only `{ "kind": "phone" }`; it
 * reads as the phone kind (`channelAddress`, `channelTitle`).
 */
export const PluginChannel = Schema.Struct({
  kind: PluginChannelKind,
  /** The kind as Settings names it: "Slack". */
  title: Schema.optional(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(48)),
  ),
  address: Schema.optional(PluginChannelAddress),
  /**
   * The plugin also brings messages in: people's messages on the kind
   * reach dx through `ctx.conversations.receive`, as the person who linked
   * the sender's account through this install. Only a kind on `account`,
   * which has linked accounts: `{ "kind": "slack", "address": "account",
   * "receive": true }`.
   */
  receive: Schema.optional(Schema.Literal(true)),
  /**
   * What dx sends back to a conversation the kind brings in: `reply`, the
   * agent's answer when its turn settles (`conversation.reply`). Only with
   * `receive`.
   */
  updates: Schema.optional(Schema.Array(Schema.Literal("reply"))),
});

export type PluginChannel = typeof PluginChannel.Type;

/** The address a declared kind delivers to. */
export const channelAddress = (
  channel: Pick<PluginChannel, "address">,
): PluginChannelAddress => channel.address ?? "phone";

/** A declared kind's title, as Settings names it. */
export const channelTitle = (
  channel: Pick<PluginChannel, "kind" | "title">,
): string =>
  channel.title ?? (channel.kind === "phone" ? "Phone" : channel.kind);

/** Whether a declared kind brings conversations in (`receive: true`). */
export const channelReceives = (
  channel: Pick<PluginChannel, "address" | "receive">,
): boolean => channel.receive === true && channelAddress(channel) === "account";

/**
 * A bound Thread's settled turn reaches the plugin: the agent's reply, a
 * failure, or a stop.
 */
export const CONVERSATION_REPLY_EVENT = "conversation.reply";

/** Whether a declared kind takes the agent's replies (`updates: ["reply"]`). */
export const channelTakesReplies = (
  channel: Pick<PluginChannel, "address" | "receive" | "updates">,
): boolean =>
  channelReceives(channel) && (channel.updates ?? []).includes("reply");

/** At most this many kinds per plugin, each once. */
export const MAX_PLUGIN_CHANNELS = 4;
