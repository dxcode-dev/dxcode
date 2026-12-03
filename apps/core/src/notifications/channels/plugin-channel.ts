import type {
  AskChoice,
  NotificationChannel as NotificationChannelId,
} from "@dx/api";
import {
  channelAddress,
  channelReceives,
  channelTakesReplies,
  channelTitle,
  PluginChannel,
  type PluginChannelAddress,
  type UserId,
} from "@dx/domain";
import { Option, Schema } from "effect";
import type { Bindings } from "../../http/types.js";
import { notificationLogger } from "../../logging.js";
import { activeMemberSql } from "../../settings/members/membership-sql.js";
import { pluginRunsForOwnerSql } from "../../settings/plugins/bundles/overlap.js";
import {
  deploymentNotificationLimits,
  effectiveLimits,
  LIMITS_COLUMNS,
  type NotificationLimits,
  overridesFromRow,
} from "../limits.js";
import { withoutNumbers } from "../redact-numbers.js";
import {
  type ChannelDelivery,
  ChannelDeliveryError,
  ChannelNotReachable,
  type NotificationChannel,
} from "./channel.js";

/**
 * A channel a plugin provides: the plugin declares the kind, such as `phone`
 * or `slack`, and the kind of address it uses; Core keeps each person's
 * address for the kind. The plugin's code gets one message and one address
 * per delivery, as `notification.deliver`, and reports what happened later
 * by the delivery's id.
 *
 * Which install delivers to a recipient is the one that runs for them,
 * under the rule every plugin follows (`settings/plugins/bundles/overlap.ts`):
 * a workspace's copy for its active members, or their own copy where it
 * runs instead (where the workspace allows personal overrides, or the
 * workspace has none). So a personal install delivers only to its owner,
 * someone who left a workspace is never reached through its install, and an
 * urgent alert about any Thread, a personal Project's included, rings
 * through the provider that serves the person. When two different plugins
 * provide one kind for them, their own is used. A kind on `account` is the
 * exception: only the install that linked the account delivers to it, and
 * never one of another workspace than the Thread's (`accountPlan`). One
 * delivery per kind.
 *
 * Who pays: the provider account of whoever installed it. A personal
 * install calls on its owner's own credentials (their secrets); a workspace
 * install on the workspace's, for every member it reaches. So the urgent
 * deliveries a person gets an hour are capped by that workspace's limit,
 * else the deployment's (limits.ts).
 */

/** How long the plugin's code has to accept or refuse one delivery. */
const DELIVER_TIMEOUT_MS = 30_000;

/** An install that provides a channel kind, as the dispatcher needs it. */
export interface ProviderRow {
  readonly recipient_user_id: string;
  readonly id: string;
  readonly scope: string;
  readonly target_id: string;
  readonly name: string;
  readonly version: string;
  readonly integrity: string;
  readonly manifest_json: string;
  readonly trusted_by_user_id: string | null;
  readonly workspace_name: string | null;
}

/**
 * Each recipient's providers of `kind`: the installs that run for them, by
 * `pluginRunsForOwnerSql`, their own first. A workspace install also needs
 * its installer, whom it runs as, to still belong to the workspace.
 */
/** The installs that run for each recipient in `json_each(?1)`. */
const INSTALLS_FOR_RECIPIENTS = `
    FROM json_each(?1) AS recipient
    JOIN trusted_plugin AS plugin
      ON plugin.kind = 'bundle'
     AND ((plugin.scope = 'workspace'
           AND plugin.target_id IN (SELECT member.organizationId FROM member
                                     WHERE member.userId = recipient.value))
       OR (plugin.scope = 'personal' AND plugin.target_id = recipient.value))
    JOIN trusted_plugin_version AS version
      ON version.plugin_id = plugin.id
     AND version.version = plugin.active_version`;

const RUNS_FOR_RECIPIENT = `${pluginRunsForOwnerSql("plugin", "recipient.value")}
     AND (plugin.scope = 'personal'
       OR ${activeMemberSql("plugin.target_id", "version.trusted_by_user_id")})`;

