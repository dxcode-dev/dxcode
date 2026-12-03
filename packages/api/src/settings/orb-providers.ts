import {
  ExecutionPauseResumePreserves,
  OrbProviderConnectionStatus,
  OrbProviderCredentialChanges,
  OrbProviderCredentials,
  OrbProviderField,
  OrbProviderId,
  OrbProviderPreparationProgress,
  PluginScope,
  ProjectId,
  RunnerProfileId,
  RunnerResources,
  WorkspaceSlug,
} from "@dx/domain";
import { Schema } from "effect";
import { errorResponse, successResponse } from "../http/response.js";

/** Orb (Execution) providers, from `@dx/domain`'s provider list. */
export { OrbProviderId };

/** A size an account cannot run, with the provider's reason. */
export const OrbUnavailableSizeSchema = Schema.Struct({
  id: RunnerProfileId,
  reason: Schema.String,
});

export type OrbUnavailableSize = typeof OrbUnavailableSizeSchema.Type;

/**
 * Which of a scope's connections of a provider: the provider's own ID for
 * its first connection, generated for each one added beside it.
 */
export const OrbConnectionId = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(64),
  Schema.isPattern(/^[a-z0-9][a-z0-9_-]*$/),
);

export type OrbConnectionId = typeof OrbConnectionId.Type;

/** The name a person gives a connection, such as "E2B Cloud". */
export const OrbConnectionName = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(64),
  Schema.makeFilter((name) =>
    name.trim() === name ? undefined : "Trim the name.",
  ),
);

/**
 * A person's or workspace's own provider account. The credentials are
 * never returned.
 */
export const OrbProviderConnectionDataSchema = Schema.Struct({
  id: OrbConnectionId,
  /** Its name, or the provider's for a connection never named. */
  name: Schema.String,
  /** The sizes it offers, in catalog order. */
  sizes: Schema.Array(RunnerProfileId),
  /**
   * Its credentials' non-secret fields, such as a self-hosted server's API
   * URL, so an edit form can show them. Secret fields are never returned.
   */
  values: Schema.Record(Schema.String, Schema.String),
  /**
   * Sizes its server refused an Orb of for capacity in the last few
   * minutes. The connection still works; room frees up as Orbs pause.
   */
  fullSizes: Schema.Array(RunnerProfileId),
  configuredAt: Schema.String,
  /** The provider account (E2B team, Cloudflare account), once known. */
  account: Schema.NullOr(Schema.String),
  /** Null in the local runtime, which never reaches the provider. */
  status: Schema.NullOr(OrbProviderConnectionStatus),
  /** What preparation is doing; null unless preparing. */
  progress: Schema.NullOr(OrbProviderPreparationProgress),
  /** Why preparation failed; null unless failed. */
  error: Schema.NullOr(Schema.String),
  /**
   * Preparing (or failed to prepare) a new version while new Threads keep
   * using the last ready one.
   */
  updating: Schema.Boolean,
  /**
   * Sizes this account cannot run (its plan refused them), from the
   * version new Threads use; empty until it is ready.
   */
  unavailableSizes: Schema.Array(OrbUnavailableSizeSchema),
});

export type OrbProviderConnectionData =
  typeof OrbProviderConnectionDataSchema.Type;

/** One Orb size a provider offers. */
export const OrbProviderSizeSchema = Schema.Struct({
  id: RunnerProfileId,
  label: Schema.String,
  resources: RunnerResources,
});

export type OrbProviderSize = typeof OrbProviderSizeSchema.Type;

