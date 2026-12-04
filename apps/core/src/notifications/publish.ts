import type { AskState, NotificationChannel, NotificationTopic } from "@dx/api";
import type { ThreadId, UserId } from "@dx/domain";
import {
  ACKNOWLEDGE,
  type AskRow,
  type AskSender,
  addAskPeople,
  askChoices,
  openAsk,
} from "../asks/store.js";
import { signAnswerToken } from "../asks/tokens.js";
import type { Bindings } from "../http/types.js";
import { notificationLogger } from "../logging.js";
import { publishNotificationsInvalidation } from "../realtime/publication.js";
import { userIdentity } from "../thread-sharing/service.js";
import {
  type ChannelDelivery,
  ChannelDeliveryError,
  ChannelNotReachable,
  type NotificationChannel as DeliveryChannel,
} from "./channels/channel.js";
import { accountChannels, notificationChannels } from "./channels/index.js";
import { cutExcerpt, plainExcerptText } from "./excerpt.js";
import {
  insertNotifications,
  notificationPreferences,
  preferenceKey,
  recipientContacts,
  recordDelivery,
  threadTitle,
} from "./repository.js";
import {
  isAccountKind,
  NOTIFICATION_TOPICS,
  topicDefault,
  topicOffersChannel,
} from "./topics.js";
import { signUnsubscribeToken } from "./unsubscribe-token.js";

/** Something happened in a Thread that concerns some people. */
export interface NotificationEvent {
  readonly topic: NotificationTopic;
  /** Names the event; each recipient is notified once per key. */
  readonly sourceKey: string;
  readonly recipients: ReadonlyArray<UserId>;
  readonly threadId: ThreadId;
  /**
   * The message to open the Thread at: a dx message id, a transcript row, a
   * Space post, or `call:<tool call id>` for the agent's own tool call.
   */
  readonly messageId?: string;
  /** The artifact to open, full screen on a phone. */
  readonly artifactId?: string;
  readonly actorUserId?: UserId;
  /** Who acted when no person did, such as the agent: "dx". */
  readonly actorName?: string;
  /**
   * dx's agent acted, and no person did: the inbox shows dx as the sender.
   * Only dx's own callers set it; nothing infers it from `actorName`, which
   * a plugin's notification carries as its display name.
   */
  readonly actorKind?: "agent";
  /** What was said, as plain text. */
  readonly excerpt: string;
  /** A headline the sender chose (the agent's `notify_user` title). */
  readonly subject?: string;
  /**
   * Worth interrupting someone for: only an urgent notification reaches a
   * channel that rings or costs money, such as a phone call. The topic says
   * what it is about; urgency is the sender's call for this one.
   */
  readonly urgent?: boolean;
  /**
   * Asks the recipients to answer (acknowledge), on every channel: opens the
   * sender's ask under `key`, or adds these people to the one it opened
   * before. `deadline` replaces the ask's deadline; null clears it. An ask
   * that already ended is not asked again: the notification goes out
   * without choices.
   */
  readonly ask?: {
    readonly sender: AskSender;
    readonly key: string;
    readonly deadline?: string | null;
  };
}

/** How one recipient was reached, for a sender that escalates on it. */
export interface RecipientReach {
  readonly userId: UserId;
  /** Their new notification; absent for a duplicate. */
  readonly notificationId?: string;
  /** They already had this event: nothing new was sent. */
  readonly duplicate?: true;
  /** Channels that tried, and whether the medium took it. */
  readonly attempted: ReadonlyArray<{
    readonly channel: NotificationChannel;
    readonly status: "sent" | "failed";
  }>;
  /** Channels that could not try, and why: no number, turned off, … */
  readonly notReached: ReadonlyArray<{
    readonly channel: NotificationChannel;
    readonly reason: string;
  }>;
}

export interface PublishResult {
  readonly recipients: ReadonlyArray<RecipientReach>;
  /** The ask, by the sender's key, when the event carried one. */
  readonly ask?: { readonly id: string; readonly state: AskState };
}

const EXCERPT_LENGTH = 280;

/**
 * Who a mention came from decides where it goes: a person's is a `mention`,
 * for the inbox, email, and push; an agent's is an `agent_notification`,
 * push unless the person opted in to agent emails, and never the inbox.
 */
