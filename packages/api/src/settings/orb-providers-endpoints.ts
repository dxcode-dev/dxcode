import { Schema } from "effect";
import { defineEndpoint } from "../http/endpoint.js";
import {
  CreateOrbProviderConnectionRequestSchema,
  OrbProviderConnectionParamsSchema,
  OrbProviderCredentialsRejectedResponseSchema,
  OrbProviderForbiddenResponseSchema,
  OrbProviderInvalidRequestResponseSchema,
  OrbProviderListQuerySchema,
  OrbProviderListResponseSchema,
  OrbProviderParamsSchema,
  OrbProviderRateLimitedResponseSchema,
  OrbProviderUnavailableResponseSchema,
  SetOrbProviderConnectionRequestSchema,
  SetOrbProviderPolicyRequestSchema,
  UpdateOrbProviderConnectionRequestSchema,
  WorkspaceOrbProviderParamsSchema,
} from "./orb-providers.js";

/**
 * The endpoints over `orb-providers.ts`. In their own module, so code that imports
 * only the schemas, such as the Thread page, does not carry them
 * (wiki/headless-client.md).
 */

const orbProviderRefusals = [
  { status: 400, schema: OrbProviderInvalidRequestResponseSchema },
  { status: 400, schema: OrbProviderCredentialsRejectedResponseSchema },
  { status: 403, schema: OrbProviderForbiddenResponseSchema },
  { status: 503, schema: OrbProviderUnavailableResponseSchema },
];

/** Saving a connection checks its credentials with the provider. */
const connectionSaveRefusals = [
  ...orbProviderRefusals,
  { status: 429, schema: OrbProviderRateLimitedResponseSchema },
];

const OrbProvidersPersonalPath = "/v1/settings/personal/orb-providers";
const OrbProvidersWorkspacePath =
  "/v1/settings/workspaces/:workspaceSlug/orb-providers";

export const ListPersonalOrbProvidersEndpoint = defineEndpoint({
  id: "orbProviders.personal.list",
  method: "GET",
  path: `${OrbProvidersPersonalPath}`,
  query: OrbProviderListQuerySchema,
  success: OrbProviderListResponseSchema,
  refusals: orbProviderRefusals,
});

export const ListWorkspaceOrbProvidersEndpoint = defineEndpoint({
  id: "orbProviders.workspace.list",
  method: "GET",
  path: `${OrbProvidersWorkspacePath}`,
  params: WorkspaceOrbProviderParamsSchema,
  query: OrbProviderListQuerySchema,
  success: OrbProviderListResponseSchema,
  refusals: orbProviderRefusals,
});

export const SetPersonalOrbProviderConnectionEndpoint = defineEndpoint({
  id: "orbProviders.personal.setConnection",
  method: "PUT",
  path: `${OrbProvidersPersonalPath}/:providerId/connection`,
  params: OrbProviderParamsSchema,
  body: SetOrbProviderConnectionRequestSchema,
  success: OrbProviderListResponseSchema,
  refusals: connectionSaveRefusals,
});

export const SetWorkspaceOrbProviderConnectionEndpoint = defineEndpoint({
  id: "orbProviders.workspace.setConnection",
  method: "PUT",
  path: `${OrbProvidersWorkspacePath}/:providerId/connection`,
  params: Schema.Struct({
    ...WorkspaceOrbProviderParamsSchema.fields,
    ...OrbProviderParamsSchema.fields,
  }),
  body: SetOrbProviderConnectionRequestSchema,
  success: OrbProviderListResponseSchema,
  refusals: connectionSaveRefusals,
});

export const RetryPersonalOrbProviderConnectionEndpoint = defineEndpoint({
  id: "orbProviders.personal.retryConnection",
  method: "POST",
  path: `${OrbProvidersPersonalPath}/:providerId/connection/retry`,
  params: OrbProviderParamsSchema,
  success: OrbProviderListResponseSchema,
  refusals: orbProviderRefusals,
});

export const RetryWorkspaceOrbProviderConnectionEndpoint = defineEndpoint({
  id: "orbProviders.workspace.retryConnection",
  method: "POST",
  path: `${OrbProvidersWorkspacePath}/:providerId/connection/retry`,
  params: Schema.Struct({
    ...WorkspaceOrbProviderParamsSchema.fields,
    ...OrbProviderParamsSchema.fields,
  }),
  success: OrbProviderListResponseSchema,
  refusals: orbProviderRefusals,
});

export const DeletePersonalOrbProviderConnectionEndpoint = defineEndpoint({
  id: "orbProviders.personal.deleteConnection",
  method: "DELETE",
  path: `${OrbProvidersPersonalPath}/:providerId/connection`,
  params: OrbProviderParamsSchema,
  success: OrbProviderListResponseSchema,
  refusals: orbProviderRefusals,
});

