/**
 * Opening a Thread: `Threads.open`, which `POST /v1/threads` calls. It checks
 * every gate that can refuse the Thread, writes it, and admits its first
 * message. Its inputs are trusted: a caller derives the actor, the
 * attribution, `requestedBy`, and `creation` from authorization and from
 * server state, never from what a request or a plugin sent.
 *
 * DxAgent is imported lazily: it mounts the tools that open Threads.
 */
import {
  type CreateThreadRequestSchema,
  CreateThreadResponseSchema,
  type MessageAutomation,
  type ThreadDetailData,
  withMessageAuthor,
} from "@dx/api";
import {
  type ClaudePlanRefused,
  defaultThreadModelSelection,
  isClaudeCodeModel,
  type ModelNotServed,
  PersistenceUnavailable,
  type Principal,
  type ProjectId,
  type ProjectNotFound,
  ProjectRepository,
  projectReaderOf,
  type RunnerProfileId,
  type SettingsScopeForbidden,
  SourceControlAccessDenied,
  SourceControlGrantId,
  SourceControlProviderFailure,
  type Thread,
  type ThreadExecutionPin,
  ThreadId,
  UNTITLED_THREAD_TITLE,
  type UserId,
  type WorkspacePolicyDenied,
  WorkspaceRepository,
} from "@dx/domain";
import { D1Client } from "@effect/sql-d1";
import { dispatch, FlueError, getAgentInstance } from "@flue/runtime";
import { Effect, Layer, Option, Result, Schema } from "effect";
import * as v from "valibot";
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
  type RunnerProfileConfigurationUnavailable,
  type RunnerProfileUnavailable,
  selectRunnerProfile,
} from "../execution/runner-profiles/catalog.js";
import { resolveExecutionRunnerProfile } from "../execution/runner-profiles/execution.js";
import type { AppEnv } from "../http/types.js";
import { threadPersistenceLogger } from "../logging.js";
import { Models } from "../models/models.js";
import {
  recordStartupPhases,
  scheduleStartupPersistence,
} from "../observability/startup-runtime.js";
import { submissionStartupObservations } from "../observability/submission-startup.js";
import { decodeD1Binding } from "../persistence/d1-binding.js";
import {
  bindPluginAgentMode,
  PluginAgentModeNotOffered,
} from "../plugins/agents/threads.js";
import { hiddenOrbProviders } from "../plugins/execution/orb-provider-beta.js";
import {
  OrbUnavailable,
  resolveThreadExecutionPin,
} from "../plugins/execution/orb-providers.js";
import {
  checkPluginThreadType,
  PluginThreadTypeNotOffered,
} from "../plugins/views/thread-types.js";
import { ProjectRepositoryD1 } from "../projects/repository-d1.js";
import {
  publishRealtimeInvalidation,
  scheduleRealtimeInvalidation,
} from "../realtime/publication.js";
import { signingBackendCapabilities } from "../settings/keys/backend.js";
import { projectDefaultsLayersFor } from "../settings/project-defaults/routes.js";
import {
  ProjectDefaultsService,
  type ProjectPolicyForbidden,
} from "../settings/project-defaults/service.js";
import { WorkspaceRepositoryD1 } from "../settings/workspace/repository-d1.js";
import { WorkspacePolicyService } from "../settings/workspace-policy/service.js";
import { authorizeProjectSource } from "../source-control/admission.js";
import { isDeletedThread } from "../thread-deletion/tombstone.js";
import { canUseSharedThreads } from "../thread-sharing/access.js";
import {
  announceInitialMentions,
  resolveInitialMentions,
} from "../thread-sharing/initial-mentions.js";
import { ownerWorkspaceId, userIdentity } from "../thread-sharing/service.js";
import { recordAdmittedThreadSubmission } from "./activity.js";
import { threadDetailData, threadServiceLayer } from "./detail.js";
import {
  type DxTitleAgentRunner,
  dxTitleAgentApplies,
  runDxTitleAgent,
} from "./dx-title-agent.js";
import {
  deliverInitialDispatch,
  INITIAL_IDEMPOTENCY_KEY,
  type InitialDispatchRequest,
  initialSubmissionId,
} from "./initial-dispatch.js";
import {
  type InitialThreadObjectsWarmer,
  warmInitialThreadObjects,
} from "./initial-objects.js";
import { ThreadService } from "./service.js";

export class InvalidThreadRequest extends Schema.TaggedError<InvalidThreadRequest>()(
  "InvalidThreadRequest",
  {},
) {}

