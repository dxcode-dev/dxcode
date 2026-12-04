import {
  MAX_PLUGIN_INSTALL_SECRET_CHARS,
  McpServerEndpoint,
  McpServerId,
  PLUGIN_PERMISSIONS,
  PLUGIN_SETTING_COLUMN_TYPE_NAMES,
  PLUGIN_SETTING_TYPE_NAMES,
  PluginBundleCode,
  PluginBundleManifest,
  PluginBundleSkipped,
  PluginBundleSource,
  PluginId,
  PluginIntegrity,
  PluginSettingValueShape,
  SkillId,
  Timestamp,
} from "@dx/domain";
import { Schema } from "effect";
import { errorResponse, successResponse } from "../http/response.js";
import { PluginIconSetSchema } from "./plugin-icons.js";

/** A skill a plugin bundle installed into the Skills store. */
export const PluginBundleSkillDataSchema = Schema.Struct({
  id: SkillId,
  name: Schema.String,
  enabled: Schema.Boolean,
});

/** An MCP server a plugin bundle installed into the MCP server store. */
export const PluginBundleMcpServerDataSchema = Schema.Struct({
  id: McpServerId,
  name: Schema.String,
  endpoint: McpServerEndpoint,
  /** Whether at least one of its tools is discovered and approved. */
  reviewed: Schema.Boolean,
});

/** A local MCP server of the bundle: dxd runs it in each Thread's Orb. */
export const PluginBundleLocalMcpServerDataSchema = Schema.Struct({
  name: Schema.String,
  /** Its command line, with `${PLUGIN_ROOT}` and `${PLUGIN_DATA}` unexpanded. */
  command: Schema.String,
});

/**
 * A verified `plugin.sig`: the signer's key, and who that is as far as dx
 * can prove: the viewer's own Signing Keys key, the publisher domain the
 * plugin's name claims when it lists the key, or only the key.
 */
export const PluginSignatureDataSchema = Schema.Struct({
  fingerprint: Schema.String,
  publicKey: Schema.String,
  signer: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("you") }),
    Schema.Struct({
      kind: Schema.Literal("publisher"),
      domain: Schema.String,
    }),
    Schema.Struct({ kind: Schema.Literal("key") }),
  ]),
});

export type PluginSignatureData = typeof PluginSignatureDataSchema.Type;

/**
 * The icon set's files as `data:` URLs by hash, so the install review
 * draws them before they are stored.
 */
const PreviewIconFiles = Schema.optional(
  Schema.Record(Schema.String, Schema.String),
);
export const PluginBundleDataSchema = Schema.Struct({
  id: PluginId,
  scope: Schema.Literals(["personal", "workspace"]),
  name: Schema.String,
  displayName: Schema.String,
  description: Schema.String,
  version: Schema.optional(Schema.String),
  /** The plugin's icon as a `data:` URL, sanitized when it is an SVG. */
  icon: Schema.optional(Schema.String),
  /** Its icon files by hash, served at `/v1/plugins/icons/<hash>`. */
  iconSet: Schema.optional(PluginIconSetSchema),
  enabled: Schema.Boolean,
  source: PluginBundleSource,
  integrity: PluginIntegrity,
  skills: Schema.Array(PluginBundleSkillDataSchema),
  mcpServers: Schema.Array(PluginBundleMcpServerDataSchema),
  /** dx's code layer and what it may reach, when the plugin has code. */
  code: Schema.optional(PluginBundleCode),
  localMcpServers: Schema.Array(PluginBundleLocalMcpServerDataSchema),
  skipped: Schema.Array(PluginBundleSkipped),
  /**
   * A personal plugin that a workspace of this person also installs: paused
   * while the workspace provides it, or running in place of the workspace's
   * copy when the workspace allows personal plugin overrides.
   */
  overlap: Schema.optional(
    Schema.Struct({
      kind: Schema.Literals(["paused", "replacing"]),
      workspaceName: Schema.String,
    }),
  ),
  /** Whether an open share link shares this install. */
  shared: Schema.optional(Schema.Boolean),
  /** The active version's verified signature, when it is signed. */
  signature: Schema.optional(PluginSignatureDataSchema),
  installedAt: Timestamp,
  updatedAt: Timestamp,
});

export type PluginBundleData = typeof PluginBundleDataSchema.Type;

/**
 * A new share link. The token is shown once: dx keeps only its hash.
 * `url` opens the Plugins page, which reviews and installs the plugin.
 */
export const CreatePluginShareLinkResponseSchema = successResponse(
  Schema.Struct({
    linkId: Schema.String,
    token: Schema.String,
    url: Schema.String,
  }),
);

