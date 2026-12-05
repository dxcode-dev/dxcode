import { Schema } from "effect";

export const ExperimentalFeatureId = Schema.String.check(
  Schema.isMinLength(3),
  Schema.isMaxLength(80),
  Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
).pipe(Schema.brand("@dx/ExperimentalFeatureId"));

export type ExperimentalFeatureId = typeof ExperimentalFeatureId.Type;

export const ExperimentalFeatureLifecycleStatus = Schema.Literals([
  "experimental",
  "graduating",
]);

export const ExperimentalFeatureRisk = Schema.Literals([
  "low",
  "medium",
  "high",
]);

export const ExperimentalFeatureKind = Schema.Literals([
  "interface",
  "capability",
  "security",
]);

export const ExperimentalFeatureActivation = Schema.Literals([
  "immediate",
  "restart",
  "new-thread",
]);

const LifecyclePlanText = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(500),
);

export const ExperimentalFeatureRegistration = Schema.Struct({
  id: ExperimentalFeatureId,
  title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  description: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(500),
  ),
  owner: Schema.Struct({
    team: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
    /**
     * The public lifecycle issue, when there is one. A feature tracked only
     * in a private repository omits it: its name must not ship.
     */
    issue: Schema.optional(
      Schema.String.check(
        Schema.isPattern(/^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/\d+$/),
      ),
    ),
  }),
  status: ExperimentalFeatureLifecycleStatus,
  defaultEnabled: Schema.Boolean,
  allowedScope: Schema.Literal("personal"),
  kind: ExperimentalFeatureKind,
  risk: ExperimentalFeatureRisk,
  prerequisites: Schema.Array(ExperimentalFeatureId),
  incompatibilities: Schema.Array(ExperimentalFeatureId),
  activation: ExperimentalFeatureActivation,
  reviewDate: Schema.String.check(
    Schema.isPattern(/^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/),
  ),
  lifecyclePlan: Schema.Struct({
    migration: LifecyclePlanText,
    graduation: LifecyclePlanText,
    removal: LifecyclePlanText,
  }),
});

export type ExperimentalFeatureRegistration =
  typeof ExperimentalFeatureRegistration.Type;

export const ExperimentalFeatureMigration = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("rename"),
    from: ExperimentalFeatureId,
    to: ExperimentalFeatureId,
  }),
  Schema.Struct({
    kind: Schema.Literal("retire"),
    id: ExperimentalFeatureId,
    outcome: Schema.Literals(["removed", "graduated"]),
  }),
]);

export type ExperimentalFeatureMigration =
  typeof ExperimentalFeatureMigration.Type;

export const ExperimentalFeatureRegistry = Schema.Struct({
  version: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  features: Schema.Array(ExperimentalFeatureRegistration),
  migrations: Schema.Array(ExperimentalFeatureMigration),
});

export type ExperimentalFeatureRegistry =
  typeof ExperimentalFeatureRegistry.Type;

export const ExperimentalFeaturePreference = Schema.Struct({
  id: ExperimentalFeatureId,
  enabled: Schema.Boolean,
});

export type ExperimentalFeaturePreference =
  typeof ExperimentalFeaturePreference.Type;

export const ExperimentalFeaturePreferenceInvalidReason = Schema.Literals([
  "unknown-feature",
  "prerequisite-disabled",
  "incompatible-feature",
]);

export class ExperimentalFeaturePreferenceInvalid extends Schema.TaggedError<ExperimentalFeaturePreferenceInvalid>()(
  "ExperimentalFeaturePreferenceInvalid",
  {
    featureId: ExperimentalFeatureId,
    reason: ExperimentalFeaturePreferenceInvalidReason,
    relatedFeatureId: Schema.optional(ExperimentalFeatureId),
  },
) {}

export interface NormalizedExperimentalFeaturePreferences {
  readonly preferences: ReadonlyArray<ExperimentalFeaturePreference>;
  readonly changed: boolean;
}

const duplicate = (values: ReadonlyArray<string>) => {
  const seen = new Set<string>();
  return values.find((value) => {
    if (seen.has(value)) return true;
    seen.add(value);
    return false;
  });
};