export class ThreadInitialAdmissionUnavailable extends Schema.TaggedError<ThreadInitialAdmissionUnavailable>()(
  "ThreadInitialAdmissionUnavailable",
  {},
) {}

/** A create named the ID of a deleted Thread, whose tombstone keeps it. */
export class ThreadIdUnavailable extends Schema.TaggedError<ThreadIdUnavailable>()(
  "ThreadIdUnavailable",
  {},
) {}

// Flue's permanent refusals of a first message: retrying it unchanged fails
// the same way, so none of them answers "Please retry".
export class InitialMessageRejected extends Schema.TaggedError<InitialMessageRejected>()(
  "InitialMessageRejected",
  {},
) {}

export class InitialMessageTooLarge extends Schema.TaggedError<InitialMessageTooLarge>()(
  "InitialMessageTooLarge",
  {},
) {}

export class InitialSubmissionConflict extends Schema.TaggedError<InitialSubmissionConflict>()(
  "InitialSubmissionConflict",
  {},
) {}

export class ThreadAlreadyStarted extends Schema.TaggedError<ThreadAlreadyStarted>()(
  "ThreadAlreadyStarted",
  {},
) {}

/** The plugin agent mode asked for is not one the person may start. */
export class PluginAgentModeUnavailable extends Schema.TaggedError<PluginAgentModeUnavailable>()(
  "PluginAgentModeUnavailable",
  { message: Schema.String },
) {}

/** The plugin Thread type asked for is not one the person may start. */
export class PluginThreadTypeUnavailable extends Schema.TaggedError<PluginThreadTypeUnavailable>()(
  "PluginThreadTypeUnavailable",
  { message: Schema.String },
) {}

/** Workspace visibility was asked for, but the owner has no workspace. */
export class CreationSharingUnavailable extends Schema.TaggedError<CreationSharingUnavailable>()(
  "CreationSharingUnavailable",
  {},
) {}

/** Workspace visibility was asked for by an External API App. */
export class CreationSharingForbidden extends Schema.TaggedError<CreationSharingForbidden>()(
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

/** What a creation records beyond its request, with whom it was started for. */
const threadCreationOptions = (
  creation:
    | (ThreadCreation & { readonly requestedByUserId?: UserId })
    | undefined,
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
          : { requestedByUserId: creation.requestedByUserId }),
      };

/** Adds the checked plugin Thread type to the creation options. */
const withPluginThreadType = (
  options: ReturnType<typeof threadCreationOptions>,
  pluginThreadType: string | undefined,
) =>
  pluginThreadType === undefined ? options : { ...options, pluginThreadType };

/** What keeps work running after the answer, as an ExecutionContext does. */
export interface WaitUntil {
  readonly waitUntil: (promise: Promise<unknown>) => void;
}

/** Hono's getter where a request has no ExecutionContext. */
const noExecutionContext = (): WaitUntil => {
  throw new Error("This context has no ExecutionContext");
};

/**
 * What a creation records beyond its request. Set only by server code,
 * such as Space creation; never by a client.
 */
export interface ThreadCreation {
  /** A Space's root Thread. */
  readonly kind?: "space";
  /** A Thread with no Orb, such as a Space's coordinator without one. */
  readonly executionMode?: "executor";
  /** A Space coordinator's Orb: no repository, no clone, no scripts. */
  readonly coordinatorOrb?: true;
  /** The coordinator's size is the deployment's default, maybe unoffered. */
  readonly unofferedOrb?: true;
}

/**
 * What opens a Thread, as JSON. The actor, attribution, `requestedBy`, and
 * `creation` come from authorization and server state, never from what a
 * request or a plugin sent.
 */
export interface ThreadOpenInput {
  /** The decoded create-thread request. */
  readonly request: typeof CreateThreadRequestSchema.Type;
  /** Who starts the Thread, as authorization found them. */
  readonly actor: Principal;
  /** Who besides the actor the first message comes from. */
  readonly attribution?: {
    /** The Thread whose agent starts this one. */
    readonly sourceThreadId?: string;
    /** The schedule, subscription, or outside source starting it. */
    readonly automation?: MessageAutomation;
  };
  /**
   * Returns the Thread this actor (the person, and the External API App when
   * there is one) already opened with this key, with `created: false` and no
   * new message; otherwise opens it. The key names the Thread's id, so a
   * deleted keyed Thread is refused (`ThreadIdUnavailable`), and so is a
   * request naming another `threadId` (`InvalidThreadRequest`). Ids are
   * derived, not secret: another person who takes one first makes this
   * actor's open fail, without reaching their Thread.
   */
  readonly key?: string;
  /** A Space's child: the person whose message made the Space start it. */
  readonly requestedBy?: UserId;
  readonly creation?: ThreadCreation;
  readonly requestId: string;
  /** The URL the request arrived on; links to the first message's files use it. */
  readonly requestUrl: string;
}

