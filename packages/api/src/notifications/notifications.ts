import { ThreadId, UserId } from "@dx/domain";
import { Schema } from "effect";
import { successResponse } from "../http/response.js";

/**
 * What a notification is about. A topic offers its own channels — only
 * mentions reach a person by email — and decides whether it reaches the
 * in-app Mentions inbox, which only mentions do.
 */
export const NotificationTopicSchema = Schema.Literals([
  "mention",
  "turn_completed",
  "snooze_woke",
  "agent_notification",
  // A plugin installed for the person or their workspace alerts them about
  // a Thread: Log Watch reporting a new incident.
  "alert",
]);

export type NotificationTopic = typeof NotificationTopicSchema.Type;

/**
 * Where a notification is delivered besides the in-app inbox. A channel is a
 * kind of address, dx's vocabulary: its settings row and how a person opts
 * in. Email and push are built into Core. Every other kind is declared by
 * the plugins that provide it, such as `phone` or `slack`, so the provider
 * behind a kind can change without anyone's choices changing. A deployment
 * offers only the channels it can deliver.
 */
export const NotificationChannelSchema = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9-]{1,31}$/),
);

export type NotificationChannel = typeof NotificationChannelSchema.Type;

export const NotificationIdSchema = Schema.String.check(
  Schema.isPattern(/^ntf_[0-9a-f]{32}$/),
);

export const NotificationActorSchema = Schema.Struct({
  userId: UserId,
  name: Schema.String.check(Schema.isMaxLength(256)),
  handle: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
  image: Schema.optional(Schema.String.check(Schema.isMaxLength(2_048))),
});

/** dx's own agent, as the sender of a notification no person sent. */
export const NotificationAgentActorSchema = Schema.Struct({
  kind: Schema.Literal("agent"),
  name: Schema.Literal("dx"),
});

export const NotificationDataSchema = Schema.Struct({
  id: NotificationIdSchema,
  topic: NotificationTopicSchema,
  threadId: ThreadId,
  threadTitle: Schema.String.check(Schema.isMaxLength(256)),
  /** The message to open the Thread at (`?message=`), from its author tag. */
  messageId: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
  /** A person, or dx's agent (`kind: "agent"`); absent when unknown. */
  actor: Schema.optional(
    Schema.Union([NotificationActorSchema, NotificationAgentActorSchema]),
  ),
  excerpt: Schema.String.check(Schema.isMaxLength(512)),
  createdAt: Schema.String,
  readAt: Schema.optional(Schema.String),
});

export type NotificationData = typeof NotificationDataSchema.Type;

/**
 * `GET /v1/notifications`: the newest notifications for Threads the user can
 * still open, and how many of those are unread.
 */
