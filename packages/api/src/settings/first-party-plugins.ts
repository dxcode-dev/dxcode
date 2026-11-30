import {
  BundledPluginId,
  FirstPartyPluginId,
  ORB_PROVIDER_IDS,
  PluginCapabilityId,
  PluginCredential,
  PluginEnablement,
  PluginProviderId,
  PluginResolution,
  WorkspaceSlug,
} from "@dx/domain";
import { Schema } from "effect";
import { errorResponse, successResponse } from "../http/response.js";

/**
 * Providers a plugin lists (never `fixture`). Only providers with a
 * credential label can be configured by a person or workspace; QuickJS and
 * the Orb providers cannot (Orb providers connect on the Orb Providers page),
 * nor can `dx`, speech the deployment provides from its own upstreams.
 */
export const ConfigurablePluginProviderId = Schema.Literals([
  "exa",
  "quickjs",
  "sarvam",
  "dx",
  ...ORB_PROVIDER_IDS,
]);

export const FirstPartyPluginProviderDataSchema = Schema.Struct({
  id: ConfigurablePluginProviderId,
  displayName: Schema.String,
  capabilities: Schema.Array(PluginCapabilityId),
  credentialLabel: Schema.NullOr(Schema.String),
});

/** A stored configuration; the credential itself is never returned. */
export const FirstPartyPluginConfigurationDataSchema = Schema.Struct({
  providerId: ConfigurablePluginProviderId,
  configuredAt: Schema.String,
});

export const FirstPartyPluginDataSchema = Schema.Struct({
  id: FirstPartyPluginId,
  displayName: Schema.String,
  description: Schema.String,
  capabilities: Schema.Array(PluginCapabilityId),
  /** Always installed and never disabled; only the provider can change. */
  alwaysOn: Schema.Boolean,
  providers: Schema.Array(FirstPartyPluginProviderDataSchema),
  /** This scope's own values. `null` enablement means unset. */
  enablement: Schema.NullOr(PluginEnablement),
  configuration: Schema.NullOr(FirstPartyPluginConfigurationDataSchema),
  /** Values this scope inherits. `workspace` is present only for members viewing personal settings. */
  inherited: Schema.Struct({
    workspace: Schema.NullOr(
      Schema.Struct({
        enablement: Schema.NullOr(PluginEnablement),
        providerId: Schema.NullOr(ConfigurablePluginProviderId),
      }),
    ),
    deployment: Schema.Struct({
      providerId: Schema.NullOr(PluginProviderId),
    }),
  }),
  /** Personal: the viewer's effective result. Workspace: a member with no personal settings. */
  effective: PluginResolution,
  personalOverridesAllowed: Schema.Boolean,
});

export type FirstPartyPluginData = typeof FirstPartyPluginDataSchema.Type;

/**
 * A bundled plugin (`@dx/domain` `BUNDLED_PLUGINS`): one of dx's own
 * features, shaped as a plugin, that a workspace may turn off.
 */
export const BundledPluginDataSchema = Schema.Struct({
  id: BundledPluginId,
  /** The manifest's name, such as `dev.dxcode.artifacts`. */
  name: Schema.String,
  displayName: Schema.String,
  description: Schema.String,
  version: Schema.String,
  /** What it adds to dx, one plain sentence each. */
  adds: Schema.Array(Schema.String),
  /** The workspace's choice; null when it never chose (on). */
  enablement: Schema.NullOr(PluginEnablement),
  /** Whether it is on for this workspace, or for the viewer's. */
  on: Schema.Boolean,
});

export type BundledPluginData = typeof BundledPluginDataSchema.Type;

export const FirstPartyPluginListDataSchema = Schema.Struct({
  scope: Schema.Literals(["personal", "workspace"]),
  canUpdate: Schema.Boolean,
  plugins: Schema.Array(FirstPartyPluginDataSchema),
  /** Only a workspace turns one off; personal pages show its state. */
  bundled: Schema.Array(BundledPluginDataSchema),
});

export type FirstPartyPluginListData =
  typeof FirstPartyPluginListDataSchema.Type;

export const FirstPartyPluginListResponseSchema = successResponse(
  FirstPartyPluginListDataSchema,
);

export const WorkspaceFirstPartyPluginParamsSchema = Schema.Struct({
  workspaceSlug: WorkspaceSlug,
});

export const FirstPartyPluginParamsSchema = Schema.Struct({
  pluginId: Schema.Union([FirstPartyPluginId, BundledPluginId]),
});

export const SetFirstPartyPluginEnablementRequestSchema = Schema.Struct({
  enablement: Schema.NullOr(PluginEnablement),
});

export const SetFirstPartyPluginConfigurationRequestSchema = Schema.Struct({
  providerId: ConfigurablePluginProviderId,
  credential: PluginCredential,
});

export const SetFirstPartyPluginPolicyRequestSchema = Schema.Struct({
  allowPersonalOverrides: Schema.Boolean,
});

export type SetFirstPartyPluginConfigurationRequest =
  typeof SetFirstPartyPluginConfigurationRequestSchema.Type;

export const FirstPartyPluginInvalidRequestResponseSchema = errorResponse(
  "INVALID_PLUGIN_REQUEST",
  "Plugin settings request is invalid.",
);

export const FirstPartyPluginNotInstalledResponseSchema = errorResponse(
  "PLUGIN_NOT_INSTALLED",
  "This plugin is not installed on this deployment.",
);

export const FirstPartyPluginForbiddenResponseSchema = errorResponse(
  "PLUGIN_SETTINGS_FORBIDDEN",
  "This plugin settings action is not permitted.",
);

export const FirstPartyPluginPersonalOverrideDeniedResponseSchema =
  errorResponse(
    "PLUGIN_PERSONAL_OVERRIDE_DENIED",
    "Your workspace decides this plugin's configuration.",
  );

export const FirstPartyPluginUnavailableResponseSchema = errorResponse(
  "PLUGIN_SETTINGS_UNAVAILABLE",
  "Plugin settings are temporarily unavailable.",
);

export const FirstPartyPluginErrorResponseSchema = Schema.Union([
  FirstPartyPluginInvalidRequestResponseSchema,
  FirstPartyPluginNotInstalledResponseSchema,
  FirstPartyPluginForbiddenResponseSchema,
  FirstPartyPluginPersonalOverrideDeniedResponseSchema,
  FirstPartyPluginUnavailableResponseSchema,
]);
