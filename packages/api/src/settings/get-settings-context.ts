import { BundledPluginId, PluginProviderId, PluginScope } from "@dx/domain";
import { Schema } from "effect";
import { errorResponse, successResponse } from "../http/response.js";

export {
  type SettingsFieldError,
  SettingsFieldErrorSchema,
} from "./field-error.js";

import { defineEndpoint } from "../http/endpoint.js";
import { SettingsFieldErrorSchema } from "./field-error.js";
import { WorkspaceProfileDataSchema } from "./workspace-profile.js";

export const SettingsWorkspaceDataSchema = WorkspaceProfileDataSchema;

/** The Speech provider dictation resolves to for this user right now. */
export const DictationProviderDataSchema = Schema.Struct({
  providerId: PluginProviderId,
  displayName: Schema.String,
  scope: PluginScope,
});

export type DictationProviderData = typeof DictationProviderDataSchema.Type;

export const PersonalSettingsContextDataSchema = Schema.Struct({
  activeScope: Schema.Literal("personal"),
  workspace: Schema.optional(SettingsWorkspaceDataSchema),
  /** Derived from Speech plugin resolution; present with `dictation`. */
  dictationAvailable: Schema.optional(Schema.Boolean),
  dictation: Schema.optional(DictationProviderDataSchema),
  /** The deployment's Portal domain; absent when Portals are off. */
  portalDomain: Schema.optional(Schema.String),
  /**
   * The deployment's mail domain; absent when mail is off, so no Inbox or
   * Project email settings appear (wiki/agent-mail.md).
   */
  mailDomain: Schema.optional(Schema.String),
  /**
   * The deployment has Workers AI's Clef Flash, so the composer may show
   * its quick actions row.
   */
  composerQuickActions: Schema.optional(Schema.Boolean),
  /**
   * The deployment turned Huddle on (it has a RealtimeKit app). Absent, the
   * app shows no huddles.
   */
  huddle: Schema.optional(Schema.Boolean),
  /**
   * The deployment has Spaces on (`DX_SPACES_ENABLED`). Absent, the app
   * shows no Space, New Space, or Space setting anywhere.
   */
  spaces: Schema.optional(Schema.Boolean),
  /**
   * The person turned the `server-transcript` experimental feature on, so
   * the web compares Core's transcript items with its own. Absent, the web
   * loads none of that code and reads no experimental features for it.
   */
  serverTranscript: Schema.optional(Schema.Boolean),
  /**
   * The person turned the `new-shell` experimental feature on, so the
   * product shell draws the dock. Absent, the web draws today's shell and
   * loads none of the dock's code.
   */
  newShell: Schema.optional(Schema.Boolean),
  /**
   * Bundled plugins the person's workspace turned off, whose places (a
   * dock link, a page, a Thread panel, link previews) the app leaves out.
   * Absent when every one is on.
   */
  pluginsOff: Schema.optional(Schema.Array(BundledPluginId)),
});

export const WorkspaceSettingsContextDataSchema = Schema.Struct({
  activeScope: Schema.Literal("workspace"),
  workspace: SettingsWorkspaceDataSchema,
  dictationAvailable: Schema.optional(Schema.Boolean),
  portalDomain: Schema.optional(Schema.String),
  mailDomain: Schema.optional(Schema.String),
  composerQuickActions: Schema.optional(Schema.Boolean),
  huddle: Schema.optional(Schema.Boolean),
  spaces: Schema.optional(Schema.Boolean),
  serverTranscript: Schema.optional(Schema.Boolean),
  newShell: Schema.optional(Schema.Boolean),
  pluginsOff: Schema.optional(Schema.Array(BundledPluginId)),
});

export const SettingsContextDataSchema = Schema.Union([
  PersonalSettingsContextDataSchema,
  WorkspaceSettingsContextDataSchema,
]);

export const GetSettingsContextResponseSchema = successResponse(
  SettingsContextDataSchema,
);

const GetSettingsContextInvalidRequestResponseSchema = Schema.Struct({
  status: Schema.Literal("error"),
  data: Schema.Struct({
    code: Schema.Literal("INVALID_SETTINGS_SCOPE"),
    message: Schema.Literal("Settings scope validation failed."),
    requestId: Schema.String,
    fieldErrors: Schema.Array(SettingsFieldErrorSchema),
  }),
});

export const GetSettingsContextForbiddenResponseSchema = errorResponse(
  "SETTINGS_SCOPE_FORBIDDEN",
  "The settings scope is unavailable for this user.",
);

export const GetSettingsContextPersistenceUnavailableResponseSchema =
  errorResponse(
    "PERSISTENCE_UNAVAILABLE",
    "Settings are temporarily unavailable.",
  );

export const GetSettingsContextErrorResponseSchema = Schema.Union([
  GetSettingsContextInvalidRequestResponseSchema,
  GetSettingsContextForbiddenResponseSchema,
  GetSettingsContextPersistenceUnavailableResponseSchema,
]);

export type SettingsWorkspaceData = typeof SettingsWorkspaceDataSchema.Type;
export type SettingsContextData = typeof SettingsContextDataSchema.Type;
export type GetSettingsContextResponse =
  typeof GetSettingsContextResponseSchema.Encoded;
export type GetSettingsContextInvalidRequestResponse =
  typeof GetSettingsContextInvalidRequestResponseSchema.Type;
export type GetSettingsContextForbiddenResponse =
  typeof GetSettingsContextForbiddenResponseSchema.Type;

/** `GET /v1/settings/personal`: who the caller is in Settings and where. */
export const GetSettingsContextEndpoint = defineEndpoint({
  id: "settings.context.get",
  method: "GET",
  path: "/v1/settings/personal",
  success: GetSettingsContextResponseSchema,
  refusals: [
    { status: 403, schema: GetSettingsContextForbiddenResponseSchema },
    {
      status: 503,
      schema: GetSettingsContextPersistenceUnavailableResponseSchema,
    },
  ],
});
