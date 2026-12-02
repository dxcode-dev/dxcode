import type { NotificationChannel, NotificationTopic } from "@dx/api";
import { tokensAsNames } from "./excerpt.js";
import { plainPreview } from "./plain-preview.js";

/**
 * What a notification says, independent of how it is delivered. Each channel
 * renders it its own way: email as a card, push as a title and body, a chat
 * service as a short message.
 */
export interface NotificationContent {
  /** One line that stands alone: an email subject. */
  readonly subject: string;
  /** "Ada mentioned you". */
  readonly headline: string;
  /** The Thread's title. */
  readonly title: string;
  /** What was said, as plain text. */
  readonly body: string;
  /**
   * What a push or chat preview shows under the Thread's title: who said
   * what, or why the Thread came back, so the title can stay the Thread's.
   */
  readonly preview: string;
  readonly actorName?: string;
  /** Why the recipient got it: "someone mentioned you in dx". */
  readonly reason: string;
}

export interface NotificationTopicDefinition {
  readonly id: NotificationTopic;
  /** Names the topic in copy: "Unsubscribe from mention emails". */
  readonly noun: string;
  /** Completes "Receive … when ": "someone @-mentions you in a shared Thread". */
  readonly trigger: string;
  /**
   * Whether the topic also appears in the in-app Mentions inbox. A topic
   * that does not still records a row, which deduplicates the event and
   * carries its delivery outcomes.
   */
  readonly inbox: boolean;
  /**
   * The built-in channels and `phone` this topic is offered on, and whether
   * each delivers for someone who never chose. A channel the topic omits is
   * not offered at all: only a mention is worth an email, so the others are
   * push only. A kind on `account`, such as Slack, is offered on every
   * topic and off until the person turns it on (`topicDefault`).
   */
  readonly defaults: Readonly<
    Partial<Record<"email" | "push" | "phone", boolean>>
  >;
  readonly content: (input: {
    readonly actorName: string;
    readonly threadTitle: string;
    readonly excerpt: string;
    /** A headline the sender chose, for topics that take one. */
    readonly subject?: string;
  }) => NotificationContent;
}

/**
 * A person @-mentioned you. Only people's mentions reach the Mentions inbox
 * and email, so nothing an agent writes buries them: an agent's mention is
 * an `agent_notification`.
 */
const mention: NotificationTopicDefinition = {
  id: "mention",
  noun: "mention",
  trigger: "a person @-mentions you in a shared Thread",
  inbox: true,
  defaults: { email: true, push: true },
  content: ({ actorName, threadTitle, excerpt }) => ({
    subject: `${actorName} mentioned you in ${threadTitle}`,
    headline: `${actorName} mentioned you`,
    title: threadTitle,
    // The excerpt keeps picked mentions as tokens for the inbox's chips.
    body: tokensAsNames(excerpt),
    preview: `${actorName}: ${tokensAsNames(plainPreview(excerpt) || excerpt)}`,
    actorName,
    reason: "someone mentioned you in dx",
  }),
};

/**
 * The agent settled a turn in a Thread its owner started. It is addressed to
 * one person about their own Thread, so it stays out of the Mentions inbox,
 * where the sidebar already shows the Thread going idle, and off email: a
 * turn finishes far more often than someone tags you.
 */
const turnCompleted: NotificationTopicDefinition = {
  id: "turn_completed",
  noun: "agent update",
  trigger: "the agent finishes a turn in one of your Threads",
  inbox: false,
  defaults: { push: true },
  content: ({ threadTitle, excerpt }) => ({
    subject: `The agent finished in ${threadTitle}`,
    headline: "The agent finished its turn",
    title: threadTitle,
    body: excerpt,
    preview: excerpt,
    actorName: "dx",
    reason: "your Thread's agent finished a turn",
  }),
};

/**
 * A Thread the person snoozed reached its wake time. Like the agent update
 * it is a nudge about their own Thread, so it is push only and stays out of
 * the Mentions inbox; the sidebar already moves the Thread back. The excerpt
 * is what the agent last said there, empty when it said nothing, so the
 * push reminds the person where the Thread left off.
 */
