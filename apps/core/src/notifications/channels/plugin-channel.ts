import type {
  AskChoice,
  NotificationChannel as NotificationChannelId,
} from "@dx/api";
import type { UserId } from "@dx/domain";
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
import type { AddressKind } from "../person-address.js";
import { withoutNumbers } from "../redact-numbers.js";
import {
  type ChannelDelivery,
  ChannelDeliveryError,
  ChannelNotReachable,
  type NotificationChannel,
} from "./channel.js";

/**
 * A channel a plugin provides: Core knows the kind of address (`phone`) and
 * the plugin knows the provider. dx keeps the address; the plugin's code
 * gets one message and one address per delivery, as `notification.deliver`,
 * and reports what happened later by the delivery's id.
 *
 * Which install delivers to a recipient is the one that runs for them,
 * under the rule every plugin follows (`settings/plugins/bundles/overlap.ts`):
 * a workspace's copy for its active members, or their own copy where it
 * runs instead (where the workspace allows personal overrides, or the
 * workspace has none). So a personal install delivers only to its owner,
 * someone who left a workspace is never reached through its install, and an
 * urgent alert about any Thread, a personal Project's included, rings
 * through the provider that serves the person. When two different phone
 * plugins both run for them, their own is used. One delivery per kind.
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
const PROVIDERS_SQL = `
  SELECT recipient.value AS recipient_user_id, plugin.id, plugin.scope,
         plugin.target_id, plugin.name, version.version, version.integrity,
         version.manifest_json, version.trusted_by_user_id,
         organization.name AS workspace_name
    FROM json_each(?1) AS recipient
    JOIN trusted_plugin AS plugin
      ON plugin.kind = 'bundle'
     AND ((plugin.scope = 'workspace'
           AND plugin.target_id IN (SELECT member.organizationId FROM member
                                     WHERE member.userId = recipient.value))
       OR (plugin.scope = 'personal' AND plugin.target_id = recipient.value))
    JOIN trusted_plugin_version AS version
      ON version.plugin_id = plugin.id
     AND version.version = plugin.active_version
    LEFT JOIN organization
      ON plugin.scope = 'workspace' AND organization.id = plugin.target_id
   WHERE EXISTS (
           SELECT 1 FROM json_each(version.manifest_json, '$.code.channels')
                    AS channel
            WHERE json_extract(channel.value, '$.kind') = ?2)
     AND ${pluginRunsForOwnerSql("plugin", "recipient.value")}
     AND (plugin.scope = 'personal'
       OR ${activeMemberSql("plugin.target_id", "version.trusted_by_user_id")})
   ORDER BY recipient.value,
            CASE plugin.scope WHEN 'personal' THEN 0 ELSE 1 END, plugin.id`;

/**
 * The providers of `kind` that run for `userId`, the one that calls first.
 * Settings lists them, and a test call goes through the first, as an alert
 * would.
 */
export const personalProviders = async (
  db: D1Database,
  kind: AddressKind,
  userId: UserId,
): Promise<ReadonlyArray<ProviderRow>> =>
  (
    await db
      .prepare(PROVIDERS_SQL)
      .bind(JSON.stringify([userId]), kind)
      .all<ProviderRow>()
  ).results;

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
 * Reads, in one batch, each recipient's confirmed address, their providers,
 * how many urgent deliveries they had in the last hour, and the limits of
 * the workspaces whose installs may deliver to them. The limit that applies
 * is the delivering install's: its workspace's, else the deployment's.
 */
const plan = async (
  db: D1Database,
  kind: AddressKind,
  recipients: ReadonlyArray<UserId>,
  deployment: NotificationLimits,
  now = Date.now(),
): Promise<Plan> => {
  const ids = JSON.stringify(recipients);
  const [addresses, providers, recent, limits] = await db.batch<
    Record<string, unknown>
  >([
    db
      .prepare(
        `SELECT user_id, value, confirmed_at FROM person_address
          WHERE kind = ?1 AND value IS NOT NULL
            AND user_id IN (SELECT value FROM json_each(?2))`,
      )
      .bind(kind, ids),
    db.prepare(PROVIDERS_SQL).bind(ids, kind),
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
  const address = new Map(
    (addresses?.results ?? []).map((row) => [
      row.user_id as UserId,
      {
        value: String(row.value),
        confirmed: row.confirmed_at !== null,
      },
    ]),
  );
  const provider = new Map<UserId, ProviderRow>();
  for (const row of (providers?.results ?? []) as unknown as ProviderRow[]) {
    const userId = row.recipient_user_id as UserId;
    if (!provider.has(userId)) provider.set(userId, row);
  }
  const count = new Map(
    (recent?.results ?? []).map((row) => [
      row.user_id as UserId,
      Number(row.count),
    ]),
  );
  return new Map(
    recipients.map((userId): [UserId, Target | ChannelNotReachable] => {
      const found = address.get(userId);
      const by = provider.get(userId);
      if (found === undefined)
        return [userId, new ChannelNotReachable(`no ${kind} number`)];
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

/** What the plugin's code receives as `notification.deliver`. */
export interface PluginDeliveryEvent {
  /** Report the outcome with this: `ctx.notifications.outcome`. */
  readonly deliveryId: string;
  readonly kind: AddressKind;
  /** The address to deliver to: an E.164 number for `phone`. */
  readonly to: string;
  readonly urgent: true;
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
  let answer: unknown;
  try {
    answer = await dispatchPluginEvent(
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
      "notification.deliver",
      event,
      DELIVER_TIMEOUT_MS,
    );
  } catch (cause) {
    // The plugin's error may quote the address it was given: log it with
    // every run of digits that could be a number masked.
    notificationLogger.warn("A plugin's channel did not take a delivery.", {
      event: "plugin_channel_delivery_threw",
      pluginId: install.pluginId,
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
 * The channel for one plugin-provided kind. It is urgent only: a call
 * interrupts and costs money, so nothing else reaches it, and nothing else
 * pays for its reads.
 */
export const pluginChannel = (
  kind: AddressKind & NotificationChannelId,
  bindings: Bindings,
  copy: {
    readonly subscriptionTitle: (topicNoun: string) => string;
    readonly subscriptionDescription: (trigger: string) => string;
  },
): NotificationChannel => {
  let planned: Plan | undefined;
  // The reads failed: each delivery fails, and email and push go on.
  let unread = false;
  const db = bindings.DB;
  return {
    id: kind,
    ...copy,
    available: db !== undefined,
    urgentOnly: true,
    prepare: async ({ recipients }) => {
      if (db === undefined) return;
      try {
        planned = await plan(
          db,
          kind,
          recipients,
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
      if (target === undefined)
        throw new ChannelNotReachable(`no ${kind} number`);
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
        urgent: true,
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
