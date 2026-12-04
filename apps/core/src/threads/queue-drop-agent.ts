import {
  listQueuedThreadMessages,
  stopThreadAgent,
  withdrawThreadMessage,
} from "./agent-routes.js";
import type { QueueDropAgent } from "./queue-drop.js";

/**
 * The Thread's own agent, through Flue's router in this Worker, as
 * `dropQueued` drives it (queue-drop.ts). Apart from queue-drop.ts so the
 * routes that take an agent load no Worker runtime in unit tests.
 */
export const threadQueueDropAgent: QueueDropAgent = {
  queued: (threadId, env) => listQueuedThreadMessages(threadId, env),
  withdraw: (threadId, submissionId, expectBody, env) =>
    withdrawThreadMessage(threadId, submissionId, expectBody, env),
  stop: (threadId, env) => stopThreadAgent(threadId, env),
};