const snoozeWoke: NotificationTopicDefinition = {
  id: "snooze_woke",
  noun: "snoozed Thread",
  trigger: "a Thread you snoozed wakes up",
  inbox: false,
  defaults: { push: true },
  content: ({ threadTitle, excerpt }) => ({
    subject: `${threadTitle} is back`,
    headline: "A Thread you snoozed woke up",
    title: threadTitle,
    body: excerpt,
    preview:
      excerpt === "" ? "Back from snooze." : `Back from snooze: ${excerpt}`,
    actorName: "dx",
    reason: "a Thread you snoozed woke up",
  }),
};

/**
 * Anything an agent sends a person: its `notify_user` tool, an ask or
 * mention it writes in an artifact or comment, a
 * Space agent's post that mentions them, and a mention in a message another
 * Thread's agent or an automation sent. It never reaches the Mentions inbox,
 * which is for people. Push by default; email only for someone who opts in,
 * since agents write far more often than people tag you.
 */
const agentNotification: NotificationTopicDefinition = {
  id: "agent_notification",
  noun: "agent notification",
  trigger: "an agent asks for you, mentions you, or sends you an update",
  inbox: false,
  // A call only for an urgent one (`notify_user` with `urgent`).
  defaults: { email: false, push: true, phone: true },
  content: ({ threadTitle, excerpt, subject }) => ({
    subject: subject ?? `Update from ${threadTitle}`,
    headline: subject ?? "An agent sent you an update",
    title: threadTitle,
    body: tokensAsNames(excerpt),
    // Like every push, the Thread's title on top; the agent's own headline
    // leads the preview.
    preview:
      subject === undefined
        ? tokensAsNames(plainPreview(excerpt) || excerpt)
        : `${subject}: ${tokensAsNames(plainPreview(excerpt) || excerpt)}`,
    actorName: "dx",
    reason: "an agent in one of your Threads notified you",
  }),
};

/**
 * A plugin installed for the person, or for the workspace a Thread belongs
 * to, alerts them about that Thread: Log Watch reporting an incident. The
 * plugin names it (the subject) and says what happened. Push by default,
 * email on request, and a call only when the plugin marks it urgent and
 * the person confirmed a number. Urgency belongs to each alert, not to the
 * topic.
 */
const alert: NotificationTopicDefinition = {
  id: "alert",
  noun: "alert",
  trigger: "a plugin installed for you or your workspace alerts you",
  inbox: false,
  defaults: { email: false, push: true, phone: true },
  content: ({ actorName, threadTitle, excerpt, subject }) => ({
    subject: subject ?? `Alert from ${actorName}`,
    headline: subject ?? `${actorName} sent an alert`,
    title: threadTitle,
    body: excerpt,
    preview:
      subject === undefined
        ? plainPreview(excerpt) || excerpt
        : `${subject}: ${plainPreview(excerpt) || excerpt}`,
    actorName,
    reason: `${actorName}, a plugin installed for you or your workspace, sent an alert`,
  }),
};

/** Every topic, in the order settings list them. */
export const NOTIFICATION_TOPICS: Readonly<
  Record<NotificationTopic, NotificationTopicDefinition>
> = {
  mention,
  turn_completed: turnCompleted,
  snooze_woke: snoozeWoke,
  agent_notification: agentNotification,
  alert,
};

/**
 * A channel that is neither built in (email, push) nor `phone`: a kind a
 * plugin declares on people's linked accounts, such as Slack.
 */
export const isAccountKind = (channel: NotificationChannel) =>
  channel !== "email" && channel !== "push" && channel !== "phone";

/**
 * Whether a topic delivers on a channel for someone who never chose, or
 * undefined when the topic does not offer it.
 */
export const topicDefault = (
  topic: NotificationTopicDefinition,
  channel: NotificationChannel,
): boolean | undefined =>
  isAccountKind(channel)
    ? false
    : topic.defaults[channel as "email" | "push" | "phone"];

/** The channels a topic is offered on. */
export const topicOffersChannel = (
  topic: NotificationTopicDefinition,
  channel: NotificationChannel,
) => topicDefault(topic, channel) !== undefined;

/** Topics whose rows the in-app inbox lists, as a SQL literal list. */
export const INBOX_TOPICS_SQL = Object.values(NOTIFICATION_TOPICS)
  .filter(({ inbox }) => inbox)
  .map(({ id }) => `'${id}'`)
  .join(", ");
