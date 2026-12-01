import type {
  EnvironmentVariableData,
  PluginTriggerData,
  TriggerPluginCapabilityData,
} from "@dx/api";
import {
  ListPluginTriggersEndpoint,
  ListWorkspacePluginTriggersEndpoint,
} from "@dx/api";
import type { UserId, WorkspaceSlug } from "@dx/domain";
import { queryOptions } from "@tanstack/react-query";
import { dxClient } from "../../../shared/api/client.js";

/** Whose triggers the page shows: the person's own, or a workspace's. */
export type TriggersTarget =
  | { readonly scope: "personal"; readonly userId: UserId }
  | { readonly scope: "workspace"; readonly workspaceSlug: WorkspaceSlug };

export const listPluginTriggers = async (
  target: TriggersTarget,
  signal?: AbortSignal,
) =>
  target.scope === "workspace"
    ? (
        await dxClient.call(
          ListWorkspacePluginTriggersEndpoint,
          { params: { workspaceSlug: target.workspaceSlug } },
          { signal },
        )
      ).data
    : (await dxClient.call(ListPluginTriggersEndpoint, {}, { signal })).data;

export type {
  EnvironmentVariableData,
  PluginTriggerData,
  TriggerPluginCapabilityData,
};

export const triggerKeys = {
  all: (target: TriggersTarget) =>
    [
      "plugin-triggers",
      target.scope,
      target.scope === "workspace" ? target.workspaceSlug : target.userId,
    ] as const,
  list: (target: TriggersTarget) =>
    [...triggerKeys.all(target), "list"] as const,
};

export const triggersQueryOptions = (target: TriggersTarget) =>
  queryOptions({
    queryKey: triggerKeys.list(target),
    queryFn: ({ signal }) => listPluginTriggers(target, signal),
    staleTime: 10_000,
    gcTime: 5 * 60_000,
    refetchOnWindowFocus: true,
  });
