import { ThreadId, UserId } from "@dx/domain";
import { Schema } from "effect";
import { successResponse } from "../http/response.js";

/**
 * An ask: something dx waits on a person to answer, about a Thread, such as
 * "acknowledge this alert". A sender opens it (today, a plugin alert that
 * asks); the people it names answer from any channel, and the first answer
 * wins. See wiki/notifications.md, "Asks".
 */

/** The ask's own id, as dx made it. */
export const AskIdSchema = Schema.String.check(
  Schema.isPattern(/^ask_[0-9a-f]{32}$/),
);

export const AskStateSchema = Schema.Literals([
  "open",
  "answered",
  "closed",
  "expired",
]);

export type AskState = typeof AskStateSchema.Type;

/** Where an answer came from. `sender`: the asking plugin, for a person. */
export const AskAnswerChannelSchema = Schema.Literals([
  "phone",
  "push",
  "email",
  "web",
  "sender",
]);

export type AskAnswerChannel = typeof AskAnswerChannelSchema.Type;

export const AskChoiceIdSchema = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9_]{0,31}$/),
);

export const AskChoiceSchema = Schema.Struct({
  id: AskChoiceIdSchema,
  label: Schema.String.check(Schema.isMaxLength(40)),
});

export type AskChoice = typeof AskChoiceSchema.Type;

/** An ask as the person it waits on sees it. */
export const AskDataSchema = Schema.Struct({
  id: AskIdSchema,
  threadId: ThreadId,
  threadTitle: Schema.String.check(Schema.isMaxLength(256)),
  /** Who asks: a plugin's display name, such as "Log Watch". */
  from: Schema.String.check(Schema.isMaxLength(128)),
  /** The headline of the latest notification it sent this person. */
  subject: Schema.optional(Schema.String.check(Schema.isMaxLength(256))),
  /** What it said, as plain text. */
  excerpt: Schema.optional(Schema.String.check(Schema.isMaxLength(512))),
  state: AskStateSchema,
  choices: Schema.Array(AskChoiceSchema),
  deadline: Schema.optional(Schema.String),
  expiresAt: Schema.String,
  createdAt: Schema.String,
  answer: Schema.optional(
    Schema.Struct({
      userId: UserId,
      name: Schema.String.check(Schema.isMaxLength(256)),
      choice: AskChoiceIdSchema,
      channel: AskAnswerChannelSchema,
      at: Schema.String,
    }),
  ),
});

export type AskData = typeof AskDataSchema.Type;

/** `GET /v1/asks`: the open asks the person may answer, newest first. */
export const ListAsksQuerySchema = Schema.Struct({
  /** Only this Thread's. */
  threadId: Schema.optional(ThreadId),
});

export const ListAsksResponseSchema = successResponse(
  Schema.Struct({ items: Schema.Array(AskDataSchema) }),
);

export type ListAsksData = (typeof ListAsksResponseSchema.Type)["data"];

export const AnswerAskParamsSchema = Schema.Struct({ askId: AskIdSchema });

export const AnswerAskRequestSchema = Schema.Struct({
  choice: AskChoiceIdSchema,
});

/**
 * `POST /v1/asks/:askId/answer`. `answered` is false when someone answered
 * first, or the ask closed: `ask` then says who and how.
 */
export const AnswerAskResponseSchema = successResponse(
  Schema.Struct({ answered: Schema.Boolean, ask: AskDataSchema }),
);

export const AskErrorCode = Schema.Literals([
  "INVALID_REQUEST",
  /** No such ask, or the person may not answer it. */
  "ASK_NOT_FOUND",
  "PERSISTENCE_UNAVAILABLE",
]);

export const AskErrorResponseSchema = Schema.Struct({
  status: Schema.Literal("error"),
  data: Schema.Struct({
    code: AskErrorCode,
    message: Schema.String,
    requestId: Schema.String,
  }),
});
