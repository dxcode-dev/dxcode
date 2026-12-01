import { defineEndpoint } from "../http/endpoint.js";
import {
  AnswerAskParamsSchema,
  AnswerAskRequestSchema,
  AnswerAskResponseSchema,
  AskErrorResponseSchema,
  ListAsksQuerySchema,
  ListAsksResponseSchema,
} from "./asks.js";

const askRefusals = [
  { status: 400, schema: AskErrorResponseSchema },
  { status: 404, schema: AskErrorResponseSchema },
  { status: 503, schema: AskErrorResponseSchema },
];

export const ListAsksEndpoint = defineEndpoint({
  id: "asks.list",
  summary: "List the open asks the person may answer",
  method: "GET",
  path: "/v1/asks",
  query: ListAsksQuerySchema,
  success: ListAsksResponseSchema,
  refusals: askRefusals,
});

export const AnswerAskEndpoint = defineEndpoint({
  id: "asks.answer",
  summary: "Answer an ask, such as acknowledging an alert",
  method: "POST",
  path: "/v1/asks/:askId/answer",
  params: AnswerAskParamsSchema,
  body: AnswerAskRequestSchema,
  success: AnswerAskResponseSchema,
  refusals: askRefusals,
});
