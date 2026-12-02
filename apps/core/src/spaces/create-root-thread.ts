import type {
  Principal,
  ProjectId,
  ThreadId,
  ThreadModelSelection,
} from "@dx/domain";
import { Effect, Result } from "effect";
import type { Context } from "hono";
import type { AppEnv } from "../http/types.js";
import { threadOpenReply, threadsOf, withThreads } from "../threads/threads.js";

/**
 * Creates a Space's root Thread with `Threads.open`, as the person creating
 * the Space, so it passes the same Project, policy, source, and Orb
 * checks as any Thread and records `kind = 'space'` with its row, on the
 * route `resolveSpaceAgentRoute` picked: Claude Code bound to a plan, or a
 * model through Model Routing. With `coordinatorOrb` (Claude Code) it pins
 * that Orb size like any Thread, with no repository; otherwise it runs in
 * executor mode (no Orb). No first message: the Space's agent starts when
 * someone writes in it.
 */
export const createSpaceRootThread = async (
  context: Context<AppEnv>,
  principal: Principal,
  input: {
    readonly projectId: ProjectId;
    readonly name: string;
    readonly selection: ThreadModelSelection;
    readonly claudeConnectionId?: string;
    /** The Orb size its coordinator runs on (`resolveSpaceCoordinatorOrb`). */
    readonly coordinatorOrb?: string;
    /** That size is the deployment's default, so it may be out of the picker. */
    readonly unofferedOrb?: true;
  },
): Promise<
  | { readonly ok: true; readonly threadId: ThreadId }
  | {
      readonly ok: false;
      readonly status: number;
      readonly code: string | undefined;
      readonly message: string | undefined;
    }
> => {
  const opened = await withThreads(threadsOf(context), (service) =>
    service
      .open({
        actor: principal,
        projectId: input.projectId,
        title: input.name,
        keepTitle: true,
        selection: input.selection,
        ...(input.claudeConnectionId === undefined
          ? {}
          : { claudeConnectionId: input.claudeConnectionId }),
        ...(input.coordinatorOrb === undefined
          ? {}
          : { runnerProfileId: input.coordinatorOrb }),
        creation:
          input.coordinatorOrb === undefined
            ? { kind: "space", executionMode: "executor" }
            : {
                kind: "space",
                coordinatorOrb: true,
                ...(input.unofferedOrb === true ? { unofferedOrb: true } : {}),
              },
      })
      .pipe(Effect.result),
  );
  if (Result.isSuccess(opened))
    return { ok: true, threadId: opened.success.thread.id as ThreadId };
  const reply = threadOpenReply(opened, context.get("requestId"));
  const refused = (
    reply.body as {
      readonly data?: { readonly code?: string; readonly message?: string };
    }
  ).data;
  return {
    ok: false,
    status: reply.status,
    code: refused?.code,
    message: refused?.message,
  };
};
