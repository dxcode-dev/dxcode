import { WorkspaceSlug } from "@dx/domain";
import { Schema } from "effect";
import { defineEndpoint } from "../http/endpoint.js";
import {
  CreatePluginTriggerRequestSchema,
  CreatePluginTriggerResponseSchema,
  ListPluginTriggersResponseSchema,
  PluginTriggerConflictResponseSchema,
  PluginTriggerDeliveryParamsSchema,
  PluginTriggerForbiddenResponseSchema,
  PluginTriggerLimitResponseSchema,
  PluginTriggerNotFoundResponseSchema,
  PluginTriggerParamsSchema,
  PluginTriggersBrowserSessionRequiredResponseSchema,
  PluginTriggersInvalidRequestResponseSchema,
  PluginTriggersPolicyDeniedResponseSchema,
  PluginTriggersScopeForbiddenResponseSchema,
  PluginTriggersUnavailableResponseSchema,
  RetryPluginTriggerDeliveryResponseSchema,
  RevokePluginTriggerResponseSchema,
  RotatePluginTriggerResponseSchema,
  UpdatePluginTriggerStateRequestSchema,
  UpdatePluginTriggerStateResponseSchema,
} from "./plugin-triggers.js";

/**
 * The endpoints over `plugin-triggers.ts`. In their own module, so code that imports
 * only the schemas, such as the Thread page, does not carry them
 * (wiki/headless-client.md).
 */

const pluginTriggerRefusals = [
  { status: 400, schema: PluginTriggersInvalidRequestResponseSchema },
  { status: 404, schema: PluginTriggerNotFoundResponseSchema },
  { status: 403, schema: PluginTriggerForbiddenResponseSchema },
  { status: 403, schema: PluginTriggersPolicyDeniedResponseSchema },
  { status: 409, schema: PluginTriggerLimitResponseSchema },
  { status: 409, schema: PluginTriggerConflictResponseSchema },
  { status: 403, schema: PluginTriggersBrowserSessionRequiredResponseSchema },
  { status: 403, schema: PluginTriggersScopeForbiddenResponseSchema },
  { status: 503, schema: PluginTriggersUnavailableResponseSchema },
];
const PluginTriggersPath = "/v1/settings/personal/triggers";

/** `rotate` and delivery `retry` take an empty JSON object. */
export const PluginTriggerEmptyRequestSchema = Schema.Struct({});

export const ListPluginTriggersEndpoint = defineEndpoint({
  id: "pluginTriggers.list",
  method: "GET",
  path: PluginTriggersPath,
  success: ListPluginTriggersResponseSchema,
  refusals: pluginTriggerRefusals,
});

export const CreatePluginTriggerEndpoint = defineEndpoint({
  id: "pluginTriggers.create",
  method: "POST",
  path: PluginTriggersPath,
  body: CreatePluginTriggerRequestSchema,
  success: CreatePluginTriggerResponseSchema,
  successStatus: 201,
  refusals: pluginTriggerRefusals,
});

export const UpdatePluginTriggerStateEndpoint = defineEndpoint({
  id: "pluginTriggers.updateState",
  method: "PATCH",
  path: `${PluginTriggersPath}/:triggerId`,
  params: PluginTriggerParamsSchema,
  body: UpdatePluginTriggerStateRequestSchema,
  success: UpdatePluginTriggerStateResponseSchema,
  refusals: pluginTriggerRefusals,
});

export const RotatePluginTriggerEndpoint = defineEndpoint({
  id: "pluginTriggers.rotate",
  method: "POST",
  path: `${PluginTriggersPath}/:triggerId/rotate`,
  params: PluginTriggerParamsSchema,
  body: PluginTriggerEmptyRequestSchema,
  success: RotatePluginTriggerResponseSchema,
  refusals: pluginTriggerRefusals,
});

export const RevokePluginTriggerEndpoint = defineEndpoint({
  id: "pluginTriggers.revoke",
  method: "DELETE",
  path: `${PluginTriggersPath}/:triggerId`,
  params: PluginTriggerParamsSchema,
  success: RevokePluginTriggerResponseSchema,
  refusals: pluginTriggerRefusals,
});

