import {
  AccountLinkParamsSchema,
  ListNotificationsResponseSchema,
  MarkNotificationsReadRequestSchema,
  MarkNotificationsReadResponseSchema,
  NotificationChannelsResponseSchema,
  type NotificationErrorCode,
  NotificationErrorResponseSchema,
  NotificationPreferencesResponseSchema,
  type NotificationSubscriptionData,
  PhoneStateResponseSchema,
  PushStateResponseSchema,
  RegisterPushDeviceRequestSchema,
  RemovePushDeviceRequestSchema,
  SendTestPushResponseSchema,
  SetPhoneNumberRequestSchema,
  StartAccountLinkResponseSchema,
  UpdateNotificationPreferenceRequestSchema,
} from "@dx/api";
import type { UserId } from "@dx/domain";
import { Option, Schema } from "effect";
import { type Context, Hono } from "hono";
import { readBoundedJson } from "../http/bounded-body.js";
import type { AppEnv, Bindings } from "../http/types.js";
import { notificationLogger } from "../logging.js";
import { publishNotificationsInvalidation } from "../realtime/publication.js";
import { userIdentity } from "../thread-sharing/service.js";
import { askLinkedAccounts, LinkedAccounts } from "./accounts.js";
import { ChannelNotReachable } from "./channels/channel.js";
import { deploymentVapidKeys, notificationChannels } from "./channels/index.js";
import {
  declaredChannels,
  dispatchDelivery,
  personalProviders,
  pluginChannel,
  providerName,
} from "./channels/plugin-channel.js";
import { deliverPush, type PushChannelContext } from "./channels/push.js";
import { installLimits } from "./limits.js";
import {
  claimAddressTest,
  confirmAddress,
  readAddress,
  recordAddressTested,
  removeAddress,
  setAddress,
} from "./person-address.js";
import { subscribed } from "./publish.js";
import {
  listPushDevices,
  registerPushSubscription,
  removePushSubscription,
} from "./push-devices.js";
import {
  listNotifications,
  markNotificationsRead,
  notificationPreferences,
  setNotificationPreference,
  unreadNotificationCount,
} from "./repository.js";
import {
  isAccountKind,
  NOTIFICATION_TOPICS,
  topicOffersChannel,
} from "./topics.js";
import { verifyUnsubscribeToken } from "./unsubscribe-token.js";

const failure = (
  context: Context<AppEnv>,
  code: NotificationErrorCode,
  status: 400 | 429 | 503,
  message: string,
) =>
  context.json(
    Schema.encodeUnknownSync(NotificationErrorResponseSchema)({
      status: "error",
      data: { code, message, requestId: context.get("requestId") },
    }),
    status,
  );

const handle = async (
  context: Context<AppEnv>,
  run: (db: D1Database, userId: UserId) => Promise<Response>,
) => {
  const db = context.env.DB;
  if (db === undefined)
    return failure(
      context,
      "PERSISTENCE_UNAVAILABLE",
      503,
      "Persistence is temporarily unavailable.",
    );
  try {
    return await run(db, context.get("principal").userId as UserId);
  } catch (cause) {
    notificationLogger.error("Notification request failed.", {
      event: "notification_request_failed",
      requestId: context.get("requestId"),
      cause,
    });
    return failure(
      context,
      "PERSISTENCE_UNAVAILABLE",
      503,
      "Persistence is temporarily unavailable.",
    );
  }
};

const readResponse = async (
  context: Context<AppEnv>,
  db: D1Database,
  userId: UserId,
) => {
  await publishNotificationsInvalidation(context.env, userId);
  return context.json(
    Schema.encodeUnknownSync(MarkNotificationsReadResponseSchema)({
      status: "success",
      data: { unreadCount: await unreadNotificationCount(db, userId) },
    }),
    200,
  );
};

