import { Context, type Effect, Schema } from "effect";
import type { PersistenceUnavailable } from "../persistence/errors.js";
import { Timestamp } from "../persistence/timestamp.js";
import { UserId } from "../users/user-id.js";
import { RunnerProfileId } from "./runner-profile.js";
import { WorkspaceId } from "./workspace.js";

const Revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/**
 * The named Orb connection an Orb size runs on (E2B Cloud beside a
 * self-hosted server): its ID from the resolved Orb set's `connectionId`.
 * A preference: a person who cannot use it gets the first connection that
 * offers the size.
 */
export const OrbConnectionRef = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(64),
  Schema.isPattern(/^[a-z0-9][a-z0-9_-]*$/),
);

export type OrbConnectionRef = typeof OrbConnectionRef.Type;

/**
 * A project's Ship Behavior, the main action in a Thread's Changes pane:
 * `ship` lands the work on the base branch, `push` pushes a feature branch,
 * and `custom` sends the project's own prompt.
 */
export const ProjectShipAction = Schema.Literals(["ship", "push", "custom"]);

export type ProjectShipAction = typeof ProjectShipAction.Type;

/** The Ship Behaviors a project default can choose; Custom Ship is #1131. */
export const ProjectDefaultShipAction = Schema.Literals(["ship", "push"]);

export type ProjectDefaultShipAction = typeof ProjectDefaultShipAction.Type;

/** The longest custom Ship prompt. */
export const MAX_SHIP_PROMPT_LENGTH = 10_000;

/** A custom Ship prompt: sent as written, never blank. */
export const ShipPrompt = Schema.String.check(
  Schema.isMaxLength(MAX_SHIP_PROMPT_LENGTH),
  Schema.isPattern(/\S/),
);

export type ShipPrompt = typeof ShipPrompt.Type;

export const CommitAuthorPreference = Schema.Literals(["dx", "user"]);

export type CommitAuthorPreference = typeof CommitAuthorPreference.Type;

export const CommitSigningPreference = Schema.Literals([
  "disabled",
  "preferred",
  "required",
]);

export type CommitSigningPreference = typeof CommitSigningPreference.Type;

export const ProjectDefaultSource = Schema.Literals([
  "deployment",
  "personal",
  "workspace",
]);

export type ProjectDefaultSource = typeof ProjectDefaultSource.Type;

export const GitAuthorName = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(128),
  Schema.isPattern(/^[^\r\n<>]+$/),
);

export const GitAuthorEmail = Schema.String.check(
  Schema.isMinLength(3),
  Schema.isMaxLength(254),
  Schema.isPattern(/^[^\s@]+@[^\s@]+\.[^\s@]+$/),
);

export const ProjectCommitAuthor = Schema.Struct({
  preference: CommitAuthorPreference,
  name: GitAuthorName,
  email: GitAuthorEmail,
});

export type ProjectCommitAuthor = typeof ProjectCommitAuthor.Type;

export const ProjectConfiguration = Schema.Struct({
  shipAction: ProjectShipAction,
  /**
   * The custom Ship prompt. Custom Ship requires it; another behavior keeps
   * it for the next time the project chooses Custom Ship.
   */
  shipPrompt: Schema.optional(ShipPrompt),
  commitAuthor: ProjectCommitAuthor,
  signingPreference: CommitSigningPreference,
  runnerProfileId: RunnerProfileId,
  /** The connection the Orb size runs on; absent or null: the first. */
  orbConnectionId: Schema.optional(Schema.NullOr(OrbConnectionRef)),
  publicCodeEnabled: Schema.Boolean,
  /** Adds dx as co-author to commits the person authors. */
  dxCoAuthor: Schema.Boolean,
});

export type ProjectConfiguration = typeof ProjectConfiguration.Type;