export const RevokePluginShareLinksResponseSchema = successResponse(
  Schema.Struct({ revoked: Schema.Number }),
);

export const PluginBundleChangeSchema = Schema.Literals([
  "added",
  "changed",
  "removed",
  "unchanged",
]);

/** One kind of grant an update adds to or drops from the reviewed version. */
export const PluginPermissionChangeSchema = Schema.Struct({
  permission: Schema.Literals(PLUGIN_PERMISSIONS),
  added: Schema.Array(Schema.String),
  removed: Schema.Array(Schema.String),
});

export type PluginPermissionChange = typeof PluginPermissionChangeSchema.Type;

/**
 * A plugin install or update dx proposed from a Thread, waiting for a person
 * who could install it themselves. Approving installs the pinned commit.
 */
/**
 * Settings running on the installed version's default that the new
 * version leaves with no value: the update saves that default as the
 * install's own value, so the code keeps reading it. Each with the value
 * kept, in full. Example: `{ key: "awsRoleArn", label: "AWS role",
 * value: "arn:aws:iam::…" }` when 1.6.0 empties a default 1.4.0 ran on.
 * Only someone who may change the plugin sees an update's review.
 */
const PluginSettingsKeptSchema = Schema.optional(
  Schema.Array(
    Schema.Struct({
      key: Schema.String,
      label: Schema.String,
      value: Schema.String,
    }),
  ),
);

/**
 * Settings with a value today that the update leaves empty and cannot
 * keep, because the new type refuses the value: each needs a value after
 * updating. Each with what it reads today, when that is text, a number, or
 * a switch. Example: `{ key: "limit", label: "Limit", previous: "3" }` when
 * a number setting becomes text with no default.
 */
const PluginSettingsLosingValuesSchema = Schema.optional(
  Schema.Array(
    Schema.Struct({
      key: Schema.String,
      label: Schema.String,
      previous: Schema.optional(Schema.String),
    }),
  ),
);

export const PluginProposalDataSchema = Schema.Struct({
  id: Schema.String,
  change: Schema.Literals(["new", "update"]),
  name: Schema.String,
  /** The installed plugin an update replaces. */
  pluginId: Schema.optional(PluginId),
  source: PluginBundleSource,
  integrity: PluginIntegrity,
  manifest: PluginBundleManifest,
  iconFiles: PreviewIconFiles,
  /**
   * Secrets approving it moves out of Secrets & Env Vars into the install,
   * as the install and update reviews list them.
   */
  movingSecrets: Schema.optional(Schema.Array(Schema.String)),
  /**
   * Secrets it copies into the install but leaves in Secrets & Env Vars,
   * because another plugin there still reads them, so Thread commands still
   * receive them: each with the plugins that read it.
   */
  keptSecrets: Schema.optional(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        readBy: Schema.Array(Schema.String),
      }),
    ),
  ),
  /**
   * An update only: what it does to the install's settings, as the update
   * review lists them, read when the proposal is listed.
   */
  settingsKept: PluginSettingsKeptSchema,
  settingsLosingValues: PluginSettingsLosingValuesSchema,
  /** An update only: what it changes, as the update review shows it. */
  permissions: Schema.optional(
    Schema.Struct({
      widens: Schema.Boolean,
      changes: Schema.Array(PluginPermissionChangeSchema),
    }),
  ),
  skills: Schema.optional(
    Schema.Array(
      Schema.Struct({ name: Schema.String, change: PluginBundleChangeSchema }),
    ),
  ),
  mcpServers: Schema.optional(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        endpoint: Schema.optional(Schema.String),
        command: Schema.optional(Schema.String),
        change: PluginBundleChangeSchema,
        credentialsCleared: Schema.Boolean,
      }),
    ),
  ),
  /** Why the agent proposed it, in its words. */
  note: Schema.String,
  threadId: Schema.String,
  threadTitle: Schema.optional(Schema.String),
  createdAt: Timestamp,
});

export type PluginProposalData = typeof PluginProposalDataSchema.Type;

export const PluginProposalParamsSchema = Schema.Struct({
  proposalId: Schema.String.check(Schema.isPattern(/^apr_[0-9a-f-]{36}$/)),
});

export const ApprovePluginProposalRequestSchema = Schema.Struct({
  /** The integrity the reviewer saw; approval fails if it changed. */
  reviewedIntegrity: PluginIntegrity,
});

export const DecidePluginProposalResponseSchema = successResponse(
  Schema.Struct({
    proposalId: Schema.String,
    status: Schema.Literals(["approved", "rejected"]),
  }),
);

