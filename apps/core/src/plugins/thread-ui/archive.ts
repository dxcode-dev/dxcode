import { getLogger } from "@logtape/logtape";
import type { Bindings } from "../../http/types.js";
import { wakePromptWaiter } from "./prompt-wake.js";
import { invalidatePluginUi } from "./store.js";

/**
 * What plugins hear when a Thread is archived or restored. On archive,
 * prompts still waiting are cancelled at once, since answering them needs
 * the agent. Then dx's event `thread.archived` or `thread.unarchived`
 * (`PLUGIN_EVENTS`) goes through the events outbox to each install in the
 * Thread that subscribes, at least once, in the Thread as its owner, with
 * no Orb: the call carries no tool runner and no shell gate.
 */

const logger = getLogger(["dx", "plugins", "archive"]);

/** Cancels the Thread's waiting prompts; their calls read them as gone. */
export const cancelWaitingPrompts = async (
  db: D1Database,
  threadId: string,
) => {
  const cancelled = await db
    .prepare(
      `UPDATE plugin_ui_prompt SET status = 'expired', answered_at = ?2
        WHERE thread_id = ?1 AND status = 'pending'
        RETURNING id`,
    )
    .bind(threadId, new Date().toISOString())
    .all<{ id: string }>();
  for (const { id } of cancelled.results) wakePromptWaiter(id);
  return cancelled.results.length;
};

export const notifyPluginsOfArchive = async (
  bindings: Bindings,
  input: {
    readonly threadId: string;
    readonly ownerUserId: string;
    readonly archived: boolean;
    readonly requestId: string;
  },
) => {
  const db = bindings.DB;
  if (db === undefined) return;
  const started = Date.now();
  const cancelled = input.archived
    ? await cancelWaitingPrompts(db, input.threadId)
    : 0;
  if (cancelled > 0) {
    logger.info("Archived Thread's waiting plugin prompts cancelled.", {
      event: "plugin_prompts_cancelled_on_archive",
      requestId: input.requestId,
      threadId: input.threadId,
      cancelled,
      ms: Date.now() - started,
    });
    await invalidatePluginUi(bindings, input.threadId).catch(() => undefined);
  }
  // dx's event: the minute cron delivers it to each install in the Thread
  // that subscribes, at least once (plugins/events/outbox.ts). The request
  // names the occurrence, so a retried archive sends it once.
  const { emitThreadEvent } = await import("../events/outbox.js");
  const name = input.archived ? "thread.archived" : "thread.unarchived";
  const emitted = await emitThreadEvent(db, {
    name,
    threadId: input.threadId,
    ownerUserId: input.ownerUserId,
    key: `${input.threadId}:${input.requestId}`,
  });
  logger.info(`dx sent ${name}.`, {
    event: "plugin_archive_event",
    pluginEvent: name,
    requestId: input.requestId,
    threadId: input.threadId,
    eventId: emitted.eventId,
    subscribers: emitted.subscribers,
    ms: Date.now() - started,
  });
};