/** When each startup phase ended; the route reports them as Server-Timing. */
export interface ThreadOpenMarks {
  sourceAuthorizedAt?: number;
  threadPersistedAt?: number;
  agentWarmedAt?: number;
  detailResolvedAt?: number;
  initialMessageAdmittedAt?: number;
}

/**
 * The parts of a creation that start other work: the agent, the title, the
 * Orb, and the objects the first turn reaches. Tests replace them.
 */
export interface ThreadOpenRuntime {
  readonly dispatchInitialMessage: InitialThreadDispatcher;
  readonly titleAgent: DxTitleAgentRunner;
  readonly warmInitialAgent: InitialThreadAgentWarmer;
  readonly initialOrb: InitialThreadOrb;
  readonly warmThreadObjects: InitialThreadObjectsWarmer;
}

/** What an open runs with, beside its input. */
export interface ThreadOpenRun {
  readonly env: AppEnv["Bindings"];
  /**
   * Keeps work running after the answer. Hono's getter throws where the
   * request has none. Without one, realtime updates and startup records run
   * before the open resolves, no title is generated, and a Project's source
   * authorization fails (`SourceControlProviderFailure`), as on the route.
   */
  readonly executionCtx?: () => WaitUntil;
  /** When the request arrived, now by default; startup phases count from it. */
  readonly startedAt?: number;
  readonly marks?: ThreadOpenMarks;
  readonly runtime?: ThreadOpenRuntime;
}

type CreateThreadResponse = typeof CreateThreadResponseSchema.Encoded;

/** An opened Thread, as JSON. */
export interface ThreadOpened {
  /** The Thread's detail, as `POST /v1/threads` answers with it. */
  readonly thread: CreateThreadResponse["data"];
  /** False when the Thread already existed, as for a retry or a key. */
  readonly created: boolean;
  /** Flue's receipt for the first message, when there was one. */
  readonly initialSubmission?: CreateThreadResponse["initialSubmission"];
}

/** What the creation itself answers with. */
interface ThreadStarted {
  /** The create-thread response body, encoded. */
  readonly body: CreateThreadResponse;
  readonly threadId: ThreadId;
  readonly created: boolean;
}

/** Every way an open is refused; each maps to one HTTP answer. */
export type ThreadOpenRefusal =
  | InvalidThreadRequest
  | PluginThreadTypeUnavailable
  | PluginAgentModeUnavailable
  | ProjectNotFound
  | ModelNotServed
  | ClaudePlanRefused
  | ThreadIdUnavailable
  | ThreadInitialAdmissionUnavailable
  | InitialMessageRejected
  | InitialMessageTooLarge
  | InitialSubmissionConflict
  | ThreadAlreadyStarted
  | WorkspacePolicyDenied
  | ProjectPolicyForbidden
  | SettingsScopeForbidden
  | OrbUnavailable
  | CreationSharingUnavailable
  | CreationSharingForbidden
  | RunnerProfileUnavailable
  | RunnerProfileConfigurationUnavailable
  | PersistenceUnavailable
  | SourceControlAccessDenied
  | SourceControlProviderFailure;

/** Failures that are not refusals: the request fails as on a thrown error. */
const THREAD_START_DEFECTS = [
  "D1BindingUnavailable",
  "ConfigError",
  "SchemaError",
  "SettingsMembershipInvariantViolation",
  "PersonalAccountNotFound",
] as const;

/** Fails to compile when a start can fail in a way neither list names. */
const closedRefusals = <
  E extends
    | ThreadOpenRefusal
    | { readonly _tag: (typeof THREAD_START_DEFECTS)[number] },
>(
  result: Result.Result<ThreadStarted, E>,
) => result;

const isThreadOpenRefusal = (failure: {
  readonly _tag: string;
}): failure is ThreadOpenRefusal =>
  !(THREAD_START_DEFECTS as ReadonlyArray<string>).includes(failure._tag);

