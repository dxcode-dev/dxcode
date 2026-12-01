import {
  GetWorkspaceNotificationLimitsEndpoint,
  UpdateWorkspaceNotificationLimitsEndpoint,
  type UpdateWorkspaceNotificationLimitsRequest,
  type WorkspaceNotificationLimitsData,
} from "@dx/api";
import type { WorkspaceSlug } from "@dx/domain";
import {
  mutationOptions,
  type QueryClient,
  queryOptions,
} from "@tanstack/react-query";
import { ApiError, dxClient } from "../../../shared/api/client.js";

/**
 * A workspace's notification limits, which its admins set: how much its
 * installs may call and alert, since the workspace pays their provider.
 */

const limitsKey = (workspaceSlug: WorkspaceSlug) =>
  ["settings", "workspace", workspaceSlug, "notification-limits"] as const;

export const workspaceNotificationLimitsQueryOptions = (
  workspaceSlug: WorkspaceSlug,
) =>
  queryOptions({
    queryKey: limitsKey(workspaceSlug),
    queryFn: async ({ signal }) =>
      (
        await dxClient.call(
          GetWorkspaceNotificationLimitsEndpoint,
          { params: { workspaceSlug } },
          { signal },
        )
      ).data,
    staleTime: 30_000,
  });

export const updateWorkspaceNotificationLimitsMutationOptions = (
  client: QueryClient,
  workspaceSlug: WorkspaceSlug,
) =>
  mutationOptions({
    mutationKey: [...limitsKey(workspaceSlug), "update"] as const,
    mutationFn: async (body: UpdateWorkspaceNotificationLimitsRequest) =>
      (
        await dxClient.call(UpdateWorkspaceNotificationLimitsEndpoint, {
          params: { workspaceSlug },
          body,
        })
      ).data,
    onSuccess: (limits: WorkspaceNotificationLimitsData) => {
      client.setQueryData(limitsKey(workspaceSlug), limits);
    },
  });

/** What a refused save says, else `fallback`. */
export const limitsRefusal = (error: unknown, fallback: string) =>
  error instanceof ApiError && error.hasValidatedPayload
    ? error.message
    : fallback;
