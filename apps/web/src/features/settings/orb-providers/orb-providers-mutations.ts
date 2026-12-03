import type {
  CreateOrbProviderConnectionRequest,
  OrbProviderId,
  UpdateOrbProviderConnectionRequest,
} from "@dx/api";
import {
  CreatePersonalOrbProviderConnectionEndpoint,
  CreateWorkspaceOrbProviderConnectionEndpoint,
  DeletePersonalOrbProviderConnectionEndpoint,
  DeletePersonalOrbProviderNamedConnectionEndpoint,
  DeleteWorkspaceOrbProviderConnectionEndpoint,
  DeleteWorkspaceOrbProviderNamedConnectionEndpoint,
  RetryPersonalOrbProviderConnectionEndpoint,
  RetryPersonalOrbProviderNamedConnectionEndpoint,
  RetryWorkspaceOrbProviderConnectionEndpoint,
  RetryWorkspaceOrbProviderNamedConnectionEndpoint,
  SetPersonalOrbProviderConnectionEndpoint,
  SetWorkspaceOrbProviderConnectionEndpoint,
  SetWorkspaceOrbProviderPolicyEndpoint,
  UpdatePersonalOrbProviderConnectionEndpoint,
  UpdateWorkspaceOrbProviderConnectionEndpoint,
} from "@dx/api";
import type { OrbProviderCredentials, UserId, WorkspaceSlug } from "@dx/domain";
import { mutationOptions, type QueryClient } from "@tanstack/react-query";
import { dxClient } from "../../../shared/api/client.js";
import {
  orbProviderKeys,
  type PluginsTarget,
} from "./orb-providers-queries.js";

const setOrbProviderConnection = async (
  target: PluginsTarget,
  providerId: OrbProviderId,
  credentials: OrbProviderCredentials,
) =>
  (target.scope === "personal"
    ? await dxClient.call(SetPersonalOrbProviderConnectionEndpoint, {
        params: { providerId },
        body: { credentials },
      })
    : await dxClient.call(SetWorkspaceOrbProviderConnectionEndpoint, {
        params: { workspaceSlug: target.workspaceSlug, providerId },
        body: { credentials },
      })
  ).data;

const retryOrbProviderConnection = async (
  target: PluginsTarget,
  providerId: OrbProviderId,
) =>
  (target.scope === "personal"
    ? await dxClient.call(RetryPersonalOrbProviderConnectionEndpoint, {
        params: { providerId },
      })
    : await dxClient.call(RetryWorkspaceOrbProviderConnectionEndpoint, {
        params: { workspaceSlug: target.workspaceSlug, providerId },
      })
  ).data;

const deleteOrbProviderConnection = async (
  target: PluginsTarget,
  providerId: OrbProviderId,
) =>
  (target.scope === "personal"
    ? await dxClient.call(DeletePersonalOrbProviderConnectionEndpoint, {
        params: { providerId },
      })
    : await dxClient.call(DeleteWorkspaceOrbProviderConnectionEndpoint, {
        params: { workspaceSlug: target.workspaceSlug, providerId },
      })
  ).data;

const createOrbProviderConnection = async (
  target: PluginsTarget,
  providerId: OrbProviderId,
  body: CreateOrbProviderConnectionRequest,
) =>
  (target.scope === "personal"
    ? await dxClient.call(CreatePersonalOrbProviderConnectionEndpoint, {
        params: { providerId },
        body,
      })
    : await dxClient.call(CreateWorkspaceOrbProviderConnectionEndpoint, {
        params: { workspaceSlug: target.workspaceSlug, providerId },
        body,
      })
  ).data;

const updateOrbProviderConnection = async (
  target: PluginsTarget,
  providerId: OrbProviderId,
  connectionId: string,
  body: UpdateOrbProviderConnectionRequest,
) =>
  (target.scope === "personal"
    ? await dxClient.call(UpdatePersonalOrbProviderConnectionEndpoint, {
        params: { providerId, connectionId },
        body,
      })
    : await dxClient.call(UpdateWorkspaceOrbProviderConnectionEndpoint, {
        params: {
          workspaceSlug: target.workspaceSlug,
          providerId,
          connectionId,
        },
        body,
      })
  ).data;