export const DeleteWorkspaceOrbProviderConnectionEndpoint = defineEndpoint({
  id: "orbProviders.workspace.deleteConnection",
  method: "DELETE",
  path: `${OrbProvidersWorkspacePath}/:providerId/connection`,
  params: Schema.Struct({
    ...WorkspaceOrbProviderParamsSchema.fields,
    ...OrbProviderParamsSchema.fields,
  }),
  success: OrbProviderListResponseSchema,
  refusals: orbProviderRefusals,
});

export const SetWorkspaceOrbProviderPolicyEndpoint = defineEndpoint({
  id: "orbProviders.workspace.setPolicy",
  method: "PUT",
  path: `${OrbProvidersWorkspacePath}/policy`,
  params: WorkspaceOrbProviderParamsSchema,
  body: SetOrbProviderPolicyRequestSchema,
  success: OrbProviderListResponseSchema,
  refusals: orbProviderRefusals,
});

/**
 * Named connections: a provider a scope can connect more than once
 * (`multipleConnections`), each connection addressed by its ID.
 */
const WorkspaceOrbProviderConnectionParamsSchema = Schema.Struct({
  ...WorkspaceOrbProviderParamsSchema.fields,
  ...OrbProviderConnectionParamsSchema.fields,
});

export const CreatePersonalOrbProviderConnectionEndpoint = defineEndpoint({
  id: "orbProviders.personal.createConnection",
  method: "POST",
  path: `${OrbProvidersPersonalPath}/:providerId/connections`,
  params: OrbProviderParamsSchema,
  body: CreateOrbProviderConnectionRequestSchema,
  success: OrbProviderListResponseSchema,
  refusals: connectionSaveRefusals,
});

export const CreateWorkspaceOrbProviderConnectionEndpoint = defineEndpoint({
  id: "orbProviders.workspace.createConnection",
  method: "POST",
  path: `${OrbProvidersWorkspacePath}/:providerId/connections`,
  params: Schema.Struct({
    ...WorkspaceOrbProviderParamsSchema.fields,
    ...OrbProviderParamsSchema.fields,
  }),
  body: CreateOrbProviderConnectionRequestSchema,
  success: OrbProviderListResponseSchema,
  refusals: connectionSaveRefusals,
});

export const UpdatePersonalOrbProviderConnectionEndpoint = defineEndpoint({
  id: "orbProviders.personal.updateConnection",
  method: "PUT",
  path: `${OrbProvidersPersonalPath}/:providerId/connections/:connectionId`,
  params: OrbProviderConnectionParamsSchema,
  body: UpdateOrbProviderConnectionRequestSchema,
  success: OrbProviderListResponseSchema,
  refusals: connectionSaveRefusals,
});

export const UpdateWorkspaceOrbProviderConnectionEndpoint = defineEndpoint({
  id: "orbProviders.workspace.updateConnection",
  method: "PUT",
  path: `${OrbProvidersWorkspacePath}/:providerId/connections/:connectionId`,
  params: WorkspaceOrbProviderConnectionParamsSchema,
  body: UpdateOrbProviderConnectionRequestSchema,
  success: OrbProviderListResponseSchema,
  refusals: connectionSaveRefusals,
});

export const RetryPersonalOrbProviderNamedConnectionEndpoint = defineEndpoint({
  id: "orbProviders.personal.retryNamedConnection",
  method: "POST",
  path: `${OrbProvidersPersonalPath}/:providerId/connections/:connectionId/retry`,
  params: OrbProviderConnectionParamsSchema,
  success: OrbProviderListResponseSchema,
  refusals: orbProviderRefusals,
});

export const RetryWorkspaceOrbProviderNamedConnectionEndpoint = defineEndpoint({
  id: "orbProviders.workspace.retryNamedConnection",
  method: "POST",
  path: `${OrbProvidersWorkspacePath}/:providerId/connections/:connectionId/retry`,
  params: WorkspaceOrbProviderConnectionParamsSchema,
  success: OrbProviderListResponseSchema,
  refusals: orbProviderRefusals,
});

export const DeletePersonalOrbProviderNamedConnectionEndpoint = defineEndpoint({
  id: "orbProviders.personal.deleteNamedConnection",
  method: "DELETE",
  path: `${OrbProvidersPersonalPath}/:providerId/connections/:connectionId`,
  params: OrbProviderConnectionParamsSchema,
  success: OrbProviderListResponseSchema,
  refusals: orbProviderRefusals,
});

export const DeleteWorkspaceOrbProviderNamedConnectionEndpoint = defineEndpoint(
  {
    id: "orbProviders.workspace.deleteNamedConnection",
    method: "DELETE",
    path: `${OrbProvidersWorkspacePath}/:providerId/connections/:connectionId`,
    params: WorkspaceOrbProviderConnectionParamsSchema,
    success: OrbProviderListResponseSchema,
    refusals: orbProviderRefusals,
  },
);