export type InitialThreadDispatcher = (
  request: Parameters<typeof dispatch>[1],
) => ReturnType<typeof dispatch>;

/** DxAgent, imported when first used; see the header. */
const dxAgent = () =>
  import("../agents/dx-agent.js").then(({ DxAgent }) => DxAgent);

export const dispatchInitialThreadMessage: InitialThreadDispatcher = async (
  request,
) => dispatch(await dxAgent(), request);

/**
 * The longest first-message request written with its Thread; a longer one
 * is admitted before the response instead. D1 holds rows up to 2 MB.
 */
const MAX_DEFERRED_INITIAL_REQUEST_LENGTH = 512 * 1024;

/** Waits between the request's own attempts to admit a first message. */
export const INITIAL_DISPATCH_RETRY_DELAYS_MS = [250, 1_000];

/**
 * Starts the Thread's agent Durable Object without changing it, so its cold
 * start overlaps the dispatch preparation. It is Flue's instance lookup:
 * `null` means Flue holds no agent for the Thread.
 */
export type InitialThreadAgentWarmer = (threadId: ThreadId) => Promise<unknown>;

export const warmInitialThreadAgent: InitialThreadAgentWarmer = async (
  threadId,
) => getAgentInstance(await dxAgent(), threadId);

/**
 * A new Thread's own Orb, started while its first message is dispatched so
 * the run finds it starting or up. `start` runs the run's own checks before
 * the Orb starts and resolves true when one started; `stop` destroys it.
 */
export interface InitialThreadOrb {
  readonly start: (threadId: ThreadId) => Promise<boolean>;
  readonly stop: (threadId: ThreadId) => Promise<void>;
}

export const noInitialThreadOrb: InitialThreadOrb = {
  start: async () => false,
  stop: async () => undefined,
};

export const initialThreadOrb: InitialThreadOrb = {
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

/** What `POST /v1/threads` runs in production. */
const threadOpenRuntime: ThreadOpenRuntime = {
  dispatchInitialMessage: dispatchInitialThreadMessage,
  titleAgent: runDxTitleAgent,
  warmInitialAgent: warmInitialThreadAgent,
  initialOrb: initialThreadOrb,
  warmThreadObjects: warmInitialThreadObjects,
};

/**
 * The Thread id an actor's key names, shaped as a random one: SHA-256 of the
 * actor and the key, as a version 4 UUID.
 */
const keyedThreadId = async (actor: Principal, key: string) => {
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(
        `thread-open-key:${actor.userId}:${actor.application?.id ?? ""}:${key}`,
      ),
    ),
  ).slice(0, 16);
  digest[6] = ((digest[6] ?? 0) & 0x0f) | 0x40;
  digest[8] = ((digest[8] ?? 0) & 0x3f) | 0x80;
  const hex = [...digest].map((byte) => byte.toString(16).padStart(2, "0"));
  return Schema.decodeUnknownSync(ThreadId)(
    `thr_${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-${hex
      .slice(6, 8)
      .join("")}-${hex.slice(8, 10).join("")}-${hex.slice(10).join("")}`,
  );
};

/** Opens a Thread; see `ThreadOpenInput` and the header. */
const openThread = async (
  input: ThreadOpenInput,
  run: ThreadOpenRun,
): Promise<Result.Result<ThreadOpened, ThreadOpenRefusal>> => {
  if (input.key === undefined)
    return Result.map(await startThread(input, run), threadOpened);
  const threadId = await keyedThreadId(input.actor, input.key);
  if (
    input.request.threadId !== undefined &&
    input.request.threadId !== threadId
  )
    return Result.fail(new InvalidThreadRequest());
  // The Thread already open for the key answers as it is: a retry with no
  // first message reads it and sends nothing. A failed read opens as usual,
  // which reads it again and refuses on its own terms.
  const open = await Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* decodeD1Binding(run.env.DB);
      return yield* Effect.gen(function* () {
        const service = yield* ThreadService;
        return yield* service.get(input.actor, threadId);
      }).pipe(Effect.provide(threadServiceLayer(db)));
    }).pipe(
      Effect.as(true),
      Effect.catchCause(() => Effect.succeed(false)),
    ),
  );
  const { initialMessage: _sent, ...withoutMessage } = input.request;
  return Result.map(
    await startThread(
      {
        ...input,
        request: { ...(open ? withoutMessage : input.request), threadId },
      },
      run,
    ),
    threadOpened,
  );
};

