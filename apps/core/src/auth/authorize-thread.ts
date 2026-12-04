import type { ThreadDeletedResponse, ThreadNotFoundResponse } from "@dx/api";
import {
  type BundledPluginId,
  type Principal,
  projectReaderOf,
  ThreadId,
  type ThreadLifecycleState,
  ThreadRepository,
  type UserId,
} from "@dx/domain";
import { D1Client } from "@effect/sql-d1";
import { Effect, Layer, Option, Schema } from "effect";
import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "../http/types.js";
import { authorizationLogger } from "../logging.js";
import { decodeD1Binding } from "../persistence/d1-binding.js";
import { isDeletedThread } from "../thread-deletion/tombstone.js";
import {
  canUseSharedThreads,
  findSharedThreadGrant,
  impersonateThreadOwner,
  mayReadOrbContents,
  readsOrbContents,
  viewerMayRequest,
} from "../thread-sharing/access.js";
import { ThreadRepositoryD1 } from "../threads/repository-d1.js";

interface ThreadAuthorizationResult {
  readonly authorized: boolean;
  readonly threadId?: ThreadId;
  readonly lifecycleState?: ThreadLifecycleState;
  readonly snoozed?: boolean;
  readonly space?: boolean;
  readonly access?: "owner" | "contribute" | "view";
  readonly ownerUserId?: string;
  /** The Thread's Project, from the row authorization reads. */
  readonly projectId?: string;
  /** The Thread's plugin type, from the row authorization reads. */
  readonly pluginThreadType?: string | undefined;
  /**
   * The bundled plugins the owner's workspace has off, read in the same
   * statement; their routes refuse while off (`plugins/bundled-access.ts`).
   */
  readonly workspacePluginsOff?: ReadonlyArray<BundledPluginId>;
}

export const authorizeThreadRequest = Effect.fn("authorizeThreadRequest")(
  function* (rawThreadId: string, principal: Principal, binding: unknown) {
    const decoded = yield* Schema.decodeEffect(ThreadId)(rawThreadId).pipe(
      Effect.option,
    );
    if (Option.isNone(decoded)) return { authorized: false };

    const threadId = decoded.value;
    const db = yield* decodeD1Binding(binding);
    const repositoryLayer = ThreadRepositoryD1.pipe(
      Layer.provide(D1Client.layer({ db })),
    );
    const owned = yield* Effect.gen(function* () {
      const repository = yield* ThreadRepository;
      return yield* repository.findOwnedById(
        threadId,
        projectReaderOf(principal),
      );
    }).pipe(
      Effect.catchTag("ThreadNotFound", () => Effect.succeed(undefined)),
      Effect.provide(repositoryLayer),
    );
    if (owned !== undefined)
      return {
        authorized: true,
        threadId,
        lifecycleState: owned.lifecycleState,
        snoozed: owned.snoozedUntil !== undefined,
        space: owned.kind === "space",
        access: "owner",
        ownerUserId: principal.userId,
        projectId: owned.projectId,
        pluginThreadType: owned.pluginThreadType,
        workspacePluginsOff: owned.workspacePluginsOff ?? [],
      } satisfies ThreadAuthorizationResult;
    if (!canUseSharedThreads(principal)) return { authorized: false, threadId };

    const grant = yield* Effect.promise(() =>
      findSharedThreadGrant(db, threadId, principal.userId),
    );
    return (
      grant === undefined
        ? { authorized: false, threadId }
        : {
            authorized: true,
            threadId,
            lifecycleState: grant.lifecycleState,
            snoozed: grant.snoozed,
            space: grant.space,
            access: grant.access,
            ownerUserId: grant.ownerUserId,
            projectId: grant.projectId,
            pluginThreadType: grant.pluginThreadType,
            workspacePluginsOff: grant.workspacePluginsOff,
          }
    ) satisfies ThreadAuthorizationResult;
  },
);