/** The push channel's dependencies, or undefined when it cannot deliver. */
const pushContext = (bindings: Bindings): PushChannelContext | undefined => {
  const keys = deploymentVapidKeys(bindings);
  const origin = bindings.DX_AUTH_URL?.trim().replace(/\/+$/, "");
  return keys === undefined || bindings.DB === undefined || !origin
    ? undefined
    : { db: bindings.DB, keys, subject: origin };
};

const pushStateResponse = async (
  context: Context<AppEnv>,
  db: D1Database,
  userId: UserId,
) => {
  const keys = deploymentVapidKeys(context.env);
  return context.json(
    Schema.encodeUnknownSync(PushStateResponseSchema)({
      status: "success",
      data: {
        available: pushContext(context.env) !== undefined,
        ...(keys === undefined ? {} : { publicKey: keys.publicKey }),
        devices: await listPushDevices(db, userId),
      },
    }),
    200,
  );
};

/**
 * The person's phone number for urgent notifications, only ever to them,
 * and the plugins that can call it.
 */
const phoneStateResponse = async (
  context: Context<AppEnv>,
  db: D1Database,
  userId: UserId,
) => {
  const [address, providers] = await Promise.all([
    readAddress(db, userId, "phone"),
    personalProviders(db, "phone", userId),
  ]);
  return context.json(
    Schema.encodeUnknownSync(PhoneStateResponseSchema)({
      status: "success",
      data: {
        available: providers.length > 0,
        providers: providers.map((provider) => ({
          pluginId: provider.id,
          name: providerName(provider),
          scope: provider.scope === "workspace" ? "workspace" : "personal",
          ...(provider.workspace_name === null
            ? {}
            : { workspaceName: provider.workspace_name.slice(0, 256) }),
        })),
        ...(address === undefined
          ? {}
          : {
              number: address.value,
              ...(address.testedAt === undefined
                ? {}
                : { testedAt: address.testedAt }),
              ...(address.confirmedAt === undefined
                ? {}
                : { confirmedAt: address.confirmedAt }),
            }),
      },
    }),
    200,
  );
};

/** Every channel kind declared for the person, with their linked accounts. */
const channelsResponse = async (context: Context<AppEnv>, userId: UserId) =>
  context.json(
    Schema.encodeUnknownSync(NotificationChannelsResponseSchema)({
      status: "success",
      data: {
        channels: await askLinkedAccounts(
          LinkedAccounts.fromEnv(context.env),
          (accounts) => accounts.state(userId),
        ),
      },
    }),
    200,
  );