const threadOpened = ({ body, created }: ThreadStarted): ThreadOpened => ({
  thread: body.data,
  created,
  ...(body.initialSubmission === undefined
    ? {}
    : { initialSubmission: body.initialSubmission }),
});

/** The Threads module's functions. */
export const Threads = { open: openThread } as const;

/** Starts a Thread for `openThread`. */
const startThread = async (
  start: ThreadOpenInput,
  run: ThreadOpenRun,
): Promise<Result.Result<ThreadStarted, ThreadOpenRefusal>> => {
  const { env } = run;
  const startedAt = run.startedAt ?? Date.now();
  const {
    dispatchInitialMessage,
    titleAgent,
    warmInitialAgent,
    initialOrb,
    warmThreadObjects,
  } = run.runtime ?? threadOpenRuntime;
  const requestId = start.requestId;
  const marks = run.marks ?? {};
  const executionCtx = run.executionCtx ?? noExecutionContext;
  // What the creation records beyond its request, as server code set it.
  const threadCreation =
    start.creation === undefined && start.requestedBy === undefined
      ? undefined
      : {
          ...start.creation,
          ...(start.requestedBy === undefined
            ? {}
            : { requestedByUserId: start.requestedBy }),
        };
  // Creation outlives the request: once it reaches Core, a closed tab or a
  // dropped connection cannot stop the Thread or its first message.
  const execution = (() => {
    try {
      return executionCtx();
    } catch {
      return undefined;
    }
  })();
  let settleTitlePersisted: ((persisted: boolean) => void) | undefined;
  const operation = Effect.gen(function* () {
    const input = start.request;
    const db = yield* decodeD1Binding(env.DB);
    const principal = start.actor;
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
                bindings: env,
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
            requestId,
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
              Effect.provide(Models.layer(env)),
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
    const requesterUserId = start.requestedBy;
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
                resolveMessageAttachments(env, {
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
              try: () => userIdentity(db, requesterUserId ?? principal.userId),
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
      dxTitleAgentApplies(env, titleMessage);
    if (titlePending)
      titleExecution.waitUntil(
        titleAgent(env, {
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
    const coordinatorOrb = threadCreation?.coordinatorOrb === true;
    const unofferedOrb =
      coordinatorOrb && threadCreation?.unofferedOrb === true;
    const creationDeploymentOrbs = (runnerProfileId: RunnerProfileId) =>
      unofferedOrb
        ? loadDeploymentOrbs(env, true)
        : deploymentOrbsFor(env, runnerProfileId);
    const admitRunnerProfile = (runnerProfileId: RunnerProfileId) =>
      Effect.gen(function* () {
        const catalog = yield* loadRunnerProfileCatalog(
          env,
          yield* Effect.promise(() => creationDeploymentOrbs(runnerProfileId)),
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
              threadDetailData(env.DB, db, existingThread),
              // A retry still checks the Thread's runner before dispatch.
              initialMessage === undefined
                ? undefined
                : resolveExecutionRunnerProfile(env, existingThread.id).pipe(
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
            if (projectId !== undefined && principal.application !== undefined)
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
              Effect.provide(Models.layer(env)),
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
                        bindings: env,
                        projectId,
                        ownerUserId: principal.userId,
                        waitUntil: (promise) =>
                          executionCtx().waitUntil(promise),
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
                    const catalog = yield* loadRunnerProfileCatalog(env);
                    const signingCapabilities =
                      yield* signingBackendCapabilities(env);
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
              const executorMode = threadCreation?.executionMode === "executor";
              const executionPin = executorMode
                ? Effect.succeed(undefined)
                : Effect.tryPromise({
                    try: async () =>
                      resolveThreadExecutionPin({
                        db,
                        bindings: env,
                        userId: principal.userId,
                        hiddenProviders: () =>
                          hiddenOrbProviders(env, principal),
                        closedProviders: () =>
                          registeredClosedOrbProviders(env, principal.userId),
                        projectId:
                          project.kind === "project" ? project.projectId : null,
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
                                project.snapshot.configuration.runnerProfileId,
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
                      sharedWorkspaceId === undefined ? undefined : "workspace",
                      withPluginThreadType(
                        threadCreationOptions(threadCreation),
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
                  threadDetailData(env.DB, db, prepared.thread, true).pipe(
                    createPhase("detail"),
                  ),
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
              [modelRoute, requestedRunner, authorizedSource, thread] as const,
              { concurrency: "unbounded" },
            );
            marks.sourceAuthorizedAt = Date.now();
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
    marks.detailResolvedAt = Date.now();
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
      const warming = warmThreadObjects(env, target.thread.id).catch(
        () => undefined,
      );
      execution?.waitUntil(warming);
    }
    // The files are linked to the Thread only once Flue admits the message.
    const admitted =
      initialAttachments === undefined
        ? undefined
        : messageAttachmentBody(env, initialAttachments, start.requestUrl);
    const messageSourceThreadId = start.attribution?.sourceThreadId;
    // A Workspace Thread's first message tags workspace members (#1636),
    // as a shared Thread's later messages do. Only a person's own message
    // does: an agent's or an automation's never notifies anyone.
    const initialMentions =
      sharedWorkspaceId === undefined ||
      requestedThreadId === undefined ||
      initialAttachments === undefined ||
      messageSourceThreadId !== undefined ||
      start.attribution?.automation !== undefined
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
            announceInitialMentions(executionCtx, env, db, {
              threadId: thread.id,
              ownerUserId: principal.userId,
              mentions: initialMentions,
            }),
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
                  ...(start.attribution?.automation === undefined
                    ? {}
                    : { automation: start.attribution?.automation }),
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
      const request = initialRequest(target.thread, detail.agentInitialization);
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
                              >(deleted ? new ThreadIdUnavailable() : failure),
                            ),
                          ),
                        ),
                      ),
                ),
                createPhase("persist"),
              );
          }).pipe(Effect.provide(serviceLayer));
    marks.threadPersistedAt = Date.now();
    // A concurrent attempt inserted the row first: dispatch what it stored.
    const dispatchDetail =
      insert !== undefined && !insertedThread
        ? yield* threadDetailData(env.DB, db, thread).pipe(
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
      return { body, threadId: thread.id, created: insertedThread };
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
            publishRealtimeInvalidation(env, threadId, "thread.invalidated"),
          // A Space's child shows working on its card from admission;
          // other Threads wait for Flue's own observation and pay nothing.
          ...(requesterUserId === undefined
            ? {}
            : {
                recordAdmission: (
                  admitted: Parameters<
                    typeof recordAdmittedThreadSubmission
                  >[1],
                ) => recordAdmittedThreadSubmission(env, admitted),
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
          await recordStartupPhases(env.DB, observations);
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
      return { body, threadId: thread.id, created: insertedThread };
    }
    // The Thread now exists, so its agent is real: start it while the
    // dispatch is prepared.
    void warmInitialAgent(thread.id).then(
      () => {
        marks.agentWarmedAt = Date.now();
      },
      () => undefined,
    );
    const orbStarted = startOrb();
    execution?.waitUntil(orbStarted);
    const request = initialRequest(thread, dispatchDetail.agentInitialization);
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
          ? discardUnadmittedThread(db, thread, warmInitialAgent, async () => {
              if (await orbStarted) await initialOrb.stop(thread.id);
            }).pipe(
              Effect.tap((kept) =>
                Effect.sync(() => settleTitlePersisted?.(kept)),
              ),
            )
          : Effect.void,
      ),
    );
    settleTitlePersisted?.(insertedThread);
    marks.initialMessageAdmittedAt = Date.now();
    yield* announceMentions();
    if (initialAttachments !== undefined)
      yield* Effect.promise(() =>
        linkMessageAttachments(env.DB as D1Database, {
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
          executionCtx,
          recordStartupPhases(env.DB, observations),
        ),
      );
    const body = yield* Schema.encodeUnknownEffect(CreateThreadResponseSchema)({
      status: "success",
      data: dispatchDetail,
      initialSubmission: { submissionId: receipt.submissionId },
    });
    return { body, threadId: thread.id, created: insertedThread };
  });

  const completion = Effect.runPromise(Effect.result(operation)).then(
    async (result) => {
      // A creation that failed before persisting leaves no row to title.
      settleTitlePersisted?.(false);
      if (Result.isSuccess(result))
        await scheduleRealtimeInvalidation(
          executionCtx,
          env,
          result.success.threadId,
          "thread.invalidated",
        );
      return result;
    },
  );
  execution?.waitUntil(completion);
  const result = await completion;
  // A missing binding or configuration is not a refusal: it fails the
  // request as a thrown error does.
  closedRefusals(result);
  if (Result.isSuccess(result)) return Result.succeed(result.success);
  if (!isThreadOpenRefusal(result.failure)) throw result.failure;
  return Result.fail(result.failure);
};
