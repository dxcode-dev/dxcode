/**
 * Why `Threads.post` refused a message:
 * - `thread_not_found`: no such Thread for this actor, or a Space while
 *   Spaces are off.
 * - `thread_deleted`: the actor's own Thread, deleted.
 * - `read_only`: the actor may only view it.
 * - `thread_archived`.
 * - `rejected`: admission refused the message, such as a chat body that is
 *   too long or attachments it cannot take.
 * - `first_message_failed`: the Thread's first message failed to start, so
 *   it has no agent.
 * - `unavailable`: the Thread's agent refused or could not take it.
 */
export const THREAD_POST_REFUSALS = [
  "thread_not_found",
  "thread_deleted",
  "read_only",
  "thread_archived",
  "rejected",
  "first_message_failed",
  "unavailable",
] as const;

export type ThreadPostRefusal = (typeof THREAD_POST_REFUSALS)[number];
