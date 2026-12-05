import {
  MAX_INLINE_IMAGE_REQUEST_BYTES,
  type MessageTooLargeResponse,
} from "@dx/api";
import { Effect, Result } from "effect";
import { Hono } from "hono";
import { RequestBodyTooLarge, readBoundedJson } from "../http/bounded-body.js";
import type { AppEnv } from "../http/types.js";
import {
  recordStartupPhases,
  scheduleStartupPersistence,
  startupServerTiming,
} from "../observability/startup-runtime.js";
import { submissionStartupObservations } from "../observability/submission-startup.js";
import type { FlueAnswer } from "./post.js";
import type { ThreadPostRefusal } from "./post-refusals.js";
import { threadsOf, withThreads } from "./threads.js";

/**
 * `POST /v1/agents/dx/:threadId`: a person's send from the browser or an
 * API client, through `Threads.post` (owner, 2026-12-02). It runs none of
 * the agent route's middleware: `Threads.post` authorizes, admits, and
 * reaches Flue's router, and this route answers as that route did:
 *
 * - an admission with Flue's 202, its receipt, `Location`, and
 *   `Stream-Next-Offset`, plus the submission's startup Server-Timing;
 * - Flue's own refusal as Flue gave it, such as `409 agent_instance_exists`
 *   with the incarnation a client sends again with;
 * - dx's refusals with their codes: 404 `THREAD_NOT_FOUND`, 410
 *   `THREAD_DELETED`, 403 `THREAD_READ_ONLY`, 409 `THREAD_ARCHIVED`, and
 *   400 `INVALID_REQUEST` for a message admission refuses.
 *
 * The body is Flue's delivered input: `{ kind: "user", body, attachments?
 * }` or `{ kind: "resume" }`, with `idempotencyKey`, `uid`, and
 * `initialData` beside it.
 */

const REFUSALS: Readonly<
  Record<
    ThreadPostRefusal,
    {
      readonly status: 400 | 403 | 404 | 409 | 410 | 503;
      readonly code: string;
    }
  >
> = {
  thread_not_found: { status: 404, code: "THREAD_NOT_FOUND" },
  thread_deleted: { status: 410, code: "THREAD_DELETED" },
  read_only: { status: 403, code: "THREAD_READ_ONLY" },
  thread_archived: { status: 409, code: "THREAD_ARCHIVED" },
  rejected: { status: 400, code: "INVALID_REQUEST" },
  first_message_failed: { status: 409, code: "INITIAL_DISPATCH_FAILED" },
  unavailable: { status: 503, code: "UNAVAILABLE" },
};

/** The message a person sees, as the agent route's refusals said it. */
const MESSAGES: Partial<Record<ThreadPostRefusal, string>> = {
  read_only: "You can view this Thread. Ask its owner for Contribute access.",
};

/** Flue's answer as a response. */
const flueResponse = (answer: FlueAnswer, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(answer.body ?? null), {
    status: answer.status,
    headers: {
      "content-type": "application/json",
      ...answer.headers,
      ...extra,
    },
  });

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null && key in value
    ? (value as Record<string, unknown>)[key]
    : undefined;

// `:id`, as Flue's own route names it: the same path, one route.
export const threadSendRoutes = new Hono<AppEnv>().post(
  "/:id",
  async (context) => {
    const startedAt = Date.now();
    const requestId = context.get("requestId");
    const threadId = context.req.param("id");
    const refuse = (
      status: 400 | 403 | 404 | 409 | 410 | 503,
      code: string,
      message: string,
    ) =>
      context.json(
        { status: "error", data: { code, message, requestId } },
        status,
      );
    // Read under the cap while it streams in, never all of it at once.
    let delivered: unknown;
    try {
      delivered = await readBoundedJson(
        context.req.raw,
        MAX_INLINE_IMAGE_REQUEST_BYTES,
      );
    } catch (error) {
      if (error instanceof RequestBodyTooLarge)
        return context.json<MessageTooLargeResponse>(
          {
            status: "error",
            data: {
              code: "MESSAGE_TOO_LARGE",
              message: "This message is too large to send.",
              requestId,
            },
          },
          413,
        );
    }
    const kind = field(delivered, "kind");
    const text = field(delivered, "body");
    if (!(kind === "user" && typeof text === "string") && !(kind === "resume"))
      return refuse(
        400,
        "INVALID_REQUEST",
        "Only user messages can be sent to a Thread.",
      );
    const key = field(delivered, "idempotencyKey");
    const uid = field(delivered, "uid");
    const initialData = field(delivered, "initialData");
    const attachments = field(delivered, "attachments");
    if (
      (key !== undefined && (typeof key !== "string" || key === "")) ||
      (uid !== undefined && uid !== null && typeof uid !== "string") ||
      (attachments !== undefined && !Array.isArray(attachments))
    )
      return refuse(400, "INVALID_REQUEST", "Request validation failed.");
    const actor = context.get("principal");
    const posted = await withThreads(threadsOf(context), (threads) =>
      (kind === "resume"
        ? threads.resume({
            actor,
            threadId,
            ...(key === undefined ? {} : { key: key as string }),
            ...(typeof uid === "string" ? { uid } : {}),
          })
        : threads.post({
            actor,
            threadId,
            text: text as string,
            ...(key === undefined ? {} : { key: key as string }),
            ...(uid === undefined ? {} : { uid: uid as string | null }),
            ...(initialData === undefined ? {} : { initialData }),
            ...(attachments === undefined
              ? {}
              : { images: attachments as ReadonlyArray<unknown> }),
          })
      ).pipe(Effect.result),
    );
    if (Result.isFailure(posted)) {
      const { refusal, message, flue } = posted.failure;
      if (flue !== undefined) return flueResponse(flue);
      const { status, code } = REFUSALS[refusal];
      return refuse(status, code, MESSAGES[refusal] ?? message);
    }
    const receipt = posted.success;
    // A chat message starts nothing to observe; a repeat was observed.
    const observations = receipt.chat
      ? undefined
      : submissionStartupObservations(requestId, threadId, receipt, startedAt);
    if (observations === undefined) return flueResponse(receipt.flue);
    await scheduleStartupPersistence(
      () => context.executionCtx,
      recordStartupPhases(context.env.DB, observations),
    );
    return flueResponse(receipt.flue, {
      "Server-Timing": startupServerTiming(observations),
    });
  },
);
