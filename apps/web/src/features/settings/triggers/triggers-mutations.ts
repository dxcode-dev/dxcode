import {
  CreatePluginTriggerEndpoint,
  CreateWorkspacePluginTriggerEndpoint,
  RetryPluginTriggerDeliveryEndpoint,
  RetryWorkspacePluginTriggerDeliveryEndpoint,
  RevokePluginTriggerEndpoint,
  RevokeWorkspacePluginTriggerEndpoint,
  RotatePluginTriggerEndpoint,
  RotateWorkspacePluginTriggerEndpoint,
  UpdatePluginTriggerStateEndpoint,
  UpdateWorkspacePluginTriggerStateEndpoint,
} from "@dx/api";
import type {
  EnvironmentVariableConfigReference,
  PluginCapabilityName,
  PluginId,
  PluginTriggerDeliveryId,
  PluginTriggerId,
  PluginVersion,
} from "@dx/domain";
import { mutationOptions, type QueryClient } from "@tanstack/react-query";
import { dxClient } from "../../../shared/api/client.js";
import { type TriggersTarget, triggerKeys } from "./triggers-queries.js";

// Each call goes to the person's own triggers or the workspace's.

const createPluginTrigger = async (
  target: TriggersTarget,
  input: {
    readonly pluginId: PluginId;
    readonly pluginVersion: PluginVersion;
    readonly capabilityName: PluginCapabilityName;
    readonly hmacSecretReference?: EnvironmentVariableConfigReference;
  },
) =>
  target.scope === "workspace"
    ? (
        await dxClient.call(CreateWorkspacePluginTriggerEndpoint, {
          params: { workspaceSlug: target.workspaceSlug },
          body: input,
        })
      ).data
    : (await dxClient.call(CreatePluginTriggerEndpoint, { body: input })).data;

const updatePluginTriggerState = async (
  target: TriggersTarget,
  triggerId: PluginTriggerId,
  status: "active" | "paused",
) =>
  target.scope === "workspace"
    ? (
        await dxClient.call(UpdateWorkspacePluginTriggerStateEndpoint, {
          params: { workspaceSlug: target.workspaceSlug, triggerId },
          body: { status },
        })
      ).data
    : (
        await dxClient.call(UpdatePluginTriggerStateEndpoint, {
          params: { triggerId },
          body: { status },
        })
      ).data;

const rotatePluginTrigger = async (
  target: TriggersTarget,
  triggerId: PluginTriggerId,
) =>
  target.scope === "workspace"
    ? (
        await dxClient.call(RotateWorkspacePluginTriggerEndpoint, {
          params: { workspaceSlug: target.workspaceSlug, triggerId },
          body: {},
        })
      ).data
    : (
        await dxClient.call(RotatePluginTriggerEndpoint, {
          params: { triggerId },
          body: {},
        })
      ).data;

const revokePluginTrigger = async (
  target: TriggersTarget,
  triggerId: PluginTriggerId,
) =>
  target.scope === "workspace"
    ? (
        await dxClient.call(RevokeWorkspacePluginTriggerEndpoint, {
          params: { workspaceSlug: target.workspaceSlug, triggerId },
        })
      ).data.revokedTriggerId
    : (
        await dxClient.call(RevokePluginTriggerEndpoint, {
          params: { triggerId },
        })
      ).data.revokedTriggerId;

const retryPluginTriggerDelivery = async (
  target: TriggersTarget,
  triggerId: PluginTriggerId,
  deliveryId: PluginTriggerDeliveryId,
) =>
  target.scope === "workspace"
    ? (
        await dxClient.call(RetryWorkspacePluginTriggerDeliveryEndpoint, {
          params: {
            workspaceSlug: target.workspaceSlug,
            triggerId,
            deliveryId,
          },
          body: {},
        })
      ).data
    : (
        await dxClient.call(RetryPluginTriggerDeliveryEndpoint, {
          params: { triggerId, deliveryId },
          body: {},
        })
      ).data;

export type TriggersMutationAction =
  | {
      readonly type: "updateState";
      readonly triggerId: PluginTriggerId;
      readonly status: "active" | "paused";
    }
  | {
      readonly type: "revoke";
      readonly triggerId: PluginTriggerId;
    }
  | {
      readonly type: "retryDelivery";
      readonly triggerId: PluginTriggerId;
      readonly deliveryId: PluginTriggerDeliveryId;
    };

export type TriggerCapabilityAction =
  | {
      readonly type: "create";
      readonly input: Parameters<typeof createPluginTrigger>[1];
    }
  | {
      readonly type: "rotate";
      readonly triggerId: PluginTriggerId;
    };

export type OneTimeTriggerCapability = Awaited<
  ReturnType<typeof createPluginTrigger>
>["capability"];

const mutateTriggers = async (
  target: TriggersTarget,
  action: TriggersMutationAction,
) => {
  switch (action.type) {
    case "updateState":
      return await updatePluginTriggerState(
        target,
        action.triggerId,
        action.status,
      );
    case "revoke":
      return await revokePluginTrigger(target, action.triggerId);
    case "retryDelivery":
      return await retryPluginTriggerDelivery(
        target,
        action.triggerId,
        action.deliveryId,
      );
  }
};

export const triggersMutationOptions = (
  queryClient: QueryClient,
  target: TriggersTarget,
) =>
  mutationOptions({
    mutationKey: [...triggerKeys.list(target), "mutate"],
    mutationFn: (action: TriggersMutationAction) =>
      mutateTriggers(target, action),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: triggerKeys.list(target) }),
  });

export const triggerCapabilityMutationOptions = (
  queryClient: QueryClient,
  target: TriggersTarget,
) =>
  mutationOptions({
    mutationKey: [...triggerKeys.list(target), "capability"],
    mutationFn: async (action: TriggerCapabilityAction) =>
      action.type === "create"
        ? await createPluginTrigger(target, action.input)
        : await rotatePluginTrigger(target, action.triggerId),
    gcTime: 0,
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: triggerKeys.list(target) }),
  });