export const RetryPluginTriggerDeliveryEndpoint = defineEndpoint({
  id: "pluginTriggers.retryDelivery",
  method: "POST",
  path: `${PluginTriggersPath}/:triggerId/deliveries/:deliveryId/retry`,
  params: PluginTriggerDeliveryParamsSchema,
  body: PluginTriggerEmptyRequestSchema,
  success: RetryPluginTriggerDeliveryResponseSchema,
  refusals: pluginTriggerRefusals,
});

// ─── A workspace's triggers: its admins (`integrations:manage`) manage them ───

const WorkspacePluginTriggersPath =
  "/v1/settings/workspaces/:workspaceSlug/triggers";

export const WorkspacePluginTriggersParamsSchema = Schema.Struct({
  workspaceSlug: WorkspaceSlug,
});

export const WorkspacePluginTriggerParamsSchema = Schema.Struct({
  ...WorkspacePluginTriggersParamsSchema.fields,
  ...PluginTriggerParamsSchema.fields,
});

export const WorkspacePluginTriggerDeliveryParamsSchema = Schema.Struct({
  ...WorkspacePluginTriggersParamsSchema.fields,
  ...PluginTriggerDeliveryParamsSchema.fields,
});

export const ListWorkspacePluginTriggersEndpoint = defineEndpoint({
  id: "pluginTriggers.workspace.list",
  method: "GET",
  path: WorkspacePluginTriggersPath,
  params: WorkspacePluginTriggersParamsSchema,
  success: ListPluginTriggersResponseSchema,
  refusals: pluginTriggerRefusals,
});

export const CreateWorkspacePluginTriggerEndpoint = defineEndpoint({
  id: "pluginTriggers.workspace.create",
  method: "POST",
  path: WorkspacePluginTriggersPath,
  params: WorkspacePluginTriggersParamsSchema,
  body: CreatePluginTriggerRequestSchema,
  success: CreatePluginTriggerResponseSchema,
  successStatus: 201,
  refusals: pluginTriggerRefusals,
});

export const UpdateWorkspacePluginTriggerStateEndpoint = defineEndpoint({
  id: "pluginTriggers.workspace.updateState",
  method: "PATCH",
  path: `${WorkspacePluginTriggersPath}/:triggerId`,
  params: WorkspacePluginTriggerParamsSchema,
  body: UpdatePluginTriggerStateRequestSchema,
  success: UpdatePluginTriggerStateResponseSchema,
  refusals: pluginTriggerRefusals,
});

export const RotateWorkspacePluginTriggerEndpoint = defineEndpoint({
  id: "pluginTriggers.workspace.rotate",
  method: "POST",
  path: `${WorkspacePluginTriggersPath}/:triggerId/rotate`,
  params: WorkspacePluginTriggerParamsSchema,
  body: PluginTriggerEmptyRequestSchema,
  success: RotatePluginTriggerResponseSchema,
  refusals: pluginTriggerRefusals,
});

export const RevokeWorkspacePluginTriggerEndpoint = defineEndpoint({
  id: "pluginTriggers.workspace.revoke",
  method: "DELETE",
  path: `${WorkspacePluginTriggersPath}/:triggerId`,
  params: WorkspacePluginTriggerParamsSchema,
  success: RevokePluginTriggerResponseSchema,
  refusals: pluginTriggerRefusals,
});

export const RetryWorkspacePluginTriggerDeliveryEndpoint = defineEndpoint({
  id: "pluginTriggers.workspace.retryDelivery",
  method: "POST",
  path: `${WorkspacePluginTriggersPath}/:triggerId/deliveries/:deliveryId/retry`,
  params: WorkspacePluginTriggerDeliveryParamsSchema,
  body: PluginTriggerEmptyRequestSchema,
  success: RetryPluginTriggerDeliveryResponseSchema,
  refusals: pluginTriggerRefusals,
});
