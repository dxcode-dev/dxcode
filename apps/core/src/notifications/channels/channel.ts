import type {
  AskChoice,
  NotificationChannel as NotificationChannelId,
  NotificationTopic,
} from "@dx/api";
import type { ThreadId, UserId } from "@dx/domain";
import type { NotificationContent } from "../topics.js";

/** Everything a channel needs to deliver one notification to one person. */
export interface ChannelDelivery {
  /** The recipient's notification: a plugin's channel reports by it. */
  readonly notificationId: string;
  readonly recipient: {
    readonly userId: UserId;
    readonly name: string;
    readonly email: string;
  };
  readonly content: NotificationContent;
  /** Which topic this is, for channels that group by it. */
  readonly topic: NotificationTopic;
  /** The sender marked it urgent. */
  readonly urgent: boolean;
  /** The Thread it happened in, for channels that group by it. */
  readonly threadId: ThreadId;
  /** Copy that names the topic: "Unsubscribe from mention emails". */
  readonly topicNoun: string;
  readonly links: {
    /** Opens the Thread at the message. */
    readonly open: string;
    /** Turns this topic off on this channel, without signing in. */
    readonly unsubscribe: string;
  };
  /**
   * The open ask this notification carries: show its choices in order. Email
   * and push also get one signed answer token per choice, for this person
   * on this channel, posted to `answerUrl` (`asks/routes.ts`).
   */
  readonly ask?: {
    readonly choices: ReadonlyArray<AskChoice>;
    readonly answerUrl: string;
    readonly tokens: Readonly<Record<string, string>>;
  };
}

/**
 * One way to reach a person outside the app: email and push built in, and
 * every kind a plugin declares, such as a phone call or a Slack message
 * (`plugin-channel.ts`). A built-in channel is written here and listed in
 * `channels/index.ts`; a plugin's kind needs no change to Core.
 * The publisher owns inbox rows, preferences, deduplication, delivery
 * records, and realtime updates; a channel only delivers.
 */
export interface NotificationChannel {
  readonly id: NotificationChannelId;
  /** Settings row title for a topic: "Mention emails". */
  readonly subscriptionTitle: (topicNoun: string) => string;
  /** Settings row description: "Receive an email when …". */
  readonly subscriptionDescription: (trigger: string) => string;
  /** False when this deployment lacks what the channel needs. */
  readonly available: boolean;
  /**
   * A channel that interrupts or costs money, such as a phone call, carries
   * urgent notifications only. The publisher never considers it for any
   * other, so it costs them nothing.
   */
  readonly urgentOnly?: boolean;
  /**
   * Reads what this publish's deliveries need, once, before any of them:
   * a plugin's channel finds each recipient's address and the install that
   * delivers to it. It runs alongside the publisher's own reads.
   */
  readonly prepare?: (input: {
    readonly recipients: ReadonlyArray<UserId>;
    readonly threadId: ThreadId;
  }) => Promise<void>;
  /**
   * Delivers, or throws a `ChannelDeliveryError`; throws
   * `ChannelNotReachable` when this recipient has no address on the channel.
   */
  readonly deliver: (delivery: ChannelDelivery) => Promise<void>;
}

/** A failed delivery, with a bounded code safe to store. */
export class ChannelDeliveryError extends Error {
  constructor(
    readonly code: string,
    options?: ErrorOptions,
  ) {
    super(`Notification delivery failed: ${code}.`, options);
  }
}

/**
 * The channel has no way to reach this recipient: nobody registered a push
 * device, say. Nothing was delivered and nothing failed, so the publisher
 * records no delivery for it.
 */
export class ChannelNotReachable extends Error {
  constructor(readonly reason: string) {
    super(`Notification channel cannot reach the recipient: ${reason}.`);
  }
}
