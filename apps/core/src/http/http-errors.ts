import type {
  InternalServerErrorResponse,
  NotFoundResponse,
  PersistenceUnavailableResponse,
} from "@dx/api";
import type { ErrorHandler, NotFoundHandler } from "hono";
import { betterAuthFailure } from "../auth/better-auth.js";
import { httpErrorLogger } from "../logging.js";
import { isD1Unavailable } from "../persistence/d1-unavailable.js";
import type { AppEnv } from "./types.js";

export const notFoundHandler: NotFoundHandler<AppEnv> = (context) =>
  context.json<NotFoundResponse>(
    {
      status: "error",
      data: {
        code: "NOT_FOUND",
        message: "Route not found.",
        requestId: context.get("requestId"),
      },
    },
    404,
  );

/**
 * What threw, for the Worker log only: the response stays generic. The message
 * and stack are cut short so one log line cannot carry a large payload.
 */
const errorDetails = (error: unknown, swallowed?: unknown) => {
  const cause = rootCauseMessage(error) ?? rootCauseMessage(swallowed, true);
  return error instanceof Error
    ? {
        errorName: error.name,
        errorMessage: error.message.slice(0, 300),
        errorStack: error.stack?.split("\n").slice(1, 6).join("\n"),
        ...(cause === undefined ? {} : { causeMessage: cause.slice(0, 300) }),
      }
    : { errorName: typeof error };
};

/**
 * The innermost message under `error`, such as the D1 error a typed
 * `PersistenceUnavailable` wraps with an empty message of its own. With
 * `self`, `error` itself counts: a cause Better Auth caught and dropped.
 */
const rootCauseMessage = (error: unknown, self = false) => {
  const seen = new Set<unknown>();
  let current = self
    ? error
    : (error as { cause?: unknown } | undefined)?.cause;
  let message: string | undefined;
  while (
    typeof current === "object" &&
    current !== null &&
    !seen.has(current)
  ) {
    seen.add(current);
    const text = (current as { message?: unknown }).message;
    if (typeof text === "string" && text !== "") message = text;
    current = (current as { cause?: unknown }).cause;
  }
  return message;
};

/**
 * D1 outages last seconds to minutes, and D1 already retried each read
 * before failing it. The client is told to come back instead of shown an
 * unexpected error, and the log keeps outages apart from bugs.
 */
const PERSISTENCE_RETRY_AFTER_SECONDS = 5;

export const errorHandler: ErrorHandler<AppEnv> = (error, context) => {
  const swallowed = betterAuthFailure(context.get("auth"), error);
  if (isD1Unavailable(error) || isD1Unavailable(swallowed)) {
    httpErrorLogger.warn("Persistence unavailable.", {
      event: "persistence_unavailable",
      category: "internal",
      requestId: context.get("requestId"),
      method: context.req.method,
      path: context.req.path,
      ...errorDetails(error, swallowed),
    });
    context.header("Retry-After", String(PERSISTENCE_RETRY_AFTER_SECONDS));
    return context.json<PersistenceUnavailableResponse>(
      {
        status: "error",
        data: {
          code: "PERSISTENCE_UNAVAILABLE",
          message: "Persistence is temporarily unavailable.",
          requestId: context.get("requestId"),
        },
      },
      503,
    );
  }
  httpErrorLogger.error("Unhandled request error.", {
    event: "request_failed",
    category: "internal",
    requestId: context.get("requestId"),
    // The path asked for: Hono's matched route can name another route when
    // routing itself failed.
    method: context.req.method,
    path: context.req.path,
    ...errorDetails(error, swallowed),
  });

  return context.json<InternalServerErrorResponse>(
    {
      status: "error",
      data: {
        code: "INTERNAL_SERVER_ERROR",
        message: "An unexpected error occurred.",
        requestId: context.get("requestId"),
      },
    },
    500,
  );
};
