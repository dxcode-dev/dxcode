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
  ThreadDeletedResponseSchema,
  type ThreadDetailData,
  ThreadIdUnavailableResponseSchema,
  UpdateThreadInvalidRequestResponseSchema,
  UpdateThreadModelLockedResponseSchema,
  UpdateThreadModelNotServedResponseSchema,
  UpdateThreadNotFoundResponseSchema,
  UpdateThreadParamsSchema,
  UpdateThreadPersistenceUnavailableResponseSchema,
  UpdateThreadRequestSchema,
  UpdateThreadResponseSchema,
} from "@dx/api";
import {
  type ClaudePlanRefused,
  type ModelNotServed,
  type PageCursor,
  PersistenceUnavailable,
  THREAD_SNOOZE_MAX_MS,
  THREAD_SNOOZE_UNTIL_NEEDED_MS,
  type Thread,
  ThreadId,
  ThreadNotFound,
  type UserId,
  type WorkspacePolicyDenied,
} from "@dx/domain";
import { DateTime, Effect, Match, Option, Result, Schema } from "effect";
import { Hono } from "hono";
import { linkMessageAttachments } from "../attachments/message.js";
import { ExecutionWorkspaces } from "../execution/execution-workspaces.js";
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
import { decodeD1Binding } from "../persistence/d1-binding.js";
import {
  betaProviderOffDetail,
  type OrbUnavailable,
} from "../plugins/execution/orb-providers.js";
import { notifyPluginsOfArchive } from "../plugins/thread-ui/archive.js";
import {
  publishRealtimeInvalidation,
  scheduleRealtimeInvalidation,
} from "../realtime/publication.js";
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
  threadSharingDecorations,
  threadSharingDetail,
} from "../thread-sharing/service.js";
import { recordAdmittedThreadSubmission } from "./activity.js";
import { childActivityField, markThreadOpened } from "./attention-d1.js";
import {
  parentColorField,
  threadData,
  threadDetailData,
  threadServiceLayer,
} from "./detail.js";
import { type DxTitleAgentRunner, runDxTitleAgent } from "./dx-title-agent.js";
import { retryInitialDispatch } from "./initial-dispatch.js";
import {
  type InitialThreadObjectsWarmer,
  warmInitialThreadObjects,
} from "./initial-objects.js";
import {
  readParentColors,
  readThreadChildCounts,
  readThreadListItem,
  readThreadListProjection,
  threadListItem,
} from "./list-projection-d1.js";
import { ThreadService } from "./service.js";
import {
  dispatchInitialThreadMessage,
  INITIAL_DISPATCH_RETRY_DELAYS_MS,
  type InitialThreadAgentWarmer,
  type InitialThreadDispatcher,
  type InitialThreadOrb,
  InvalidThreadRequest,
  initialThreadOrb,
  noInitialThreadOrb,
  type PluginAgentModeUnavailable,
  type PluginThreadTypeUnavailable,
  type ThreadOpenInput,
  type ThreadOpenMarks,
  Threads,
  warmInitialThreadAgent,
} from "./start.js";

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

/** The requester's own Thread, which they deleted. */
class ThreadDeleted extends Schema.TaggedError<ThreadDeleted>()(
  "ThreadDeleted",
  {},
) {}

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

/** Splits the context's creation options into an open's inputs. */
const threadOpenCreation = (
  creation: AppEnv["Variables"]["threadCreation"],
): Pick<ThreadOpenInput, "creation" | "requestedBy"> => {
  if (creation === undefined) return {};
  const { requestedByUserId, ...rest } = creation;
  return {
    creation: rest,
    ...(requestedByUserId === undefined
      ? {}
      : { requestedBy: requestedByUserId as UserId }),
  };
};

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
    const marks: ThreadOpenMarks = {};
    const decoded = await Effect.runPromise(
      Effect.result(
        decodeJsonBody(
          context.req,
          CreateThreadRequestSchema,
          () => new InvalidThreadRequest(),
          MAX_CREATE_THREAD_REQUEST_BYTES,
        ),
      ),
    );
    const requestAdmittedAt = Date.now();
    const result = Result.isFailure(decoded)
      ? Result.fail(decoded.failure)
      : await Threads.open(
          {
            request: decoded.success,
            actor: context.get("principal"),
            attribution: {
              ...(context.get("messageSourceThreadId") === undefined
                ? {}
                : { sourceThreadId: context.get("messageSourceThreadId") }),
              ...(context.get("messageAutomation") === undefined
                ? {}
                : { automation: context.get("messageAutomation") }),
            },
            ...threadOpenCreation(context.get("threadCreation")),
            requestId,
            requestUrl: context.req.url,
          },
          {
            env: context.env,
            executionCtx: () => context.executionCtx,
            startedAt,
            marks,
            runtime: {
              dispatchInitialMessage,
              titleAgent,
              warmInitialAgent,
              initialOrb,
              warmThreadObjects,
            },
          },
        );
    const sourceAuthorizedAt = marks.sourceAuthorizedAt ?? startedAt;
    const threadPersistedAt = marks.threadPersistedAt ?? startedAt;
    if (Result.isSuccess(result)) {
      const responseReadyAt = Date.now();
      const decodedCorrelation = Schema.decodeUnknownResult(
        StartupTraceCorrelation,
      )({
        journey: "thread_create",
        requestId,
        threadId: result.success.thread.id,
      });
      const { thread, initialSubmission } = result.success;
      const body = {
        status: "success" as const,
        data: thread,
        ...(initialSubmission === undefined ? {} : { initialSubmission }),
      };
      if (Result.isFailure(decodedCorrelation)) return context.json(body, 201);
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
        ["agent_warmed", marks.agentWarmedAt],
        ["detail_resolved", marks.detailResolvedAt],
        ["initial_message_admitted", marks.initialMessageAdmittedAt],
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
      return context.json(body, 201);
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