const PROVIDERS_SQL = `
  SELECT recipient.value AS recipient_user_id, plugin.id, plugin.scope,
         plugin.target_id, plugin.name, version.version, version.integrity,
         version.manifest_json, version.trusted_by_user_id,
         organization.name AS workspace_name
  ${INSTALLS_FOR_RECIPIENTS}
    LEFT JOIN organization
      ON plugin.scope = 'workspace' AND organization.id = plugin.target_id
   WHERE EXISTS (
           SELECT 1 FROM json_each(version.manifest_json, '$.code.channels')
                    AS channel
            WHERE json_extract(channel.value, '$.kind') = ?2)
     AND ${RUNS_FOR_RECIPIENT}
   ORDER BY recipient.value,
            CASE plugin.scope WHEN 'personal' THEN 0 ELSE 1 END, plugin.id`;

/** Every kind declared by the installs that run for the person. */
const DECLARED_SQL = `
  SELECT channel.value AS channel
  ${INSTALLS_FOR_RECIPIENTS}
    JOIN json_each(version.manifest_json, '$.code.channels') AS channel
   WHERE ${RUNS_FOR_RECIPIENT}
   ORDER BY CASE plugin.scope WHEN 'personal' THEN 0 ELSE 1 END, plugin.id`;

/** A channel kind as Settings and the publisher read it. */
export interface DeclaredChannel {
  readonly kind: string;
  readonly title: string;
  readonly address: PluginChannelAddress;
}

/**
 * The channel kinds the installs that run for `userId` declare, each once:
 * the title is the one their own install gives, where they have one.
 */
export const declaredChannels = async (
  db: D1Database,
  userId: UserId,
): Promise<ReadonlyArray<DeclaredChannel>> => {
  const rows = await db
    .prepare(DECLARED_SQL)
    .bind(JSON.stringify([userId]))
    .all<{ channel: string }>();
  const byKind = new Map<string, DeclaredChannel>();
  for (const row of rows.results) {
    const decoded = Schema.decodeUnknownOption(
      Schema.fromJsonString(PluginChannel),
    )(row.channel);
    if (Option.isNone(decoded) || byKind.has(decoded.value.kind)) continue;
    byKind.set(decoded.value.kind, {
      kind: decoded.value.kind,
      title: channelTitle(decoded.value),
      address: channelAddress(decoded.value),
    });
  }
  return [...byKind.values()];
};

/**
 * The providers of `kind` that run for `userId`, the one that calls first.
 * Settings lists them, and a test call goes through the first, as an alert
 * would.
 */
export const personalProviders = async (
  db: D1Database,
  kind: string,
  userId: UserId,
): Promise<ReadonlyArray<ProviderRow>> =>
  (
    await db
      .prepare(PROVIDERS_SQL)
      .bind(JSON.stringify([userId]), kind)
      .all<ProviderRow>()
  ).results;

/**
 * Whether a provider declares `kind` taking the agent's replies
 * (`receive: true`, `updates: ["reply"]`).
 */
export const providerTakesReplies = (provider: ProviderRow, kind: string) => {
  try {
    const manifest = JSON.parse(provider.manifest_json) as {
      readonly code?: { readonly channels?: ReadonlyArray<unknown> };
    };
    return (manifest.code?.channels ?? []).some((declared) => {
      const decoded = Schema.decodeUnknownOption(PluginChannel)(declared);
      return (
        Option.isSome(decoded) &&
        decoded.value.kind === kind &&
        channelTakesReplies(decoded.value)
      );
    });
  } catch {
    return false;
  }
};

/** Whether a provider declares `kind` with `receive: true`. */
export const providerReceives = (provider: ProviderRow, kind: string) => {
  try {
    const manifest = JSON.parse(provider.manifest_json) as {
      readonly code?: { readonly channels?: ReadonlyArray<unknown> };
    };
    return (manifest.code?.channels ?? []).some((declared) => {
      const decoded = Schema.decodeUnknownOption(PluginChannel)(declared);
      return (
        Option.isSome(decoded) &&
        decoded.value.kind === kind &&
        channelReceives(decoded.value)
      );
    });
  } catch {
    return false;
  }
};

/** A provider's name, as its manifest displays it. */
export const providerName = (provider: ProviderRow) => {
  try {
    const manifest = JSON.parse(provider.manifest_json) as {
      displayName?: unknown;
    };
    if (typeof manifest.displayName === "string")
      return manifest.displayName.slice(0, 128);
  } catch {
    // The name below.
  }
  return provider.name.slice(0, 128);
};