const validateRegistryRelationships = (
  registry: ExperimentalFeatureRegistry,
) => {
  const ids = registry.features.map(({ id }) => id);
  const duplicateId = duplicate(ids);
  if (duplicateId !== undefined) {
    throw new Error(`Duplicate experimental feature ID: ${duplicateId}`);
  }
  const byId = new Map(
    registry.features.map((feature) => [feature.id, feature]),
  );
  for (const feature of registry.features) {
    const duplicatePrerequisite = duplicate(feature.prerequisites);
    if (duplicatePrerequisite !== undefined) {
      throw new Error(
        `Duplicate prerequisite ${duplicatePrerequisite} for ${feature.id}`,
      );
    }
    const duplicateIncompatibility = duplicate(feature.incompatibilities);
    if (duplicateIncompatibility !== undefined) {
      throw new Error(
        `Duplicate incompatibility ${duplicateIncompatibility} for ${feature.id}`,
      );
    }
    for (const prerequisite of feature.prerequisites) {
      if (prerequisite === feature.id || !byId.has(prerequisite)) {
        throw new Error(
          `Invalid prerequisite ${prerequisite} for ${feature.id}`,
        );
      }
    }
    for (const incompatible of feature.incompatibilities) {
      const counterpart = byId.get(incompatible);
      if (
        incompatible === feature.id ||
        counterpart === undefined ||
        !counterpart.incompatibilities.includes(feature.id)
      ) {
        throw new Error(
          `Incompatibility ${feature.id} / ${incompatible} must be registered symmetrically`,
        );
      }
    }
  }

  const visiting = new Set<ExperimentalFeatureId>();
  const visited = new Set<ExperimentalFeatureId>();
  const visit = (id: ExperimentalFeatureId) => {
    if (visiting.has(id)) {
      throw new Error(`Experimental feature prerequisite cycle at ${id}`);
    }
    if (visited.has(id)) return;
    visiting.add(id);
    for (const prerequisite of byId.get(id)?.prerequisites ?? []) {
      visit(prerequisite);
    }
    visiting.delete(id);
    visited.add(id);
  };
  for (const id of ids) visit(id);

  for (const feature of registry.features) {
    if (
      feature.defaultEnabled &&
      feature.prerequisites.some(
        (prerequisite) => !byId.get(prerequisite)?.defaultEnabled,
      )
    ) {
      throw new Error(
        `Default-enabled feature ${feature.id} has a disabled prerequisite`,
      );
    }
    if (
      feature.defaultEnabled &&
      feature.incompatibilities.some(
        (incompatible) => byId.get(incompatible)?.defaultEnabled,
      )
    ) {
      throw new Error(
        `Default-enabled feature ${feature.id} has a default-enabled incompatibility`,
      );
    }
  }

  const migrationSources = registry.migrations.map((migration) =>
    migration.kind === "rename" ? migration.from : migration.id,
  );
  const duplicateMigration = duplicate(migrationSources);
  if (duplicateMigration !== undefined) {
    throw new Error(
      `Duplicate experimental feature migration source: ${duplicateMigration}`,
    );
  }
  for (const migration of registry.migrations) {
    const source = migration.kind === "rename" ? migration.from : migration.id;
    if (byId.has(source)) {
      throw new Error(`Migration source remains registered: ${source}`);
    }
    if (migration.kind === "rename" && !byId.has(migration.to)) {
      throw new Error(`Migration target is not registered: ${migration.to}`);
    }
  }
};

export const createExperimentalFeatureRegistry = (
  input: unknown,
): ExperimentalFeatureRegistry => {
  const registry = Schema.decodeUnknownSync(ExperimentalFeatureRegistry)(input);
  validateRegistryRelationships(registry);
  return registry;
};

/** The personal flag that turns the dx Mail on (wiki/agent-mail.md). */
export const MAILBOX_FEATURE_ID = "mailbox";

/**
 * The personal flag that routes the agent's commands and file access in a
 * Thread's Orb through dxd instead of the Orb provider's API
 * (wiki/runtime-architecture.md, "Agent workspace route").
 */
