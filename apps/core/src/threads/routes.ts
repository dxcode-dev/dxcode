import {
  ArchiveThreadInvalidRequestResponseSchema,
  ArchiveThreadNotFoundResponseSchema,
  ArchiveThreadOrbRemovedResponseSchema,
  ArchiveThreadParamsSchema,
  ArchiveThreadPersistenceUnavailableResponseSchema,
  ArchiveThreadProjectDeletedResponseSchema,
  ArchiveThreadRequestSchema,
  ArchiveThreadResponseSchema,
  CreateThreadAlreadyStartedResponseSchema,
  CreateThreadClaudePlanRefusedResponseSchema,
  CreateThreadInitialAdmissionUnavailableResponseSchema,
  CreateThreadInitialMessageRejectedResponseSchema,
  CreateThreadInitialMessageTooLargeResponseSchema,
  CreateThreadInitialSubmissionConflictResponseSchema,
  CreateThreadInvalidRequestResponseSchema,
  CreateThreadModelRouteUnavailableResponseSchema,
  CreateThreadOrbUnavailableResponseSchema,
  CreateThreadPersistenceUnavailableResponseSchema,
  CreateThreadPluginAgentModeUnavailableResponseSchema,
  CreateThreadPluginThreadTypeUnavailableResponseSchema,
  CreateThreadPolicyDeniedResponseSchema,
  CreateThreadProjectlessForbiddenResponseSchema,
  CreateThreadProjectNotFoundResponseSchema,
  CreateThreadRequestSchema,
  CreateThreadResponseSchema,
  CreateThreadRunnerUnavailableResponseSchema,
  CreateThreadSharingForbiddenResponseSchema,
  CreateThreadSharingUnavailableResponseSchema,
  FLUE_MAX_IMAGE_DATA_LENGTH,
  GetThreadInvalidRequestResponseSchema,
  GetThreadListItemInvalidRequestResponseSchema,
  GetThreadListItemNotFoundResponseSchema,
  GetThreadListItemParamsSchema,
  GetThreadListItemPersistenceUnavailableResponseSchema,
  GetThreadListItemResponseSchema,
  GetThreadNotFoundResponseSchema,
  GetThreadParamsSchema,
  GetThreadPersistenceUnavailableResponseSchema,
  GetThreadReadinessInvalidRequestResponseSchema,
  GetThreadReadinessNotFoundResponseSchema,
  GetThreadReadinessParamsSchema,
  GetThreadReadinessPersistenceUnavailableResponseSchema,
  GetThreadReadinessResponseSchema,
  GetThreadResponseSchema,
  ListThreadsInvalidRequestResponseSchema,
  ListThreadsPersistenceUnavailableResponseSchema,
  ListThreadsQuerySchema,
  ListThreadsResponseSchema,
  MAX_IMAGES_PER_MESSAGE,
  MarkThreadSeenInvalidRequestResponseSchema,
  MarkThreadSeenNotFoundResponseSchema,
  MarkThreadSeenParamsSchema,
  MarkThreadSeenPersistenceUnavailableResponseSchema,
  MarkThreadSeenResponseSchema,
  PinThreadInvalidRequestResponseSchema,
  PinThreadNotFoundResponseSchema,
  PinThreadParamsSchema,
  PinThreadPersistenceUnavailableResponseSchema,
  PinThreadRequestSchema,
  PinThreadResponseSchema,
  RetryInitialDispatchResponseSchema,
  SnoozeThreadInvalidRequestResponseSchema,
  SnoozeThreadInvalidTimeResponseSchema,
  SnoozeThreadNotFoundResponseSchema,
  SnoozeThreadParamsSchema,
  SnoozeThreadPersistenceUnavailableResponseSchema,
  SnoozeThreadRequestSchema,
  SnoozeThreadResponseSchema,
  SnoozeThreadUnavailableResponseSchema,
  SourceControlDeniedResponseSchema,
  SourceControlProviderFailureResponseSchema,
  type ThreadData,
  ThreadDeletedResponseSchema,
  type ThreadDetailData,
  ThreadIdUnavailableResponseSchema,
  threadAgentUrl,
  UpdateThreadInvalidRequestResponseSchema,
  UpdateThreadModelLockedResponseSchema,
  UpdateThreadModelNotServedResponseSchema,
  UpdateThreadNotFoundResponseSchema,
  UpdateThreadParamsSchema,
  UpdateThreadPersistenceUnavailableResponseSchema,
  UpdateThreadRequestSchema,
  UpdateThreadResponseSchema,
  withMessageAuthor,
} from "@dx/api";
import {
  type ClaudePlanRefused,
  defaultThreadModelSelection,
  isClaudeCodeModel,
  isThreadTitlePending,
  type ModelNotServed,
  type PageCursor,
  PersistenceUnavailable,
  type ProjectId,
  ProjectRepository,
  projectReaderOf,
  type RunnerProfileId,
  SourceControlAccessDenied,
  SourceControlGrantId,
  SourceControlProviderFailure,
  THREAD_SNOOZE_MAX_MS,
  THREAD_SNOOZE_UNTIL_NEEDED_MS,
  type Thread,
  type ThreadColor,
  type ThreadExecutionPin,
  ThreadId,
  ThreadNotFound,
  UNTITLED_THREAD_TITLE,
  type UserId,
  type WorkspacePolicyDenied,
  WorkspaceRepository,
} from "@dx/domain";
import { D1Client } from "@effect/sql-d1";
import { dispatch, FlueError, getAgentInstance } from "@flue/runtime";
import { DateTime, Effect, Layer, Match, Option, Result, Schema } from "effect";
import { Hono } from "hono";
import * as v from "valibot";
import { DxAgent } from "../agents/dx-agent.js";
import { DxAgentInitialDataSchema } from "../agents/dx-agent-initial-data.js";
import { runsWithoutOrb } from "../agents/orb-free.js";
import {
  linkMessageAttachments,
  MessageAttachmentsRejected,
  messageAttachmentBody,
  resolveMessageAttachments,
} from "../attachments/message.js";
import {
  deploymentOrbsFor,
  loadDeploymentOrbs,
} from "../execution/deployment-orbs.js";
import { registeredClosedOrbProviders } from "../execution/deployment-orbs-registration.js";
import { ExecutionWorkspaces } from "../execution/execution-workspaces.js";
import { orbProviderConnectors } from "../execution/orb-providers.js";
import {
  loadRunnerProfileCatalog,
  selectRunnerProfile,
} from "../execution/runner-profiles/catalog.js";
import { resolveExecutionRunnerProfile } from "../execution/runner-profiles/execution.js";
import { readExecutionWorkspaceReadiness } from "../execution/workspace-readiness.js";
import { MAX_JSON_REQUEST_BYTES } from "../http/bounded-body.js";
import {
  decodeJsonBody,
  decodeRequestInput,
} from "../http/request-decoding.js";
import type { AppEnv } from "../http/types.js";
import { threadPersistenceLogger } from "../logging.js";
import { Models } from "../models/models.js";
import { StartupTraceCorrelation } from "../observability/startup-phase.js";
import {
  recordStartupPhases,
  scheduleStartupPersistence,
  startupObservation,
  startupServerTiming,
} from "../observability/startup-runtime.js";
import { submissionStartupObservations } from "../observability/submission-startup.js";
import { decodeD1Binding } from "../persistence/d1-binding.js";
import {
  bindPluginAgentMode,
  PluginAgentModeNotOffered,
  threadPluginAgentData,
  threadPluginAgentStatement,
} from "../plugins/agents/threads.js";
import { hiddenOrbProviders } from "../plugins/execution/orb-provider-beta.js";
import {
  betaProviderOffDetail,
  OrbUnavailable,
  resolveThreadExecutionPin,
} from "../plugins/execution/orb-providers.js";
import { notifyPluginsOfArchive } from "../plugins/thread-ui/archive.js";
import {
  checkPluginThreadType,
  PluginThreadTypeNotOffered,
} from "../plugins/views/thread-types.js";
import { ProjectRepositoryD1 } from "../projects/repository-d1.js";
import {
  publishRealtimeInvalidation,
  scheduleRealtimeInvalidation,
} from "../realtime/publication.js";
import { PersonalAgentInstructionsRepositoryD1 } from "../settings/agent-instructions/repository-d1.js";
import { SettingsAudit } from "../settings/audit.js";
import { signingBackendCapabilities } from "../settings/keys/backend.js";
import { resolveMcpAgentConnectionsFor } from "../settings/mcp-servers/execution.js";
import { McpServerRepositoryD1 } from "../settings/mcp-servers/repository-d1.js";
import { projectDefaultsLayersFor } from "../settings/project-defaults/routes.js";
import { ProjectDefaultsService } from "../settings/project-defaults/service.js";
import { SettingsService } from "../settings/service.js";
import { resolveSkillAgentData } from "../settings/skills/execution.js";
import { SkillRepositoryD1 } from "../settings/skills/repository-d1.js";
import { SkillService } from "../settings/skills/service.js";
import { WorkspaceRepositoryD1 } from "../settings/workspace/repository-d1.js";
import { WorkspacePolicyRepositoryD1 } from "../settings/workspace-policy/repository-d1.js";
import { WorkspacePolicyService } from "../settings/workspace-policy/service.js";
import { authorizeProjectSource } from "../source-control/admission.js";
import { spacesEnabled } from "../spaces/availability.js";
import { markThreadsShipped } from "../spaces/progress/shipped.js";
import { reportShippedToSpace } from "../spaces/report-back.js";
import { isDeletedThread } from "../thread-deletion/tombstone.js";
import { scheduleThreadSearchIndex } from "../thread-search/enqueue.js";
import {
  canUseSharedThreads,
  findSharedThreadGrant,
} from "../thread-sharing/access.js";
import {
  announceInitialMentions,
  resolveInitialMentions,
} from "../thread-sharing/initial-mentions.js";
import {
  ownerWorkspaceId,
  threadSharingDecorations,
  threadSharingDetail,
  userIdentity,
} from "../thread-sharing/service.js";
import { recordAdmittedThreadSubmission } from "./activity.js";
import { childActivityField, markThreadOpened } from "./attention-d1.js";
import {
  type DxTitleAgentRunner,
  dxTitleAgentApplies,
  runDxTitleAgent,
} from "./dx-title-agent.js";
import {
  deliverInitialDispatch,
  INITIAL_IDEMPOTENCY_KEY,
  type InitialDispatchRequest,
  initialDispatchStateOf,
  initialDispatchStateStatement,
  initialSubmissionId,
  retryInitialDispatch,
} from "./initial-dispatch.js";
import {
  type InitialThreadObjectsWarmer,
  warmInitialThreadObjects,
} from "./initial-objects.js";
import {
  readInboundMessages,
  readParentColors,
  readThreadChildCounts,
  readThreadListItem,
  readThreadListProjection,
  threadListItem,
} from "./list-projection-d1.js";
import { ThreadRepositoryD1 } from "./repository-d1.js";
import { ThreadService } from "./service.js";
import { threadSnoozeData } from "./snooze.js";

// Thread creation may carry up to ten inline images of up to 14 MB of base64
// each, beside the message text; the cap admits that and no more.
const MAX_CREATE_THREAD_REQUEST_BYTES =
  MAX_IMAGES_PER_MESSAGE * FLUE_MAX_IMAGE_DATA_LENGTH + MAX_JSON_REQUEST_BYTES;

class InvalidSnoozeTime extends Schema.TaggedError<InvalidSnoozeTime>()(
  "InvalidSnoozeTime",
  {},
) {}

class ThreadSnoozeUnavailable extends Schema.TaggedError<ThreadSnoozeUnavailable>()(
  "ThreadSnoozeUnavailable",
  {},
) {}

class InvalidThreadRequest extends Schema.TaggedError<InvalidThreadRequest>()(
  "InvalidThreadRequest",
  {},
) {}

/** A Space's model is set in Settings → Models → Space, not per Space. */
class ThreadModelLocked extends Schema.TaggedError<ThreadModelLocked>()(
  "ThreadModelLocked",
  {},
) {}

class ThreadProjectDeleted extends Schema.TaggedError<ThreadProjectDeleted>()(
  "ThreadProjectDeleted",
  {},
) {}

/** dx removed the Thread's unused Orb and archived it for good. */
class ThreadOrbRemoved extends Schema.TaggedError<ThreadOrbRemoved>()(
  "ThreadOrbRemoved",
  {},
) {}

class ThreadInitialAdmissionUnavailable extends Schema.TaggedError<ThreadInitialAdmissionUnavailable>()(
  "ThreadInitialAdmissionUnavailable",
  {},
) {}

/** The requester's own Thread, which they deleted. */
class ThreadDeleted extends Schema.TaggedError<ThreadDeleted>()(
  "ThreadDeleted",
  {},
) {}

/** A create named the ID of a deleted Thread, whose tombstone keeps it. */
class ThreadIdUnavailable extends Schema.TaggedError<ThreadIdUnavailable>()(
  "ThreadIdUnavailable",
  {},
) {}

// Flue's permanent refusals of a first message: retrying it unchanged fails
// the same way, so none of them answers "Please retry".
class InitialMessageRejected extends Schema.TaggedError<InitialMessageRejected>()(
  "InitialMessageRejected",
  {},
) {}

class InitialMessageTooLarge extends Schema.TaggedError<InitialMessageTooLarge>()(
  "InitialMessageTooLarge",
  {},
) {}

class InitialSubmissionConflict extends Schema.TaggedError<InitialSubmissionConflict>()(
  "InitialSubmissionConflict",
  {},
) {}

class ThreadAlreadyStarted extends Schema.TaggedError<ThreadAlreadyStarted>()(
  "ThreadAlreadyStarted",
  {},
) {}

/** The plugin agent mode asked for is not one the person may start. */
class PluginAgentModeUnavailable extends Schema.TaggedError<PluginAgentModeUnavailable>()(
  "PluginAgentModeUnavailable",
  { message: Schema.String },
) {}

/** The plugin Thread type asked for is not one the person may start. */
class PluginThreadTypeUnavailable extends Schema.TaggedError<PluginThreadTypeUnavailable>()(
  "PluginThreadTypeUnavailable",
  { message: Schema.String },
) {}

/** Workspace visibility was asked for, but the owner has no workspace. */
class CreationSharingUnavailable extends Schema.TaggedError<CreationSharingUnavailable>()(
  "CreationSharingUnavailable",
  {},
) {}