const logAuthorization = (
  outcome: "authorized" | "not_found" | "read_only" | "infrastructure_error",
  requestId: string,
  startedAt: number,
  threadId?: ThreadId,
) => {
  const properties = {
    event: "thread_authorization_completed",
    outcome,
    requestId,
    durationMs: Math.round(performance.now() - startedAt),
    ...(threadId === undefined ? {} : { threadId }),
  };
  if (outcome === "authorized") {
    authorizationLogger.info("Thread authorization succeeded.", properties);
  } else if (outcome === "read_only") {
    authorizationLogger.info(
      "Thread authorization denied a View-only member a write or the Orb.",
      properties,
    );
  } else if (outcome === "not_found") {
    authorizationLogger.warn(
      "Thread authorization found no owned Thread.",
      properties,
    );
  } else {
    authorizationLogger.error("Thread authorization failed.", properties);
  }
};

export const authorizeThread: MiddlewareHandler<AppEnv> = async (
  context,
  next,
) => {
  // A route both `/:threadId/x` and `/:threadId/x/*` guard runs this twice.
  // The first run may impersonate the owner for a member, so a second run
  // would find the Thread "owned" and grant owner access: keep the first.
  if (context.get("threadAuthorizedAt") !== undefined) return next();
  const startedAt = performance.now();
  const requestId = context.get("requestId");

  const result = await Effect.runPromise(
    authorizeThreadRequest(
      context.req.param("threadId") ?? "",
      context.get("principal"),
      context.env.DB,
    ),
  ).catch((cause) => {
    logAuthorization("infrastructure_error", requestId, startedAt);
    throw cause;
  });
  if (!result.authorized) {
    logAuthorization("not_found", requestId, startedAt, result.threadId);
    // The owner learns their Thread was deleted; anyone else, that it does
    // not exist.
    if (
      result.threadId !== undefined &&
      context.env.DB !== undefined &&
      (await isDeletedThread(
        context.env.DB,
        result.threadId,
        context.get("principal").userId,
      ))
    )
      return context.json<ThreadDeletedResponse>(
        {
          status: "error",
          data: {
            code: "THREAD_DELETED",
            message: "This Thread was deleted.",
            requestId,
          },
        },
        410,
      );
    return context.json<ThreadNotFoundResponse>(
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
  }

  const access = result.access ?? "owner";
  const orbRead = readsOrbContents(context.req.path);
  if (
    (orbRead && !mayReadOrbContents(access)) ||
    (access === "view" &&
      !viewerMayRequest(context.req.method, context.req.path))
  ) {
    logAuthorization("read_only", requestId, startedAt, result.threadId);
    return context.json(
      {
        status: "error",
        data: {
          code: "THREAD_READ_ONLY",
          message: orbRead
            ? "Only contributors can see this Thread's Orb: its files, Terminal, Portals, and Desktop."
            : "You can view this Thread. Ask its owner for Contribute access.",
          requestId,
        },
      },
      403,
    );
  }

  logAuthorization("authorized", requestId, startedAt, result.threadId);
  const actor = context.get("principal");
  context.set("actor", actor);
  context.set("threadAccess", access);
  context.set("threadOwnerUserId", result.ownerUserId ?? actor.userId);
  if (result.projectId !== undefined)
    context.set("threadProjectId", result.projectId);
  // A member acting in a shared Thread acts as its owner: keys, model routing,
  // source access, environment variables, and the Orb all resolve as the owner.
  if (access !== "owner" && result.ownerUserId !== undefined)
    context.set(
      "principal",
      impersonateThreadOwner(actor, result.ownerUserId as UserId),
    );
  context.set("threadAuthorizedAt", Date.now());
  context.set(
    "threadLifecycleState",
    result.lifecycleState as ThreadLifecycleState,
  );
  context.set("threadSnoozed", result.snoozed === true);
  context.set("threadKind", result.space === true ? "space" : "thread");
  if (result.pluginThreadType !== undefined)
    context.set("threadPluginType", result.pluginThreadType);
  context.set("threadPluginsOff", result.workspacePluginsOff ?? []);
  await next();
};