export const ListPluginBundlesResponseSchema = successResponse(
  Schema.Struct({
    items: Schema.Array(PluginBundleDataSchema),
    canMutate: Schema.Boolean,
    /**
     * Workspace lists only: the "allow personal plugin overrides" policy,
     * which lets members run their own copy instead of the workspace's.
     */
    personalOverridesAllowed: Schema.optional(Schema.Boolean),
    /**
     * Workspace lists only: whether plugins a project's repository carries
     * in `.agents/plugins` load in its Threads.
     */
    repositoryPluginsAllowed: Schema.optional(Schema.Boolean),
    /** Pending agent proposals; only for people who could decide them. */
    proposals: Schema.optional(Schema.Array(PluginProposalDataSchema)),
  }),
);

/** Changes the workspace's plugin policies; an absent field stays as is. */
export const SetPluginBundlePolicyRequestSchema = Schema.Struct({
  allowPersonalOverrides: Schema.optional(Schema.Boolean),
  allowRepositoryPlugins: Schema.optional(Schema.Boolean),
});

export type SetPluginBundlePolicyRequest =
  typeof SetPluginBundlePolicyRequestSchema.Type;

export type PluginBundleListData =
  typeof ListPluginBundlesResponseSchema.Type.data;

export const PluginBundlePreviewDataSchema = Schema.Struct({
  manifest: PluginBundleManifest,
  iconFiles: PreviewIconFiles,
  source: PluginBundleSource,
  integrity: PluginIntegrity,
  /** Reasons the bundle cannot be installed in this scope. */
  conflicts: Schema.Array(Schema.String),
  /** Its verified signature; an invalid one is listed as a conflict. */
  signature: Schema.optional(PluginSignatureDataSchema),
  /**
   * Secrets this version marks as the install's own that Secrets & Env Vars
   * hold at the install's scope. Installing it moves them into the install,
   * so Thread commands stop receiving them; the review says so.
   */
  movingSecrets: Schema.optional(Schema.Array(Schema.String)),
  /**
   * Secrets it copies into the install but leaves in Secrets & Env Vars,
   * because another plugin there still reads them, so Thread commands still
   * receive them: each with the plugins that read it.
   */
  keptSecrets: Schema.optional(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        readBy: Schema.Array(Schema.String),
      }),
    ),
  ),
});

export type PluginBundlePreviewData = typeof PluginBundlePreviewDataSchema.Type;

export const PreviewPluginBundleResponseSchema = successResponse(
  PluginBundlePreviewDataSchema,
);

/** A new version of an installed bundle and what installing it changes. */
export const PluginBundleUpdatePreviewDataSchema = Schema.Struct({
  ...PluginBundlePreviewDataSchema.fields,
  upToDate: Schema.Boolean,
  /**
   * What the new version changes in the grants reviewed at install. When it
   * widens them, updating needs `acceptPermissions`.
   */
  permissions: Schema.Struct({
    widens: Schema.Boolean,
    changes: Schema.Array(PluginPermissionChangeSchema),
  }),
  settingsKept: PluginSettingsKeptSchema,
  settingsLosingValues: PluginSettingsLosingValuesSchema,
  skills: Schema.Array(
    Schema.Struct({ name: Schema.String, change: PluginBundleChangeSchema }),
  ),
  mcpServers: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      /** A remote server's URL. */
      endpoint: Schema.optional(Schema.String),
      /** A local server's command line. */
      command: Schema.optional(Schema.String),
      change: PluginBundleChangeSchema,
      /** The server moves to another origin, so its secrets are deleted. */
      credentialsCleared: Schema.Boolean,
    }),
  ),
});

export type PluginBundleUpdatePreviewData =
  typeof PluginBundleUpdatePreviewDataSchema.Type;

export const PreviewPluginBundleUpdateResponseSchema = successResponse(
  PluginBundleUpdatePreviewDataSchema,
);

/**
 * Installed plugins whose source has a newer version: only those dx could
 * check. A plugin missing from the list could not be checked.
 */
export const ListPluginBundleUpdatesResponseSchema = successResponse(
  Schema.Struct({
    items: Schema.Array(
      Schema.Struct({ pluginId: PluginId, available: Schema.Boolean }),
    ),
  }),
);

export type PluginBundleUpdatesData =
  typeof ListPluginBundleUpdatesResponseSchema.Type.data;

export const UpdatePluginBundleSourceResponseSchema = successResponse(
  PluginBundleDataSchema,
);

export const InstallPluginBundleResponseSchema = successResponse(
  PluginBundleDataSchema,
);

export const PluginBundleParamsSchema = Schema.Struct({ pluginId: PluginId });

