import type { PluginCodeEvent } from "@dx/domain";
import type { Bindings } from "../http/types.js";
import { notificationLogger } from "../logging.js";
import type { AskRow } from "./store.js";

/**
 * What dx tells the plugins around an ask: its sender hears that it was
 * answered, passed its deadline, expired, or how a delivery ended; a
 * channel hears that a delivery it is still working on was withdrawn.
 * Each runs the install's code as its person, as a schedule does, and is
 * best effort: a plugin that is off, removed, or throws changes nothing
 * here, and the sender reads `ctx.asks.get` for the truth.
 */

type SenderEvent =
  | "ask.answered"
  | "ask.deadline"
  | "ask.expired"
  | "notification.outcome";

/** How long a channel has to stop one delivery. */
const WITHDRAW_TIMEOUT_MS = 30_000;

const runInstall = async (
  bindings: Bindings,
  pluginId: string,
  event: PluginCodeEvent,
  payload: unknown,
  timeoutMs?: number,
) => {
  const db = bindings.DB;
  if (db === undefined) return;
  const [
    { loadRunningInstall, actingUserOf },
    { installRecord },
    { dispatchPluginEvent },
    { pluginCallLimitMs },
  ] = await Promise.all([
    import("../plugins/services/installs.js"),
    import("../plugins/services/requests.js"),
    import("../plugins/worker-host/worker.js"),
    import("../plugins/limits.js"),
  ]);
  const install = await loadRunningInstall(db, pluginId);
  if (install === undefined || !install.code.permissions.events.includes(event))
    return;
  const owner = actingUserOf(install);
  if (owner === undefined) return;
  try {
    await dispatchPluginEvent(
      {
        db,
        bindings,
        install: installRecord(install),
        ownerUserId: owner,
        requestId: `ask_${crypto.randomUUID()}`,
        ...(install.scope === "workspace"
          ? { workspaceId: install.targetId }
          : {}),
      },
      event,
      payload,
      timeoutMs ?? pluginCallLimitMs(install.scope) + 5_000,
    );
  } catch (cause) {
    notificationLogger.warn("A plugin did not take an ask event.", {
      event: "ask_plugin_event_failed",
      pluginEvent: event,
      pluginId,
      reason: (cause instanceof Error ? cause.message : String(cause)).slice(
        0,
        300,
      ),
    });
  }
};

/** Tells an ask's sender; only a plugin sender hears anything today. */
export const tellSender = async (
  bindings: Bindings,
  ask: AskRow,
  event: SenderEvent,
  payload: Readonly<Record<string, unknown>>,
) => {
  if (ask.sender_type !== "plugin") return;
  await runInstall(bindings, ask.sender_id, event, {
    ask: ask.sender_key,
    threadId: ask.thread_id,
    ...payload,
  });
};

/**
 * Tells each channel still working on one of the ask's deliveries (sent,
 * with no outcome yet) to stop, such as hanging up a call that is still
 * ringing. The delivery the person answered on is left alone, so the call
 * that took their key press can say goodbye.
 */
export const withdrawDeliveries = async (
  bindings: Bindings,
  ask: AskRow,
  reason: "answered" | "closed" | "expired",
) => {
  const db = bindings.DB;
  if (db === undefined) return;
  const { results } = await db
    .prepare(
      `SELECT delivery.notification_id, delivery.channel,
              delivery.provider_plugin_id, notification.recipient_user_id
         FROM notification
         JOIN notification_delivery AS delivery
           ON delivery.notification_id = notification.id
        WHERE notification.ask_id = ?1
          AND delivery.provider_plugin_id IS NOT NULL
          AND delivery.status = 'sent' AND delivery.outcome IS NULL`,
    )
    .bind(ask.id)
    .all<{
      notification_id: string;
      channel: string;
      provider_plugin_id: string;
      recipient_user_id: string;
    }>();
  await Promise.all(
    results
      .filter(
        (row) =>
          !(
            row.recipient_user_id === ask.answer_user_id &&
            row.channel === ask.answer_channel
          ),
      )
      .map((row) =>
        runInstall(
          bindings,
          row.provider_plugin_id,
          "notification.withdraw",
          { deliveryId: row.notification_id, kind: row.channel, reason },
          WITHDRAW_TIMEOUT_MS,
        ),
      ),
  );
};
