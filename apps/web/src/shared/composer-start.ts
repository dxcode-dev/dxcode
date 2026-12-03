import type { PersonalComposerDefaultsData, ProjectData } from "@dx/api";
import type {
  ModeId,
  ProjectId,
  RunnerProfile,
  RunnerProfileId,
} from "@dx/domain";

type ProjectChoice = ProjectId | "";

/**
 * Project the composer starts on. An explicit invocation (recovery, sidebar
 * "+", `?project=`) wins, then the remembered Project if it is still listed,
 * then the first listed Project.
 */
/** Whether the user can start a Thread in the Project with their own connections. */
export const canStartThreadsIn = (project: Pick<ProjectData, "viewerAccess">) =>
  (project.viewerAccess?.threads.status ?? "available") === "available";

export const startingProjectId = ({
  explicit,
  remembered,
  listedProjectIds,
}: {
  readonly explicit: ProjectChoice | undefined;
  readonly remembered: PersonalComposerDefaultsData["project"];
  readonly listedProjectIds: ReadonlyArray<ProjectId>;
}): ProjectChoice => {
  if (explicit !== undefined) return explicit;
  if (remembered === "none") return "";
  if (remembered !== null && listedProjectIds.includes(remembered))
    return remembered;
  return listedProjectIds[0] ?? "";
};

/**
 * The remembered Project to fetch by ID before choosing a starting Project.
 * Projects load a page at a time, so a remembered Project may exist without
 * being in the first page. Deciding from that page alone would silently
 * switch the next thread to the first listed Project.
 */
export const rememberedProjectToResolve = ({
  explicit,
  remembered,
  listedProjectIds,
}: {
  readonly explicit: ProjectChoice | undefined;
  readonly remembered: PersonalComposerDefaultsData["project"];
  readonly listedProjectIds: ReadonlyArray<ProjectId>;
}): ProjectId | undefined =>
  explicit === undefined &&
  remembered !== null &&
  remembered !== "none" &&
  !listedProjectIds.includes(remembered)
    ? remembered
    : undefined;

export const startingMode = (remembered: ModeId | null): ModeId =>
  remembered ?? "medium";

/**
 * A remembered model is used only while it is still offered. Until the offered
 * models load, it is trusted; thread creation still rejects an unserved model.
 */
export const startingModel = (
  remembered: string | null,
  offeredModels: ReadonlyArray<string> | undefined,
): string | undefined =>
  remembered !== null &&
  (offeredModels === undefined || offeredModels.includes(remembered))
    ? remembered
    : undefined;

/**
 * Orb size precedence: this composer's pick, then the selected Project's own
 * size, then (only when no Project is selected) the remembered size and the
 * person's own default size while still available and allowed, then the
 * personal or workspace default.
 */
export const effectiveRunnerProfileId = ({
  override,
  projectSelected,
  projectRunnerProfileId,
  remembered,
  personalDefault = null,
  catalog,
  allowed,
  fallback,
}: {
  readonly override: RunnerProfileId | undefined;
  readonly projectSelected: boolean;
  readonly projectRunnerProfileId: RunnerProfileId | undefined;
  readonly remembered: RunnerProfileId | null;
  /** The person's saved Orb size, which No Project Threads use first. */
  readonly personalDefault?: RunnerProfileId | null;
  readonly catalog: ReadonlyArray<RunnerProfile> | undefined;
  readonly allowed: ReadonlyArray<RunnerProfileId> | null | undefined;
  readonly fallback: RunnerProfileId | undefined;
}): RunnerProfileId | undefined => {
  if (override !== undefined) return override;
  if (projectSelected) return projectRunnerProfileId ?? fallback;
  const usable = (id: RunnerProfileId | null): id is RunnerProfileId =>
    id !== null &&
    catalog?.some(
      (profile) => profile.id === id && profile.availability === "available",
    ) === true &&
    (allowed === null || allowed === undefined || allowed.includes(id));
  if (usable(remembered)) return remembered;
  return usable(personalDefault) ? personalDefault : fallback;
};

/**
 * The size a new Thread starts on, among the providers the person can use
 * (their resolved Orb set). A size on a provider they cannot use gives way
 * to the first available size of the first provider they can; with no
 * provider at all, or before the set loads, the size stands and creation
 * says why it cannot start.
 */
export const runnableRunnerProfileId = (
  runnerProfileId: RunnerProfileId | undefined,
  catalog: ReadonlyArray<RunnerProfile> | undefined,
  resolved:
    | ReadonlyArray<{
        readonly providerId: string;
        readonly status: string;
        readonly unavailableSizes?: ReadonlyArray<{ readonly id: string }>;
        readonly namedSizes?: true;
      }>
    | undefined,
): RunnerProfileId | undefined => {
  if (catalog === undefined || resolved === undefined) return runnerProfileId;
  // A size no account of its provider can run (a plan refused it, or no
  // named connection offers it) is never offered.
  const refused = new Set(
    catalog.flatMap(({ id, adapter, runsAs }) => {
      // A named size counts only the deployment account that runs it.
      const accounts = resolved.filter(
        ({ providerId, namedSizes }) =>
          providerId === adapter &&
          (namedSizes === true) === (runsAs !== undefined),
      );
      return accounts.length > 0 &&
        accounts.every(({ unavailableSizes }) =>
          (unavailableSizes ?? []).some((size) => size.id === id),
        )
        ? [id]
        : [];
    }),
  );
  const runnable = (profile: RunnerProfile) =>
    profile.availability === "available" && !refused.has(profile.id);
  const selected = catalog.find(({ id }) => id === runnerProfileId);
  const adapter = selected?.adapter;
  if (resolved.some(({ providerId }) => providerId === adapter)) {
    if (selected === undefined || !refused.has(selected.id))
      return runnerProfileId;
    // The account's largest size it can run, below the refused one.
    return (
      catalog
        .filter((profile) => profile.adapter === adapter && runnable(profile))
        .at(-1)?.id ?? runnerProfileId
    );
  }
  const usable = new Set(
    resolved.flatMap(({ providerId, status }) =>
      status === "ready" ? [providerId] : [],
    ),
  );
  return (
    catalog.find((profile) => usable.has(profile.adapter) && runnable(profile))
      ?.id ?? runnerProfileId
  );
};