export const UpdatePluginBundleRequestSchema = Schema.Struct({
  enabled: Schema.Boolean,
});

export const UpdatePluginBundleResponseSchema = successResponse(
  PluginBundleDataSchema,
);

/**
 * A setting's value: one shape, `PluginSettingValue` in @dxcode/plugin-api,
 * which the plugin's code reads too. Each type's rules on top of it are
 * `PLUGIN_SETTING_TYPES` in @dx/domain.
 */
const PluginSettingValue = PluginSettingValueShape;

/** A value a setting may take, as Settings offers it: a Project and its name. */
export const PluginSettingOptionSchema = Schema.Struct({
  value: Schema.String,
  label: Schema.String,
});

/**
 * One install-time setting a plugin's code declares, with its value. Its
 * type's rules are `PLUGIN_SETTING_TYPES` in @dx/domain.
 */
export const PluginBundleSettingDataSchema = Schema.Struct({
  key: Schema.String,
  label: Schema.String,
  type: Schema.Literals(PLUGIN_SETTING_TYPE_NAMES),
  required: Schema.Boolean,
  default: Schema.optional(PluginSettingValue),
  /** The value the install saved; absent when it uses the default. */
  value: Schema.optional(PluginSettingValue),
  /**
   * For a type that names a dx object (`project`): the values the install
   * can reach today, each with what Settings shows for it.
   */
  options: Schema.optional(Schema.Array(PluginSettingOptionSchema)),
  /** For a `list`: its columns, each with its type and choices. */
  columns: Schema.optional(
    Schema.Array(
      Schema.Struct({
        key: Schema.String,
        label: Schema.String,
        type: Schema.Literals(PLUGIN_SETTING_COLUMN_TYPE_NAMES),
        options: Schema.optional(Schema.Array(PluginSettingOptionSchema)),
      }),
    ),
  ),
  /**
   * For a `list`: one row per place, the places the plugin listed first,
   * then any it no longer lists that still hold values (`listed: false`).
   */
  rows: Schema.optional(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        name: Schema.String,
        private: Schema.Boolean,
        listed: Schema.Boolean,
      }),
    ),
  ),
  /** For a `list`: the plugin did not list its places just now. */
  placesUnavailable: Schema.optional(Schema.Boolean),
  /**
   * The viewer may not change the plugin, so the setting's value, default,
   * choices, and places are left out: only its key, label, and type.
   */
  restricted: Schema.optional(Schema.Boolean),
  /** For a restricted `list`: how many rows it holds. */
  count: Schema.optional(Schema.Number),
});

export type PluginBundleSettingData = typeof PluginBundleSettingDataSchema.Type;

export const PluginBundleSettingsResponseSchema = successResponse(
  Schema.Struct({ settings: Schema.Array(PluginBundleSettingDataSchema) }),
);

/** New values by key; null clears a value back to its default. */
export const UpdatePluginBundleSettingsRequestSchema = Schema.Struct({
  values: Schema.Record(Schema.String, Schema.NullOr(PluginSettingValue)),
});

/**
 * Where else a secret the install holds itself is set, so Thread commands
 * there still receive it: a workspace's, a Project's, or the viewer's own
 * personal secret of the same name.
 */
export const PluginBundleSecretExposureSchema = Schema.Struct({
  scope: Schema.Literals(["workspace", "project", "personal"]),
  /** The workspace's or Project's name, for the warning. */
  name: Schema.optional(Schema.String),
  /** The Project, so Settings can link to its secrets. */
  projectId: Schema.optional(Schema.String),
  /** Other plugins at that scope that still read it there. */
  readBy: Schema.optional(Schema.Array(Schema.String)),
});

export type PluginBundleSecretExposure =
  typeof PluginBundleSecretExposureSchema.Type;

/**
 * A secret the plugin's manifest marks as its install's own, without its
 * value: whether one is stored, and where else the name is set.
 */
export const PluginBundleSecretDataSchema = Schema.Struct({
  name: Schema.String,
  /** `install`: its code writes it. `admin`: someone enters it here. */
  from: Schema.Literals(["install", "admin"]),
  set: Schema.Boolean,
  /**
   * A value the install still holds under a name its version no longer
   * marks: nothing reads it, and only Clear applies.
   */
  unused: Schema.optional(Schema.Boolean),
  updatedAt: Schema.optional(Schema.String),
  /** Every other place the name is set; empty when none. */
  alsoSet: Schema.Array(PluginBundleSecretExposureSchema),
});

export type PluginBundleSecretData = typeof PluginBundleSecretDataSchema.Type;