interface Target {
  readonly address: string;
  readonly provider: ProviderRow;
}

type Plan = ReadonlyMap<UserId, Target | ChannelNotReachable>;

/**
 * Reads, in one batch, each recipient's confirmed number or linked
 * accounts, their providers, the workspace of the Thread the notification
 * is about, how many urgent deliveries they had in the last hour, and the
 * limits of the workspaces whose installs may deliver to them. The limit
 * that applies is the delivering install's: its workspace's, else the
 * deployment's.
 */
const plan = async (
  db: D1Database,
  channel: DeclaredChannel,
  recipients: ReadonlyArray<UserId>,
  threadId: string,
  deployment: NotificationLimits,
  now = Date.now(),
): Promise<Plan> => {
  const { kind } = channel;
  const ids = JSON.stringify(recipients);
  const [addresses, providers, thread, recent, limits] = await db.batch<
    Record<string, unknown>
  >([
    channel.address === "phone"
      ? db
          .prepare(
            `SELECT user_id, value, confirmed_at FROM person_address
              WHERE kind = ?1 AND value IS NOT NULL
                AND user_id IN (SELECT value FROM json_each(?2))`,
          )
          .bind(kind, ids)
      : db
          .prepare(
            `SELECT user_id, plugin_id, external_id FROM linked_account
              WHERE kind = ?1
                AND user_id IN (SELECT value FROM json_each(?2))`,
          )
          .bind(kind, ids),
    db.prepare(PROVIDERS_SQL).bind(ids, kind),
    db
      .prepare(
        `SELECT project.workspace_id FROM threads AS thread
           JOIN projects AS project ON project.id = thread.project_id
          WHERE thread.id = ?1`,
      )
      .bind(threadId),
    db
      .prepare(
        `SELECT notification.recipient_user_id AS user_id, COUNT(*) AS count
           FROM notification_delivery AS delivery
           JOIN notification ON notification.id = delivery.notification_id
          WHERE delivery.channel = ?1 AND delivery.attempted_at > ?2
            AND notification.recipient_user_id IN
                (SELECT value FROM json_each(?3))
          GROUP BY notification.recipient_user_id`,
      )
      .bind(kind, new Date(now - 60 * 60_000).toISOString(), ids),
    db
      .prepare(
        `SELECT ${LIMITS_COLUMNS} FROM notification_limits
          WHERE workspace_id IN (
            SELECT member.organizationId FROM member
             WHERE member.userId IN (SELECT value FROM json_each(?1)))`,
      )
      .bind(ids),
  ]);
  const overrides = new Map(
    (limits?.results ?? []).map((row) => [
      String(row.workspace_id),
      overridesFromRow(row),
    ]),
  );
  const urgentPerHour = (by: ProviderRow) =>
    effectiveLimits(
      deployment,
      by.scope === "workspace" ? overrides.get(by.target_id) : undefined,
    ).urgentPerHour;
  // Where the Thread lives: a workspace's Project, a personal one (no
  // workspace), or nowhere when the Thread is gone.
  const threadRow = thread?.results?.[0];
  const place: ThreadPlace =
    threadRow === undefined
      ? undefined
      : typeof threadRow.workspace_id === "string" &&
          threadRow.workspace_id.length > 0
        ? { workspaceId: threadRow.workspace_id }
        : {};
  const providersOf = new Map<UserId, ProviderRow[]>();
  for (const row of (providers?.results ?? []) as unknown as ProviderRow[]) {
    const userId = row.recipient_user_id as UserId;
    providersOf.set(userId, [...(providersOf.get(userId) ?? []), row]);
  }
  const count = new Map(
    (recent?.results ?? []).map((row) => [
      row.user_id as UserId,
      Number(row.count),
    ]),
  );
  if (channel.address === "account")
    return accountPlan(
      kind,
      recipients,
      (addresses?.results ?? []) as unknown as ReadonlyArray<LinkRow>,
      providersOf,
      place,
    );
  const address = new Map(
    (addresses?.results ?? []).map((row) => [
      row.user_id as UserId,
      { value: String(row.value), confirmed: row.confirmed_at !== null },
    ]),
  );
  // A phone call goes through the first install that runs for the person,
  // whatever the Thread's workspace.
  const provider = new Map<UserId, ProviderRow>();
  for (const [userId, rows] of providersOf) {
    const first = rows[0];
    if (first !== undefined) provider.set(userId, first);
  }
  return new Map(
    recipients.map((userId): [UserId, Target | ChannelNotReachable] => {
      const found = address.get(userId);
      const by = provider.get(userId);
      if (found === undefined) return [userId, notReachable(channel)];
      if (!found.confirmed)
        return [
          userId,
          new ChannelNotReachable(`${kind} number not confirmed`),
        ];
      if (by === undefined)
        return [
          userId,
          new ChannelNotReachable(`no plugin places ${kind} calls for them`),
        ];
      // A call interrupts and costs its installer, so urgent calls are
      // capped an hour.
      const cap = urgentPerHour(by);
      if ((count.get(userId) ?? 0) >= cap)
        return [
          userId,
          new ChannelNotReachable(
            `${cap} urgent ${kind} deliveries in the last hour`,
          ),
        ];
      return [userId, { address: found.value, provider: by }];
    }),
  );
};