export const ListNotificationsResponseSchema = successResponse(
  Schema.Struct({
    items: Schema.Array(NotificationDataSchema),
    unreadCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
);

export type ListNotificationsData =
  (typeof ListNotificationsResponseSchema.Type)["data"];

/** `POST /v1/notifications/read`: marks the user's own notifications read. */
export const MarkNotificationsReadRequestSchema = Schema.Struct({
  ids: Schema.Array(NotificationIdSchema).check(Schema.isMaxLength(100)),
});

/** `POST /v1/notifications/read` and `/read-all`. */
export const MarkNotificationsReadResponseSchema = successResponse(
  Schema.Struct({
    unreadCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
);

/**
 * One topic on one channel. `available` is false when the deployment cannot
 * deliver on that channel (email needs a sender); the stored choice is kept.
 */
export const NotificationSubscriptionDataSchema = Schema.Struct({
  topic: NotificationTopicSchema,
  channel: NotificationChannelSchema,
  title: Schema.String,
  description: Schema.String,
  enabled: Schema.Boolean,
  available: Schema.Boolean,
});

export type NotificationSubscriptionData =
  typeof NotificationSubscriptionDataSchema.Type;

/** `GET` and `PUT /v1/settings/personal/notifications`. */
export const NotificationPreferencesResponseSchema = successResponse(
  Schema.Struct({
    subscriptions: Schema.Array(NotificationSubscriptionDataSchema),
  }),
);

export type NotificationPreferencesData =
  (typeof NotificationPreferencesResponseSchema.Type)["data"];

export const UpdateNotificationPreferenceRequestSchema = Schema.Struct({
  topic: NotificationTopicSchema,
  channel: NotificationChannelSchema,
  enabled: Schema.Boolean,
});

export type UpdateNotificationPreferenceRequest =
  typeof UpdateNotificationPreferenceRequestSchema.Type;

/** Base64url, as a browser's `PushSubscription` keys are encoded. */
const Base64Url = (maxLength: number) =>
  Schema.String.check(
    Schema.isMaxLength(maxLength),
    Schema.isPattern(/^[A-Za-z0-9_-]+$/),
  );

/**
 * The push endpoint a browser's push service issued. It is the device's
 * address and its secret: anyone holding it can wake that browser. Browsers
 * only ever issue `https:` endpoints; a loopback `http:` one is admitted so
 * local development can stand in for a push service, and Core refuses it
 * outside a local runtime.
 */
const PushEndpointSchema = Schema.String.check(
  Schema.isMaxLength(2_048),
  Schema.isPattern(
    /^(?:https:\/\/|http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/)[^\s"'<>]+$/,
  ),
);

/**
 * One browser that accepted push notifications. The endpoint itself never
 * leaves Core — it can wake that browser — so a device is identified to its
 * owner by the SHA-256 of the endpoint, which the browser recomputes to
 * recognise itself among its person's devices.
 */
export const PushDeviceDataSchema = Schema.Struct({
  id: Schema.String,
  /** "Chrome on macOS", from the browser that registered. */
  label: Schema.String.check(Schema.isMaxLength(128)),
  endpointHash: Schema.String.check(Schema.isMaxLength(64)),
  createdAt: Schema.String,
  lastDeliveredAt: Schema.optional(Schema.String),
});

export type PushDeviceData = typeof PushDeviceDataSchema.Type;

/**
 * `GET /v1/notifications/push`, and the answer to every push device change:
 * whether the deployment can push, the VAPID public key a browser subscribes
 * with, and the person's registered devices.
 */
export const PushStateResponseSchema = successResponse(
  Schema.Struct({
    available: Schema.Boolean,
    publicKey: Schema.optional(Schema.String.check(Schema.isMaxLength(256))),
    devices: Schema.Array(PushDeviceDataSchema),
  }),
);

export type PushStateData = (typeof PushStateResponseSchema.Type)["data"];

/** `POST /v1/notifications/push/devices`: a browser's `PushSubscription`. */
export const RegisterPushDeviceRequestSchema = Schema.Struct({
  endpoint: PushEndpointSchema,
  keys: Schema.Struct({
    /** The device's ECDH P-256 public key (65 bytes). */
    p256dh: Base64Url(128),
    /** The device's 16-byte authentication secret. */
    auth: Base64Url(64),
  }),
  label: Schema.optional(Schema.String.check(Schema.isMaxLength(128))),
});

export type RegisterPushDeviceRequest =
  typeof RegisterPushDeviceRequestSchema.Type;

/**
 * `DELETE /v1/notifications/push/devices`: a device stops receiving. The
 * browser names its own by endpoint; any other device is named by the id
 * the device list shows, so a lost phone can be dropped from a laptop.
 */
export const RemovePushDeviceRequestSchema = Schema.Struct({
  endpoint: Schema.optional(PushEndpointSchema),
  deviceId: Schema.optional(
    Schema.String.check(Schema.isPattern(/^psb_[0-9a-f]{32}$/)),
  ),
});

export type RemovePushDeviceRequest = typeof RemovePushDeviceRequestSchema.Type;

/** `POST /v1/notifications/push/test`: one push to the person's devices. */
export const SendTestPushResponseSchema = successResponse(
  Schema.Struct({
    delivered: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    failed: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
);

export type SendTestPushData = (typeof SendTestPushResponseSchema.Type)["data"];

/**
 * What a push message carries to the service worker. It is encrypted to the
 * device (RFC 8291), so the push service never reads it.
 */
export const PushPayloadSchema = Schema.Struct({
  title: Schema.String,
  body: Schema.String,
  /** Same-origin path the notification opens. */
  url: Schema.String,
  topic: Schema.String,
  /** Collapses repeats of the same event on the device. */
  tag: Schema.String,
  /**
   * An open ask: the service worker shows one action per choice and posts
   * that choice's token to `answerUrl` (same origin) when it is pressed.
   */
  ask: Schema.optional(
    Schema.Struct({
      choices: Schema.Array(
        Schema.Struct({ id: Schema.String, label: Schema.String }),
      ),
      answerUrl: Schema.String,
      tokens: Schema.Record(Schema.String, Schema.String),
    }),
  ),
});

export type PushPayload = typeof PushPayloadSchema.Type;

/** A phone number in E.164: `+`, a country code, and up to 15 digits. */
export const PhoneNumberSchema = Schema.String.check(
  Schema.isPattern(/^\+[1-9][0-9]{6,14}$/),
);

/** A plugin that can place a phone call to this person. */
/**
 * What Connect says, once, for a workspace install whose kind brings
 * conversations in: Core sends it as a provider's `conversationNotice`, and
 * every UI shows that text.
 */
export const CHANNEL_THREAD_NOTICE =
  "A Thread you start from a channel or a group message is shared with your whole workspace, and members can contribute to it, including its Orb.";

export const PhoneProviderDataSchema = Schema.Struct({
  pluginId: Schema.String,
  /** The plugin's display name. */
  name: Schema.String.check(Schema.isMaxLength(128)),
  scope: Schema.Literals(["personal", "workspace"]),
  /** The workspace that installed it, for a workspace install. */
  workspaceName: Schema.optional(Schema.String.check(Schema.isMaxLength(256))),
  /**
   * What linking through this install means for Threads started from the
   * service, shown once with Connect: a workspace install that brings
   * conversations in (`receive: true`) shares a Thread started from a
   * channel with the workspace.
   */
  conversationNotice: Schema.optional(
    Schema.String.check(Schema.isMaxLength(300)),
  ),
});

/**
 * `GET /v1/notifications/phone`, and the answer to every change: the
 * person's own number, shown only to them; whether a test call reached it;
 * and the plugins that can call it. Urgent notifications ring it only once
 * it is confirmed.
 */
export const PhoneStateResponseSchema = successResponse(
  Schema.Struct({
    /** True when at least one plugin can place the call. */
    available: Schema.Boolean,
    providers: Schema.Array(PhoneProviderDataSchema),
    number: Schema.optional(PhoneNumberSchema),
    /** When a test call to this number was placed. */
    testedAt: Schema.optional(Schema.String),
    /** When the person said the test call reached them. */
    confirmedAt: Schema.optional(Schema.String),
  }),
);

export type PhoneStateData = (typeof PhoneStateResponseSchema.Type)["data"];

/** `PUT /v1/notifications/phone`: a new number starts unconfirmed. */
export const SetPhoneNumberRequestSchema = Schema.Struct({
  number: PhoneNumberSchema,
});

export type SetPhoneNumberRequest = typeof SetPhoneNumberRequestSchema.Type;

/** The path of a route about a person's link of a kind through one install. */
export const AccountLinkParamsSchema = Schema.Struct({
  kind: NotificationChannelSchema,
  pluginId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
});

/**
 * An account the person linked for a kind on `account`, through one
 * install. `active` is false once that install no longer runs for them:
 * nothing is delivered to it, and they remove it or connect again.
 */
export const LinkedAccountDataSchema = Schema.Struct({
  /** The install that linked it, and the one that delivers to it. */
  pluginId: Schema.String,
  /** The install's name, while it runs for them. */
  name: Schema.optional(Schema.String.check(Schema.isMaxLength(128))),
  /** "@arjun in Acme", as the plugin named it. */
  label: Schema.optional(Schema.String.check(Schema.isMaxLength(128))),
  linkedAt: Schema.String,
  active: Schema.Boolean,
});

export type LinkedAccountData = typeof LinkedAccountDataSchema.Type;

/**
 * One channel kind a plugin that runs for the person declares, as the
 * Notifications page draws it: a row per kind, a number for `phone`, a
 * Connect button for a kind on `account`.
 */
export const DeclaredChannelDataSchema = Schema.Struct({
  kind: NotificationChannelSchema,
  /** "Slack". */
  title: Schema.String.check(Schema.isMaxLength(48)),
  address: Schema.Literals(["phone", "account"]),
  /** The plugins that provide it for them, the one that delivers first. */
  providers: Schema.Array(PhoneProviderDataSchema),
  /**
   * For a kind on `account`, the accounts they linked: at most one per
   * install, so someone in two workspaces that each run Slack may hold
   * two.
   */
  accounts: Schema.optional(Schema.Array(LinkedAccountDataSchema)),
});

export type DeclaredChannelData = typeof DeclaredChannelDataSchema.Type;

/**
 * `GET /v1/notifications/channels`, and the answer to removing a link:
 * every kind declared for the person, in the order their installs give,
 * then each account they linked through an install that no longer
 * declares its kind for them (no providers, its kind as title).
 */
export const NotificationChannelsResponseSchema = successResponse(
  Schema.Struct({ channels: Schema.Array(DeclaredChannelDataSchema) }),
);

export type NotificationChannelsData =
  (typeof NotificationChannelsResponseSchema.Type)["data"];

/**
 * `POST /v1/notifications/channels/:kind/links/:pluginId`: how to finish
 * linking through that install. Open
 * `redirect` to sign in to the service, which returns to Settings; or send
 * `code` as `instructions` say, such as a message to the service's bot.
 * Either way the link must finish before `expiresAt`. The response also
 * sets a one-time HttpOnly cookie for this link in this browser: a link
 * through a sign-in page is confirmed in dx only where it is present.
 */
export const StartAccountLinkResponseSchema = successResponse(
  Schema.Union([
    Schema.Struct({ redirect: Schema.String, expiresAt: Schema.String }),
    Schema.Struct({
      code: Schema.String.check(Schema.isMaxLength(64)),
      instructions: Schema.String.check(Schema.isMaxLength(300)),
      expiresAt: Schema.String,
    }),
  ]),
);

export type StartAccountLinkData =
  (typeof StartAccountLinkResponseSchema.Type)["data"];

const Limit = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

/**
 * How much a plugin's channel may call and alert. dx has defaults; a
 * deployment sets its own (`DX_NOTIFICATION_LIMITS`), and a workspace's
 * admins theirs, for what the workspace's installs deliver.
 */
export const NotificationLimitsSchema = Schema.Struct({
  /** Urgent deliveries on a plugin's channel, per person, per hour. */
  urgentPerHour: Limit(1, 100),
  /** Alerts one plugin sends one person, per hour. */
  pluginAlertsPerHour: Limit(1, 1_000),
  /** Test calls one person asks for, per UTC day. */
  phoneTestsPerDay: Limit(1, 50),
  /** Seconds between one person's test calls. */
  phoneTestIntervalSeconds: Limit(10, 3_600),
});

export type NotificationLimitsData = typeof NotificationLimitsSchema.Type;

/** A workspace's own limits; null keeps the deployment's. */
export const WorkspaceNotificationLimitOverridesSchema = Schema.Struct({
  urgentPerHour: Schema.NullOr(Limit(1, 100)),
  pluginAlertsPerHour: Schema.NullOr(Limit(1, 1_000)),
  phoneTestsPerDay: Schema.NullOr(Limit(1, 50)),
  phoneTestIntervalSeconds: Schema.NullOr(Limit(10, 3_600)),
});

/**
 * `GET` and `PUT /v1/settings/workspaces/:workspaceSlug/notification-limits`:
 * the deployment's limits, the workspace's own, and what applies.
 */
export const WorkspaceNotificationLimitsResponseSchema = successResponse(
  Schema.Struct({
    deployment: NotificationLimitsSchema,
    overrides: WorkspaceNotificationLimitOverridesSchema,
    effective: NotificationLimitsSchema,
  }),
);

export type WorkspaceNotificationLimitsData =
  (typeof WorkspaceNotificationLimitsResponseSchema.Type)["data"];

export const UpdateWorkspaceNotificationLimitsRequestSchema = Schema.Struct({
  overrides: WorkspaceNotificationLimitOverridesSchema,
});

export type UpdateWorkspaceNotificationLimitsRequest =
  typeof UpdateWorkspaceNotificationLimitsRequestSchema.Type;

export const NotificationErrorCode = Schema.Literals([
  "INVALID_REQUEST",
  "PERSISTENCE_UNAVAILABLE",
  "PUSH_UNAVAILABLE",
  /** No plugin can place a call to this person. */
  "PHONE_UNAVAILABLE",
  /** The person has no number, or confirms one no test call reached. */
  "PHONE_NOT_TESTED",
  /** A test call under a minute ago, or the day's five were placed. */
  "PHONE_TEST_TOO_SOON",
  /** The plugin could not place the test call. */
  "PHONE_TEST_FAILED",
  /** Only the workspace's admins set its limits. */
  "NOTIFICATION_LIMITS_FORBIDDEN",
  /** No plugin that runs for the person declares that kind on accounts. */
  "CHANNEL_UNAVAILABLE",
  /** Five links started in the last 15 minutes are still open. */
  "ACCOUNT_LINK_TOO_MANY",
  /** The plugin did not answer how to link the account. */
  "ACCOUNT_LINK_FAILED",
]);

export type NotificationErrorCode = typeof NotificationErrorCode.Type;

export const NotificationErrorResponseSchema = Schema.Struct({
  status: Schema.Literal("error"),
  data: Schema.Struct({
    code: NotificationErrorCode,
    message: Schema.String,
    requestId: Schema.String,
  }),
});