const retryNamedConnection = async (
  target: PluginsTarget,
  providerId: OrbProviderId,
  connectionId: string,
) =>
  (target.scope === "personal"
    ? await dxClient.call(RetryPersonalOrbProviderNamedConnectionEndpoint, {
        params: { providerId, connectionId },
      })
    : await dxClient.call(RetryWorkspaceOrbProviderNamedConnectionEndpoint, {
        params: {
          workspaceSlug: target.workspaceSlug,
          providerId,
          connectionId,
        },
      })
  ).data;

const deleteNamedConnection = async (
  target: PluginsTarget,
  providerId: OrbProviderId,
  connectionId: string,
) =>
  (target.scope === "personal"
    ? await dxClient.call(DeletePersonalOrbProviderNamedConnectionEndpoint, {
        params: { providerId, connectionId },
      })
    : await dxClient.call(DeleteWorkspaceOrbProviderNamedConnectionEndpoint, {
        params: {
          workspaceSlug: target.workspaceSlug,
          providerId,
          connectionId,
        },
      })
  ).data;

const setOrbProviderWorkspacePolicy = async (
  workspaceSlug: WorkspaceSlug,
  allowPersonalKeysOnWorkspaceProjects: boolean,
) =>
  (
    await dxClient.call(SetWorkspaceOrbProviderPolicyEndpoint, {
      params: { workspaceSlug },
      body: { allowPersonalKeysOnWorkspaceProjects },
    })
  ).data;

export type OrbProviderAction =
  | {
      readonly type: "connect";
      readonly providerId: OrbProviderId;
      readonly credentials: OrbProviderCredentials;
    }
  | { readonly type: "retry"; readonly providerId: OrbProviderId }
  | { readonly type: "disconnect"; readonly providerId: OrbProviderId }
  | {
      readonly type: "add-connection";
      readonly providerId: OrbProviderId;
      readonly body: CreateOrbProviderConnectionRequest;
    }
  | {
      readonly type: "update-connection";
      readonly providerId: OrbProviderId;
      readonly connectionId: string;
      readonly body: UpdateOrbProviderConnectionRequest;
    }
  | {
      readonly type: "retry-connection" | "remove-connection";
      readonly providerId: OrbProviderId;
      readonly connectionId: string;
    }
  | {
      readonly type: "policy";
      readonly allowPersonalKeysOnWorkspaceProjects: boolean;
    };

const mutate = (target: PluginsTarget, action: OrbProviderAction) => {
  switch (action.type) {
    case "connect":
      return setOrbProviderConnection(
        target,
        action.providerId,
        action.credentials,
      );
    case "retry":
      return retryOrbProviderConnection(target, action.providerId);
    case "disconnect":
      return deleteOrbProviderConnection(target, action.providerId);
    case "add-connection":
      return createOrbProviderConnection(
        target,
        action.providerId,
        action.body,
      );
    case "update-connection":
      return updateOrbProviderConnection(
        target,
        action.providerId,
        action.connectionId,
        action.body,
      );
    case "retry-connection":
      return retryNamedConnection(
        target,
        action.providerId,
        action.connectionId,
      );
    case "remove-connection":
      return deleteNamedConnection(
        target,
        action.providerId,
        action.connectionId,
      );
    case "policy":
      if (target.scope !== "workspace")
        throw new Error("Orb provider policy requires a workspace target.");
      return setOrbProviderWorkspacePolicy(
        target.workspaceSlug,
        action.allowPersonalKeysOnWorkspaceProjects,
      );
  }
};

export const orbProvidersMutationOptions = (
  queryClient: QueryClient,
  userId: UserId,
  target: PluginsTarget,
) =>
  mutationOptions({
    mutationKey: [...orbProviderKeys.list(userId, target), "mutate"],
    gcTime: 0,
    mutationFn: (action: OrbProviderAction) => mutate(target, action),
    onSuccess: (data) => {
      queryClient.setQueryData(orbProviderKeys.list(userId, target), data);
      // Personal, workspace, and the new-Thread picker all derive from the
      // same keys.
      return queryClient.invalidateQueries({
        queryKey: orbProviderKeys.all(userId),
      });
    },
  });