/**
 * The Thread a notification is about: in a workspace's Project
 * (`workspaceId`), in a personal Project (`{}`), or gone (undefined).
 */
type ThreadPlace = { readonly workspaceId?: string } | undefined;

interface LinkRow {
  readonly user_id: string;
  readonly plugin_id: string;
  readonly external_id: string;
}

/**
 * Which of a recipient's linked accounts a notification goes to: only one,
 * and only through the install that linked it while it runs for them. A
 * Thread in a workspace's Project goes through that workspace's install,
 * else the person's own; never through another workspace's, whose
 * messages its admins can read and whose installer pays (owner,
 * 2026-12-02). A Thread in a personal Project goes through the first
 * install that runs for them, their own first. A Thread that is gone
 * reaches no account: its workspace is unknown.
 *
 * Example: Arjun linked Slack through Acme's install and Beta's. A Beta
 * Thread reaches him in Beta's Slack only; with no Beta link and no
 * personal one, it does not reach him on Slack at all.
 */
const accountPlan = (
  kind: string,
  recipients: ReadonlyArray<UserId>,
  links: ReadonlyArray<LinkRow>,
  providersOf: ReadonlyMap<UserId, ReadonlyArray<ProviderRow>>,
  place: ThreadPlace,
): Plan => {
  const linksOf = new Map<UserId, Map<string, string>>();
  for (const row of links) {
    const userId = row.user_id as UserId;
    const own = linksOf.get(userId) ?? new Map<string, string>();
    own.set(String(row.plugin_id), String(row.external_id));
    linksOf.set(userId, own);
  }
  return new Map(
    recipients.map((userId): [UserId, Target | ChannelNotReachable] => {
      const own = linksOf.get(userId);
      if (own === undefined || own.size === 0)
        return [userId, new ChannelNotReachable(`no ${kind} account linked`)];
      if (place === undefined)
        return [userId, new ChannelNotReachable("the Thread no longer exists")];
      const { workspaceId } = place;
      const running = (providersOf.get(userId) ?? []).filter(({ id }) =>
        own.has(id),
      );
      const by =
        workspaceId === undefined
          ? running[0]
          : (running.find(
              ({ scope, target_id }) =>
                scope === "workspace" && target_id === workspaceId,
            ) ?? running.find(({ scope }) => scope === "personal"));
      const address = by === undefined ? undefined : own.get(by.id);
      if (by === undefined || address === undefined)
        return [
          userId,
          new ChannelNotReachable(
            running.length === 0
              ? `the plugins that linked their ${kind} accounts no longer run for them`
              : `no ${kind} account linked for this Thread's workspace`,
          ),
        ];
      return [userId, { address, provider: by }];
    }),
  );
};

/** Why a recipient has no address on the kind. */
const notReachable = (channel: DeclaredChannel) =>
  new ChannelNotReachable(
    channel.address === "phone"
      ? `no ${channel.kind} number`
      : `no ${channel.kind} account linked`,
  );

