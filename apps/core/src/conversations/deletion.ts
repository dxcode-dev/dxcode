import type { ThreadSelection } from "../thread-deletion/thread-selection.js";

/**
 * The statements that remove the conversations bound to the Threads
 * `threads` selects, for the caller's D1 batch: their binding, every
 * message kept for them, and every reply not yet sent (decided
 * 2026-12-02). The next message in such a conversation is like its first:
 * a mention opens a new Thread, and anything else is ignored. An archived Thread is not deleted, so it keeps
 * its binding and answers `thread_closed` with its link. Example: Thread
 * deletion passes `tombstonedThreads(ids, ownerUserId)`.
 */
export const deleteConversationsOfThreads = (
  db: D1Database,
  threads: ThreadSelection,
): ReadonlyArray<D1PreparedStatement> => [
  db
    .prepare(`DELETE FROM channel_inbox WHERE thread_id IN (${threads.sql})`)
    .bind(...threads.params),
  db
    .prepare(`DELETE FROM channel_thread WHERE thread_id IN (${threads.sql})`)
    .bind(...threads.params),
  // Its replies not yet sent: the deleted Thread's words never leave dx.
  db
    .prepare(`DELETE FROM channel_reply WHERE thread_id IN (${threads.sql})`)
    .bind(...threads.params),
];

/**
 * The installs whose conversations go: one install, or a workspace's. A
 * person's own installs join this when Core deletes accounts.
 */
export type RemovedInstalls =
  | { readonly pluginId: string }
  | { readonly workspaceId: string };

/**
 * The statements that remove the conversations of installs that were
 * removed, for the caller's D1 batch, after the statement that set their
 * `removed_at`: a binding lives as long as its install (decided
 * 2026-12-03), and its rows hold the people who wrote through it, though no
 * call can arrive through it again. Only installs marked removed lose
 * theirs, matched on the batch's own `removed_at`, so a batch whose removal
 * changed nothing deletes nothing.
 * Example: uninstalling Acme's Slack passes `{ pluginId }`; deleting the
 * Acme workspace passes `{ workspaceId }`.
 */
export const deleteConversationsOfRemovedInstalls = (
  db: D1Database,
  installs: RemovedInstalls,
  /** The `removed_at` the same batch wrote: only those installs lose theirs. */
  removedAt: string,
): ReadonlyArray<D1PreparedStatement> => {
  const [where, value] =
    "pluginId" in installs
      ? ["id = ?1", installs.pluginId]
      : ["scope = 'workspace' AND target_id = ?1", installs.workspaceId];
  const removed = `SELECT id FROM trusted_plugin
                    WHERE ${where} AND removed_at = ?2`;
  return ["channel_inbox", "channel_reply", "channel_thread"].map((table) =>
    db
      .prepare(`DELETE FROM ${table} WHERE plugin_id IN (${removed})`)
      .bind(value, removedAt),
  );
};

/**
 * The statements that forget a conversation whose opening message,
 * `firstKey`, could open no Thread, for the caller's batch: its binding,
 * the messages kept for it, and its replies go, so its next mention opens a
 * Thread anew instead of answering `thread_closed` for good. Reports of
 * messages dx could not deliver stay, so they still reach their senders
 * (the caller writes them earlier in the same batch). Only the binding that
 * message opened goes: a newer mention that bound the same Thread id
 * meanwhile, with its own first message, keeps it. A Thread that did open
 * keeps its conversation. In the caller's one batch, so nothing binds
 * between its statements and no crash leaves the binding behind.
 */
export const forgetUnopenedConversation = (
  db: D1Database,
  pluginId: string,
  threadId: string,
  firstKey: string,
): ReadonlyArray<D1PreparedStatement> => {
  const binding = `SELECT 1 FROM channel_thread
                    WHERE plugin_id = ?1 AND thread_id = ?2
                      AND first_key = ?3
                      AND NOT EXISTS (SELECT 1 FROM threads WHERE id = ?2)`;
  return [
    db
      .prepare(
        `DELETE FROM channel_inbox
          WHERE plugin_id = ?1 AND thread_id = ?2 AND EXISTS (${binding})`,
      )
      .bind(pluginId, threadId, firstKey),
    db
      .prepare(
        `DELETE FROM channel_reply
          WHERE plugin_id = ?1 AND thread_id = ?2
            AND (reason IS NULL OR reason = 'turn_failed')
            AND EXISTS (${binding})`,
      )
      .bind(pluginId, threadId, firstKey),
    db
      .prepare(
        `DELETE FROM channel_thread
          WHERE plugin_id = ?1 AND thread_id = ?2 AND first_key = ?3
            AND NOT EXISTS (SELECT 1 FROM threads WHERE id = ?2)`,
      )
      .bind(pluginId, threadId, firstKey),
  ];
};
