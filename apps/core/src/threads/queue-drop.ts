import { parseMessageAuthor } from "@dx/api";
import type { MiddlewareHandler } from "hono";
import type { AppEnv, Bindings } from "../http/types.js";
import { threadPersistenceLogger } from "../logging.js";
import { restoreChatAuthors } from "../thread-sharing/pending-chat-authors.js";
import type {
  QueuedThreadMessage,
  WithdrawThreadMessageResult,
} from "./agent-routes.js";

/**
 * The one way a queued message leaves a Thread's queue unread. A queued
 * message carried the chat authors waiting when it was admitted
 * (`chat_authors`), and admission spent them; Flue copies that chat only
 * when the agent reads the message. So whatever drops it gives the authors
 * back, for the next message the agent reads. Example: a teammate writes in
 * chat, the owner's "go ahead" waits in the queue, and the owner presses
 * Stop: the teammate's chat waits again, and the owner's next message still
 * reads as the teammate's request too.
 *
 * Every path that drops queued messages calls `dropQueued`: the delete
 * route (one message), and Stop, the edit or delete restart, and archive
 * (all of them). The architecture rule queued-drops-outside-owner fails a
 * withdraw or Stop anywhere else in Core.
 */
export interface QueueDropAgent<Env extends DropEnv = Bindings> {
  /** The queued messages, oldest first. */
  readonly queued: (
    threadId: string,
    env: Env,
  ) => Promise<ReadonlyArray<QueuedThreadMessage>>;
  /** Flue's withdraw of one queued message, only while it holds `expectBody`. */
  readonly withdraw: (
    threadId: string,
    submissionId: string,
    expectBody: string,
    env: Env,
  ) => Promise<WithdrawThreadMessageResult>;
  /** Stop: ends the running turn and every queued message. */
  readonly stop: (threadId: string, env: Env) => Promise<void>;
}

/** What dropQueued reads of the agent's env: where the authors go back. */
type DropEnv = { readonly DB?: D1Database };

const giveBack = (
  db: D1Database | undefined,
  threadId: string,
  bodies: string[],
) => {
  const authors = bodies.flatMap(
    (body) => parseMessageAuthor(body).chatAuthors ?? [],
  );
  return db === undefined || authors.length === 0
    ? Promise.resolve()
    : restoreChatAuthors(db, threadId, authors);
};

/** Withdraws one queued message, or Stops all of them, giving authors back. */
export function dropQueued<Env extends DropEnv>(
  agent: QueueDropAgent<Env>,
  env: Env,
  threadId: string,
  which: { readonly submissionId: string; readonly expectBody: string },
): Promise<WithdrawThreadMessageResult>;
export function dropQueued<Env extends DropEnv>(
  agent: QueueDropAgent<Env>,
  env: Env,
  threadId: string,
  which: "all",
): Promise<undefined>;
export async function dropQueued<Env extends DropEnv>(
  agent: QueueDropAgent<Env>,
  env: Env,
  threadId: string,
  which: "all" | { readonly submissionId: string; readonly expectBody: string },
): Promise<WithdrawThreadMessageResult | undefined> {
  if (which !== "all") {
    const withdrawn = await agent.withdraw(
      threadId,
      which.submissionId,
      which.expectBody,
      env,
    );
    if (withdrawn.withdrawn)
      await giveBack(env.DB, threadId, [which.expectBody]);
    return withdrawn;
  }
  // Read before Stop: Stop settles them all. One the agent claims in
  // between gives its authors back too, which errs toward the owner's card.
  let queued: ReadonlyArray<QueuedThreadMessage> | undefined;
  let unread: unknown;
  try {
    queued = await agent.queued(threadId, env);
  } catch (error) {
    unread = error;
  }
  // Stop always stops: a runaway turn must end, and archive must not take
  // the Orb from a running agent. Losing the dropped messages' authors on a
  // failed read is the smaller harm, and errs toward the owner's card.
  await agent.stop(threadId, env);
  if (queued === undefined) {
    threadPersistenceLogger.warn(
      "Stop ran without reading the queue; its chat authors were not given back.",
      { event: "queue_drop_read_failed", threadId, cause: unread },
    );
    throw new QueueUnread(unread);
  }
  await giveBack(
    env.DB,
    threadId,
    queued.map(({ body }) => body),
  );
  return undefined;
}

/**
 * Stop ran, but the queue could not be read first, so the chat authors of
 * what it ended were not given back. Archive logs it; the edit route
 * reports it; a person's Stop answers as the agent did.
 */
export class QueueUnread extends Error {
  constructor(cause: unknown) {
    super("Stopped, but the queued messages could not be read first.", {
      cause,
    });
    this.name = "QueueUnread";
  }
}

/** Where a person's Stop reaches the agent's routes. */
export const STOP_ROUTE = "/v1/agents/dx/:threadId/abort";

/** Stop ran but the agent refused it; nothing was dropped. */
class StopRefused extends Error {}

/**
 * A person's Stop (`POST …/abort` on the agent's routes), through
 * `dropQueued`: the queued messages it ends give their chat authors back
 * once Flue accepted the Stop. The Stop always reaches the agent, and the
 * person gets the agent's answer, even when the queue could not be read
 * first (`QueueUnread`, already logged).
 */
export const dropQueuedOnStop =
  (queued: QueueDropAgent["queued"]): MiddlewareHandler<AppEnv> =>
  async (context, next) => {
    if (context.req.method !== "POST") return next();
    const threadId = context.req.param("threadId") ?? "";
    try {
      await dropQueued(
        {
          queued,
          withdraw: () => {
            throw new Error("Stop withdraws no single message.");
          },
          stop: async () => {
            await next();
            if (!context.res.ok) throw new StopRefused();
          },
        },
        context.env,
        threadId,
        "all",
      );
    } catch (error) {
      if (!(error instanceof StopRefused) && !(error instanceof QueueUnread))
        throw error;
    }
  };
