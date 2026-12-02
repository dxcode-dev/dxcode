import type { Principal } from "@dx/domain";
import { Effect, Result } from "effect";
import type { AppEnv } from "../http/types.js";
import { sha256Hex } from "../threads/agent-tools.js";
import {
  postRefusalStatus,
  type ThreadsLayer,
  withThreads,
} from "../threads/threads.js";

/**
 * Sends a message to a Space's agent with `Threads.post` as `actor`:
 * authorization finds their access to the Space, the author tag names them,
 * and admission makes it a post, a comment, or the setup message as
 * `variables` say. Posts, `@dx` comments, and a new Space's setup message
 * all arrive this way. A refusal answers with the status the agent route
 * gave it.
 */
export interface SpaceAgentDelivery {
  readonly actor: Principal;
  readonly threadId: string;
  readonly body: string;
  /** Hashed into the delivery's idempotency key. */
  readonly key: string;
  readonly variables?: {
    readonly messageCommentOn?: string;
    readonly spacePost?: AppEnv["Variables"]["spacePost"];
    readonly spaceSetup?: true;
  };
  /** Creates the Space's agent when it has none yet. */
  readonly initialData?: unknown;
}

export type DeliverToSpaceAgent = (
  delivery: SpaceAgentDelivery,
) => Promise<{ readonly status: number; readonly submissionId?: string }>;

export const deliverToSpaceAgent =
  (
    /** The Threads service of the request that sends it. */
    threads: ThreadsLayer,
  ): DeliverToSpaceAgent =>
  async (input) => {
    const variables = input.variables ?? {};
    const key = await sha256Hex(input.key);
    const posted = await withThreads(threads, (service) =>
      service
        .post({
          actor: input.actor,
          threadId: input.threadId,
          text: input.body,
          key,
          attribution: {
            ...(variables.messageCommentOn === undefined
              ? {}
              : { commentOn: variables.messageCommentOn }),
            ...(variables.spacePost === undefined
              ? {}
              : { spacePost: variables.spacePost }),
            ...(variables.spaceSetup === true ? { spaceSetup: true } : {}),
          },
          ...(input.initialData === undefined
            ? {}
            : { initialData: input.initialData }),
        })
        .pipe(Effect.result),
    );
    return Result.isSuccess(posted)
      ? { status: 202, submissionId: posted.success.submissionId }
      : { status: postRefusalStatus(posted.failure.refusal) };
  };