export const mentionFrom = (
  author: { readonly userId: UserId } | "agent",
): Pick<
  NotificationEvent,
  "topic" | "actorUserId" | "actorName" | "actorKind"
> =>
  author === "agent"
    ? { topic: "agent_notification", actorName: "dx", actorKind: "agent" }
    : { topic: "mention", actorUserId: author.userId };

/** Where tapping or clicking a notification lands, below the origin. */
export const notificationPath = (
  event: Pick<NotificationEvent, "threadId" | "messageId" | "artifactId">,
) => {
  const search = new URLSearchParams();
  if (event.messageId !== undefined) search.set("message", event.messageId);
  if (event.artifactId !== undefined) {
    search.set("artifact", event.artifactId);
    // A phone shows it full screen; a wide page opens its Artifacts view.
    search.set("sheet", "artifact");
  }
  const query = search.toString();
  return `/threads/${encodeURIComponent(event.threadId)}${query === "" ? "" : `?${query}`}`;
};

/**
 * A message's text without the tags dx adds for agents: a post's
 * `<post id="…" />`, an edit's `<edited_post>` and a comment's `<comments>`
 * blocks, and `<dx_…>` tags. People never see them.
 */
export const withoutInternalTags = (text: string) =>
  text
    .replace(/<edited_post\b[^>]*>[\s\S]*?<\/edited_post>/g, "")
    .replace(/<comments\b[^>]*>[\s\S]*?<\/comments>/g, "")
    .replace(/<post id="[^"]*" \/>/g, "")
    .replace(/<\/?dx_[a-z_]+\b[^>]*>/g, "")
    .trim();
/** `notify_user` promises the agent room for a 300-character body. */
const AGENT_NOTIFICATION_EXCERPT_LENGTH = 300;

/** The excerpt as plain text, cut on that text; see `excerpt.ts`. */
const excerptOf = (text: string, limit: number) =>
  cutExcerpt(plainExcerptText(text), limit);

/**
 * Whether a person receives a topic on a channel: their choice, else the
 * topic's default. A topic that does not offer the channel is never
 * delivered on it, whatever is stored.
 */
export const subscribed = (
  preferences: ReadonlyMap<string, boolean>,
  userId: UserId,
  topic: NotificationTopic,
  channel: NotificationChannel,
) => {
  const fallback = topicDefault(NOTIFICATION_TOPICS[topic], channel);
  if (fallback === undefined) return false;
  return preferences.get(preferenceKey(userId, topic, channel)) ?? fallback;
};

/**
 * The kinds on `account` that someone among the recipients turned on for
 * this topic: every stored choice that is not email, push, or phone.
 */
const turnedOnAccountKinds = (
  preferences: ReadonlyMap<string, boolean>,
  topic: NotificationTopic,
): ReadonlyArray<string> => {
  const kinds = new Set<string>();
  for (const [key, enabled] of preferences) {
    const [, keyTopic, channel] = key.split("\n");
    if (
      enabled &&
      keyTopic === topic &&
      channel !== undefined &&
      isAccountKind(channel)
    )
      kinds.add(channel);
  }
  return [...kinds];
};

/**
 * Notifies people: records each recipient's inbox row, tells their open apps
 * to refresh, then delivers on every channel the deployment offers and the
 * recipient subscribes to and records each delivery's outcome. Recipients
 * who already have the event are skipped, so a retry notifies once. A failed
 * channel never fails the inbox or other channels. An urgent event also
 * considers the urgent-only channels; any other never reads anything for
 * them. Returns how each recipient was reached.
 */