/** Workspace visibility was asked for by an External API App. */
class CreationSharingForbidden extends Schema.TaggedError<CreationSharingForbidden>()(
  "CreationSharingForbidden",
  {},
) {}

const initialDispatchFailure = (cause: unknown) => {
  if (cause instanceof FlueError)
    switch (cause.type) {
      case "invalid_request":
        return new InitialMessageRejected();
      case "input_too_large":
        return new InitialMessageTooLarge();
      case "submission_conflict":
        return new InitialSubmissionConflict();
      case "agent_instance_exists":
        return new ThreadAlreadyStarted();
    }
  return new ThreadInitialAdmissionUnavailable();
};

/** A child's parent's chosen color, which it shows until it has its own. */
/** How many of a root's children its list item carries. */
/** A root's child count and, when any child calls for it, their activity. */
const childCountFields = (
  counts:
    | {
        readonly count: number;
        readonly activity: Parameters<typeof childActivityField>[0];
      }
    | undefined,
) =>
  counts === undefined
    ? {}
    : { childCount: counts.count, ...childActivityField(counts.activity) };

const CHILDREN_PER_ROOT = 100;

/** What an in-process caller asks a creation to record; see `Variables`. */
const threadCreationOptions = (
  creation: AppEnv["Variables"]["threadCreation"],
) =>
  creation === undefined
    ? undefined
    : {
        ...(creation.kind === undefined ? {} : { kind: creation.kind }),
        ...(creation.executionMode === undefined
          ? {}
          : { executionMode: creation.executionMode }),
        ...(creation.requestedByUserId === undefined
          ? {}
          : { requestedByUserId: creation.requestedByUserId as UserId }),
      };

/** Adds the checked plugin Thread type to the creation options. */
const withPluginThreadType = (
  options: ReturnType<typeof threadCreationOptions>,
  pluginThreadType: string | undefined,
) =>
  pluginThreadType === undefined ? options : { ...options, pluginThreadType };

const parentColorField = (
  parentColors: ReadonlyMap<ThreadId, ThreadColor>,
  thread: Pick<Thread, "parentThreadId">,
) => {
  const color =
    thread.parentThreadId === undefined
      ? undefined
      : parentColors.get(thread.parentThreadId);
  return color === undefined ? {} : { parentColor: color };
};

const threadData = (thread: Thread): ThreadData => ({
  id: thread.id,
  title: thread.title,
  projectId: thread.projectId,
  visibility: thread.visibility ?? "private",
  createdAt: thread.createdAt,
  updatedAt: thread.updatedAt,
  lastActivityAt: thread.lastActivityAt,
  activityStatus: thread.activityStatus,
  lifecycleState: thread.lifecycleState,
  pinnedAt: thread.pinnedAt,
  ...threadSnoozeData(thread),
  ...(thread.color === undefined ? {} : { color: thread.color }),
  ...(thread.pluginThreadType === undefined
    ? {}
    : { pluginThreadType: thread.pluginThreadType }),
  ...(isThreadTitlePending(thread) ? { titlePending: true } : {}),
  agentUrl: threadAgentUrl(thread.id),
  ...(thread.parentThreadId === undefined
    ? {}
    : { parentThreadId: thread.parentThreadId }),
  ...(thread.startedByThreadId === undefined
    ? {}
    : { startedByThreadId: thread.startedByThreadId }),
  ...(thread.kind === "space" ? { kind: "space" as const } : {}),
});

/**
 * Thread detail for a member of a shared Thread: the owner's personal agent
 * instructions, skill instructions, MCP endpoints, plugins, and snooze stay
 * private.
 * The agent still runs with them; the server supplies them (see
 * attributeSubmission).
 */
const withoutOwnerConfiguration = <
  Detail extends Pick<
    ThreadDetailData,
    "agentInitialization" | "snoozedUntil" | "snoozeWokeAt"
  >,
>({
  snoozedUntil: _snoozedUntil,
  snoozeWokeAt: _snoozeWokeAt,
  ...detail
}: Detail): Detail => ({
  ...(detail as Detail),
  agentInitialization: {
    ...detail.agentInitialization,
    personalInstructions: "",
    mcpConnections: [],
    plugins: [],
    skills: [],
  },
});

/** A Thread that was just created: no workspace yet and no messages. */
const NEW_THREAD_WORKSPACE = { ready: false, preparationStatus: null };

export const threadDetailData = Effect.fn("threadDetailData")(function* (
  binding: unknown,
  db: D1Database,
  thread: Thread,
  /** Creation resolves the detail before it inserts the Thread's row. */
  unpersisted = false,
) {
  const [
    mcpConnections,
    skills,
    plugins,
    executionWorkspace,
    parentColors,
    inboundMessages,
    { dispatch: initialDispatch, agent: pluginAgent },
  ] = yield* Effect.all(
    [
      // The Thread in hand names its owner and Project, so the policy does
      // not read the Thread's row again (#1156).
      resolveMcpAgentConnectionsFor(
        binding,
        thread.ownerUserId,
        thread.projectId,
      ).pipe(
        Effect.mapError(
          () => new PersistenceUnavailable({ operation: "resolve MCP policy" }),
        ),
      ),
      resolveSkillAgentData(binding, thread).pipe(
        Effect.mapError(
          () =>
            new PersistenceUnavailable({
              operation: "resolve skill snapshot",
            }),
        ),
      ),
      Effect.succeed([] as const),
      unpersisted
        ? Effect.succeed(NEW_THREAD_WORKSPACE)
        : Effect.tryPromise({
            try: () => readExecutionWorkspaceReadiness(db, thread.id),
            catch: () =>
              new PersistenceUnavailable({
                operation: "resolve execution workspace readiness",
              }),
          }),
      Effect.tryPromise({
        try: () =>
          readParentColors(
            db,
            thread.parentThreadId === undefined ? [] : [thread.parentThreadId],
          ),
        catch: () =>
          new PersistenceUnavailable({
            operation: "resolve parent Thread color",
          }),
      }),
      unpersisted
        ? Effect.succeed([])
        : Effect.tryPromise({
            try: () => readInboundMessages(db, thread.id),
            catch: () =>
              new PersistenceUnavailable({
                operation: "resolve inbound Thread messages",
              }),
          }),
      unpersisted
        ? Effect.succeed({ dispatch: null, agent: undefined })
        : Effect.tryPromise({
            // The plugin agent it runs as, in the same round trip.
            try: async () => {
              const [dispatchRows, agentRows] = await db.batch([
                initialDispatchStateStatement(db, thread.id),
                threadPluginAgentStatement(db, thread.id),
              ]);
              return {
                dispatch: initialDispatchStateOf(dispatchRows?.results[0]),
                agent: threadPluginAgentData(
                  agentRows?.results[0] as
                    | Parameters<typeof threadPluginAgentData>[0]
                    | undefined,
                ),
              };
            },
            catch: () =>
              new PersistenceUnavailable({
                operation: "resolve the first message's admission",
              }),
          }),
    ],
    // Seven reads, each at most one D1 round trip: one round, not two.
    { concurrency: "unbounded" },
  );
  return {
    ...threadData(thread),
    ...parentColorField(parentColors, thread),
    ...(inboundMessages.length === 0 ? {} : { inboundMessages }),
    ...(pluginAgent === undefined ? {} : { pluginAgent }),
    ...(initialDispatch === null
      ? {}
      : {
          initialDispatch:
            initialDispatch.state === "pending"
              ? { state: "pending" as const }
              : {
                  state: "failed" as const,
                  failureCode:
                    initialDispatch.failureCode ??
                    "INITIAL_ADMISSION_UNAVAILABLE",
                },
        }),
    agentInitialization: {
      personalInstructions: thread.agentInstructions.content,
      settingsRevision: thread.agentInstructions.revision,
      settingsVersion: thread.agentInstructions.version,
      selection: thread.selection,
      mcpConnections,
      plugins,
      skills,
    },
    executionWorkspace: {
      ready: executionWorkspace.ready,
      preparationStatus: executionWorkspace.preparationStatus,
    },
    ...("runner" in executionWorkspace &&
    executionWorkspace.runner !== undefined
      ? { runner: executionWorkspace.runner }
      : {}),
  } satisfies ThreadDetailData;
});

const threadServiceLayer = (db: D1Database) => {
  const d1 = D1Client.layer({ db });
  const workspace = WorkspaceRepositoryD1(db).pipe(Layer.provide(d1));
  const repositories = Layer.mergeAll(
    ProjectRepositoryD1,
    ThreadRepositoryD1,
    PersonalAgentInstructionsRepositoryD1,
    workspace,
  ).pipe(Layer.provide(d1));
  const settings = SettingsService.layer.pipe(Layer.provide(workspace));
  const policy = WorkspacePolicyService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        workspace,
        settings,
        WorkspacePolicyRepositoryD1(db),
        SettingsAudit.layer,
      ),
    ),
  );
  const skillService = SkillService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        SkillRepositoryD1(db),
        McpServerRepositoryD1(db),
        SettingsAudit.layer,
      ),
    ),
  );
  const threads = ThreadService.layer.pipe(
    Layer.provide(Layer.mergeAll(repositories, skillService)),
  );
  return Layer.merge(threads, policy);
};

type InitialThreadDispatcher = (
  request: Parameters<typeof dispatch>[1],
) => ReturnType<typeof dispatch>;

const dispatchInitialThreadMessage: InitialThreadDispatcher = (request) =>
  dispatch(DxAgent, request);

/**
 * The longest first-message request written with its Thread; a longer one
 * is admitted before the response instead. D1 holds rows up to 2 MB.
 */
const MAX_DEFERRED_INITIAL_REQUEST_LENGTH = 512 * 1024;

/** Waits between the request's own attempts to admit a first message. */
const INITIAL_DISPATCH_RETRY_DELAYS_MS = [250, 1_000];

/**
 * Starts the Thread's agent Durable Object without changing it, so its cold
 * start overlaps the dispatch preparation. It is Flue's instance lookup:
 * `null` means Flue holds no agent for the Thread.
 */
type InitialThreadAgentWarmer = (threadId: ThreadId) => Promise<unknown>;

const warmInitialThreadAgent: InitialThreadAgentWarmer = (threadId) =>
  getAgentInstance(DxAgent, threadId);

/**
 * A new Thread's own Orb, started while its first message is dispatched so
 * the run finds it starting or up. `start` runs the run's own checks before
 * the Orb starts and resolves true when one started; `stop` destroys it.
 */
interface InitialThreadOrb {
  readonly start: (threadId: ThreadId) => Promise<boolean>;
  readonly stop: (threadId: ThreadId) => Promise<void>;
}

const noInitialThreadOrb: InitialThreadOrb = {
  start: async () => false,
  stop: async () => undefined,
};

const initialThreadOrb: InitialThreadOrb = {
  start: (threadId) => ExecutionWorkspaces.prestart(threadId),
  stop: (threadId) => ExecutionWorkspaces.destroy(threadId),
};

const resolveCreationResponseDetail = <
  Detail,
  DetailError,
  DetailRequirements,
  AdmissionError,
  AdmissionRequirements,
>(
  detail: Effect.Effect<Detail, DetailError, DetailRequirements>,
  initialAdmission?: Effect.Effect<
    unknown,
    AdmissionError,
    AdmissionRequirements
  >,
): Effect.Effect<
  Detail,
  DetailError | AdmissionError,
  DetailRequirements | AdmissionRequirements
> => {
  if (initialAdmission === undefined) return detail;
  return Effect.all(
    [Effect.result(detail), Effect.result(initialAdmission)] as const,
    { concurrency: 2 },
  ).pipe(
    Effect.flatMap(([detailResult, admissionResult]) =>
      Result.isFailure(detailResult)
        ? Effect.fail<DetailError | AdmissionError>(detailResult.failure)
        : Result.isFailure(admissionResult)
          ? Effect.fail<DetailError | AdmissionError>(admissionResult.failure)
          : Effect.succeed(detailResult.success),
    ),
  );
};

type AuthorizedProjectSource = NonNullable<
  Awaited<ReturnType<typeof authorizeProjectSource>>
>;

/** The source a new Thread freezes: an exact snapshot, or anonymous intent. */
const threadSourceDraft = (
  projectId: ProjectId,
  authorizedSource: AuthorizedProjectSource,
) =>
  authorizedSource.kind === "anonymous"
    ? {
        kind: "pending" as const,
        intent: {
          version: 1 as const,
          projectId,
          bindingRevision: authorizedSource.bindingRevision,
          provider: authorizedSource.provider,
          repositoryName: authorizedSource.repositoryName,
          cloneUrl: authorizedSource.cloneUrl,
        },
      }
    : {
        kind: "finalized" as const,
        snapshot: {
          version: 2 as const,
          projectId,
          bindingRevision: authorizedSource.bindingRevision,
          provider: authorizedSource.provider,
          repositoryName: authorizedSource.fullName,
          cloneUrl: authorizedSource.cloneUrl,
          defaultBranch: authorizedSource.defaultBranch,
          sourceRevision: authorizedSource.commitSha,
          initialRef: `refs/heads/${authorizedSource.defaultBranch}`,
        },
        authority: {
          grantId: Schema.decodeUnknownSync(SourceControlGrantId)(
            authorizedSource.grantId,
          ),
          installationId: authorizedSource.installationId,
          providerWorkspaceId: authorizedSource.providerWorkspaceId,
          providerRepositoryId: authorizedSource.providerRepositoryId,
          authorizationEpoch: authorizedSource.authorizationEpoch,
          installationEpoch: authorizedSource.installationEpoch,
          policyRevision: authorizedSource.policyRevision,
          privateSubmoduleRepositoryIds: [],
        },
      };

/**
 * After a failed first dispatch, removes the Thread this request inserted
 * when Flue holds no agent for it: nothing was admitted, and an empty Thread
 * would otherwise appear in the sidebar. When Flue has the agent, or the
 * lookup fails, the Thread stays because it may hold the message; a same-ID
 * retry then returns its receipt. Succeeds with whether the Thread remains.
 */