/** Mounted at `/v1/notifications`: the signed-in person's inbox. */
export const notificationRoutes = new Hono<AppEnv>()
  .get("/", (context) =>
    handle(context, async (db, userId) => {
      const [items, unreadCount] = await Promise.all([
        listNotifications(db, userId),
        unreadNotificationCount(db, userId),
      ]);
      return context.json(
        Schema.encodeUnknownSync(ListNotificationsResponseSchema)({
          status: "success",
          data: { items, unreadCount },
        }),
        200,
      );
    }),
  )
  .post("/read", (context) =>
    handle(context, async (db, userId) => {
      const body = Schema.decodeUnknownOption(
        MarkNotificationsReadRequestSchema,
      )(await readBoundedJson(context.req.raw).catch(() => undefined));
      if (Option.isNone(body))
        return failure(
          context,
          "INVALID_REQUEST",
          400,
          "Request validation failed.",
        );
      await markNotificationsRead(db, userId, body.value.ids);
      return readResponse(context, db, userId);
    }),
  )
  .post("/read-all", (context) =>
    handle(context, async (db, userId) => {
      await markNotificationsRead(db, userId, "all");
      return readResponse(context, db, userId);
    }),
  )
  .get("/push", (context) =>
    handle(context, (db, userId) => pushStateResponse(context, db, userId)),
  )
  /**
   * Registers this browser's `PushSubscription`. Repeating it is how a
   * browser refreshes keys its push service rotated.
   */
  .post("/push/devices", (context) =>
    handle(context, async (db, userId) => {
      const body = Schema.decodeUnknownOption(RegisterPushDeviceRequestSchema)(
        await readBoundedJson(context.req.raw).catch(() => undefined),
      );
      if (Option.isNone(body))
        return failure(
          context,
          "INVALID_REQUEST",
          400,
          "Request validation failed.",
        );
      if (pushContext(context.env) === undefined)
        return failure(
          context,
          "PUSH_UNAVAILABLE",
          503,
          "This deployment cannot send push notifications.",
        );
      // A browser issues an https endpoint; a loopback one belongs to a
      // local push service, which only local development ever has.
      if (
        !body.value.endpoint.startsWith("https://") &&
        context.env.DX_RUNTIME_MODE !== "local"
      )
        return failure(
          context,
          "INVALID_REQUEST",
          400,
          "Request validation failed.",
        );
      await registerPushSubscription(db, {
        userId,
        endpoint: body.value.endpoint,
        p256dh: body.value.keys.p256dh,
        auth: body.value.keys.auth,
        label: body.value.label ?? "",
      });
      notificationLogger.info("Push device registered.", {
        event: "push_device_registered",
      });
      return pushStateResponse(context, db, userId);
    }),
  )
  .delete("/push/devices", (context) =>
    handle(context, async (db, userId) => {
      const body = Schema.decodeUnknownOption(RemovePushDeviceRequestSchema)(
        await readBoundedJson(context.req.raw).catch(() => undefined),
      );
      if (Option.isNone(body))
        return failure(
          context,
          "INVALID_REQUEST",
          400,
          "Request validation failed.",
        );
      if (
        body.value.endpoint === undefined &&
        body.value.deviceId === undefined
      )
        return failure(
          context,
          "INVALID_REQUEST",
          400,
          "Request validation failed.",
        );
      await removePushSubscription(db, userId, body.value);
      return pushStateResponse(context, db, userId);
    }),
  )
  .get("/phone", (context) =>
    handle(context, (db, userId) => phoneStateResponse(context, db, userId)),
  )
  /** A new number starts unconfirmed: nothing rings it until it is. */
  .put("/phone", (context) =>
    handle(context, async (db, userId) => {
      const body = Schema.decodeUnknownOption(SetPhoneNumberRequestSchema)(
        await readBoundedJson(context.req.raw).catch(() => undefined),
      );
      if (Option.isNone(body))
        return failure(
          context,
          "INVALID_REQUEST",
          400,
          "Enter the number with its country code, such as +15550100.",
        );
      await setAddress(db, userId, "phone", body.value.number);
      return phoneStateResponse(context, db, userId);
    }),
  )
  .delete("/phone", (context) =>
    handle(context, async (db, userId) => {
      await removeAddress(db, userId, "phone");
      return phoneStateResponse(context, db, userId);
    }),
  )
  /**
   * Calls the person's number through the first plugin that can, so they
   * can confirm it reached them. One a minute.
   */
  .post("/phone/test", (context) =>
    handle(context, async (db, userId) => {
      const [address, providers] = await Promise.all([
        readAddress(db, userId, "phone"),
        personalProviders(db, "phone", userId),
      ]);
      if (address === undefined)
        return failure(
          context,
          "PHONE_NOT_TESTED",
          400,
          "Add your phone number first.",
        );
      const provider = providers[0];
      if (provider === undefined)
        return failure(
          context,
          "PHONE_UNAVAILABLE",
          400,
          "No plugin installed for you or your workspace places phone calls.",
        );
      // The test costs whoever installed the plugin that places it, so its
      // workspace's limits apply.
      const limits = await installLimits(context.env, db, {
        scope: provider.scope,
        targetId: provider.target_id,
      });
      if (
        !(await claimAddressTest(db, userId, "phone", {
          perDay: limits.phoneTestsPerDay,
          intervalSeconds: limits.phoneTestIntervalSeconds,
        }))
      )
        return failure(
          context,
          "PHONE_TEST_TOO_SOON",
          429,
          `One test call every ${limits.phoneTestIntervalSeconds} seconds, and ${limits.phoneTestsPerDay} a day. Try again later.`,
        );
      const origin = context.env.DX_AUTH_URL?.trim().replace(/\/+$/, "") ?? "";
      try {
        await dispatchDelivery(context.env, db, provider, {
          deliveryId: `test_${crypto.randomUUID().replaceAll("-", "")}`,
          kind: "phone",
          to: address.value,
          urgent: true,
          test: true,
          message: {
            headline: "Test call from dx",
            title: "dx",
            body: "This is a test call from dx. If you can hear it, go back to Settings and confirm your number.",
          },
          link: `${origin}/settings/notifications`,
        });
      } catch {
        return failure(
          context,
          "PHONE_TEST_FAILED",
          400,
          `${providerName(provider)} could not place the call. Check the number and the plugin's settings.`,
        );
      }
      await recordAddressTested(db, userId, "phone", address.value);
      notificationLogger.info("Phone test call placed.", {
        event: "phone_test_call_placed",
        pluginId: provider.id,
      });
      return phoneStateResponse(context, db, userId);
    }),
  )
  /** The person says the test call reached them: urgent calls may ring. */
  .post("/phone/confirm", (context) =>
    handle(context, async (db, userId) => {
      if (!(await confirmAddress(db, userId, "phone")))
        return failure(
          context,
          "PHONE_NOT_TESTED",
          400,
          "Place a test call to this number first.",
        );
      return phoneStateResponse(context, db, userId);
    }),
  )
  .get("/channels", (context) =>
    handle(context, (_db, userId) => channelsResponse(context, userId)),
  )
  /**
   * Connect: asks one install that provides the kind for them how they
   * sign in to the service. The link it completes is theirs only.
   */
  .post("/channels/:kind/links/:pluginId", (context) =>
    handle(context, async (db, userId) => {
      const link = Schema.decodeUnknownOption(AccountLinkParamsSchema)(
        context.req.param(),
      );
      if (Option.isNone(link))
        return failure(
          context,
          "INVALID_REQUEST",
          400,
          "Request validation failed.",
        );
      // Where the plugin sends the person back to: the deployment's own
      // URL, else the origin this request reached.
      const origin =
        context.env.DX_AUTH_URL?.trim().replace(/\/+$/, "") ||
        new URL(context.req.url).origin;
      const name = (await userIdentity(db, userId)).name;
      const started = await askLinkedAccounts(
        LinkedAccounts.fromEnv(context.env),
        (accounts) =>
          accounts.start({
            userId,
            kind: link.value.kind,
            pluginId: link.value.pluginId,
            name,
            returnUrl: `${origin}/settings/notifications?linked=${encodeURIComponent(link.value.kind)}`,
          }),
      );
      if (!started.ok)
        return started.refused === "too_many"
          ? failure(
              context,
              "ACCOUNT_LINK_TOO_MANY",
              429,
              "Finish or wait out the links you started, then try again.",
            )
          : started.refused === "unavailable"
            ? failure(
                context,
                "CHANNEL_UNAVAILABLE",
                400,
                "No plugin installed for you or your workspace links that kind of account.",
              )
            : failure(
                context,
                "ACCOUNT_LINK_FAILED",
                400,
                "The plugin could not start the link. Try again, or check the plugin's settings.",
              );
      return context.json(
        Schema.encodeUnknownSync(StartAccountLinkResponseSchema)({
          status: "success",
          data: started.data,
        }),
        200,
      );
    }),
  )
  .delete("/channels/:kind/links/:pluginId", (context) =>
    handle(context, async (_db, userId) => {
      const link = Schema.decodeUnknownOption(AccountLinkParamsSchema)(
        context.req.param(),
      );
      if (Option.isNone(link))
        return failure(
          context,
          "INVALID_REQUEST",
          400,
          "Request validation failed.",
        );
      const telling = await askLinkedAccounts(
        LinkedAccounts.fromEnv(context.env),
        (accounts) =>
          accounts.remove(userId, link.value.kind, link.value.pluginId),
      );
      if (telling !== undefined) {
        try {
          context.executionCtx.waitUntil(telling);
        } catch {
          await telling;
        }
      }
      return channelsResponse(context, userId);
    }),
  )
  /** Sends one push through the same path a notification takes. */
  .post("/push/test", (context) =>
    handle(context, async (_db, userId) => {
      const push = pushContext(context.env);
      if (push === undefined)
        return failure(
          context,
          "PUSH_UNAVAILABLE",
          503,
          "This deployment cannot send push notifications.",
        );
      const outcome = await deliverPush(push, userId, {
        title: "dx push notifications are on",
        body: "This is how a mention or a finished turn will reach you.",
        url: `${push.subject}/settings/notifications`,
        topic: "test",
        tag: "test",
      }).catch((cause) =>
        cause instanceof ChannelNotReachable
          ? { delivered: 0, failed: 0 }
          : { delivered: 0, failed: 1 },
      );
      return context.json(
        Schema.encodeUnknownSync(SendTestPushResponseSchema)({
          status: "success",
          data: outcome,
        }),
        200,
      );
    }),
  );

