import {
  CheckSignedOutAccountLinkEndpoint,
  ConfirmAccountLinkEndpoint,
  PresentAccountLinkEndpoint,
} from "@dx/api";
import type { UserId } from "@dx/domain";
import {
  mutationOptions,
  type QueryClient,
  queryOptions,
} from "@tanstack/react-query";
import { dxClient } from "../../shared/api/client.js";
import { notificationKeys } from "./notifications-queries.js";

/**
 * The account-link confirm screen (/link-account/<token>). dx answers its
 * GET once: the first read uses the request up, so this query never reads
 * again on its own (no retry, refetch, or expiry while the page is open).
 */
export const accountLinkQueryOptions = (userId: UserId, token: string) =>
  queryOptions({
    queryKey: ["notifications", userId, "account-link", token] as const,
    queryFn: async ({ signal }) =>
      (
        await dxClient.call(
          PresentAccountLinkEndpoint,
          { params: { token } },
          { signal },
        )
      ).data,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: Number.POSITIVE_INFINITY,
    retry: false,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

/** Confirm, a POST: the link is written only now; Settings rereads it. */
export const confirmAccountLinkMutationOptions = (
  client: QueryClient,
  userId: UserId,
  token: string,
) =>
  mutationOptions({
    mutationKey: ["notifications", userId, "account-link", "confirm"] as const,
    mutationFn: async () =>
      (await dxClient.call(ConfirmAccountLinkEndpoint, { params: { token } }))
        .data,
    onSuccess: () =>
      client.invalidateQueries({
        queryKey: notificationKeys.channels(userId),
      }),
  });

/**
 * The confirm URL in a browser signed out of dx: refused without the
 * cookie Connect set, which uses the request up, or asked to sign in. Read
 * once, as above.
 */
export const signedOutAccountLinkQueryOptions = (token: string) =>
  queryOptions({
    queryKey: ["account-link", "signed-out", token] as const,
    queryFn: async ({ signal }) =>
      (
        await dxClient.call(
          CheckSignedOutAccountLinkEndpoint,
          { params: { token } },
          { signal },
        )
      ).data,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: Number.POSITIVE_INFINITY,
    retry: false,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
