import {
  MAX_INLINE_IMAGE_REQUEST_BYTES,
  type MessageTooLargeResponse,
} from "@dx/api";
import { ThreadId, type UserId } from "@dx/domain";
import { Option, Schema } from "effect";
import type { Context, MiddlewareHandler } from "hono";
import { RequestBodyTooLarge, readBoundedJson } from "../http/bounded-body.js";
import type { AppEnv } from "../http/types.js";
import { threadSharingLogger } from "../logging.js";
import {
  canUseSharedThreads,
  findSharedThreadGrant,
  impersonateThreadOwner,
} from "./access.js";
import { admitThreadMessage } from "./admission.js";
import { recordParticipant } from "./service.js";

/**
 * Thread detail and readiness reads for a member of a shared Thread run as the
 * owner. Owners and everyone else fall through unchanged, so the route keeps
 * its own validation and not-found responses.
 */
export const shareThreadReads: MiddlewareHandler<AppEnv> = async (
  context,
  next,
) => {
  const principal = context.get("principal");
  const db = context.env.DB;
  const threadId = Schema.decodeUnknownOption(ThreadId)(
    context.req.param("threadId"),
  );
  if (
    context.req.method !== "GET" ||
    db === undefined ||
    Option.isNone(threadId) ||
    !canUseSharedThreads(principal)
  )
    return next();
  context.set("actor", principal);
  context.set("threadAccess", "owner");
  const grant = await findSharedThreadGrant(
    db,
    threadId.value,
    principal.userId,
  );
  if (grant === undefined) return next();
  context.set("threadAccess", grant.access);
  context.set("threadOwnerUserId", grant.ownerUserId);
  context.set(
    "principal",
    impersonateThreadOwner(principal, grant.ownerUserId),
  );
  if (!context.req.path.endsWith("/readiness"))
    await recordParticipant(db, threadId.value, principal.userId as UserId, {
      message: false,
    }).catch((cause) =>
      threadSharingLogger.warn("Thread participant was not recorded.", {
        event: "thread_participant_record_failed",
        cause,
      }),
    );
  return next();
};

const rejectDelivery = (context: Context<AppEnv>, message: string) =>
  context.json(
    {
      status: "error",
      data: {
        code: "INVALID_REQUEST",
        message,
        requestId: context.get("requestId"),
      },
    },
    400,
  );

/**
 * The conversation views Flue answers on the agent route. Flue's `queued`
 * view lists every sender's waiting messages, so the route refuses it: dx
 * reads the queue only through its own route, which shows each person
 * their own (`threads/message-queue-routes.ts`).
 */
const AGENT_READ_VIEWS = new Set([
  "history",
  "prompts",
  "updates",
  "settlements",
  "output-head",
  "validate-output",
  "admission",
]);

/** Refuses an agent route read of a view outside `AGENT_READ_VIEWS`. */
export const guardAgentReads: MiddlewareHandler<AppEnv> = async (
  context,
  next,
) => {
  const view = new URL(context.req.url).searchParams.get("view");
  if (
    context.req.method !== "GET" ||
    view === null ||
    AGENT_READ_VIEWS.has(view)
  )
    return next();
  return rejectDelivery(context, "This view cannot be read.");
};

/**
 * Names the sender of every user message the agent receives: the body gains a
 * `<dx_message_author …/>` tag before Flue admits it. The model sees who is
 * speaking; clients label the message from the same tag. Everything the agent
 * then does still runs as the owner.
 *
 * In a shared Thread the message's tags also pick its mode (see
 * `classifyMessage`). A chat message is delivered to Flue as
 * `{ kind: "chat" }`: Flue records it for everyone in the Thread without a
 * model call and gives it to the agent ahead of its next input.
 */
export const attributeSubmission: MiddlewareHandler<AppEnv> = async (
  context,
  next,
) => {
  if (context.req.method !== "POST") return next();
  // Read the route parameter before `next()`: afterwards it belongs to the
  // downstream Flue router.
  const threadId = context.req.param("threadId") ?? "";
  let delivered: unknown;
  try {
    delivered = await readBoundedJson(
      context.req.raw.clone() as Request,
      MAX_INLINE_IMAGE_REQUEST_BYTES,
    );
  } catch (error) {
    // An unread body would reach Flue without its author tag.
    if (error instanceof RequestBodyTooLarge)
      return context.json<MessageTooLargeResponse>(
        {
          status: "error",
          data: {
            code: "MESSAGE_TOO_LARGE",
            message: "This message is too large to send.",
            requestId: context.get("requestId"),
          },
        },
        413,
      );
  }
  const spacePost = context.get("spacePost");
  const admission = await admitThreadMessage({
    env: context.env,
    threadId,
    actor: context.get("actor"),
    access: context.get("threadAccess"),
    ownerUserId: context.get("threadOwnerUserId"),
    threadKind: context.get("threadKind"),
    snoozed: context.get("threadSnoozed"),
    attribution: {
      sourceThreadId: context.get("messageSourceThreadId"),
      automation: context.get("messageAutomation"),
      plugin: context.get("messagePlugin"),
      commentOn: context.get("messageCommentOn"),
      ...(spacePost === undefined ? {} : { spacePost }),
      ...(context.get("spaceSetup") === true ? { spaceSetup: true } : {}),
      ...(context.get("messageEdit") === true ? { edit: true } : {}),
    },
    delivered,
    requestUrl: context.req.url,
    executionCtx: () => context.executionCtx,
  });
  if (admission.kind === "pass") return next();
  if (admission.kind === "rejected")
    return rejectDelivery(context, admission.message);
  if (admission.body !== undefined) {
    context.set("chatDelivery", admission.chat === true);
    const headers = new Headers(context.req.raw.headers);
    headers.delete("content-length");
    context.req.raw = new Request(context.req.raw, {
      headers,
      body: JSON.stringify(admission.body),
    });
  }
  await next();
  await admission.after(context.res);
};