const subscriptions = async (
  db: D1Database,
  bindings: Bindings,
  userId: UserId,
): Promise<ReadonlyArray<NotificationSubscriptionData>> => {
  const [preferences, declared, linked] = await Promise.all([
    notificationPreferences(db, [userId]),
    declaredChannels(db, userId),
    askLinkedAccounts(LinkedAccounts.fromEnv(bindings), (accounts) =>
      accounts.activeKinds(userId),
    ),
  ]);
  const builtIn = notificationChannels(bindings);
  // Email and push, then each kind a plugin that runs for them declares.
  // `phone` is listed only when one does: a call needs a plugin that
  // places it.
  const channels = [
    builtIn.email,
    builtIn.push,
    ...declared.map((channel) =>
      channel.address === "phone"
        ? builtIn.phone
        : pluginChannel(channel, bindings),
    ),
  ];
  // Only the pairs a topic offers: an agent update or a woken Thread is a
  // nudge, not mail.
  return Object.values(NOTIFICATION_TOPICS).flatMap((topic) =>
    channels
      .filter((channel) => topicOffersChannel(topic, channel.id))
      .map((channel) => ({
        topic: topic.id,
        channel: channel.id,
        title: channel.subscriptionTitle(topic.noun),
        description: channel.subscriptionDescription(topic.trigger),
        enabled: subscribed(preferences, userId, topic.id, channel.id),
        // A kind on `account` reaches them once they linked one.
        available:
          channel.available &&
          (!isAccountKind(channel.id) || linked.has(channel.id)),
      })),
  );
};