const discardUnadmittedThread = (
  db: D1Database,
  thread: Thread,
  lookup: InitialThreadAgentWarmer,
  /** Stops what the Thread started; a failure keeps the Thread. */
  beforeDelete: () => Promise<void> = async () => undefined,
) =>
  Effect.promise(async () => {
    const kept = (event: string, error: unknown) => {
      threadPersistenceLogger.warn("Unadmitted Thread kept.", {
        event,
        threadId: thread.id,
        code: error instanceof Error ? error.name : "UNKNOWN",
      });
      return true;
    };
    let instance: unknown;
    try {
      instance = await lookup(thread.id);
    } catch (error) {
      return kept("thread_creation_instance_lookup_failed", error);
    }
    if (instance !== null) return true;
    try {
      // No run will use the Orb started beside the dispatch: stop it while
      // the row still names it.
      await beforeDelete();
    } catch (error) {
      return kept("thread_creation_orb_stop_failed", error);
    }
    try {
      // Files are linked only after admission, so none point at this row.
      await db
        .prepare("DELETE FROM threads WHERE id = ? AND owner_user_id = ?")
        .bind(thread.id, thread.ownerUserId)
        .run();
    } catch (error) {
      return kept("thread_creation_discard_failed", error);
    }
    threadPersistenceLogger.info("Unadmitted Thread removed.", {
      event: "thread_creation_discarded",
      threadId: thread.id,
    });
    return false;
  }).pipe(createPhase("discard"));

/** One `phase` span of `POST /v1/threads`, for the span harness and traces. */
const createPhase = (name: string) =>
  Effect.withSpan(`threads.create.${name}`, {
    attributes: { "dx.kind": "phase" },
  });

/**
 * How long archive waits for each agent to stop: a hung agent object must
 * not hold the archive open. A stop that times out is logged like a failure.
 */
const ARCHIVE_AGENT_STOP_TIMEOUT_MS = 5_000;