export const OrbProviderDataSchema = Schema.Struct({
  id: OrbProviderId,
  displayName: Schema.String,
  /** One sentence: what connecting this provider takes. */
  description: Schema.String,
  /** The connection form; empty when no one can connect the provider. */
  fields: Schema.Array(OrbProviderField),
  sizes: Schema.Array(OrbProviderSizeSchema),
  pauseResume: Schema.NullOr(ExecutionPauseResumePreserves),
  /** The deployment provides this provider with its own account. */
  deployment: Schema.Boolean,
  /** This scope's first connection; `connections` lists every one. */
  connection: Schema.NullOr(OrbProviderConnectionDataSchema),
  /** The workspace's first connection, shown to a member on the personal page. */
  workspaceConnection: Schema.NullOr(OrbProviderConnectionDataSchema),
  /**
   * The scope can connect the provider more than once, each connection
   * named and offering its own sizes (E2B Cloud beside a self-hosted
   * server). Absent from a Core that predates named connections.
   */
  multipleConnections: Schema.optional(Schema.Boolean),
  /** Every connection of this scope, first one first. */
  connections: Schema.optional(Schema.Array(OrbProviderConnectionDataSchema)),
  /** Every connection of the workspace, on a member's personal page. */
  workspaceConnections: Schema.optional(
    Schema.Array(OrbProviderConnectionDataSchema),
  ),
});

export type OrbProviderData = typeof OrbProviderDataSchema.Type;

/** One provider a Thread can start on, with whose account pays for it. */
export const OrbResolvedProviderSchema = Schema.Struct({
  providerId: OrbProviderId,
  scope: PluginScope,
  account: Schema.NullOr(Schema.String),
  status: OrbProviderConnectionStatus,
  /**
   * The connection a Thread on this account names (`orbConnectionId`);
   * only on scope `personal` or `workspace`.
   */
  connectionId: Schema.optional(OrbConnectionId),
  /**
   * The connection's name, which the Orb picker shows beside its sizes
   * ("Self-hosted Mumbai · a1.medium"); only on scope `personal` or `workspace`.
   */
  connectionName: Schema.optional(Schema.String),
  /** Sizes its server refused for capacity in the last few minutes. */
  fullSizes: Schema.optional(Schema.Array(RunnerProfileId)),
  /**
   * The deployment's own name for its account of this provider, which the
   * Orb picker shows instead of the provider's. Only on scope `deployment`.
   */
  displayName: Schema.optional(Schema.String),
  /** One sentence about that account, such as its limits. */
  description: Schema.optional(Schema.String),
  /**
   * The deployment's account that runs only its own named sizes (sizes
   * with `runsAs`), listed beside any own key for the same provider, which
   * runs the provider's own sizes. Only on scope `deployment`.
   */
  namedSizes: Schema.optional(Schema.Literal(true)),
  /** Sizes this account cannot run; the Orb picker leaves them out. */
  unavailableSizes: Schema.Array(OrbUnavailableSizeSchema),
});

export type OrbResolvedProvider = typeof OrbResolvedProviderSchema.Type;

export const OrbProviderListDataSchema = Schema.Struct({
  scope: Schema.Literals(["personal", "workspace"]),
  canUpdate: Schema.Boolean,
  /** The local runtime ignores personal and workspace connections. */
  localRuntime: Schema.Boolean,
  /**
   * The deployment's own sentence when no Orb can start here (`resolved`
   * is empty), such as a hosted offer whose Orbs aren't set up yet. Absent:
   * the person connects their own provider.
   */
  unavailableNotice: Schema.optional(Schema.String),
  providers: Schema.Array(OrbProviderDataSchema),
  /**
   * Whether members' own connections apply on workspace projects: both the
   * workspace's general plugin flag and its Orb opt-in. Null without a
   * workspace.
   */
  personalKeysOnWorkspaceProjects: Schema.NullOr(
    Schema.Struct({
      allowed: Schema.Boolean,
      /** The general "Members can use their own keys" plugin flag. */
      pluginOverridesAllowed: Schema.Boolean,
      /** The Orb opt-in (default off). */
      executionOverridesAllowed: Schema.Boolean,
    }),
  ),
  /**
   * Providers a new Thread can start on, for the requested project (or a
   * projectless Thread), with whose account pays: one per provider, or one
   * per named connection of it. The person's own connections of a provider
   * come ahead of the workspace's. Empty when the person has no provider:
   * they connect one first.
   */
  resolved: Schema.Array(OrbResolvedProviderSchema),
});

export type OrbProviderListData = typeof OrbProviderListDataSchema.Type;

export const OrbProviderListResponseSchema = successResponse(
  OrbProviderListDataSchema,
);