const preferencesResponse = async (
  context: Context<AppEnv>,
  db: D1Database,
  userId: UserId,
) =>
  context.json(
    Schema.encodeUnknownSync(NotificationPreferencesResponseSchema)({
      status: "success",
      data: { subscriptions: await subscriptions(db, context.env, userId) },
    }),
    200,
  );

/**
 * Mounted at `/v1/settings/personal/notifications`: which topics reach the
 * person on which channels.
 */
export const notificationPreferenceRoutes = new Hono<AppEnv>()
  .get("/", (context) =>
    handle(context, (db, userId) => preferencesResponse(context, db, userId)),
  )
  .put("/", (context) =>
    handle(context, async (db, userId) => {
      const body = Schema.decodeUnknownOption(
        UpdateNotificationPreferenceRequestSchema,
      )(await readBoundedJson(context.req.raw).catch(() => undefined));
      if (Option.isNone(body))
        return failure(
          context,
          "INVALID_REQUEST",
          400,
          "Request validation failed.",
        );
      // A topic that does not offer the channel has no such choice to
      // make, nor does a kind no plugin that runs for them declares.
      const { channel } = body.value;
      if (
        !topicOffersChannel(NOTIFICATION_TOPICS[body.value.topic], channel) ||
        (channel !== "email" &&
          channel !== "push" &&
          !(await declaredChannels(db, userId)).some(
            ({ kind }) => kind === channel,
          ))
      )
        return failure(
          context,
          "INVALID_REQUEST",
          400,
          "Request validation failed.",
        );
      await setNotificationPreference(db, { userId, ...body.value });
      return preferencesResponse(context, db, userId);
    }),
  );

