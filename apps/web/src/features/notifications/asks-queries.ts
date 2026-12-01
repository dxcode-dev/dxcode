import { AnswerAskEndpoint, type AskData, ListAsksEndpoint } from "@dx/api";
import type { ThreadId, UserId } from "@dx/domain";
import {
  mutationOptions,
  type QueryClient,
  queryOptions,
} from "@tanstack/react-query";
import { dxClient } from "../../shared/api/client.js";
import { notificationKeys } from "./notifications-queries.js";

/**
 * The open asks the person may answer in one Thread, newest first, such as
 * an alert waiting for them to acknowledge it. Realtime
 * `notifications.invalidated` refetches them when one opens or ends; the
 * interval is the fallback while the socket is down.
 */
export const threadAsksQueryOptions = (userId: UserId, threadId: ThreadId) =>
  queryOptions({
    queryKey: [...notificationKeys.asks(userId), threadId] as const,
    queryFn: async ({ signal }) =>
      (
        await dxClient.call(
          ListAsksEndpoint,
          { query: { threadId } },
          { signal },
        )
      ).data.items,
    staleTime: 30_000,
    refetchInterval: 60_000,
    refetchOnWindowFocus: true,
  });

/**
 * Answers one ask. `answered` is false when someone answered first or the
 * ask ended; either way the person's asks refetch.
 */
export const answerAskMutationOptions = (client: QueryClient, userId: UserId) =>
  mutationOptions({
    mutationKey: [...notificationKeys.asks(userId), "answer"] as const,
    mutationFn: async (input: {
      readonly ask: AskData;
      readonly choice: string;
    }) =>
      (
        await dxClient.call(AnswerAskEndpoint, {
          params: { askId: input.ask.id },
          body: { choice: input.choice },
        })
      ).data,
    onSettled: () =>
      client.invalidateQueries({ queryKey: notificationKeys.asks(userId) }),
  });