/** What the plugin's code receives as `notification.deliver`. */
export interface PluginDeliveryEvent {
  /** Report the outcome with this: `ctx.notifications.outcome`. */
  readonly deliveryId: string;
  /** The declared kind, such as `phone` or `slack`. */
  readonly kind: string;
  /**
   * The address to deliver to: an E.164 number for `phone`, the linked
   * identity for a kind on `account`.
   */
  readonly to: string;
  /** Always true on `phone`, which carries urgent notifications only. */
  readonly urgent: boolean;
  /** A test the person asked for in Settings; nothing to report. */
  readonly test?: true;
  /** The open ask it carries: offer these choices, in order. */
  readonly ask?: { readonly choices: ReadonlyArray<AskChoice> };
  readonly message: {
    readonly headline: string;
    readonly title: string;
    readonly body: string;
  };
  /** Opens the Thread. */
  readonly link: string;
}

/**
 * Runs one of a provider's handlers as the install's person, with no
 * Thread, and returns its answer. Throws `ChannelDeliveryError`
 * `provider_unavailable` when the install no longer loads; rethrows what
 * the handler threw.
 */
export const runProviderEvent = async (
  bindings: Bindings,
  db: D1Database,
  provider: ProviderRow,
  event:
    | "notification.deliver"
    | "account.link"
    | "account.unlinked"
    | "conversation.reply",
  payload: unknown,
  timeoutMs = DELIVER_TIMEOUT_MS,
): Promise<unknown> => {
  const [
    { installFromRow, actingUserOf },
    { installRecord },
    { dispatchPluginEvent },
  ] = await Promise.all([
    import("../../plugins/services/installs.js"),
    import("../../plugins/services/requests.js"),
    import("../../plugins/worker-host/worker.js"),
  ]);
  const install = installFromRow(provider, false);
  const owner = install === undefined ? undefined : actingUserOf(install);
  if (install === undefined || owner === undefined)
    throw new ChannelDeliveryError("provider_unavailable");
  return dispatchPluginEvent(
    {
      db,
      bindings,
      install: installRecord(install),
      ownerUserId: owner,
      requestId: `ntd_${crypto.randomUUID()}`,
      ...(install.scope === "workspace"
        ? { workspaceId: install.targetId }
        : {}),
    },
    event,
    payload,
    timeoutMs,
  );
};

/**
 * Runs the install's `notification.deliver` handler as the install's
 * person. Resolves when the plugin accepted; throws a bounded error code
 * otherwise. The address is never logged.
 */
export const dispatchDelivery = async (
  bindings: Bindings,
  db: D1Database,
  provider: ProviderRow,
  event: PluginDeliveryEvent,
) => {
  let answer: unknown;
  try {
    answer = await runProviderEvent(
      bindings,
      db,
      provider,
      "notification.deliver",
      event,
    );
  } catch (cause) {
    if (cause instanceof ChannelDeliveryError) throw cause;
    // The plugin's error may quote the address it was given: log it with
    // every run of digits that could be a number masked.
    notificationLogger.warn("A plugin's channel did not take a delivery.", {
      event: "plugin_channel_delivery_threw",
      pluginId: provider.id,
      kind: event.kind,
      reason: withoutNumbers(
        cause instanceof Error ? cause.message : String(cause),
      ).slice(0, 300),
    });
    throw new ChannelDeliveryError("provider_threw");
  }
  const result = answer as
    | { readonly accepted?: unknown; readonly error?: unknown }
    | null
    | undefined;
  if (result?.accepted === true) return;
  throw new ChannelDeliveryError(
    // Letters and underscores only: a code with digits could be a number.
    typeof result?.error === "string" && /^[a-z_]{1,48}$/.test(result.error)
      ? `provider_${result.error}`.slice(0, 64)
      : "provider_refused",
  );
};

/**
 * The channel for one declared kind. A kind on `phone` is urgent only: a
 * call interrupts and costs money, so nothing else reaches it, and nothing
 * else pays for its reads. A kind on `account` carries any topic a person
 * turned on for it.
 */