export const DXD_WORKSPACE_ROUTE_FEATURE_ID = "dxd-workspace-route";

/**
 * The personal flag that opens a Thread's transcript as items Core projects
 * (`/v1/threads/:threadId/transcript`). The web keeps rendering its own
 * projection and, with the flag on, compares the two and logs differences.
 */
export const SERVER_TRANSCRIPT_FEATURE_ID = "server-transcript";

/**
 * The new shell: a thin dock of apps beside the Thread sidebar, and on a
 * phone a bottom bar. Off, the shell is today's.
 */
export const NEW_SHELL_FEATURE_ID = "new-shell";

export const productionExperimentalFeatureRegistry =
  createExperimentalFeatureRegistry({
    version: 1,
    features: [
      {
        id: "orb-provider-freestyle",
        title: "Freestyle Orbs",
        description:
          "Beta: offers Freestyle in Orb Providers, the New Thread Orb picker, and Project Defaults, so you can connect it and start Threads on it. Its Orbs run the same dx toolbelt as every provider, Desktop included. Off, Threads already on it keep running.",
        // Tracked in the private repository, so no public issue yet.
        owner: { team: "dx/execution" },
        status: "experimental",
        defaultEnabled: false,
        allowedScope: "personal",
        kind: "capability",
        risk: "medium",
        prerequisites: [],
        incompatibilities: [],
        activation: "new-thread",
        reviewDate: "2027-01-15",
        lifecyclePlan: {
          migration:
            "Nothing is stored for the flag; connections stay saved, and Threads pinned to the provider keep running when it is off.",
          graduation:
            "Once the provider offers every workspace feature (#1924), remove betaFeature from its descriptor and retire this flag as graduated.",
          removal:
            "Retire the flag as removed and drop the provider's descriptor, connector, and sizes.",
        },
      },
      {
        id: "orb-provider-docker",
        title: "Docker Cloud Sandboxes Orbs",
        description:
          "Beta: offers Docker Cloud Sandboxes in Orb Providers, the New Thread Orb picker, and Project Defaults, so you can connect it and start Threads on it. Its Orbs run the same dx toolbelt as every provider, Desktop included. Off, Threads already on it keep running.",
        // Tracked in the private repository, so no public issue yet.
        owner: { team: "dx/execution" },
        status: "experimental",
        defaultEnabled: false,
        allowedScope: "personal",
        kind: "capability",
        risk: "medium",
        prerequisites: [],
        incompatibilities: [],
        activation: "new-thread",
        reviewDate: "2027-01-15",
        lifecyclePlan: {
          migration:
            "Nothing is stored for the flag; connections stay saved, and Threads pinned to the provider keep running when it is off.",
          graduation:
            "Once the provider offers every workspace feature (#1924), remove betaFeature from its descriptor and retire this flag as graduated.",
          removal:
            "Retire the flag as removed and drop the provider's descriptor, connector, and sizes.",
        },
      },
      {
        id: "orb-provider-boat",
        title: "Boat Orbs",
        description:
          "Beta: offers Boat in Orb Providers, the New Thread Orb picker, and Project Defaults, so you can connect it and start Threads on it. Its Orbs run the same dx toolbelt as every provider, Desktop included. Off, Threads already on it keep running.",
        // Tracked in the private repository, so no public issue yet.
        owner: { team: "dx/execution" },
        status: "experimental",
        defaultEnabled: false,
        allowedScope: "personal",
        kind: "capability",
        risk: "medium",
        prerequisites: [],
        incompatibilities: [],
        activation: "new-thread",
        reviewDate: "2027-01-15",
        lifecyclePlan: {
          migration:
            "Nothing is stored for the flag; connections stay saved, and Threads pinned to the provider keep running when it is off.",
          graduation:
            "Once the provider offers every workspace feature (#1924), remove betaFeature from its descriptor and retire this flag as graduated.",
          removal:
            "Retire the flag as removed and drop the provider's descriptor, connector, and sizes.",
        },
      },
      {
        id: "orb-provider-runner",
        title: "Runners",
        description:
          "Beta: run Threads on your own Mac or Linux machine. Adds Runners to the New Thread Orb picker and Orb Providers, where one command installs and pairs the dx runner. Threads there run in their own sandboxed folder under ~/.dx, Terminal included; Desktop is off on them. Off, Threads already on a runner keep running.",
        // Tracked in the private repository, so no public issue yet.
        owner: { team: "dx/execution" },
        status: "experimental",
        defaultEnabled: false,
        allowedScope: "personal",
        kind: "capability",
        risk: "high",
        prerequisites: [],
        incompatibilities: [],
        activation: "new-thread",
        reviewDate: "2027-02-15",
        lifecyclePlan: {
          migration:
            "Paired machines stay in runner_machine; Threads pinned to a runner keep running when the flag is off.",
          graduation:
            "Once runners pass the deployed acceptance suite on macOS and Linux, remove betaFeature from the runner descriptor and retire this flag as graduated.",
          removal:
            "Retire the flag as removed, revoke every runner, and drop the runner descriptor and provider.",
        },
      },
      {
        id: MAILBOX_FEATURE_ID,
        title: "dx Mail",
        description:
          "Beta: your own email address at your username on this deployment's mail domain, in Mail, which your agents read to sign up for services, and username+project addresses that file mail per Project. Needs the deployment to set a mail domain. Off, mail to your address is dropped and agents can't read it; mail you already have is kept.",
        // Tracked in the private repository, so no public issue yet.
        owner: { team: "dx/mail" },
        status: "experimental",
        defaultEnabled: false,
        allowedScope: "personal",
        kind: "capability",
        risk: "medium",
        prerequisites: [],
        incompatibilities: [],
        activation: "immediate",
        reviewDate: "2027-02-15",
        lifecyclePlan: {
          migration:
            "Mail stays stored while the flag is off; turning it back on shows it again.",
          graduation:
            "Once the Mail has run on staging and production without incident, retire this flag as graduated: a deployment's mail domain alone turns it on.",
          removal:
            "Retire the flag as removed and drop the mail tables, routes, tools, and the Mail page.",
        },
      },
      {
        id: DXD_WORKSPACE_ROUTE_FEATURE_ID,
        title: "Agent workspace through dxd",
        description:
          "Agents run commands and file access in the Orb through dx's daemon instead of the provider's API. Turning it off applies from the next turn.",
        // Tracked in the private repository, so no public issue yet.
        owner: { team: "dx/execution" },
        status: "graduating",
        defaultEnabled: true,
        allowedScope: "personal",
        kind: "capability",
        risk: "high",
        prerequisites: [],
        incompatibilities: [],
        activation: "immediate",
        reviewDate: "2027-02-15",
        lifecyclePlan: {
          migration: "Nothing stored; off reverts on the next turn.",
          graduation:
            "On by default; retire the flag as graduated, so the provider route is only the fallback.",
          removal: "Drop the dxd sandbox route.",
        },
      },
      {
        id: SERVER_TRANSCRIPT_FEATURE_ID,
        title: "Transcript from the server",
        description:
          "Prototype: dx also builds this account's transcripts on the server, for native apps. The web still shows its own and compares the two, logging any difference to the browser console. Off, nothing changes.",
        // Tracked in the private repository, so no public issue yet.
        owner: { team: "dx/clients" },
        status: "experimental",
        defaultEnabled: false,
        allowedScope: "personal",
        kind: "capability",
        risk: "low",
        prerequisites: [],
        incompatibilities: [],
        activation: "immediate",
        reviewDate: "2027-02-15",
        lifecyclePlan: {
          migration: "Nothing stored; off stops the server stream.",
          graduation:
            "Once server items match the web's projection on every journey, native apps read them by default.",
          removal: "Drop the transcript routes and the comparison.",
        },
      },
      {
        id: NEW_SHELL_FEATURE_ID,
        title: "New shell",
        description:
          "Preview: a thin dock of your apps on the left, beside the Thread sidebar, with Threads on top, Apps, and your avatar. On a phone, a bar of apps along the bottom. Off, dx looks as it does today.",
        // Tracked in the private repository, so no public issue yet.
        owner: { team: "dx/clients" },
        status: "experimental",
        defaultEnabled: false,
        allowedScope: "personal",
        kind: "interface",
        risk: "low",
        prerequisites: [],
        incompatibilities: [],
        activation: "immediate",
        reviewDate: "2027-01-15",
        lifecyclePlan: {
          migration: "Nothing stored but the switch; off shows today's shell.",
          graduation:
            "Once the owner accepts it, the new shell becomes the default and the old sidebar code goes in the same week.",
          removal: "Drop the dock and its switch; today's shell stays.",
        },
      },
    ],
    migrations: [
      { kind: "retire", id: "needs-you-prioritize", outcome: "removed" },
      { kind: "retire", id: "artifact-asks", outcome: "removed" },
      { kind: "retire", id: "orb-restart", outcome: "removed" },
      { kind: "retire", id: "artifact-notify-agent", outcome: "graduated" },
      { kind: "retire", id: "artifact-boards", outcome: "graduated" },
      { kind: "retire", id: "composer-quick-actions", outcome: "graduated" },
      { kind: "retire", id: "claude-plan-auto-pick", outcome: "graduated" },
      { kind: "retire", id: "feedback-widget", outcome: "graduated" },
      { kind: "retire", id: "huddle", outcome: "graduated" },
      { kind: "retire", id: "spaces", outcome: "graduated" },
    ],
  });

