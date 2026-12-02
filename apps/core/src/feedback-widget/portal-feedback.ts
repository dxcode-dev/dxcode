import { FeedbackWidgetSendRequestSchema } from "@dx/api";
import { Effect, Option, Result, Schema } from "effect";
import type { Bindings } from "../http/types.js";
import { feedbackWidgetLogger } from "../logging.js";
import {
  PORTAL_FEEDBACK_SCRIPT_PATH,
  PORTAL_FEEDBACK_SEND_PATH,
  type PortalFeedbackResult,
  type PortalFeedbackSend,
  type PortalFeedbackService,
} from "../portals/feedback.js";
import { takeRequestBudget } from "../security/request-budget.js";
import { ownerPrincipal } from "../threads/owner-principal.js";
import { type ThreadsLayer, withThreads } from "../threads/threads.js";
import { portalWidgetSource } from "./pages.js";
import { sha256Hex } from "./store.js";
import { portalFeedbackPrompt } from "./thread-prompt.js";

/**
 * Core's side of the Feedback Widget in a Thread's Portal (see
 * portals/feedback.ts): the widget's script, and
 * delivering comments to the Thread with `Threads.post` as the person, so
 * it is admitted with the same access checks as a message they send. The message is marked as
 * from outside dx: any script on the page can send it.
 */

/** The code a refused send answers with, as the agent route's. */
const REFUSAL_CODES: Readonly<Record<string, string>> = {
  thread_not_found: "THREAD_NOT_FOUND",
  read_only: "THREAD_READ_ONLY",
  thread_archived: "THREAD_ARCHIVED",
};

/**
 * Sends one person may make to one Thread from its Portal (#2437). Any script
 * on the page can post, and each send is a message of up to 128 KiB.
 */
export const PORTAL_FEEDBACK_BUDGETS = [
  { maximum: 10, windowMs: 60_000 },
  { maximum: 60, windowMs: 60 * 60_000 },
] as const;

const failure = (
  status: number,
  code: string,
  message: string,
): PortalFeedbackResult => ({
  status,
  body: { status: "error", data: { code, message } },
});

export const portalFeedbackService = (
  bindings: Bindings,
  /** The Threads service, built where the Portal's request entered Core. */
  threads: ThreadsLayer,
): PortalFeedbackService => {
  return {
    async script() {
      return portalWidgetSource({
        scriptPath: PORTAL_FEEDBACK_SCRIPT_PATH,
        sendPath: PORTAL_FEEDBACK_SEND_PATH,
      });
    },
    async send(input: PortalFeedbackSend) {
      const decoded = Schema.decodeUnknownOption(
        FeedbackWidgetSendRequestSchema,
      )(input.body);
      if (Option.isNone(decoded))
        return failure(400, "INVALID_REQUEST", "Request validation failed.");
      const comments = decoded.value.comments;
      const elsewhere = comments.some((comment) => {
        try {
          return new URL(comment.pageUrl).origin !== input.origin;
        } catch {
          return true;
        }
      });
      if (elsewhere)
        return failure(
          403,
          "FEEDBACK_WIDGET_ORIGIN_NOT_ALLOWED",
          "Every comment must be on a page of this Portal.",
        );
      const db = bindings.DB;
      if (db === undefined)
        return failure(
          503,
          "UNAVAILABLE",
          "Feedback is unavailable right now.",
        );
      for (const budget of PORTAL_FEEDBACK_BUDGETS)
        if (
          !(await takeRequestBudget(
            db,
            `portal-feedback:${budget.windowMs}:${input.userId}:${input.threadId}`,
            budget,
          ))
        ) {
          feedbackWidgetLogger.warn("Portal feedback was rate limited.", {
            event: "portal_feedback_rate_limited",
            threadId: input.threadId,
            userId: input.userId,
          });
          return failure(
            429,
            "RATE_LIMITED",
            "Too many comments were sent to this Thread. Try again later.",
          );
        }
      const key = await sha256Hex(crypto.randomUUID());
      const posted = await withThreads(threads, (service) =>
        service
          .post({
            actor: ownerPrincipal(input.userId),
            threadId: input.threadId,
            text: portalFeedbackPrompt(comments, input.port),
            key,
            // Any script on the Portal's page can post here, so the text
            // is the page's, not the owner's word: tools that act only on
            // the owner's own word (manage_dx) refuse it.
            attribution: { automation: "external" },
          })
          .pipe(Effect.result),
      );
      if (Result.isFailure(posted)) {
        const { refusal, message } = posted.failure;
        feedbackWidgetLogger.warn("Portal feedback was not delivered.", {
          event: "portal_feedback_send_failed",
          threadId: input.threadId,
          userId: input.userId,
          refusal,
        });
        return failure(
          refusal === "unavailable" ? 503 : 422,
          REFUSAL_CODES[refusal] ?? "FEEDBACK_NOT_DELIVERED",
          message,
        );
      }
      feedbackWidgetLogger.info("Portal feedback delivered.", {
        event: "portal_feedback_send",
        threadId: input.threadId,
        userId: input.userId,
        comments: comments.length,
      });
      return {
        status: 201,
        body: { status: "success", data: { threadId: input.threadId } },
      };
    },
  };
};