export const PluginBundleSecretsResponseSchema = successResponse(
  Schema.Struct({ secrets: Schema.Array(PluginBundleSecretDataSchema) }),
);

export const PluginBundleSecretParamsSchema = Schema.Struct({
  pluginId: PluginId,
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
});

/** A new value for a secret an admin enters; write-only. */
export const SetPluginBundleSecretRequestSchema = Schema.Struct({
  value: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(MAX_PLUGIN_INSTALL_SECRET_CHARS),
  ),
});

export const RemovePluginBundleResponseSchema = successResponse(
  Schema.Struct({ removedPluginId: PluginId }),
);

/** The bundle or request was refused; `message` says why. */
export const PluginBundleRejectedResponseSchema = Schema.Struct({
  status: Schema.Literal("error"),
  data: Schema.Struct({
    code: Schema.Literal("PLUGIN_BUNDLE_REJECTED"),
    message: Schema.String,
    requestId: Schema.String,
  }),
});

export const PluginBundleSourceUnavailableResponseSchema = Schema.Struct({
  status: Schema.Literal("error"),
  data: Schema.Struct({
    code: Schema.Literal("PLUGIN_BUNDLE_SOURCE_UNAVAILABLE"),
    message: Schema.String,
    requestId: Schema.String,
  }),
});

export const PluginBundlesForbiddenResponseSchema = errorResponse(
  "SETTINGS_SCOPE_FORBIDDEN",
  "The settings scope is unavailable for this user.",
);

/** Entering or deleting an install secret takes a person in a browser. */
export const PluginSecretBrowserSessionRequiredResponseSchema = errorResponse(
  "BROWSER_SESSION_REQUIRED",
  "A browser session is required to change a plugin's secrets.",
);

export const PluginBundleNotFoundResponseSchema = errorResponse(
  "PLUGIN_NOT_FOUND",
  "Plugin not found.",
);

export const PluginProposalDecidedResponseSchema = errorResponse(
  "PLUGIN_PROPOSAL_DECIDED",
  "This proposal was already decided.",
);

export const PluginBundleIntegrityConflictResponseSchema = errorResponse(
  "PLUGIN_INTEGRITY_CONFLICT",
  "The plugin changed since you reviewed it. Preview it again.",
);

export const PluginBundlesUnavailableResponseSchema = errorResponse(
  "PLUGINS_UNAVAILABLE",
  "Plugins are temporarily unavailable.",
);

export const PluginCatalogNotFoundResponseSchema = errorResponse(
  "PLUGIN_CATALOG_NOT_FOUND",
  "Catalog not found.",
);

export const PluginBundlesErrorResponseSchema = Schema.Union([
  PluginBundleRejectedResponseSchema,
  PluginBundleSourceUnavailableResponseSchema,
  PluginBundlesForbiddenResponseSchema,
  PluginBundleNotFoundResponseSchema,
  PluginBundleIntegrityConflictResponseSchema,
  PluginBundlesUnavailableResponseSchema,
  PluginCatalogNotFoundResponseSchema,
]);

/**
 * An installed plugin's files as the Plugins page's file tree shows them:
 * the same files its export holds. Content is read one file at a time.
 */
export const PluginBundleFilesResponseSchema = successResponse(
  Schema.Struct({
    integrity: PluginIntegrity,
    files: Schema.Array(
      Schema.Struct({
        path: Schema.String,
        bytes: Schema.Int,
        /** False for an image or another file that is not UTF-8 text. */
        text: Schema.Boolean,
      }),
    ),
  }),
);

export type PluginBundleFilesData =
  typeof PluginBundleFilesResponseSchema.Type.data;

/** One text file of an installed plugin. */
export const PluginBundleFileResponseSchema = successResponse(
  Schema.Struct({ path: Schema.String, content: Schema.String }),
);

const EditedPluginFile = Schema.Struct({
  path: Schema.String.check(Schema.isMaxLength(512)),
  content: Schema.String,
});

/**
 * Edited files of an installed plugin; each replaces the file at its path.
 * dx previews them as the plugin's next version.
 */
export const PreviewPluginBundleFilesRequestSchema = Schema.Struct({
  files: Schema.Array(EditedPluginFile).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(64),
  ),
});

/** Saves edited files as the plugin's next version, as previewed. */
export const SavePluginBundleFilesRequestSchema = Schema.Struct({
  ...PreviewPluginBundleFilesRequestSchema.fields,
  reviewedIntegrity: PluginIntegrity,
  /** The person reviewed and accepted what the version newly asks for. */
  acceptPermissions: Schema.optional(Schema.Boolean),
});