export const normalizeExperimentalFeaturePreferences = (
  registry: ExperimentalFeatureRegistry,
  input: ReadonlyArray<ExperimentalFeaturePreference>,
): NormalizedExperimentalFeaturePreferences => {
  const registered = new Set(registry.features.map(({ id }) => id));
  const renamed = new Map(
    registry.migrations.flatMap((migration) =>
      migration.kind === "rename" ? [[migration.from, migration.to]] : [],
    ),
  );
  const direct = new Map<ExperimentalFeatureId, boolean>();
  const migrated = new Map<ExperimentalFeatureId, boolean>();
  for (const preference of input) {
    if (registered.has(preference.id)) {
      direct.set(preference.id, preference.enabled);
      continue;
    }
    const target = renamed.get(preference.id);
    if (target !== undefined && registered.has(target)) {
      migrated.set(target, preference.enabled);
    }
  }
  const preferences = registry.features.flatMap(({ id, defaultEnabled }) => {
    const enabled = direct.get(id) ?? migrated.get(id);
    return enabled === undefined || enabled === defaultEnabled
      ? []
      : [{ id, enabled }];
  });
  return {
    preferences,
    changed: JSON.stringify(preferences) !== JSON.stringify(input),
  };
};

export const validateExperimentalFeaturePreferences = (
  registry: ExperimentalFeatureRegistry,
  input: ReadonlyArray<ExperimentalFeaturePreference>,
): void => {
  const preferences = new Map(input.map(({ id, enabled }) => [id, enabled]));
  const byId = new Map(
    registry.features.map((feature) => [feature.id, feature]),
  );
  const enabled = (feature: ExperimentalFeatureRegistration) =>
    preferences.get(feature.id) ?? feature.defaultEnabled;
  for (const feature of registry.features) {
    if (!enabled(feature)) continue;
    const missing = feature.prerequisites.find((id) => {
      const prerequisite = byId.get(id);
      return prerequisite === undefined || !enabled(prerequisite);
    });
    if (missing !== undefined) {
      throw new ExperimentalFeaturePreferenceInvalid({
        featureId: feature.id,
        reason: "prerequisite-disabled",
        relatedFeatureId: missing,
      });
    }
    const incompatible = feature.incompatibilities.find((id) => {
      const candidate = byId.get(id);
      return candidate !== undefined && enabled(candidate);
    });
    if (incompatible !== undefined) {
      throw new ExperimentalFeaturePreferenceInvalid({
        featureId: feature.id,
        reason: "incompatible-feature",
        relatedFeatureId: incompatible,
      });
    }
  }
};