export const OrbProviderListQuerySchema = Schema.Struct({
  projectId: Schema.optional(ProjectId),
});

export const WorkspaceOrbProviderParamsSchema = Schema.Struct({
  workspaceSlug: WorkspaceSlug,
});

export const OrbProviderParamsSchema = Schema.Struct({
  providerId: OrbProviderId,
});

export const SetOrbProviderConnectionRequestSchema = Schema.Struct({
  credentials: OrbProviderCredentials,
});

export const OrbProviderConnectionParamsSchema = Schema.Struct({
  providerId: OrbProviderId,
  connectionId: OrbConnectionId,
});

/** The sizes a connection offers: at least one, each once. */
const OfferedSizes = Schema.Array(RunnerProfileId).check(
  Schema.makeFilter((sizes) =>
    sizes.length >= 1 &&
    sizes.length <= 32 &&
    new Set(sizes).size === sizes.length
      ? undefined
      : "Offer at least one size, each once.",
  ),
);

/**
 * Adds a connection of a provider that takes several
 * (`multipleConnections`). Without a name it takes the provider's, or a
 * self-hosted server's host; without sizes it offers every size.
 */
export const CreateOrbProviderConnectionRequestSchema = Schema.Struct({
  name: Schema.optional(OrbConnectionName),
  credentials: OrbProviderCredentials,
  sizes: Schema.optional(OfferedSizes),
});

export type CreateOrbProviderConnectionRequest =
  typeof CreateOrbProviderConnectionRequestSchema.Type;

/**
 * Changes a connection. New credentials, or new sizes, prepare it again
 * while its Threads keep running; a new name alone does not. In
 * `credentials`, a secret field left out keeps its saved value, and a
 * non-secret one left out is cleared.
 */
export const UpdateOrbProviderConnectionRequestSchema = Schema.Struct({
  name: Schema.optional(OrbConnectionName),
  credentials: Schema.optional(OrbProviderCredentialChanges),
  sizes: Schema.optional(OfferedSizes),
});

export type UpdateOrbProviderConnectionRequest =
  typeof UpdateOrbProviderConnectionRequestSchema.Type;

export type SetOrbProviderConnectionRequest =
  typeof SetOrbProviderConnectionRequestSchema.Type;

export const SetOrbProviderPolicyRequestSchema = Schema.Struct({
  allowPersonalKeysOnWorkspaceProjects: Schema.Boolean,
});

export const OrbProviderInvalidRequestResponseSchema = errorResponse(
  "INVALID_ORB_PROVIDER_REQUEST",
  "Orb provider request is invalid.",
);

/** The provider refused the credentials; `detail` says what to fix. */
export const OrbProviderCredentialsRejectedResponseSchema = Schema.Struct({
  status: Schema.Literal("error"),
  data: Schema.Struct({
    code: Schema.Literal("ORB_PROVIDER_CREDENTIALS_REJECTED"),
    message: Schema.Literal("The provider rejected these credentials."),
    requestId: Schema.String,
    detail: Schema.optional(Schema.String),
  }),
});

export const OrbProviderForbiddenResponseSchema = errorResponse(
  "ORB_PROVIDER_SETTINGS_FORBIDDEN",
  "This Orb provider settings action is not permitted.",
);

export const OrbProviderUnavailableResponseSchema = errorResponse(
  "ORB_PROVIDER_SETTINGS_UNAVAILABLE",
  "Orb provider settings are temporarily unavailable.",
);

/**
 * Saving a connection checks its credentials with the provider, so each
 * person may save only so many an hour (#2623).
 */
export const OrbProviderRateLimitedResponseSchema = errorResponse(
  "ORB_PROVIDER_RATE_LIMITED",
  "Too many Orb provider connection attempts. Try again later.",
);

export const OrbProviderErrorResponseSchema = Schema.Union([
  OrbProviderInvalidRequestResponseSchema,
  OrbProviderCredentialsRejectedResponseSchema,
  OrbProviderForbiddenResponseSchema,
  OrbProviderUnavailableResponseSchema,
]);