export const publishNotification = async (
  bindings: Bindings,
  event: NotificationEvent,
): Promise<PublishResult> => {
  const db = bindings.DB;
  if (db === undefined) return { recipients: [] };
  const recipients = [...new Set(event.recipients)].filter(
    (userId) => userId !== event.actorUserId,
  );
  const excerpt = excerptOf(
    withoutInternalTags(event.excerpt),
    event.topic === "agent_notification" || event.topic === "alert"
      ? AGENT_NOTIFICATION_EXCERPT_LENGTH
      : EXCERPT_LENGTH,
  );
  // The ask opens before any row, so every notification can carry it.
  const ask: AskRow | undefined =
    event.ask === undefined
      ? undefined
      : await openAsk(db, {
          sender: event.ask.sender,
          key: event.ask.key,
          threadId: event.threadId,
          choices: [ACKNOWLEDGE],
          ...(event.subject === undefined ? {} : { subject: event.subject }),
          ...(event.ask.deadline === undefined
            ? {}
            : { deadline: event.ask.deadline }),
        });
  const asking = ask?.state === "open" ? ask : undefined;
  if (asking !== undefined) await addAskPeople(db, asking.id, recipients);
  const created = await insertNotifications(db, {
    ...event,
    recipients,
    excerpt,
    ...(asking === undefined ? {} : { askId: asking.id }),
    // dx's own notifications show dx as sender: its callers say so.
    ...(event.actorUserId === undefined && event.actorKind === "agent"
      ? { actorKind: "agent" as const }
      : {}),
  });
  const reach = new Map(
    recipients.map((userId) => [
      userId,
      {
        attempted: [] as Array<RecipientReach["attempted"][number]>,
        notReached: [] as Array<RecipientReach["notReached"][number]>,
      },
    ]),
  );
  const result = (): PublishResult => ({
    recipients: recipients.map((userId) => {
      const found = reach.get(userId);
      const mine = created.find(
        ({ recipientUserId }) => recipientUserId === userId,
      );
      return mine !== undefined
        ? {
            userId,
            notificationId: mine.id,
            attempted: found?.attempted ?? [],
            notReached: found?.notReached ?? [],
          }
        : { userId, duplicate: true, attempted: [], notReached: [] };
    }),
    ...(ask === undefined
      ? {}
      : { ask: { id: ask.sender_key, state: ask.state } }),
  });
  if (created.length === 0) return result();
  const userIds = created.map(({ recipientUserId }) => recipientUserId);
  // The inbox is the source of truth: refresh open apps before any channel
  // runs, so a slow or failing channel never delays or hides the badge.
  await Promise.all(
    userIds.map((userId) => publishNotificationsInvalidation(bindings, userId)),
  );
  const topic = NOTIFICATION_TOPICS[event.topic];
  // An urgent-only channel is not even considered for anything else, nor
  // for a topic that does not offer it.
  const considered = Object.values(notificationChannels(bindings)).filter(
    (channel) =>
      channel.urgentOnly !== true ||
      (event.urgent === true && topicOffersChannel(topic, channel.id)),
  );
  const builtIn = considered.filter((channel) => channel.available);
  const origin = bindings.DX_AUTH_URL?.trim().replace(/\/+$/, "");
  const secret = bindings.BETTER_AUTH_SECRET;
  // An urgent sender learns which of the topic's channels could not try.
  if (event.urgent === true)
    for (const channel of considered)
      if (
        topicOffersChannel(topic, channel.id) &&
        (!channel.available || !origin || secret === undefined)
      )
        for (const userId of userIds)
          reach
            .get(userId)
            ?.notReached.push({ channel: channel.id, reason: "unavailable" });
  if (!origin || secret === undefined) return result();
  // Only the channels that read per publish, such as a plugin's.
  const prepared = (list: ReadonlyArray<DeliveryChannel>) =>
    list.flatMap((channel) =>
      channel.prepare === undefined
        ? []
        : [channel.prepare({ recipients: userIds, threadId: event.threadId })],
    );
  const [preferences, contacts, title, actor] = await Promise.all([
    notificationPreferences(db, userIds),
    recipientContacts(db, userIds),
    threadTitle(db, event.threadId),
    event.actorUserId === undefined
      ? Promise.resolve({ name: event.actorName ?? "Someone" })
      : userIdentity(db, event.actorUserId),
    ...prepared(builtIn),
  ]);
  // A kind on `account` joins only when a recipient turned it on, so its
  // reads wait for the choices and cost nothing when nobody chose one.
  const onAccounts = accountChannels(
    bindings,
    turnedOnAccountKinds(preferences, topic.id),
  );
  await Promise.all(prepared(onAccounts));
  const channels = [...builtIn, ...onAccounts];
  if (channels.length === 0) return result();
  const content = topic.content({
    actorName: actor.name,
    threadTitle: title,
    excerpt,
    ...(event.subject === undefined ? {} : { subject: event.subject }),
  });
  const open = `${origin}${notificationPath(event)}`;
  // Each person's answer on each channel is its own token, so a forwarded
  // email answers as its recipient and says it came by email.
  const askFor = async (
    userId: UserId,
    channel: NotificationChannel,
  ): Promise<ChannelDelivery["ask"]> => {
    if (asking === undefined) return undefined;
    const choices = askChoices(asking);
    const tokens: Record<string, string> = {};
    if (channel === "email" || channel === "push")
      for (const choice of choices)
        tokens[choice.id] = await signAnswerToken(secret, {
          askId: asking.id,
          userId,
          choice: choice.id,
          channel,
          expiresAt: Date.parse(asking.expires_at),
        });
    return { choices, answerUrl: `${origin}/api/asks/answer`, tokens };
  };
  await Promise.all(
    created.flatMap(({ id, recipientUserId }) =>
      channels.map(async (channel) => {
        const recipient = contacts.get(recipientUserId);
        const reached = reach.get(recipientUserId);
        if (recipient === undefined) return;
        if (!subscribed(preferences, recipientUserId, topic.id, channel.id)) {
          reached?.notReached.push({
            channel: channel.id,
            reason: "turned off",
          });
          return;
        }
        const token = await signUnsubscribeToken(secret, {
          userId: recipientUserId,
          topic: topic.id,
          channel: channel.id,
        });
        // Decide the outcome from delivery alone; recording it is separate,
        // so a failed write never relabels a sent message as failed.
        let outcome: { status: "sent" } | { status: "failed"; error: string };
        const askOnChannel = await askFor(recipientUserId, channel.id);
        try {
          await channel.deliver({
            ...(askOnChannel === undefined ? {} : { ask: askOnChannel }),
            notificationId: id,
            recipient: { userId: recipientUserId, ...recipient },
            content,
            topic: topic.id,
            urgent: event.urgent === true,
            threadId: event.threadId,
            topicNoun: topic.noun,
            links: {
              open,
              unsubscribe: `${origin}/api/notifications/unsubscribe?token=${encodeURIComponent(token)}`,
            },
          });
          outcome = { status: "sent" };
        } catch (cause) {
          // Nothing was tried: the person has no address on this channel.
          if (cause instanceof ChannelNotReachable) {
            reached?.notReached.push({
              channel: channel.id,
              reason: cause.reason,
            });
            return;
          }
          const error =
            cause instanceof ChannelDeliveryError ? cause.code : "unexpected";
          notificationLogger.warn("Notification delivery failed.", {
            event: "notification_delivery_failed",
            channel: channel.id,
            topic: topic.id,
            error,
            cause,
          });
          outcome = { status: "failed", error };
        }
        reached?.attempted.push({
          channel: channel.id,
          status: outcome.status,
        });
        await recordDelivery(db, {
          notificationId: id,
          channel: channel.id,
          ...outcome,
        }).catch((cause) =>
          notificationLogger.warn("Notification delivery was not recorded.", {
            event: "notification_delivery_record_failed",
            channel: channel.id,
            topic: topic.id,
            status: outcome.status,
            cause,
          }),
        );
      }),
    ),
  );
  return result();
};

const missingExecutionContextMessage = "This context has no ExecutionContext";

/**
 * Runs `publishNotification` after the response, or inline where there is no
 * ExecutionContext (tests and in-process callers). It never throws.
 */
export const scheduleNotification = async (
  executionContext: () => {
    readonly waitUntil: (promise: Promise<unknown>) => void;
  },
  bindings: Bindings,
  event: NotificationEvent,
): Promise<void> => {
  const publication = publishNotification(bindings, event).then(
    () => undefined,
    (cause) =>
      notificationLogger.error("Notification was not published.", {
        event: "notification_publish_failed",
        topic: event.topic,
        cause,
      }),
  );
  try {
    executionContext().waitUntil(publication);
  } catch (cause) {
    if (
      cause instanceof Error &&
      cause.message === missingExecutionContextMessage
    )
      return publication;
    throw cause;
  }
};