export const ProjectDefaultOverrides = Schema.Struct({
  shipAction: Schema.NullOr(ProjectDefaultShipAction),
  commitAuthor: Schema.NullOr(CommitAuthorPreference),
  signingPreference: Schema.NullOr(CommitSigningPreference),
  runnerProfileId: Schema.NullOr(RunnerProfileId),
  /** The connection `runnerProfileId` runs on; only beside a size. */
  orbConnectionId: Schema.optional(Schema.NullOr(OrbConnectionRef)),
  dxCoAuthor: Schema.NullOr(Schema.Boolean),
});

export type ProjectDefaultOverrides = typeof ProjectDefaultOverrides.Type;

export const PersonalProjectDefaults = Schema.Struct({
  userId: UserId,
  overrides: ProjectDefaultOverrides,
  revision: Revision,
  updatedAt: Schema.NullOr(Timestamp),
});

export type PersonalProjectDefaults = typeof PersonalProjectDefaults.Type;

export const WorkspaceProjectPolicy = Schema.Struct({
  allowMemberProjectCreation: Schema.Boolean,
  allowPublicCodeAccess: Schema.Boolean,
  allowedRunnerProfileIds: Schema.NullOr(Schema.Array(RunnerProfileId)),
});

export type WorkspaceProjectPolicy = typeof WorkspaceProjectPolicy.Type;

export const WorkspaceProjectDefaults = Schema.Struct({
  workspaceId: WorkspaceId,
  overrides: ProjectDefaultOverrides,
  policy: WorkspaceProjectPolicy,
  revision: Revision,
  updatedAt: Schema.NullOr(Timestamp),
});

export type WorkspaceProjectDefaults = typeof WorkspaceProjectDefaults.Type;

export const ResolvedProjectDefaults = Schema.Struct({
  shipAction: Schema.Struct({
    value: ProjectDefaultShipAction,
    source: ProjectDefaultSource,
  }),
  commitAuthor: Schema.Struct({
    value: CommitAuthorPreference,
    source: ProjectDefaultSource,
  }),
  signingPreference: Schema.Struct({
    value: CommitSigningPreference,
    source: ProjectDefaultSource,
  }),
  runnerProfileId: Schema.Struct({
    value: RunnerProfileId,
    source: ProjectDefaultSource,
  }),
  /** The connection the resolved size runs on, from the same layer. */
  orbConnectionId: Schema.optional(Schema.NullOr(OrbConnectionRef)),
  dxCoAuthor: Schema.Struct({
    value: Schema.Boolean,
    source: ProjectDefaultSource,
  }),
});

export type ResolvedProjectDefaults = typeof ResolvedProjectDefaults.Type;

export class ProjectDefaultsConflict extends Schema.TaggedError<ProjectDefaultsConflict>()(
  "ProjectDefaultsConflict",
  {},
) {}

export interface ProjectDefaultsRepositoryShape {
  readonly getPersonal: (
    userId: UserId,
  ) => Effect.Effect<
    PersonalProjectDefaults,
    Schema.SchemaError | PersistenceUnavailable
  >;
  readonly putPersonal: (
    userId: UserId,
    overrides: ProjectDefaultOverrides,
    expectedRevision: number,
  ) => Effect.Effect<
    PersonalProjectDefaults,
    Schema.SchemaError | PersistenceUnavailable | ProjectDefaultsConflict
  >;
  readonly getWorkspace: (
    workspaceId: WorkspaceId,
  ) => Effect.Effect<
    WorkspaceProjectDefaults,
    Schema.SchemaError | PersistenceUnavailable
  >;
  readonly putWorkspace: (
    workspaceId: WorkspaceId,
    overrides: ProjectDefaultOverrides,
    policy: WorkspaceProjectPolicy,
    expectedRevision: number,
  ) => Effect.Effect<
    WorkspaceProjectDefaults,
    Schema.SchemaError | PersistenceUnavailable | ProjectDefaultsConflict
  >;
}

export class ProjectDefaultsRepository extends Context.Service<
  ProjectDefaultsRepository,
  ProjectDefaultsRepositoryShape
>()("@dx/domain/settings/ProjectDefaultsRepository") {}