export const pluginChannel = (
  channel: DeclaredChannel,
  bindings: Bindings,
): NotificationChannel => {
  const { kind } = channel;
  let planned: Plan | undefined;
  // The reads failed: each delivery fails, and email and push go on.
  let unread = false;
  const db = bindings.DB;
  return {
    id: kind,
    ...channelCopy(channel),
    available: db !== undefined,
    ...(channel.address === "phone" ? { urgentOnly: true } : {}),
    prepare: async ({ recipients, threadId }) => {
      if (db === undefined) return;
      try {
        planned = await plan(
          db,
          channel,
          recipients,
          threadId,
          deploymentNotificationLimits(bindings),
        );
      } catch (cause) {
        unread = true;
        notificationLogger.warn("A plugin channel's reads failed.", {
          event: "plugin_channel_plan_failed",
          kind,
          cause,
        });
      }
    },
    deliver: async (delivery: ChannelDelivery) => {
      if (db === undefined || unread)
        throw new ChannelDeliveryError("unavailable");
      const target = planned?.get(delivery.recipient.userId);
      if (target === undefined) throw notReachable(channel);
      if (target instanceof ChannelNotReachable) throw target;
      // The row names the install before it is asked, so the outcome it
      // reports, however soon, has a delivery to land on.
      await db
        .prepare(
          `INSERT INTO notification_delivery
             (notification_id, channel, status, attempted_at, provider_plugin_id)
           VALUES (?1, ?2, 'sent', ?3, ?4)
           ON CONFLICT (notification_id, channel) DO NOTHING`,
        )
        .bind(
          delivery.notificationId,
          kind,
          new Date().toISOString(),
          target.provider.id,
        )
        .run();
      await dispatchDelivery(bindings, db, target.provider, {
        deliveryId: delivery.notificationId,
        kind,
        to: target.address,
        urgent: channel.address === "phone" || delivery.urgent,
        message: {
          headline: delivery.content.headline,
          title: delivery.content.title,
          body: delivery.content.body,
        },
        link: delivery.links.open,
        ...(delivery.ask === undefined
          ? {}
          : {
              ask: {
                choices: delivery.ask.choices.map(({ id, label }) => ({
                  id,
                  label,
                })),
              },
            }),
      });
    },
  };
};

/** A declared kind's Settings rows, by its kind of address. */
const channelCopy = (channel: DeclaredChannel) =>
  channel.address === "phone"
    ? {
        subscriptionTitle: (topicNoun: string) => `Urgent ${topicNoun} calls`,
        subscriptionDescription: (trigger: string) =>
          `Call your confirmed phone number when ${trigger} and it is urgent.`,
      }
    : {
        subscriptionTitle: (topicNoun: string) =>
          `${topicNoun.charAt(0).toUpperCase()}${topicNoun.slice(1)}s on ${channel.title}`,
        subscriptionDescription: (trigger: string) =>
          `Message your linked ${channel.title} account when ${trigger}.`,
      };

/**
 * How a delivery on a plugin's channel ended. `answered` is the name before
 * asks: a pickup, now `picked_up`, so a plugin built before them keeps
 * working.
 */
export type DeliveryOutcome =
  | "picked_up"
  | "voicemail"
  | "not_answered"
  | "failed";

export const readDeliveryOutcome = (
  value: unknown,
): DeliveryOutcome | undefined =>
  value === "answered"
    ? "picked_up"
    : value === "picked_up" ||
        value === "voicemail" ||
        value === "not_answered" ||
        value === "failed"
      ? value
      : undefined;

/**
 * The delivery a channel's install made, with the person it reached and the
 * ask it carries: what `ctx.notifications.respond` answers for.
 */
export const pluginDelivery = (
  db: D1Database,
  pluginId: string,
  deliveryId: string,
) =>
  db
    .prepare(
      `SELECT notification.recipient_user_id AS user_id, notification.ask_id,
              delivery.channel
         FROM notification_delivery AS delivery
         JOIN notification ON notification.id = delivery.notification_id
        WHERE delivery.notification_id = ?1
          AND delivery.provider_plugin_id = ?2`,
    )
    .bind(deliveryId, pluginId)
    .first<{
      user_id: UserId;
      ask_id: string | null;
      channel: NotificationChannelId;
    }>();

/**
 * Records what a plugin reports about one of its deliveries. Only the
 * install the delivery names may report, and only once.
 */
export const recordDeliveryOutcome = async (
  db: D1Database,
  input: {
    readonly pluginId: string;
    readonly deliveryId: string;
    readonly outcome: DeliveryOutcome;
  },
  now = new Date(),
): Promise<boolean> => {
  const result = await db
    .prepare(
      `UPDATE notification_delivery SET outcome = ?3, outcome_at = ?4
        WHERE notification_id = ?1 AND provider_plugin_id = ?2
          AND outcome IS NULL`,
    )
    .bind(input.deliveryId, input.pluginId, input.outcome, now.toISOString())
    .run();
  return result.meta.changes > 0;
};