const withTimeout = <A>(work: Promise<A>, ms: number) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Timed out after ${ms} ms.`)),
        ms,
      );
    }),
  ]).finally(() => clearTimeout(timer));
};

/** Ends a Thread's running turn and the messages queued behind it. */
export type ThreadAgentStopper = (
  threadId: ThreadId,
  env: AppEnv["Bindings"],
) => Promise<void>;

export const createThreadRoutes = (
  dispatchInitialMessage: InitialThreadDispatcher = dispatchInitialThreadMessage,
  titleAgent: DxTitleAgentRunner = runDxTitleAgent,
  warmInitialAgent: InitialThreadAgentWarmer = warmInitialThreadAgent,
  initialOrb: InitialThreadOrb = noInitialThreadOrb,
  stopAgent: ThreadAgentStopper = async (threadId, env) =>
    (await import("../agents/routes.js")).stopThreadAgent(threadId, env),
  warmThreadObjects: InitialThreadObjectsWarmer = warmInitialThreadObjects,
) => {
  const threadRoutes = new Hono<AppEnv>();

  threadRoutes.post("/", async (context) => {
    const requestId = context.get("requestId");
    const startedAt = Date.now();
    let requestAdmittedAt = startedAt;
    let sourceAuthorizedAt = startedAt;
    let threadPersistedAt = startedAt;
    let agentWarmedAt: number | undefined;
    let detailResolvedAt: number | undefined;
    let initialMessageAdmittedAt: number | undefined;
    // Creation outlives the request: once it reaches Core, a closed tab or a
    // dropped connection cannot stop the Thread or its first message.
    const execution = (() => {
      try {
        return context.executionCtx;
      } catch {
        return undefined;
      }
    })();
    let settleTitlePersisted: ((persisted: boolean) => void) | undefined;
    const operation = Effect.gen(function* () {
      const input = yield* decodeJsonBody(
        context.req,
        CreateThreadRequestSchema,
        () => new InvalidThreadRequest(),
        MAX_CREATE_THREAD_REQUEST_BYTES,
      );
      requestAdmittedAt = Date.now();
      const db = yield* decodeD1Binding(context.env.DB);
      const principal = context.get("principal");
      // A Thread in a plugin's agent mode runs as the plugin's agent from
      // its first message: the mode is checked and recorded before anything
      // else, and the agent's model, when it names one, is the selection.
      const pluginAgentThreadId = input.threadId;
      const pluginAgentMode = input.pluginAgentMode;
      const creationSelection =
        pluginAgentMode === undefined || pluginAgentThreadId === undefined
          ? input.selection
          : yield* Effect.tryPromise({
              try: () =>
                bindPluginAgentMode({
                  bindings: context.env,
                  db,
                  ownerUserId: principal.userId,
                  threadId: pluginAgentThreadId,
                  agentMode: pluginAgentMode,
                  selection: input.selection,
                  ...(input.parentThreadId === undefined
                    ? {}
                    : { parentThreadId: input.parentThreadId }),
                }),
              catch: (cause) =>
                cause instanceof PluginAgentModeNotOffered
                  ? new PluginAgentModeUnavailable({ message: cause.message })
                  : PersistenceUnavailable.new(
                      { operation: "thread.bindPluginAgentMode" },
                      cause,
                    ),
            });
      // A plugin Thread type is checked before anything is written.
      const pluginThreadType = input.pluginThreadType;
      if (pluginThreadType !== undefined)
        yield* Effect.tryPromise({
          try: () =>
            checkPluginThreadType(db, {
              ownerUserId: principal.userId,
              ref: pluginThreadType,
              requestId: context.get("requestId"),
            }),
          catch: (cause) =>
            cause instanceof PluginThreadTypeNotOffered
              ? new PluginThreadTypeUnavailable({ message: cause.message })
              : PersistenceUnavailable.new(
                  { operation: "thread.checkPluginThreadType" },
                  cause,
                ),
        });
      // An agent that names its own model decides it: a Claude plan the
      // composer still held for another selection does not apply.
      // A Claude Code agent with no plan picked takes the one with the most
      // room that resets soonest, rather than asking.
      const creationClaudeConnectionId =
        pluginAgentMode === undefined
          ? input.claudeConnectionId
          : !(
                creationSelection?.kind === "model" &&
                isClaudeCodeModel(creationSelection.model)
              )
            ? undefined
            : (input.claudeConnectionId ??
              (yield* Effect.gen(function* () {
                const models = yield* Models;
                return yield* models.agentClaudePlan(
                  principal.userId,
                  creationSelection,
                );
              }).pipe(
                Effect.provide(Models.layer(context.env)),
                Effect.catchTag("ModelsUnavailable", ({ cause }) =>
                  Effect.fail(
                    PersistenceUnavailable.new(
                      { operation: "thread.pluginAgentClaudePlan" },
                      cause,
                    ),
                  ),
                ),
              )));
      // A Thread shared from its start passes the Share dialog's checks
      // before anything is read or written: a signed-in person, in an
      // active workspace, which the Thread is then shared with.
      const sharedWorkspaceId =
        input.visibility !== "workspace"
          ? undefined
          : !canUseSharedThreads(principal)
            ? yield* new CreationSharingForbidden()
            : yield* Effect.tryPromise({
                try: () => ownerWorkspaceId(db, principal.userId),
                catch: (cause) =>
                  PersistenceUnavailable.new(
                    { operation: "thread.resolveSharedWorkspace" },
                    cause,
                  ),
              }).pipe(
                Effect.flatMap((workspaceId) =>
                  workspaceId === undefined
                    ? Effect.fail(new CreationSharingUnavailable())
                    : Effect.succeed(workspaceId),
                ),
              );
      const workspace = WorkspaceRepositoryD1(db).pipe(
        Layer.provide(D1Client.layer({ db })),
      );
      const serviceLayer = threadServiceLayer(db);
      const requestedThreadId = input.threadId;
      const initialMessage = input.initialMessage;
      // A Space starts a Thread on someone's behalf: its first message is
      // theirs, as the person who asked the Space.
      const requesterUserId = context.get("threadCreation")
        ?.requestedByUserId as UserId | undefined;
      // These reads are independent: the first message's files, checked
      // before anything is created so a refused file never leaves an empty
      // Thread behind; the Thread an earlier attempt of this request made;
      // and the author of the first message.
      const [initialAttachments, existingThread, author] = yield* Effect.all(
        [
          initialMessage === undefined
            ? Effect.succeed(undefined)
            : Effect.tryPromise({
                try: () =>
                  resolveMessageAttachments(context.env, {
                    senderUserId: principal.userId,
                    body: initialMessage.body,
                  }),
                catch: (cause) =>
                  cause instanceof MessageAttachmentsRejected
                    ? new InvalidThreadRequest()
                    : new ThreadInitialAdmissionUnavailable(),
              }).pipe(createPhase("attachments")),
          requestedThreadId === undefined
            ? Effect.succeed(undefined)
            : Effect.gen(function* () {
                const service = yield* ThreadService;
                return yield* service
                  .get(principal, requestedThreadId)
                  .pipe(
                    Effect.catchTag("ThreadNotFound", () =>
                      Effect.succeed(undefined),
                    ),
                  );
              }).pipe(Effect.provide(serviceLayer), createPhase("existing")),
          initialMessage === undefined
            ? Effect.succeed(undefined)
            : Effect.tryPromise({
                try: () =>
                  userIdentity(db, requesterUserId ?? principal.userId),
                catch: () => new ThreadInitialAdmissionUnavailable(),
              }),
        ] as const,
        { concurrency: "unbounded" },
      );
      // DxTitleAgent needs an execution context to outlive the response.
      const titleExecution = execution;
      // DxTitleAgent starts as soon as creation of a new Thread begins, beside
      // model resolution, persistence, and dispatch. It waits for the row only
      // to store the title; a retry that finds the Thread reuses its title.
      // The title comes from what the person wrote, not the file list.
      const titleMessage = initialAttachments?.text;
      const titlePending =
        existingThread === undefined &&
        requestedThreadId !== undefined &&
        titleExecution !== undefined &&
        titleMessage !== undefined &&
        input.generateTitle !== false &&
        dxTitleAgentApplies(context.env, titleMessage);
      if (titlePending)
        titleExecution.waitUntil(
          titleAgent(context.env, {
            threadId: requestedThreadId,
            ownerUserId: principal.userId,
            selection: creationSelection ?? defaultThreadModelSelection(),
            message: titleMessage,
            persisted: new Promise<boolean>((resolve) => {
              settleTitlePersisted = resolve;
            }),
          }),
        );
      // Admission of a runner profile: the requested one, or for a first
      // message the Project's, which the Thread's Orb pin also uses.
      // A Space coordinator on the deployment's default may pin a named
      // size kept out of the Orb picker; one a person chose may not.
      const coordinatorOrb =
        context.get("threadCreation")?.coordinatorOrb === true;
      const unofferedOrb =
        coordinatorOrb && context.get("threadCreation")?.unofferedOrb === true;
      const creationDeploymentOrbs = (runnerProfileId: RunnerProfileId) =>
        unofferedOrb
          ? loadDeploymentOrbs(context.env, true)
          : deploymentOrbsFor(context.env, runnerProfileId);
      const admitRunnerProfile = (runnerProfileId: RunnerProfileId) =>
        Effect.gen(function* () {
          const catalog = yield* loadRunnerProfileCatalog(
            context.env,
            yield* Effect.promise(() =>
              creationDeploymentOrbs(runnerProfileId),
            ),
          );
          const profile = yield* selectRunnerProfile(catalog, runnerProfileId);
          const policy = yield* WorkspacePolicyService;
          yield* policy.evaluateForUser(principal.userId, {
            kind: "execution.admit",
            runnerProfileId: profile.id,
            runnerAdapter: profile.adapter,
          });
          return profile.id;
        });
      // A new Thread passes every gate that can refuse it before its row is
      // written; each gate that does not depend on another runs beside it.
      const target: {
        readonly thread: Thread;
        readonly detail: ThreadDetailData;
        /** What a new Thread writes with its row; absent for a retry. */
        readonly insert?: {
          readonly source?: ReturnType<typeof threadSourceDraft>;
          readonly pin?: ThreadExecutionPin;
          readonly claudeConnectionId?: string;
        };
      } =
        existingThread !== undefined
          ? {
              thread: existingThread,
              detail: yield* resolveCreationResponseDetail(
                threadDetailData(context.env.DB, db, existingThread),
                // A retry still checks the Thread's runner before dispatch.
                initialMessage === undefined
                  ? undefined
                  : resolveExecutionRunnerProfile(
                      context.env,
                      existingThread.id,
                    ).pipe(
                      Effect.catchTag("ExecutionRunnerProfileUnavailable", () =>
                        Effect.fail(new ThreadInitialAdmissionUnavailable()),
                      ),
                    ),
              ).pipe(createPhase("detail")),
            }
          : yield* Effect.gen(function* () {
              const projectId = input.projectId;
              const requestedRunnerProfileId = input.runnerProfileId;
              const service = yield* ThreadService;
              // An External API App reaches only its workspace's Projects:
              // refuse any other before source admission or the Orb pin
              // reads it.
              if (
                projectId !== undefined &&
                principal.application !== undefined
              )
                yield* Effect.gen(function* () {
                  const projects = yield* ProjectRepository;
                  return yield* projects.findOwnedById(
                    projectId,
                    projectReaderOf(principal),
                  );
                }).pipe(
                  Effect.provide(
                    ProjectRepositoryD1.pipe(
                      Layer.provide(D1Client.layer({ db })),
                    ),
                  ),
                );
              const modelRoute = Effect.gen(function* () {
                const models = yield* Models;
                return yield* models.resolve(
                  principal.userId,
                  creationSelection ?? defaultThreadModelSelection(),
                  creationClaudeConnectionId === undefined
                    ? {}
                    : { claudeConnectionId: creationClaudeConnectionId },
                );
              }).pipe(
                Effect.provide(Models.layer(context.env)),
                Effect.catchTag("ModelsUnavailable", ({ cause }) =>
                  Effect.fail(
                    PersistenceUnavailable.new(
                      { operation: "thread.resolveModelSelection" },
                      cause,
                    ),
                  ),
                ),
                createPhase("model"),
              );
              const requestedRunner =
                requestedRunnerProfileId === undefined
                  ? Effect.succeed(undefined)
                  : admitRunnerProfile(requestedRunnerProfileId).pipe(
                      createPhase("runner"),
                    );
              const authorizedSource =
                projectId === undefined
                  ? Effect.succeed(undefined)
                  : Effect.tryPromise({
                      try: () =>
                        authorizeProjectSource({
                          db,
                          bindings: context.env,
                          projectId,
                          ownerUserId: principal.userId,
                          waitUntil: (promise) =>
                            context.executionCtx.waitUntil(promise),
                        }),
                      catch: (cause) =>
                        cause instanceof SourceControlAccessDenied ||
                        cause instanceof SourceControlProviderFailure
                          ? cause
                          : new SourceControlProviderFailure({
                              provider: "github",
                              retryable: true,
                            }),
                    }).pipe(createPhase("source"));
              const projectSelection =
                projectId === undefined
                  ? Effect.gen(function* () {
                      const membership = yield* Effect.gen(function* () {
                        const repository = yield* WorkspaceRepository;
                        return yield* repository.findByUser(principal.userId);
                      }).pipe(Effect.provide(workspace));
                      const catalog = yield* loadRunnerProfileCatalog(
                        context.env,
                      );
                      const signingCapabilities =
                        yield* signingBackendCapabilities(context.env);
                      const defaults = yield* ProjectDefaultsService;
                      const snapshot = yield* defaults.snapshotForProject(
                        principal,
                        catalog,
                        {
                          ...(Option.isNone(membership)
                            ? {}
                            : {
                                workspaceSlug:
                                  membership.value.workspace.shortName,
                              }),
                          publicCodeEnabled: false,
                          projectless: true,
                          deploymentSigningAvailable: signingCapabilities.some(
                            ({ source, state }) =>
                              source === "deployment" && state === "available",
                          ),
                        },
                      );
                      return { kind: "projectless" as const, snapshot };
                    }).pipe(
                      Effect.provide(projectDefaultsLayersFor(db)),
                      createPhase("project-defaults"),
                    )
                  : Effect.succeed({ kind: "project" as const, projectId });
              const thread = Effect.gen(function* () {
                const project = yield* projectSelection;
                // The Thread pins its Orb (provider, size, and whose key pays)
                // in the same write; the provider set resolves only here. A
                // Thread in executor mode has no Orb, so it pins none and
                // needs no Orb provider.
                const executorMode =
                  context.get("threadCreation")?.executionMode === "executor";
                const executionPin = executorMode
                  ? Effect.succeed(undefined)
                  : Effect.tryPromise({
                      try: async () =>
                        resolveThreadExecutionPin({
                          db,
                          bindings: context.env,
                          userId: principal.userId,
                          hiddenProviders: () =>
                            hiddenOrbProviders(context.env, principal),
                          closedProviders: () =>
                            registeredClosedOrbProviders(
                              context.env,
                              principal.userId,
                            ),
                          projectId:
                            project.kind === "project"
                              ? project.projectId
                              : null,
                          runnerProfileId: requestedRunnerProfileId,
                          ...(input.runnerMachineId === undefined
                            ? {}
                            : { runnerMachineId: input.runnerMachineId }),
                          connectors: orbProviderConnectors,
                          ...(unofferedOrb &&
                          requestedRunnerProfileId !== undefined
                            ? {
                                deploymentOrbs: await creationDeploymentOrbs(
                                  requestedRunnerProfileId,
                                ),
                              }
                            : {}),
                          ...(project.kind === "projectless"
                            ? {
                                projectlessRunnerProfileId:
                                  project.snapshot.configuration
                                    .runnerProfileId,
                              }
                            : {}),
                        }),
                      catch: (cause) =>
                        cause instanceof OrbUnavailable
                          ? cause
                          : PersistenceUnavailable.new(
                              { operation: "thread.resolveOrb" },
                              cause,
                            ),
                    }).pipe(createPhase("orb-pin"));
                const [pin, prepared] = yield* Effect.all(
                  [
                    executionPin,
                    service
                      .prepare(
                        principal,
                        project,
                        input.title ?? UNTITLED_THREAD_TITLE,
                        creationSelection,
                        requestedThreadId,
                        requestedRunnerProfileId,
                        titlePending,
                        input.parentThreadId,
                        sharedWorkspaceId === undefined
                          ? undefined
                          : "workspace",
                        withPluginThreadType(
                          threadCreationOptions(context.get("threadCreation")),
                          pluginThreadType,
                        ),
                      )
                      .pipe(
                        // Only the parent lookup reports a missing Thread here.
                        Effect.catchTag("ThreadNotFound", () =>
                          Effect.fail(new InvalidThreadRequest()),
                        ),
                        createPhase("prepare"),
                      ),
                  ] as const,
                  { concurrency: "unbounded" },
                );
                // The first message runs on the Project's size when none was
                // requested: admit it now rather than at the Orb's start.
                const projectRunnerProfileId =
                  requestedRunnerProfileId !== undefined ||
                  initialMessage === undefined
                    ? undefined
                    : project.kind === "projectless"
                      ? project.snapshot.configuration.runnerProfileId
                      : prepared.project?.configuration.runnerProfileId;
                const [detail] = yield* Effect.all(
                  [
                    threadDetailData(
                      context.env.DB,
                      db,
                      prepared.thread,
                      true,
                    ).pipe(createPhase("detail")),
                    projectRunnerProfileId === undefined
                      ? Effect.succeed(undefined)
                      : admitRunnerProfile(projectRunnerProfileId).pipe(
                          createPhase("runner"),
                        ),
                  ] as const,
                  { concurrency: "unbounded" },
                );
                return { thread: prepared.thread, pin, detail };
              });
              const [route, , source, next] = yield* Effect.all(
                [
                  modelRoute,
                  requestedRunner,
                  authorizedSource,
                  thread,
                ] as const,
                { concurrency: "unbounded" },
              );
              sourceAuthorizedAt = Date.now();
              return {
                thread: next.thread,
                detail: next.detail,
                insert: {
                  pin: next.pin,
                  claudeConnectionId: route.claudeConnectionId,
                  // A Space coordinator's Orb runs no repository.
                  source:
                    projectId === undefined ||
                    source === undefined ||
                    coordinatorOrb
                      ? undefined
                      : threadSourceDraft(projectId, source),
                },
              };
            }).pipe(Effect.provide(serviceLayer));
      const detail = target.detail;
      detailResolvedAt = Date.now();
      // Flue checks the same limits at admission; checking here refuses the
      // message before an empty Thread exists.
      if (
        initialMessage !== undefined &&
        !v.is(DxAgentInitialDataSchema, detail.agentInitialization)
      )
        return yield* new InitialMessageRejected();
      // Every check has passed: wake the objects the first turn reaches, so
      // their cold starts overlap persistence and the agent's own start.
      // Best effort, and the response never waits for it.
      if (target.insert !== undefined && initialMessage !== undefined) {
        const warming = warmThreadObjects(context.env, target.thread.id).catch(
          () => undefined,
        );
        execution?.waitUntil(warming);
      }
      // The files are linked to the Thread only once Flue admits the message.
      const admitted =
        initialAttachments === undefined
          ? undefined
          : messageAttachmentBody(
              context.env,
              initialAttachments,
              context.req.url,
            );
      const messageSourceThreadId = context.get("messageSourceThreadId");
      // A Workspace Thread's first message tags workspace members (#1636),
      // as a shared Thread's later messages do. Only a person's own message
      // does: an agent's or an automation's never notifies anyone.
      const initialMentions =
        sharedWorkspaceId === undefined ||
        requestedThreadId === undefined ||
        initialAttachments === undefined ||
        messageSourceThreadId !== undefined ||
        context.get("messageAutomation") !== undefined
          ? undefined
          : yield* Effect.tryPromise({
              try: () =>
                resolveInitialMentions(db, {
                  threadId: requestedThreadId,
                  ownerUserId: principal.userId,
                  sharedWorkspaceId,
                  text: initialAttachments.text,
                }),
              catch: () => new ThreadInitialAdmissionUnavailable(),
            }).pipe(createPhase("mentions"));
      /** Tells the tagged members, once, for the request that made it. */
      const announceMentions = () =>
        initialMentions === undefined || !insertedThread
          ? Effect.void
          : Effect.promise(() =>
              announceInitialMentions(
                () => context.executionCtx,
                context.env,
                db,
                {
                  threadId: thread.id,
                  ownerUserId: principal.userId,
                  mentions: initialMentions,
                },
              ),
            ).pipe(createPhase("mentions-announce"));
      /** Flue's request for the first message, delivered to `forThread`. */
      const initialRequest = (
        forThread: Thread,
        agentInitialization: ThreadDetailData["agentInitialization"],
      ): InitialDispatchRequest | undefined =>
        initialMessage === undefined ||
        admitted === undefined ||
        author === undefined
          ? undefined
          : {
              id: forThread.id,
              uid: null,
              // A Thread an agent started reports to that agent's Thread.
              initialData:
                messageSourceThreadId === undefined
                  ? agentInitialization
                  : {
                      ...agentInitialization,
                      startedByThreadId: messageSourceThreadId,
                    },
              message: {
                kind: "user",
                body: withMessageAuthor(
                  {
                    author: {
                      role:
                        requesterUserId === undefined ||
                        requesterUserId === forThread.ownerUserId
                          ? "owner"
                          : "contributor",
                      userId: requesterUserId ?? forThread.ownerUserId,
                      ...author,
                    },
                    // Set only by the in-process Thread tools.
                    ...(messageSourceThreadId === undefined
                      ? {}
                      : { sourceThreadId: messageSourceThreadId }),
                    // Set only by the automation sweep.
                    ...(context.get("messageAutomation") === undefined
                      ? {}
                      : { automation: context.get("messageAutomation") }),
                    ...(initialMentions === undefined
                      ? {}
                      : {
                          mentions: initialMentions.mentions,
                          messageId: initialMentions.messageId,
                        }),
                  },
                  admitted.body,
                ),
                attachments: [...initialMessage.attachments],
              },
              idempotencyKey: INITIAL_IDEMPOTENCY_KEY,
            };
      // A new Thread's first message is written with its row and admitted
      // after the response, so the person does not wait for the agent's
      // Durable Object to start (#1590). Inline images are too large for
      // the row; such a message is admitted before the response, as before.
      const deferred = (() => {
        if (
          target.insert === undefined ||
          initialMessage === undefined ||
          initialMessage.attachments.length > 0
        )
          return undefined;
        const request = initialRequest(
          target.thread,
          detail.agentInitialization,
        );
        if (request === undefined) return undefined;
        const requestJson = JSON.stringify(request);
        if (requestJson.length > MAX_DEFERRED_INITIAL_REQUEST_LENGTH)
          return undefined;
        return {
          request,
          draft: {
            requestJson,
            attachmentIds:
              initialAttachments?.rows.map(({ id }) => id) ?? ([] as string[]),
            senderUserId: principal.userId,
          },
        };
      })();
      let insertedThread = false;
      const insert = target.insert;
      const thread =
        insert === undefined
          ? target.thread
          : yield* Effect.gen(function* () {
              const service = yield* ThreadService;
              return yield* service
                .insert(
                  target.thread,
                  insert.source,
                  insert.pin,
                  insert.claudeConnectionId,
                  deferred?.draft,
                  sharedWorkspaceId,
                )
                .pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      insertedThread = true;
                    }),
                  ),
                  Effect.catchTag("PersistenceUnavailable", (failure) =>
                    requestedThreadId === undefined
                      ? Effect.fail(failure)
                      : // A concurrent request created this row; its own
                        // title job owns the title.
                        service.get(principal, requestedThreadId).pipe(
                          // Or the ID is a deleted Thread's tombstone,
                          // which keeps it forever.
                          Effect.catchTag("ThreadNotFound", () =>
                            Effect.promise(() =>
                              isDeletedThread(db, requestedThreadId),
                            ).pipe(
                              Effect.flatMap((deleted) =>
                                Effect.fail<
                                  ThreadIdUnavailable | PersistenceUnavailable
                                >(
                                  deleted ? new ThreadIdUnavailable() : failure,
                                ),
                              ),
                            ),
                          ),
                        ),
                  ),
                  createPhase("persist"),
                );
            }).pipe(Effect.provide(serviceLayer));
      threadPersistedAt = Date.now();
      // A concurrent attempt inserted the row first: dispatch what it stored.
      const dispatchDetail =
        insert !== undefined && !insertedThread
          ? yield* threadDetailData(context.env.DB, db, thread).pipe(
              createPhase("detail"),
            )
          : detail;
      if (
        initialMessage === undefined ||
        admitted === undefined ||
        author === undefined
      ) {
        settleTitlePersisted?.(insertedThread);
        const body = yield* Schema.encodeUnknownEffect(
          CreateThreadResponseSchema,
        )({ status: "success", data: dispatchDetail });
        return { body, threadId: thread.id };
      }
      // A new Thread's Orb starts beside the first message's admission,
      // behind the same checks as its run; the run's activation finds it
      // starting or up.
      const startOrb = () =>
        insertedThread &&
        !runsWithoutOrb({ executionMode: thread.executionMode ?? "orb" })
          ? initialOrb.start(thread.id).catch((cause: unknown) => {
              threadPersistenceLogger.warn(
                "The new Thread's Orb did not start early.",
                {
                  event: "thread_creation_orb_prestart_failed",
                  threadId: thread.id,
                  code: cause instanceof Error ? cause.name : "UNKNOWN",
                },
              );
              return false;
            })
          : Promise.resolve(false);
      if (insertedThread && deferred !== undefined) {
        // The Thread and its first message are stored: answer with the
        // receipt Flue will give the message, and admit it after.
        settleTitlePersisted?.(true);
        const orbStarted = startOrb();
        execution?.waitUntil(orbStarted);
        const delivery = deliverInitialDispatch(
          {
            db,
            dispatch: dispatchInitialMessage,
            linkAttachments: (pending) =>
              linkMessageAttachments(db, {
                threadId: pending.threadId,
                senderUserId: pending.senderUserId,
                rows: pending.attachmentIds.map((id) => ({ id })),
              }),
            invalidate: (threadId) =>
              publishRealtimeInvalidation(
                context.env,
                threadId,
                "thread.invalidated",
              ),
            // A Space's child shows working on its card from admission;
            // other Threads wait for Flue's own observation and pay nothing.
            ...(requesterUserId === undefined
              ? {}
              : {
                  recordAdmission: (
                    admitted: Parameters<
                      typeof recordAdmittedThreadSubmission
                    >[1],
                  ) => recordAdmittedThreadSubmission(context.env, admitted),
                }),
            afterFailure: async () => {
              if (await orbStarted) await initialOrb.stop(thread.id);
            },
            retryDelaysMs: INITIAL_DISPATCH_RETRY_DELAYS_MS,
          },
          {
            threadId: thread.id,
            request: deferred.request,
            attachmentIds: deferred.draft.attachmentIds,
            senderUserId: principal.userId,
            attempts: 0,
          },
        ).then(async (outcome) => {
          if (outcome.kind !== "admitted") return;
          const observations = submissionStartupObservations(
            requestId,
            thread.id,
            outcome.receipt,
            startedAt,
            outcome.acceptedAt,
          );
          if (observations !== undefined)
            await recordStartupPhases(context.env.DB, observations);
        });
        // Without an execution context nothing outlives the response.
        if (execution === undefined) yield* Effect.promise(() => delivery);
        else execution.waitUntil(delivery);
        // Stored with its first message, the Thread exists for them now.
        yield* announceMentions();
        const body = yield* Schema.encodeUnknownEffect(
          CreateThreadResponseSchema,
        )({
          status: "success",
          data: {
            ...dispatchDetail,
            initialDispatch: { state: "pending" },
          },
          initialSubmission: {
            submissionId: yield* Effect.promise(() =>
              initialSubmissionId(thread.id),
            ),
          },
        });
        return { body, threadId: thread.id };
      }
      // The Thread now exists, so its agent is real: start it while the
      // dispatch is prepared.
      void warmInitialAgent(thread.id).then(
        () => {
          agentWarmedAt = Date.now();
        },
        () => undefined,
      );
      const orbStarted = startOrb();
      execution?.waitUntil(orbStarted);
      const request = initialRequest(
        thread,
        dispatchDetail.agentInitialization,
      );
      const receipt = yield* Effect.tryPromise({
        try: () =>
          request === undefined
            ? Promise.reject(new Error("The first message is incomplete."))
            : dispatchInitialMessage(request),
        catch: initialDispatchFailure,
      }).pipe(
        createPhase("dispatch"),
        Effect.tapError(() =>
          insertedThread
            ? discardUnadmittedThread(
                db,
                thread,
                warmInitialAgent,
                async () => {
                  if (await orbStarted) await initialOrb.stop(thread.id);
                },
              ).pipe(
                Effect.tap((kept) =>
                  Effect.sync(() => settleTitlePersisted?.(kept)),
                ),
              )
            : Effect.void,
        ),
      );
      settleTitlePersisted?.(insertedThread);
      initialMessageAdmittedAt = Date.now();
      yield* announceMentions();
      if (initialAttachments !== undefined)
        yield* Effect.promise(() =>
          linkMessageAttachments(context.env.DB as D1Database, {
            threadId: thread.id,
            senderUserId: principal.userId,
            rows: initialAttachments.rows,
          }).catch((cause) =>
            threadPersistenceLogger.warn(
              "Message attachments were not recorded.",
              {
                event: "message_attachments_record_failed",
                threadId: thread.id,
                code: cause instanceof Error ? cause.name : "UNKNOWN",
              },
            ),
          ),
        ).pipe(createPhase("attachments-link"));
      const observations = submissionStartupObservations(
        requestId,
        thread.id,
        receipt,
        startedAt,
      );
      if (observations !== undefined)
        yield* Effect.promise(() =>
          scheduleStartupPersistence(
            () => context.executionCtx,
            recordStartupPhases(context.env.DB, observations),
          ),
        );
      const body = yield* Schema.encodeUnknownEffect(
        CreateThreadResponseSchema,
      )({
        status: "success",
        data: dispatchDetail,
        initialSubmission: { submissionId: receipt.submissionId },
      });
      return { body, threadId: thread.id };
    });

    const completion = Effect.runPromise(Effect.result(operation)).then(
      async (result) => {
        // A creation that failed before persisting leaves no row to title.
        settleTitlePersisted?.(false);
        if (Result.isSuccess(result))
          await scheduleRealtimeInvalidation(
            () => context.executionCtx,
            context.env,
            result.success.threadId,
            "thread.invalidated",
          );
        return result;
      },
    );
    execution?.waitUntil(completion);
    const result = await completion;
    if (Result.isSuccess(result)) {
      const responseReadyAt = Date.now();
      const decodedCorrelation = Schema.decodeUnknownResult(
        StartupTraceCorrelation,
      )({
        journey: "thread_create",
        requestId,
        threadId: result.success.threadId,
      });
      if (Result.isFailure(decodedCorrelation))
        return context.json(result.success.body, 201);
      const correlation = decodedCorrelation.success;
      const observations = [
        startupObservation(
          correlation,
          "request_admitted",
          startedAt,
          requestAdmittedAt,
        ),
        startupObservation(
          correlation,
          "source_authorized",
          startedAt,
          sourceAuthorizedAt,
        ),
        startupObservation(
          correlation,
          "thread_persisted",
          startedAt,
          threadPersistedAt,
        ),
        startupObservation(
          correlation,
          "response_ready",
          startedAt,
          responseReadyAt,
        ),
      ];
      // Header-only marks between persistence and the response.
      const responseMarks = [
        ["agent_warmed", agentWarmedAt],
        ["detail_resolved", detailResolvedAt],
        ["initial_message_admitted", initialMessageAdmittedAt],
      ] as const;
      context.header(
        "Server-Timing",
        [
          startupServerTiming(observations),
          ...responseMarks.flatMap(([phase, at]) =>
            at === undefined ? [] : [`dx_${phase};dur=${at - startedAt}`],
          ),
        ].join(", "),
      );
      await scheduleStartupPersistence(
        () => context.executionCtx,
        recordStartupPhases(context.env.DB, observations),
      );
      return context.json(result.success.body, 201);
    }

    return Match.value(result.failure).pipe(
      Match.tags({
        InvalidThreadRequest: () =>
          context.json(
            Schema.encodeUnknownSync(CreateThreadInvalidRequestResponseSchema)({
              status: "error",
              data: {
                code: "INVALID_REQUEST",
                message: "Request validation failed.",
                requestId,
              },
            }),
            400,
          ),
        PluginThreadTypeUnavailable: (failure: PluginThreadTypeUnavailable) =>
          context.json(
            Schema.encodeUnknownSync(
              CreateThreadPluginThreadTypeUnavailableResponseSchema,
            )({
              status: "error",
              data: {
                code: "PLUGIN_THREAD_TYPE_UNAVAILABLE",
                message: failure.message,
                requestId,
              },
            }),
            422,
          ),
        PluginAgentModeUnavailable: (failure: PluginAgentModeUnavailable) =>
          context.json(
            Schema.encodeUnknownSync(
              CreateThreadPluginAgentModeUnavailableResponseSchema,
            )({
              status: "error",
              data: {
                code: "PLUGIN_AGENT_MODE_UNAVAILABLE",
                message: failure.message,
                requestId,
              },
            }),
            422,
          ),
        ProjectNotFound: () =>
          context.json(
            Schema.encodeUnknownSync(CreateThreadProjectNotFoundResponseSchema)(
              {
                status: "error",
                data: {
                  code: "PROJECT_NOT_FOUND",
                  message: "Project not found.",
                  requestId,
                },
              },
            ),
            404,
          ),
        ModelNotServed: (failure: ModelNotServed) =>
          context.json(
            Schema.encodeUnknownSync(
              CreateThreadModelRouteUnavailableResponseSchema,
            )({
              status: "error",
              data: {
                code: "MODEL_NOT_SERVED",
                message: "The selected model is not currently served.",
                requestId,
                model: failure.model,
                reason: failure.reason,
              },
            }),
            422,
          ),
        ClaudePlanRefused: (failure: ClaudePlanRefused) =>
          context.json(
            Schema.encodeUnknownSync(
              CreateThreadClaudePlanRefusedResponseSchema,
            )({
              status: "error",
              data: {
                code:
                  failure.reason === "used-up"
                    ? "CLAUDE_PLAN_USED_UP"
                    : "CLAUDE_PLAN_UNAVAILABLE",
                message: failure.message,
                requestId,
                ...(failure.resetsAt === undefined
                  ? {}
                  : {
                      resetsAt: new Date(failure.resetsAt * 1000).toISOString(),
                    }),
              },
            }),
            failure.reason === "used-up" ? 409 : 400,
          ),
        ThreadIdUnavailable: () =>
          context.json(
            Schema.encodeUnknownSync(ThreadIdUnavailableResponseSchema)({
              status: "error",
              data: {
                code: "THREAD_ID_UNAVAILABLE",
                message:
                  "This Thread ID belonged to a deleted Thread and cannot be reused.",
                requestId,
              },
            }),
            409,
          ),
        ThreadInitialAdmissionUnavailable: () =>
          context.json(
            Schema.encodeUnknownSync(
              CreateThreadInitialAdmissionUnavailableResponseSchema,
            )({
              status: "error",
              data: {
                code: "INITIAL_ADMISSION_UNAVAILABLE",
                message:
                  "The initial prompt could not be accepted. Please retry.",
                requestId,
              },
            }),
            503,
          ),
        InitialMessageRejected: () =>
          context.json(
            Schema.encodeUnknownSync(
              CreateThreadInitialMessageRejectedResponseSchema,
            )({
              status: "error",
              data: {
                code: "INITIAL_MESSAGE_REJECTED",
                message: "The first message could not be accepted.",
                requestId,
              },
            }),
            422,
          ),
        InitialMessageTooLarge: () =>
          context.json(
            Schema.encodeUnknownSync(
              CreateThreadInitialMessageTooLargeResponseSchema,
            )({
              status: "error",
              data: {
                code: "INITIAL_MESSAGE_TOO_LARGE",
                message: "The first message is too large.",
                requestId,
              },
            }),
            413,
          ),
        InitialSubmissionConflict: () =>
          context.json(
            Schema.encodeUnknownSync(
              CreateThreadInitialSubmissionConflictResponseSchema,
            )({
              status: "error",
              data: {
                code: "INITIAL_SUBMISSION_CONFLICT",
                message: "This Thread already has a different first message.",
                requestId,
              },
            }),
            409,
          ),
        ThreadAlreadyStarted: () =>
          context.json(
            Schema.encodeUnknownSync(CreateThreadAlreadyStartedResponseSchema)({
              status: "error",
              data: {
                code: "THREAD_ALREADY_STARTED",
                message: "This Thread has already started.",
                requestId,
              },
            }),
            409,
          ),
        WorkspacePolicyDenied: (denial: WorkspacePolicyDenied) =>
          context.json(
            Schema.encodeUnknownSync(CreateThreadPolicyDeniedResponseSchema)({
              status: "error",
              data: {
                code: "WORKSPACE_POLICY_DENIED",
                message: "Workspace policy does not allow this Thread.",
                requestId,
                reason: denial.reason,
              },
            }),
            403,
          ),
        ProjectPolicyForbidden: () =>
          context.json(
            Schema.encodeUnknownSync(
              CreateThreadProjectlessForbiddenResponseSchema,
            )({
              status: "error",
              data: {
                code: "PROJECT_CREATION_FORBIDDEN",
                message: "Workspace policy does not allow this project.",
                requestId,
              },
            }),
            403,
          ),
        SettingsScopeForbidden: () =>
          context.json(
            Schema.encodeUnknownSync(
              CreateThreadProjectlessForbiddenResponseSchema,
            )({
              status: "error",
              data: {
                code: "PROJECT_CREATION_FORBIDDEN",
                message: "Workspace policy does not allow this project.",
                requestId,
              },
            }),
            403,
          ),
        OrbUnavailable: (failure: OrbUnavailable) =>
          context.json(
            Schema.encodeUnknownSync(CreateThreadOrbUnavailableResponseSchema)({
              status: "error",
              data: {
                code: "ORB_UNAVAILABLE",
                message: "The selected Orb is not available.",
                requestId,
                reason: failure.reason,
                ...(failure.reason === "beta-provider-off"
                  ? { detail: betaProviderOffDetail(failure.provider) }
                  : {}),
              },
            }),
            409,
          ),
        CreationSharingUnavailable: () =>
          context.json(
            Schema.encodeUnknownSync(
              CreateThreadSharingUnavailableResponseSchema,
            )({
              status: "error",
              data: {
                code: "THREAD_SHARING_UNAVAILABLE",
                message: "Join or create a workspace to share Threads.",
                requestId,
              },
            }),
            409,
          ),
        CreationSharingForbidden: () =>
          context.json(
            Schema.encodeUnknownSync(
              CreateThreadSharingForbiddenResponseSchema,
            )({
              status: "error",
              data: {
                code: "THREAD_SHARING_FORBIDDEN",
                message: "Only a signed-in person can share a Thread.",
                requestId,
              },
            }),
            403,
          ),
        RunnerProfileUnavailable: () =>
          context.json(
            Schema.encodeUnknownSync(
              CreateThreadRunnerUnavailableResponseSchema,
            )({
              status: "error",
              data: {
                code: "RUNNER_PROFILE_UNAVAILABLE",
                message: "The selected runner profile is unavailable.",
                requestId,
              },
            }),
            409,
          ),
        RunnerProfileConfigurationUnavailable: () =>
          context.json(
            Schema.encodeUnknownSync(
              CreateThreadPersistenceUnavailableResponseSchema,
            )({
              status: "error",
              data: {
                code: "PERSISTENCE_UNAVAILABLE",
                message: "Persistence is temporarily unavailable.",
                requestId,
              },
            }),
            503,
          ),
        PersonalAccountNotFound: (error) => {
          throw error;
        },
        PersistenceUnavailable: () =>
          context.json(
            Schema.encodeUnknownSync(
              CreateThreadPersistenceUnavailableResponseSchema,
            )({
              status: "error",
              data: {
                code: "PERSISTENCE_UNAVAILABLE",
                message: "Persistence is temporarily unavailable.",
                requestId,
              },
            }),
            503,
          ),
        SourceControlAccessDenied: (failure) =>
          context.json(
            Schema.encodeUnknownSync(SourceControlDeniedResponseSchema)({
              status: "error",
              data: {
                code: "SOURCE_AUTHORIZATION_DENIED",
                message:
                  "Source access requires action before this operation can continue.",
                requestId,
                reason: failure.reason,
                action: failure.action,
              },
            }),
            409,
          ),
        SourceControlProviderFailure: (failure) =>
          context.json(
            Schema.encodeUnknownSync(
              SourceControlProviderFailureResponseSchema,
            )({
              status: "error",
              data: {
                code: "SOURCE_PROVIDER_UNAVAILABLE",
                message: "Source authorization could not be confirmed.",
                requestId,
                retryable: failure.retryable,
              },
            }),
            503,
          ),
        D1BindingUnavailable: (error) => {
          throw error;
        },
        ConfigError: (error) => {
          throw error;
        },
        SchemaError: (error) => {
          throw error;
        },
        SettingsMembershipInvariantViolation: (error) => {
          throw error;
        },
      }),
      Match.exhaustive,
    );
  });

  threadRoutes.get("/", async (context) => {
    const requestId = context.get("requestId");
    const operation = Effect.gen(function* () {
      const query = yield* decodeRequestInput(
        ListThreadsQuerySchema,
        context.req.query(),
        () => new InvalidThreadRequest(),
      );
      const db = yield* decodeD1Binding(context.env.DB);
      const principal = context.get("principal");
      const page = yield* Effect.gen(function* () {
        const service = yield* ThreadService;
        return yield* service.list(principal, query.projectId, {
          cursor: query.cursor,
          limit: query.limit,
          lifecycleState: query.lifecycleState,
          ...(spacesEnabled(context.env) ? {} : { spaces: false }),
          ...(query.roots !== undefined
            ? { tree: { kind: "roots" as const } }
            : query.parentThreadId !== undefined
              ? {
                  tree: {
                    kind: "children" as const,
                    parentThreadId: query.parentThreadId,
                  },
                }
              : {}),
        });
      }).pipe(Effect.provide(threadServiceLayer(db)));
      const ids = page.items.map(({ id }) => id);
      const decorate = (threadIds: ReadonlyArray<ThreadId>) =>
        Effect.tryPromise({
          try: () =>
            Promise.all([
              readThreadListProjection(db, threadIds),
              threadSharingDecorations(db, threadIds),
            ]),
          catch: (cause) =>
            PersistenceUnavailable.new(
              { operation: "thread.listProjection" },
              cause,
            ),
        });
      // Roots carry the children listed under them, so a parent expands
      // without another request.
      const listChildren = Effect.gen(function* () {
        if (query.roots === undefined) return [];
        const service = yield* ThreadService;
        // A child lists under its parent while both share a lifecycle state.
        const children = yield* Effect.forEach(
          (["active", "archived"] as const).flatMap((lifecycleState) => {
            const parents = page.items.flatMap((thread) =>
              thread.lifecycleState === lifecycleState ? [thread.id] : [],
            );
            return parents.length === 0 ? [] : [{ lifecycleState, parents }];
          }),
          ({ lifecycleState, parents }) =>
            service.listChildren(
              principal,
              parents,
              lifecycleState,
              CHILDREN_PER_ROOT,
            ),
          { concurrency: "unbounded" },
        );
        return children.flat();
      }).pipe(Effect.provide(threadServiceLayer(db)));
      const [children, [projection, sharing], [childCounts, parentColors]] =
        yield* Effect.all(
          [
            listChildren,
            decorate(ids),
            Effect.tryPromise({
              try: () =>
                Promise.all([
                  readThreadChildCounts(
                    db,
                    query.roots === undefined ? [] : ids,
                  ),
                  readParentColors(
                    db,
                    page.items.flatMap(({ parentThreadId }) =>
                      parentThreadId === undefined ? [] : [parentThreadId],
                    ),
                  ),
                ]),
              catch: (cause) =>
                PersistenceUnavailable.new(
                  { operation: "thread.listProjection" },
                  cause,
                ),
            }),
          ],
          { concurrency: "unbounded" },
        );
      const [childProjection, childSharing] =
        children.length === 0
          ? [
              {
                changes: new Map(),
                attention: new Map(),
                projectless: new Map(),
              },
              new Map(),
            ]
          : yield* decorate(children.map(({ id }) => id));
      // A child's parent is a root on this page.
      const rootColors = new Map(
        page.items.flatMap((thread) =>
          thread.color === undefined
            ? []
            : [[thread.id, thread.color] as const],
        ),
      );
      return yield* Schema.encodeUnknownEffect(ListThreadsResponseSchema)({
        status: "success",
        data: {
          items: page.items.map((thread) => ({
            ...threadListItem(thread, projection.changes.get(thread.id)),
            ...projection.projectless.get(thread.id),
            ...sharing.get(thread.id),
            ...projection.attention.get(thread.id),
            ...childCountFields(childCounts.get(thread.id)),
            ...parentColorField(parentColors, thread),
          })),
          ...(query.roots === undefined
            ? {}
            : {
                children: children.map((thread) => ({
                  ...threadListItem(
                    thread,
                    childProjection.changes.get(thread.id),
                  ),
                  ...childProjection.projectless.get(thread.id),
                  ...childSharing.get(thread.id),
                  ...childProjection.attention.get(thread.id),
                  ...parentColorField(rootColors, thread),
                })),
              }),
          nextCursor: page.nextCursor,
        },
      });
    });

    const result = await Effect.runPromise(Effect.result(operation));
    if (Result.isSuccess(result)) return context.json(result.success, 200);

    return Match.value(result.failure).pipe(
      Match.tags({
        InvalidThreadRequest: () =>
          context.json(
            Schema.encodeUnknownSync(ListThreadsInvalidRequestResponseSchema)({
              status: "error",
              data: {
                code: "INVALID_REQUEST",
                message: "Request validation failed.",
                requestId,
              },
            }),
            400,
          ),
        InvalidPageCursor: () =>
          context.json(
            Schema.encodeUnknownSync(ListThreadsInvalidRequestResponseSchema)({
              status: "error",
              data: {
                code: "INVALID_REQUEST",
                message: "Request validation failed.",
                requestId,
              },
            }),
            400,
          ),
        PersistenceUnavailable: () =>
          context.json(
            Schema.encodeUnknownSync(
              ListThreadsPersistenceUnavailableResponseSchema,
            )({
              status: "error",
              data: {
                code: "PERSISTENCE_UNAVAILABLE",
                message: "Persistence is temporarily unavailable.",
                requestId,
              },
            }),
            503,
          ),
        D1BindingUnavailable: (error) => {
          throw error;
        },
        ConfigError: (error) => {
          throw error;
        },
        SchemaError: (error) => {
          throw error;
        },
      }),
      Match.exhaustive,
    );
  });

  threadRoutes.patch("/:threadId/pin", async (context) => {
    const requestId = context.get("requestId");
    const operation = Effect.gen(function* () {
      const params = yield* decodeRequestInput(
        PinThreadParamsSchema,
        { threadId: context.req.param("threadId") },
        () => new InvalidThreadRequest(),
      );
      const body = yield* decodeJsonBody(
        context.req,
        PinThreadRequestSchema,
        () => new InvalidThreadRequest(),
      );
      const db = yield* decodeD1Binding(context.env.DB);
      const thread = yield* Effect.gen(function* () {
        const service = yield* ThreadService;
        return yield* service.setPinned(
          context.get("principal"),
          params.threadId,
          body.pinned,
        );
      }).pipe(Effect.provide(threadServiceLayer(db)));
      yield* Effect.promise(() =>
        scheduleRealtimeInvalidation(
          () => context.executionCtx,
          context.env,
          thread.id,
          "thread.invalidated",
        ),
      );
      return yield* Schema.encodeUnknownEffect(PinThreadResponseSchema)({
        status: "success",
        data: threadData(thread),
      });
    });
    const result = await Effect.runPromise(Effect.result(operation));
    if (Result.isSuccess(result)) return context.json(result.success, 200);
    return Match.value(result.failure).pipe(
      Match.tags({
        InvalidThreadRequest: () =>
          context.json(
            Schema.encodeUnknownSync(PinThreadInvalidRequestResponseSchema)({
              status: "error",
              data: {
                code: "INVALID_REQUEST",
                message: "Request validation failed.",
                requestId,
              },
            }),
            400,
          ),
        ThreadNotFound: () =>
          context.json(
            Schema.encodeUnknownSync(PinThreadNotFoundResponseSchema)({
              status: "error",
              data: {
                code: "THREAD_NOT_FOUND",
                message: "Thread was not found.",
                requestId,
              },
            }),
            404,
          ),
        PersistenceUnavailable: () =>
          context.json(
            Schema.encodeUnknownSync(
              PinThreadPersistenceUnavailableResponseSchema,
            )({
              status: "error",
              data: {
                code: "PERSISTENCE_UNAVAILABLE",
                message: "Persistence is temporarily unavailable.",
                requestId,
              },
            }),
            503,
          ),
        D1BindingUnavailable: (error) => {
          throw error;
        },
        ConfigError: (error) => {
          throw error;
        },
        SchemaError: (error) => {
          throw error;
        },
      }),
      Match.exhaustive,
    );
  });

  threadRoutes.patch("/:threadId/snooze", async (context) => {
    const requestId = context.get("requestId");
    const operation = Effect.gen(function* () {
      const params = yield* decodeRequestInput(
        SnoozeThreadParamsSchema,
        { threadId: context.req.param("threadId") },
        () => new InvalidThreadRequest(),
      );
      const body = yield* decodeJsonBody(
        context.req,
        SnoozeThreadRequestSchema,
        () => new InvalidThreadRequest(),
      );
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const until =
        body.snoozedUntil === null
          ? undefined
          : DateTime.toEpochMillis(body.snoozedUntil);
      // Until needed has no wake time a person picked, so no cap applies.
      if (
        until !== undefined &&
        until !== THREAD_SNOOZE_UNTIL_NEEDED_MS &&
        (until <= now || until > now + THREAD_SNOOZE_MAX_MS)
      )
        return yield* new InvalidSnoozeTime();
      const db = yield* decodeD1Binding(context.env.DB);
      const thread = yield* Effect.gen(function* () {
        const service = yield* ThreadService;
        const principal = context.get("principal");
        if (body.snoozedUntil !== null) {
          const current = yield* service.get(principal, params.threadId);
          if (
            current.lifecycleState !== "active" ||
            current.parentThreadId !== undefined
          )
            return yield* new ThreadSnoozeUnavailable();
        }
        return yield* service.setSnoozed(
          principal,
          params.threadId,
          body.snoozedUntil ?? undefined,
        );
      }).pipe(Effect.provide(threadServiceLayer(db)));
      yield* Effect.promise(() =>
        scheduleRealtimeInvalidation(
          () => context.executionCtx,
          context.env,
          thread.id,
          "thread.invalidated",
        ),
      );
      return yield* Schema.encodeUnknownEffect(SnoozeThreadResponseSchema)({
        status: "success",
        data: threadData(thread),
      });
    });
    const result = await Effect.runPromise(Effect.result(operation));
    if (Result.isSuccess(result)) return context.json(result.success, 200);
    return Match.value(result.failure).pipe(
      Match.tags({
        InvalidThreadRequest: () =>
          context.json(
            Schema.encodeUnknownSync(SnoozeThreadInvalidRequestResponseSchema)({
              status: "error",
              data: {
                code: "INVALID_REQUEST",
                message: "Request validation failed.",
                requestId,
              },
            }),
            400,
          ),
        InvalidSnoozeTime: () =>
          context.json(
            Schema.encodeUnknownSync(SnoozeThreadInvalidTimeResponseSchema)({
              status: "error",
              data: {
                code: "INVALID_SNOOZE_TIME",
                message: "Choose a wake time in the future, within a year.",
                requestId,
              },
            }),
            400,
          ),
        ThreadSnoozeUnavailable: () =>
          context.json(
            Schema.encodeUnknownSync(SnoozeThreadUnavailableResponseSchema)({
              status: "error",
              data: {
                code: "THREAD_SNOOZE_UNAVAILABLE",
                message:
                  "Only active Threads that were not started by another Thread can be snoozed.",
                requestId,
              },
            }),
            409,
          ),
        ThreadNotFound: () =>
          context.json(
            Schema.encodeUnknownSync(SnoozeThreadNotFoundResponseSchema)({
              status: "error",
              data: {
                code: "THREAD_NOT_FOUND",
                message: "Thread was not found.",
                requestId,
              },
            }),
            404,
          ),
        PersistenceUnavailable: () =>
          context.json(
            Schema.encodeUnknownSync(
              SnoozeThreadPersistenceUnavailableResponseSchema,
            )({
              status: "error",
              data: {
                code: "PERSISTENCE_UNAVAILABLE",
                message: "Persistence is temporarily unavailable.",
                requestId,
              },
            }),
            503,
          ),
        D1BindingUnavailable: (error) => {
          throw error;
        },
        ConfigError: (error) => {
          throw error;
        },
        SchemaError: (error) => {
          throw error;
        },
      }),
      Match.exhaustive,
    );
  });

  threadRoutes.patch("/:threadId", async (context) => {
    const requestId = context.get("requestId");
    const operation = Effect.gen(function* () {
      const params = yield* decodeRequestInput(
        UpdateThreadParamsSchema,
        { threadId: context.req.param("threadId") },
        () => new InvalidThreadRequest(),
      );
      const body = yield* decodeJsonBody(
        context.req,
        UpdateThreadRequestSchema,
        () => new InvalidThreadRequest(),
      );
      const db = yield* decodeD1Binding(context.env.DB);
      const principal = context.get("principal");
      // A model change applies from the Thread's next submitted message:
      // each turn reads the Thread's selection when it starts. The owner's
      // connections must serve the model; a Claude Code model runs on the
      // Thread's own Claude plan, bound on its first Claude Code turn.
      const selection = body.selection;
      if (selection !== undefined) {
        const kind = yield* Effect.tryPromise({
          try: () =>
            db
              .prepare(
                "SELECT kind FROM threads WHERE id = ? AND owner_user_id = ? AND lifecycle_state != 'deleted'",
              )
              .bind(params.threadId, principal.userId)
              .first<string>("kind"),
          catch: (cause) =>
            PersistenceUnavailable.new(
              { operation: "thread.readKindForModelChange" },
              cause,
            ),
        });
        if (kind === null)
          return yield* Effect.fail(
            new ThreadNotFound({ threadId: params.threadId }),
          );
        if (kind === "space")
          return yield* Effect.fail(new ThreadModelLocked());
        yield* Effect.gen(function* () {
          const models = yield* Models;
          return yield* models.resolve(principal.userId, selection, {
            pickClaudePlan: false,
          });
        }).pipe(
          Effect.provide(Models.layer(context.env)),
          Effect.catchTags({
            ModelsUnavailable: ({ cause }) =>
              Effect.fail(
                PersistenceUnavailable.new(
                  { operation: "thread.resolveModelChange" },
                  cause,
                ),
              ),
            // No plan is picked, so none is refused.
            ClaudePlanRefused: (cause) =>
              Effect.fail(
                PersistenceUnavailable.new(
                  { operation: "thread.resolveModelChange" },
                  cause,
                ),
              ),
          }),
        );
      }
      const thread = yield* Effect.gen(function* () {
        const service = yield* ThreadService;
        return yield* service.update(principal, params.threadId, body);
      }).pipe(Effect.provide(threadServiceLayer(db)));
      // Children on auto color show this Thread's color, so a recolor
      // refreshes their detail too.
      const children =
        body.color === undefined
          ? []
          : yield* Effect.tryPromise({
              try: async () =>
                (
                  await db
                    .prepare(
                      `SELECT id FROM threads
                        WHERE parent_thread_id = ? AND owner_user_id = ?
                          AND lifecycle_state != 'deleted' AND color IS NULL`,
                    )
                    .bind(thread.id, thread.ownerUserId)
                    .all<{ id: ThreadId }>()
                ).results,
              catch: (cause) =>
                PersistenceUnavailable.new(
                  { operation: "thread.listRecoloredChildren" },
                  cause,
                ),
            });
      for (const { id } of [thread, ...children])
        yield* Effect.promise(() =>
          scheduleRealtimeInvalidation(
            () => context.executionCtx,
            context.env,
            id,
            "thread.invalidated",
          ),
        );
      // A renamed Thread is found by its new title.
      if (body.title !== undefined)
        yield* Effect.promise(async () =>
          scheduleThreadSearchIndex(
            () => context.executionCtx,
            context.env,
            thread.id,
          ),
        );
      return yield* Schema.encodeUnknownEffect(UpdateThreadResponseSchema)({
        status: "success",
        data: threadData(thread),
      });
    });
    const result = await Effect.runPromise(Effect.result(operation));
    if (Result.isSuccess(result)) return context.json(result.success, 200);
    return Match.value(result.failure).pipe(
      Match.tags({
        InvalidThreadRequest: () =>
          context.json(
            Schema.encodeUnknownSync(UpdateThreadInvalidRequestResponseSchema)({
              status: "error",
              data: {
                code: "INVALID_REQUEST",
                message: "Request validation failed.",
                requestId,
              },
            }),
            400,
          ),
        ThreadModelLocked: () =>
          context.json(
            Schema.encodeUnknownSync(UpdateThreadModelLockedResponseSchema)({
              status: "error",
              data: {
                code: "THREAD_MODEL_LOCKED",
                message: "This Thread's model cannot be changed.",
                requestId,
              },
            }),
            409,
          ),
        ModelNotServed: () =>
          context.json(
            Schema.encodeUnknownSync(UpdateThreadModelNotServedResponseSchema)({
              status: "error",
              data: {
                code: "MODEL_NOT_SERVED",
                message: "No connection serves that model.",
                requestId,
              },
            }),
            422,
          ),
        ThreadNotFound: () =>
          context.json(
            Schema.encodeUnknownSync(UpdateThreadNotFoundResponseSchema)({
              status: "error",
              data: {
                code: "THREAD_NOT_FOUND",
                message: "Thread was not found.",
                requestId,
              },
            }),
            404,
          ),
        PersistenceUnavailable: () =>
          context.json(
            Schema.encodeUnknownSync(
              UpdateThreadPersistenceUnavailableResponseSchema,
            )({
              status: "error",
              data: {
                code: "PERSISTENCE_UNAVAILABLE",
                message: "Persistence is temporarily unavailable.",
                requestId,
              },
            }),
            503,
          ),
        D1BindingUnavailable: (error) => {
          throw error;
        },
        ConfigError: (error) => {
          throw error;
        },
        SchemaError: (error) => {
          throw error;
        },
      }),
      Match.exhaustive,
    );
  });

  threadRoutes.patch("/:threadId/archive", async (context) => {
    const requestId = context.get("requestId");
    const operation = Effect.gen(function* () {
      const params = yield* decodeRequestInput(
        ArchiveThreadParamsSchema,
        { threadId: context.req.param("threadId") },
        () => new InvalidThreadRequest(),
      );
      const body = yield* decodeJsonBody(
        context.req,
        ArchiveThreadRequestSchema,
        () => new InvalidThreadRequest(),
      );
      // Only an archive comes from a Ship run's outcome.
      if (body.reason === "ship" && !body.archived)
        return yield* new InvalidThreadRequest();
      const db = yield* decodeD1Binding(context.env.DB);
      const principal = context.get("principal");
      // A Thread kept from a deleted Project, or one whose unused Orb dx
      // removed, stays archived for good.
      if (!body.archived) {
        const locked = yield* Effect.tryPromise({
          try: () =>
            db
              .prepare(
                `SELECT projects.deleted_at IS NOT NULL AS project_deleted,
                        threads.archive_locked_reason
                   FROM threads
                   JOIN projects ON projects.id = threads.project_id
                  WHERE threads.id = ?1 AND threads.owner_user_id = ?2`,
              )
              .bind(params.threadId, principal.userId)
              .first<{
                project_deleted: number;
                archive_locked_reason: string | null;
              }>(),
          catch: (cause) =>
            PersistenceUnavailable.new(
              { operation: "thread.archive.projectDeleted" },
              cause,
            ),
        });
        if (locked?.project_deleted === 1)
          return yield* new ThreadProjectDeleted();
        if (locked?.archive_locked_reason === "orb-removed")
          return yield* new ThreadOrbRemoved();
      }
      const [thread, children, childFailed] = yield* Effect.gen(function* () {
        const service = yield* ThreadService;
        const parent = yield* service.setArchived(
          principal,
          params.threadId,
          body.archived,
        );
        if (body.includeChildren !== true)
          return [parent, [] as ReadonlyArray<Thread>, false] as const;
        // Every child still in the state the parent just left, page by
        // page; an Undo names exactly the children its archive changed.
        const only =
          body.childThreadIds === undefined
            ? undefined
            : new Set<string>(body.childThreadIds);
        const pending: Thread[] = [];
        let cursor: PageCursor | undefined;
        for (let page = 0; page < 10; page++) {
          const listed = yield* service
            .list(principal, undefined, {
              limit: 100,
              cursor,
              lifecycleState: body.archived ? "active" : "archived",
              tree: { kind: "children", parentThreadId: parent.id },
            })
            .pipe(
              // A cursor from the previous page cannot fail to decode.
              Effect.catchTag("InvalidPageCursor", (cause) =>
                Effect.die(cause),
              ),
            );
          pending.push(
            ...listed.items.filter(
              (child) => only === undefined || only.has(child.id),
            ),
          );
          cursor = listed.nextCursor;
          if (cursor === undefined) break;
        }
        // Each child is best-effort: one deleted meanwhile or a failed
        // write must not keep the others, or the parent, from finishing.
        const results = yield* Effect.forEach(
          pending,
          (child) =>
            service.setArchived(principal, child.id, body.archived).pipe(
              Effect.map((thread) => ({ thread, failed: false })),
              // Deleted since it was listed: nothing left to change.
              Effect.catchTag("ThreadNotFound", () =>
                Effect.succeed({ thread: undefined, failed: false }),
              ),
              Effect.catchTag("PersistenceUnavailable", () =>
                Effect.succeed({ thread: undefined, failed: true }),
              ),
            ),
          { concurrency: 4 },
        );
        const changed = results.flatMap(({ thread }) =>
          thread === undefined ? [] : [thread],
        );
        const failed = results.some((result) => result.failed);
        return [parent, changed, failed] as const;
      }).pipe(Effect.provide(threadServiceLayer(db)));
      // Archived from its Ship outcome, its work shipped; the first way it
      // shipped stays.
      if (body.reason === "ship") {
        yield* Effect.tryPromise({
          try: () =>
            markThreadsShipped(db, [thread.id], "ship_archived", Date.now()),
          catch: (cause) =>
            PersistenceUnavailable.new(
              { operation: "thread.archive.shipped" },
              cause,
            ),
        });
        // A Space's coordinator hears it; this never rejects.
        yield* Effect.promise(() =>
          reportShippedToSpace(context.env, thread.id, {
            reason: "ship_archived",
          }),
        );
      }
      for (const changed of [thread, ...children])
        yield* Effect.promise(() =>
          scheduleRealtimeInvalidation(
            () => context.executionCtx,
            context.env,
            changed.id,
            "thread.invalidated",
          ),
        );
      let orbStopping = false;
      if (body.archived) {
        // The agent stops before its Orb: a turn left running would fail
        // once the Orb is gone, and every message queued behind it with it
        // (#1668). Admission already refuses an archived Thread's Stop.
        yield* Effect.promise(() =>
          Promise.all(
            [thread, ...children].map(({ id }) =>
              withTimeout(
                stopAgent(id, context.env),
                ARCHIVE_AGENT_STOP_TIMEOUT_MS,
              ).catch((cause: unknown) => {
                threadPersistenceLogger.warn(
                  "Archived Thread's agent stop failed.",
                  {
                    event: "thread_archive_agent_stop_failed",
                    requestId,
                    threadId: id,
                    cause,
                  },
                );
              }),
            ),
          ),
        );
        // The Thread is archived either way. An Orb that can't be stopped
        // now is never stopped by dropping unsaved work: its provider
        // finishes the stop on its own, and the answer says it is still
        // stopping instead of failing an archive that worked (#1740).
        orbStopping = (yield* Effect.promise(() =>
          Promise.all(
            [thread, ...children].map(({ id }) =>
              ExecutionWorkspaces.archive(id).then(
                (stopped) => stopped === "stopping",
                (cause: unknown) => {
                  // Which Orb, and the provider's own reason: a snapshot
                  // Cloudflare cannot take reads differently from a
                  // provider outage, and neither is D1.
                  threadPersistenceLogger.error(
                    "Archived Thread's Orb could not be stopped.",
                    {
                      event: "thread_archive_stop_failed",
                      requestId,
                      threadId: id,
                      parentThreadId: thread.id,
                      errorName:
                        cause instanceof Error
                          ? (((cause as { readonly _tag?: unknown })._tag as
                              | string
                              | undefined) ?? cause.name)
                          : typeof cause,
                      error: (cause instanceof Error
                        ? cause.message ||
                          String(
                            (cause as { readonly reason?: unknown }).reason ??
                              "",
                          )
                        : String(cause)
                      ).slice(0, 500),
                    },
                  );
                  return true;
                },
              ),
            ),
          ),
        )).some(Boolean);
      }
      // Plugins hear the archive or restore once the agent has stopped,
      // after the response; waiting prompts are cancelled on archive. One
      // Thread at a time, under the per-request Dynamic Worker limit.
      let notifying: Promise<unknown> = Promise.resolve();
      for (const changed of [thread, ...children]) {
        const notified = notifying
          .then(() =>
            notifyPluginsOfArchive(context.env, {
              threadId: changed.id,
              ownerUserId: principal.userId,
              archived: body.archived,
              requestId,
            }),
          )
          .catch((cause: unknown) =>
            threadPersistenceLogger.warn(
              "Plugins could not hear the archive.",
              {
                event: "plugin_archive_notify_failed",
                requestId,
                threadId: changed.id,
                error: cause instanceof Error ? cause.message : String(cause),
              },
            ),
          );
        notifying = notified;
      }
      try {
        context.executionCtx.waitUntil(notifying);
      } catch {
        // No request context (tests): it already runs.
      }
      // Whatever changed is published and stopped; then a child that could
      // not be written reports the outage.
      if (childFailed)
        return yield* PersistenceUnavailable.new(
          { operation: "thread.archiveChildren" },
          new Error("A child Thread could not be archived or restored."),
        );
      return yield* Schema.encodeUnknownEffect(ArchiveThreadResponseSchema)({
        status: "success",
        data: threadData(thread),
        ...(body.includeChildren === true
          ? { changedChildThreadIds: children.map(({ id }) => id) }
          : {}),
        ...(orbStopping ? { orbStopping: true } : {}),
      });
    });
    const result = await Effect.runPromise(Effect.result(operation));
    if (Result.isSuccess(result)) return context.json(result.success, 200);
    return Match.value(result.failure).pipe(
      Match.tags({
        InvalidThreadRequest: () =>
          context.json(
            Schema.encodeUnknownSync(ArchiveThreadInvalidRequestResponseSchema)(
              {
                status: "error",
                data: {
                  code: "INVALID_REQUEST",
                  message: "Request validation failed.",
                  requestId,
                },
              },
            ),
            400,
          ),
        ThreadNotFound: () =>
          context.json(
            Schema.encodeUnknownSync(ArchiveThreadNotFoundResponseSchema)({
              status: "error",
              data: {
                code: "THREAD_NOT_FOUND",
                message: "Thread was not found.",
                requestId,
              },
            }),
            404,
          ),
        ThreadProjectDeleted: () =>
          context.json(
            Schema.encodeUnknownSync(ArchiveThreadProjectDeletedResponseSchema)(
              {
                status: "error",
                data: {
                  code: "THREAD_PROJECT_DELETED",
                  message:
                    "This thread's project was deleted, so the thread stays archived.",
                  requestId,
                },
              },
            ),
            409,
          ),
        ThreadOrbRemoved: () =>
          context.json(
            Schema.encodeUnknownSync(ArchiveThreadOrbRemovedResponseSchema)({
              status: "error",
              data: {
                code: "THREAD_ORB_REMOVED",
                message:
                  "This thread's Orb was removed after it went unused, so the thread stays archived.",
                requestId,
              },
            }),
            409,
          ),
        PersistenceUnavailable: (error) => {
          threadPersistenceLogger.error("Archive failed: persistence.", {
            event: "thread_archive_persistence_failed",
            requestId,
            threadId: context.req.param("threadId"),
            errorName: error._tag,
            error: error.message.slice(0, 500),
          });
          return context.json(
            Schema.encodeUnknownSync(
              ArchiveThreadPersistenceUnavailableResponseSchema,
            )({
              status: "error",
              data: {
                code: "PERSISTENCE_UNAVAILABLE",
                message: "Persistence is temporarily unavailable.",
                requestId,
              },
            }),
            503,
          );
        },
        D1BindingUnavailable: (error) => {
          throw error;
        },
        ConfigError: (error) => {
          throw error;
        },
        SchemaError: (error) => {
          throw error;
        },
      }),
      Match.exhaustive,
    );
  });

  // One sidebar row, so a realtime hint patches it instead of refetching
  // every loaded list.
  threadRoutes.get("/:threadId/list-item", async (context) => {
    const requestId = context.get("requestId");
    const operation = Effect.gen(function* () {
      const params = yield* decodeRequestInput(
        GetThreadListItemParamsSchema,
        { threadId: context.req.param("threadId") },
        () => new InvalidThreadRequest(),
      );
      const db = yield* decodeD1Binding(context.env.DB);
      const principal = context.get("principal");
      const item = yield* Effect.tryPromise({
        try: () =>
          readThreadListItem(db, params.threadId, {
            userId: principal.userId as UserId,
            sharedThreads: canUseSharedThreads(principal),
          }),
        catch: (cause) =>
          PersistenceUnavailable.new(
            { operation: "thread.listProjection" },
            cause,
          ),
      });
      if (item === undefined)
        return yield* Effect.fail(
          new ThreadNotFound({ threadId: params.threadId }),
        );
      return yield* Schema.encodeUnknownEffect(GetThreadListItemResponseSchema)(
        { status: "success", data: item },
      );
    });
    const result = await Effect.runPromise(Effect.result(operation));
    if (Result.isSuccess(result)) return context.json(result.success, 200);
    return Match.value(result.failure).pipe(
      Match.tags({
        InvalidThreadRequest: () =>
          context.json(
            Schema.encodeUnknownSync(
              GetThreadListItemInvalidRequestResponseSchema,
            )({
              status: "error",
              data: {
                code: "INVALID_REQUEST",
                message: "Request validation failed.",
                requestId,
              },
            }),
            400,
          ),
        ThreadNotFound: () =>
          context.json(
            Schema.encodeUnknownSync(GetThreadListItemNotFoundResponseSchema)({
              status: "error",
              data: {
                code: "THREAD_NOT_FOUND",
                message: "Thread not found.",
                requestId,
              },
            }),
            404,
          ),
        PersistenceUnavailable: () =>
          context.json(
            Schema.encodeUnknownSync(
              GetThreadListItemPersistenceUnavailableResponseSchema,
            )({
              status: "error",
              data: {
                code: "PERSISTENCE_UNAVAILABLE",
                message: "Persistence is temporarily unavailable.",
                requestId,
              },
            }),
            503,
          ),
        D1BindingUnavailable: (error) => {
          throw error;
        },
        SchemaError: (error) => {
          throw error;
        },
      }),
      Match.exhaustive,
    );
  });

  // The requester opened the Thread: what it finished is seen, and its row
  // stops showing it unread on every open client.
  // Retry on a new Thread whose first message failed to start (#1590).
  threadRoutes.post("/:threadId/initial-dispatch/retry", async (context) => {
    const requestId = context.get("requestId");
    const threadId = Schema.decodeUnknownOption(ThreadId)(
      context.req.param("threadId"),
    );
    const notFound = () =>
      context.json(
        {
          status: "error",
          data: {
            code: "THREAD_NOT_FOUND",
            message: "Thread not found.",
            requestId,
          },
        },
        404,
      );
    if (Option.isNone(threadId)) return notFound();
    const db = context.env.DB as D1Database;
    const outcome = await retryInitialDispatch(
      {
        db,
        dispatch: dispatchInitialMessage,
        linkAttachments: (pending) =>
          linkMessageAttachments(db, {
            threadId: pending.threadId,
            senderUserId: pending.senderUserId,
            rows: pending.attachmentIds.map((id) => ({ id })),
          }),
        invalidate: (id) =>
          publishRealtimeInvalidation(context.env, id, "thread.invalidated"),
        recordAdmission: (admitted) =>
          recordAdmittedThreadSubmission(context.env, admitted),
        retryDelaysMs: INITIAL_DISPATCH_RETRY_DELAYS_MS,
      },
      threadId.value,
      context.get("principal").userId,
    );
    if (outcome === undefined) return notFound();
    await scheduleRealtimeInvalidation(
      () => context.executionCtx,
      context.env,
      threadId.value,
      "thread.invalidated",
    );
    return context.json(
      Schema.encodeUnknownSync(RetryInitialDispatchResponseSchema)({
        status: "success",
        data:
          outcome.kind === "failed"
            ? { state: "failed", failureCode: outcome.code }
            : {
                state: outcome.kind === "pending" ? "pending" : "admitted",
              },
      }),
      200,
    );
  });

  threadRoutes.post("/:threadId/seen", async (context) => {
    const requestId = context.get("requestId");
    const operation = Effect.gen(function* () {
      const params = yield* decodeRequestInput(
        MarkThreadSeenParamsSchema,
        { threadId: context.req.param("threadId") },
        () => new InvalidThreadRequest(),
      );
      const db = yield* decodeD1Binding(context.env.DB);
      const principal = context.get("principal");
      const seen = yield* Effect.tryPromise({
        try: async () => {
          const thread = await db
            .prepare(
              `SELECT owner_user_id FROM threads
                WHERE id = ? AND lifecycle_state != 'deleted'`,
            )
            .bind(params.threadId)
            .first<{ owner_user_id: string }>();
          const readable =
            thread !== null &&
            (thread.owner_user_id === principal.userId ||
              (canUseSharedThreads(principal) &&
                (await findSharedThreadGrant(
                  db,
                  params.threadId,
                  principal.userId,
                )) !== undefined));
          if (!readable) return undefined;
          return markThreadOpened(
            db,
            params.threadId,
            principal.userId,
            new Date().toISOString(),
          );
        },
        catch: (cause) =>
          PersistenceUnavailable.new({ operation: "thread.markSeen" }, cause),
      });
      if (seen === undefined)
        return yield* Effect.fail(
          new ThreadNotFound({ threadId: params.threadId }),
        );
      // Other open clients drop the dot; a parent's row follows its child.
      if (seen)
        yield* Effect.promise(() =>
          scheduleRealtimeInvalidation(
            () => context.executionCtx,
            context.env,
            params.threadId,
            "thread.invalidated",
          ),
        );
      return yield* Schema.encodeUnknownEffect(MarkThreadSeenResponseSchema)({
        status: "success",
        data: { threadId: params.threadId },
      });
    });
    const result = await Effect.runPromise(Effect.result(operation));
    if (Result.isSuccess(result)) return context.json(result.success, 200);
    return Match.value(result.failure).pipe(
      Match.tags({
        InvalidThreadRequest: () =>
          context.json(
            Schema.encodeUnknownSync(
              MarkThreadSeenInvalidRequestResponseSchema,
            )({
              status: "error",
              data: {
                code: "INVALID_REQUEST",
                message: "Request validation failed.",
                requestId,
              },
            }),
            400,
          ),
        ThreadNotFound: () =>
          context.json(
            Schema.encodeUnknownSync(MarkThreadSeenNotFoundResponseSchema)({
              status: "error",
              data: {
                code: "THREAD_NOT_FOUND",
                message: "Thread not found.",
                requestId,
              },
            }),
            404,
          ),
        PersistenceUnavailable: () =>
          context.json(
            Schema.encodeUnknownSync(
              MarkThreadSeenPersistenceUnavailableResponseSchema,
            )({
              status: "error",
              data: {
                code: "PERSISTENCE_UNAVAILABLE",
                message: "Persistence is temporarily unavailable.",
                requestId,
              },
            }),
            503,
          ),
        D1BindingUnavailable: (error) => {
          throw error;
        },
        SchemaError: (error) => {
          throw error;
        },
      }),
      Match.exhaustive,
    );
  });

  threadRoutes.get("/:threadId/readiness", async (context) => {
    const requestId = context.get("requestId");
    const operation = Effect.gen(function* () {
      const params = yield* decodeRequestInput(
        GetThreadReadinessParamsSchema,
        { threadId: context.req.param("threadId") },
        () => new InvalidThreadRequest(),
      );
      const db = yield* decodeD1Binding(context.env.DB);
      yield* Effect.gen(function* () {
        const service = yield* ThreadService;
        return yield* service.get(context.get("principal"), params.threadId);
      }).pipe(Effect.provide(threadServiceLayer(db)));
      const readiness = yield* Effect.tryPromise({
        try: () => readExecutionWorkspaceReadiness(db, params.threadId),
        catch: (cause) =>
          PersistenceUnavailable.new({ operation: "thread.readiness" }, cause),
      });
      return yield* Schema.encodeUnknownEffect(
        GetThreadReadinessResponseSchema,
      )({
        status: "success",
        data: {
          ready: readiness.ready,
          preparationStatus: readiness.preparationStatus,
        },
      });
    });
    const result = await Effect.runPromise(Effect.result(operation));
    if (Result.isSuccess(result)) return context.json(result.success, 200);
    return Match.value(result.failure).pipe(
      Match.tags({
        InvalidThreadRequest: () =>
          context.json(
            Schema.encodeUnknownSync(
              GetThreadReadinessInvalidRequestResponseSchema,
            )({
              status: "error",
              data: {
                code: "INVALID_REQUEST",
                message: "Request validation failed.",
                requestId,
              },
            }),
            400,
          ),
        ThreadNotFound: () =>
          context.json(
            Schema.encodeUnknownSync(GetThreadReadinessNotFoundResponseSchema)({
              status: "error",
              data: {
                code: "THREAD_NOT_FOUND",
                message: "Thread not found.",
                requestId,
              },
            }),
            404,
          ),
        PersistenceUnavailable: () =>
          context.json(
            Schema.encodeUnknownSync(
              GetThreadReadinessPersistenceUnavailableResponseSchema,
            )({
              status: "error",
              data: {
                code: "PERSISTENCE_UNAVAILABLE",
                message: "Persistence is temporarily unavailable.",
                requestId,
              },
            }),
            503,
          ),
        D1BindingUnavailable: (error) => {
          throw error;
        },
        ConfigError: (error) => {
          throw error;
        },
        SchemaError: (error) => {
          throw error;
        },
      }),
      Match.exhaustive,
    );
  });

  threadRoutes.get("/:threadId", async (context) => {
    const requestId = context.get("requestId");
    const operation = Effect.gen(function* () {
      const params = yield* decodeRequestInput(
        GetThreadParamsSchema,
        { threadId: context.req.param("threadId") },
        () => new InvalidThreadRequest(),
      );
      const db = yield* decodeD1Binding(context.env.DB);
      const thread = yield* Effect.gen(function* () {
        const service = yield* ThreadService;
        return yield* service.get(context.get("principal"), params.threadId);
      }).pipe(
        Effect.provide(threadServiceLayer(db)),
        // The owner learns their Thread was deleted. An External API App
        // does not: the tombstone check reads ownership only, so it would
        // confirm Threads outside the app's workspace.
        Effect.catchTag("ThreadNotFound", (notFound) =>
          Effect.promise(async () =>
            context.get("principal").application === undefined
              ? isDeletedThread(
                  db,
                  params.threadId,
                  context.get("principal").userId,
                )
              : false,
          ).pipe(
            Effect.flatMap((deleted) =>
              Effect.fail<ThreadDeleted | ThreadNotFound>(
                deleted ? new ThreadDeleted() : notFound,
              ),
            ),
          ),
        ),
      );
      // Independent reads: the page waits on all, so they run at once.
      const [detail, sharing] = yield* Effect.all(
        [
          threadDetailData(context.env.DB, db, thread),
          Effect.tryPromise({
            try: () =>
              threadSharingDetail(
                db,
                thread.id,
                thread.ownerUserId,
                context.get("threadAccess") ?? "owner",
                (context.get("actor") ?? context.get("principal"))
                  .userId as UserId,
              ),
            catch: (cause) =>
              PersistenceUnavailable.new(
                { operation: "thread.sharing" },
                cause,
              ),
          }),
        ],
        { concurrency: "unbounded" },
      );
      const shown =
        sharing.access === "owner" ? detail : withoutOwnerConfiguration(detail);
      return yield* Schema.encodeUnknownEffect(GetThreadResponseSchema)({
        status: "success",
        data: { ...shown, ...sharing },
      });
    });

    const result = await Effect.runPromise(Effect.result(operation));
    if (Result.isSuccess(result)) return context.json(result.success, 200);

    return Match.value(result.failure).pipe(
      Match.tags({
        InvalidThreadRequest: () =>
          context.json(
            Schema.encodeUnknownSync(GetThreadInvalidRequestResponseSchema)({
              status: "error",
              data: {
                code: "INVALID_REQUEST",
                message: "Request validation failed.",
                requestId,
              },
            }),
            400,
          ),
        ThreadDeleted: () =>
          context.json(
            Schema.encodeUnknownSync(ThreadDeletedResponseSchema)({
              status: "error",
              data: {
                code: "THREAD_DELETED",
                message: "This Thread was deleted.",
                requestId,
              },
            }),
            410,
          ),
        ThreadNotFound: () =>
          context.json(
            Schema.encodeUnknownSync(GetThreadNotFoundResponseSchema)({
              status: "error",
              data: {
                code: "THREAD_NOT_FOUND",
                message: "Thread not found.",
                requestId,
              },
            }),
            404,
          ),
        PersistenceUnavailable: () =>
          context.json(
            Schema.encodeUnknownSync(
              GetThreadPersistenceUnavailableResponseSchema,
            )({
              status: "error",
              data: {
                code: "PERSISTENCE_UNAVAILABLE",
                message: "Persistence is temporarily unavailable.",
                requestId,
              },
            }),
            503,
          ),
        D1BindingUnavailable: (error) => {
          throw error;
        },
        ConfigError: (error) => {
          throw error;
        },
        SchemaError: (error) => {
          throw error;
        },
      }),
      Match.exhaustive,
    );
  });

  return threadRoutes;
};

export const threadRoutes = createThreadRoutes(
  dispatchInitialThreadMessage,
  runDxTitleAgent,
  warmInitialThreadAgent,
  initialThreadOrb,
);