/** A small page dx serves without sign-in: unsubscribe, an ask answered by link. */
export const page = (
  heading: string,
  body: string,
  form?: string,
) => `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex" />
    <title>${heading} · dx</title>
  </head>
  <body style="margin:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;background:#f5f5f4;color:#14171a;">
    <main style="max-width:420px;margin:72px auto;padding:32px;background:#ffffff;border:1px solid #e7e5e4;border-radius:12px;">
      <div style="font-size:22px;font-weight:700;letter-spacing:-0.03em;padding-bottom:20px;">dx</div>
      <h1 style="font-size:18px;margin:0 0 8px;">${heading}</h1>
      <p style="font-size:14px;line-height:22px;color:#55595e;margin:0 0 20px;">${body}</p>
      ${form ?? ""}
    </main>
  </body>
</html>`;

const invalidLink = (context: Context<AppEnv>) =>
  context.html(
    page(
      "This link is not valid",
      "Change which emails you receive in dx under Settings, Notifications.",
    ),
    400,
  );

/**
 * Mounted at `/api/notifications/unsubscribe`, without sign-in. Opening the
 * link only asks, so mail scanners that follow links change nothing; the
 * button and RFC 8058 one-click (`List-Unsubscribe-Post`) send the POST.
 */
export const notificationUnsubscribeRoutes = new Hono<AppEnv>()
  .get("/", async (context) => {
    const secret = context.env.BETTER_AUTH_SECRET;
    const token = context.req.query("token") ?? "";
    const grant =
      secret === undefined
        ? undefined
        : await verifyUnsubscribeToken(secret, token);
    if (grant === undefined) return invalidLink(context);
    const noun = NOTIFICATION_TOPICS[grant.topic].noun;
    return context.html(
      page(
        `Unsubscribe from ${noun} emails?`,
        `You will still see ${noun}s in dx. You can turn these emails back on in Settings, Notifications.`,
        `<form method="post" action="?token=${encodeURIComponent(token)}">
        <button type="submit" style="font:inherit;font-size:14px;font-weight:600;color:#ffffff;background:#14171a;border:0;border-radius:8px;padding:10px 18px;cursor:pointer;">Unsubscribe</button>
      </form>`,
      ),
    );
  })
  .post("/", async (context) => {
    const db = context.env.DB;
    const secret = context.env.BETTER_AUTH_SECRET;
    const grant =
      secret === undefined
        ? undefined
        : await verifyUnsubscribeToken(
            secret,
            context.req.query("token") ?? "",
          );
    if (grant === undefined || db === undefined) return invalidLink(context);
    await setNotificationPreference(db, { ...grant, enabled: false });
    notificationLogger.info("Notification channel unsubscribed.", {
      event: "notification_unsubscribed",
      topic: grant.topic,
      channel: grant.channel,
    });
    const noun = NOTIFICATION_TOPICS[grant.topic].noun;
    return context.html(
      page(
        "You're unsubscribed",
        `dx will no longer email you about ${noun}s. You can turn these emails back on in Settings, Notifications.`,
      ),
    );
  });
