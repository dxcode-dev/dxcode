import type { InitialThreadMessageSchema } from "@dx/api";
import type {
  Principal,
  ThreadModelSelection,
  ThreadVisibility,
  UserId,
} from "@dx/domain";
import type {
  AgentConversationObservation,
  AgentConversationObserveOptions,
} from "@flue/sdk";
import { Context, Effect, Layer, Result, Schema } from "effect";
import type { Context as HonoContext, MiddlewareHandler } from "hono";
import type { ExecutionWorkspacesShape } from "../execution/execution-workspaces.js";
import type { AppEnv, Bindings } from "../http/types.js";
import { threadPersistenceLogger } from "../logging.js";
import {
  requestSourceControl,
  SourceControl,
  type SourceControlShape,
  sourceControlOf,
} from "../source-control/source-control.js";
import type { MessageAttribution } from "../thread-sharing/admission.js";
import { threadOpenRefusalReply } from "./open-reply.js";
import { ThreadOpenRequest } from "./open-request.js";

export { markThreadOpened } from "./attention-d1.js";
export { ownerPrincipal } from "./owner-principal.js";

import type {
  FlueAnswer,
  ThreadPosted,
  ThreadPostInput,
  ThreadPostRefusal,
  ThreadPostRun,
  ThreadRead,
  ThreadReadInput,
  ThreadResumeInput,
} from "./post.js";
import { THREAD_POST_REFUSALS } from "./post-refusals.js";
import type {
  ThreadCreation,
  ThreadOpened,
  ThreadOpenMarks,
  ThreadOpenRefusal,
  ThreadOpenRuntime,
} from "./start.js";

/**
 * The functions behind the service, imported when a call first needs them:
 * they import the agent, whose tools and observers hold the service, so
 * importing this module stays cheap wherever the service is built.
 */
const postModule = () => import("./post.js");
const startModule = () => import("./start.js");

/**
 * The Threads module (wiki/plugin-api-design.md, step 2; wiki/architecture-
 * direction.md, "Decided"): open a Thread, post into it, and read it. Core
 * code asks for the `Threads` service; nothing calls Core's own routes for
 * these. The plugin operations `threads.*` bind to it, and `POST /v1/threads`
 * runs the same `openThread`.
 *
 * Every input names its actor and attribution, which the caller derives from
 * authorization and server state, never from what a request or a plugin
 * sent.
 */

export type {
  ThreadOpened,
  ThreadOpenRefusal,
  ThreadPostInput,
  ThreadPostRefusal,
  ThreadRead,
  ThreadReadInput,
  ThreadResumeInput,
};

/** What opens a Thread: the module's own input, not the web request. */
export interface ThreadOpenOptions {
  /** Who opens it, and owns it. */
  readonly actor: Principal;
  /** The first message; a Thread opened with one gets a fixed id. */
  readonly message?: {
    readonly text: string;
    readonly images?: (typeof InitialThreadMessageSchema.Type)["attachments"];
  };
  /** The id to open it under; a fresh one by default. */
  readonly threadId?: string;
  readonly projectId?: string;
  /** The Thread whose agent starts this one; the child joins its family. */
  readonly parentThreadId?: string;
  /** Kept as given (no title is generated) when `keepTitle`. */
  readonly title?: string;
  readonly keepTitle?: boolean;
  readonly selection?: ThreadModelSelection;
  readonly claudeConnectionId?: string;
  readonly runnerProfileId?: string;
  /** The person's paired machine a runner Thread runs on. */
  readonly runnerMachineId?: string;
  /** The named Orb connection the Thread runs on. */
  readonly orbConnectionId?: string;
  readonly visibility?: ThreadVisibility;
  /** An installed plugin's agent mode, `plugin:<plugin>/<key>`. */
  readonly pluginAgentMode?: string;
  /** An installed plugin's Thread type, `<plugin>/<type>`. */
  readonly pluginThreadType?: string;
  /** Who besides the actor the first message comes from. */
  readonly attribution?: Pick<
    MessageAttribution,
    "sourceThreadId" | "automation" | "channel"
  >;
  /** A Space's child: the person whose message made the Space start it. */
  readonly requestedBy?: UserId;
  readonly creation?: ThreadCreation;
  /** The request this open answers, for its logs and refusals. */
  readonly requestId?: string;
  /**
   * When the request arrived, and where each startup phase's end is
   * written: `POST /v1/threads` reports them as Server-Timing.
   */
  readonly timing?: {
    readonly startedAt: number;
    readonly marks: ThreadOpenMarks;
  };
}

/**
 * The HTTP status a refused post answers with, as the agent route did:
 * for callers that report one, such as a Space post.
 */
export const postRefusalStatus = (refusal: string) =>
  refusal === "thread_not_found"
    ? 404
    : refusal === "thread_deleted"
      ? 410
      : refusal === "read_only"
        ? 403
        : refusal === "thread_archived" || refusal === "first_message_failed"
          ? 409
          : refusal === "rejected"
            ? 400
            : 503;

/** A refused post: why, from a closed list, and the sentence to show. */
export class ThreadPostRefused extends Schema.TaggedError<ThreadPostRefused>()(
  "ThreadPostRefused",
  {
    refusal: Schema.Literals(THREAD_POST_REFUSALS),
    message: Schema.String,
    /** Flue's own refusal, when Flue refused it. */
    flue: Schema.optional(
      Schema.Struct({
        status: Schema.Number,
        body: Schema.Unknown,
        headers: Schema.Record(Schema.String, Schema.String),
      }),
    ),
  },
) {}

/** Flue's receipt for an admitted post or resume. */
export interface ThreadPostReceipt {
  readonly submissionId: string;
  readonly deduplicated: boolean;
  /** Recorded as chat, with no model call. */
  readonly chat: boolean;
  /** Flue's 202, for a caller that answers with it, such as the web send. */
  readonly flue: FlueAnswer;
}

export interface ThreadsShape {
  readonly open: (
    input: ThreadOpenOptions,
  ) => Effect.Effect<ThreadOpened, ThreadOpenRefusal>;
  readonly post: (
    input: ThreadPostInput,
  ) => Effect.Effect<ThreadPostReceipt, ThreadPostRefused>;
  /** Runs the Thread's failed turn again, as its owner's Retry does. */
  readonly resume: (
    input: ThreadResumeInput,
  ) => Effect.Effect<ThreadPostReceipt, ThreadPostRefused>;
  readonly read: (input: ThreadReadInput) => Effect.Effect<ThreadRead>;
  /**
   * Starts the live observation of a Thread's conversation, for a caller
   * that authorized the Thread first (the server transcript). The Flue
   * client stays in this module; the caller gets the observation only.
   */
  readonly observe: (
    threadId: string,
    options: AgentConversationObserveOptions,
  ) => Effect.Effect<AgentConversationObservation>;
  /**
   * The source-control service this layer's opens authorize through, built
   * where the layer was (the entry's, else on first use). Work that a
   * Threads service carries in, such as a webhook's delivery or an agent
   * tool, reads providers through it instead of building its own.
   */
  readonly sourceControl?: () => SourceControlShape;
}

/** Keeps follow-up work running, as an ExecutionContext does. */
export interface ThreadsRun {
  /** Work an open or a post starts runs here; without it, unwatched. */
  readonly waitUntil?: (promise: Promise<unknown>) => void;
  /** Where links to a message's files point. */
  readonly origin?: string;
  /**
   * Replaces parts of how an open starts the Thread's agent, title, and
   * Orb: tests stand in for Flue's dispatch here.
   */
  readonly openRuntime?: Partial<ThreadOpenRuntime>;
  /**
   * The entry's source-control service, which every open authorizes a
   * Project's source through. Unset, `fromEnv` builds one for this layer.
   */
  readonly sourceControl?: SourceControlShape;
  /**
   * The entry's Thread workspaces, which a new Thread's Orb starts in.
   * Unset, `fromEnv` builds them for this layer at its first open.
   */
  readonly executionWorkspaces?: ExecutionWorkspacesShape;
}

/** What `openThread` opens, from the options, before it is decoded. */
const openRequest = (input: ThreadOpenOptions) => ({
  ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
  ...(input.runnerProfileId === undefined
    ? {}
    : { runnerProfileId: input.runnerProfileId }),
  ...(input.runnerMachineId === undefined
    ? {}
    : { runnerMachineId: input.runnerMachineId }),
  ...(input.orbConnectionId === undefined
    ? {}
    : { orbConnectionId: input.orbConnectionId }),
  ...(input.title === undefined ? {} : { title: input.title }),
  ...(input.keepTitle === true ? { keepTitle: true } : {}),
  ...(input.selection === undefined ? {} : { selection: input.selection }),
  ...(input.message === undefined && input.threadId === undefined
    ? {}
    : { threadId: input.threadId ?? `thr_${crypto.randomUUID()}` }),
  ...(input.message === undefined
    ? {}
    : {
        message: {
          body: input.message.text,
          attachments: input.message.images ?? [],
        },
      }),
  ...(input.parentThreadId === undefined
    ? {}
    : { parentThreadId: input.parentThreadId }),
  ...(input.claudeConnectionId === undefined
    ? {}
    : { claudeConnectionId: input.claudeConnectionId }),
  ...(input.visibility === undefined ? {} : { visibility: input.visibility }),
  ...(input.pluginAgentMode === undefined
    ? {}
    : { pluginAgentMode: input.pluginAgentMode }),
  ...(input.pluginThreadType === undefined
    ? {}
    : { pluginThreadType: input.pluginThreadType }),
});

/**
 * Work an open starts after its answer (the first message's delivery, the
 * title, startup records, the Orb) that failed: logged, never thrown.
 */
const logOpenWork = (cause: unknown) => {
  threadPersistenceLogger.warn("Work a Thread's open started failed.", {
    event: "thread_open_work_failed",
    code: cause instanceof Error ? cause.name : "UNKNOWN",
    cause,
  });
};

const open =
  (
    bindings: Bindings,
    run: ThreadsRun,
    sourceControl: () => SourceControlShape,
    executionWorkspaces: () => Promise<ExecutionWorkspacesShape>,
  ) =>
  (input: ThreadOpenOptions) =>
    Effect.promise(async () => {
      const { InvalidThreadRequest, openThread } = await startModule();
      const decoded = Schema.decodeUnknownResult(ThreadOpenRequest)(
        openRequest(input),
      );
      if (Result.isFailure(decoded))
        return Result.fail<ThreadOpenRefusal>(new InvalidThreadRequest());
      // Without a request to keep it alive, work the open starts (the first
      // message's delivery, the title, realtime updates) runs unwatched.
      const waitUntil =
        run.waitUntil ??
        ((promise: Promise<unknown>) => {
          void promise.catch(logOpenWork);
        });
      return openThread(
        {
          request: decoded.success,
          actor: input.actor,
          ...(input.attribution === undefined
            ? {}
            : { attribution: input.attribution }),
          ...(input.requestedBy === undefined
            ? {}
            : { requestedBy: input.requestedBy }),
          ...(input.creation === undefined ? {} : { creation: input.creation }),
          requestId: input.requestId ?? `threads_open_${crypto.randomUUID()}`,
          requestUrl: `${run.origin ?? "http://localhost"}/v1/threads`,
        },
        {
          env: bindings,
          sourceControl: sourceControl(),
          executionWorkspaces: await executionWorkspaces(),
          executionCtx: () => ({
            waitUntil: (promise) => waitUntil(promise.catch(logOpenWork)),
          }),
          ...(run.openRuntime === undefined
            ? {}
            : { runtime: run.openRuntime }),
          ...(input.timing === undefined
            ? {}
            : { startedAt: input.timing.startedAt, marks: input.timing.marks }),
        },
      );
    }).pipe(
      Effect.flatMap((result) =>
        Result.isSuccess(result)
          ? Effect.succeed(result.success)
          : Effect.fail(result.failure),
      ),
    );

/** A post's outcome as the service answers: a receipt, or its refusal. */
const posted = (outcome: () => Promise<ThreadPosted>) =>
  Effect.promise(outcome).pipe(
    Effect.flatMap((result) =>
      result.ok
        ? Effect.succeed({
            submissionId: result.submissionId,
            deduplicated: result.deduplicated,
            chat: result.chat,
            flue: result.flue,
          })
        : Effect.fail(
            new ThreadPostRefused({
              refusal: result.refusal,
              message: result.message,
              ...(result.flue === undefined ? {} : { flue: result.flue }),
            }),
          ),
    ),
  );

export class Threads extends Context.Service<Threads, ThreadsShape>()(
  "@dx/core/threads/Threads",
) {
  /**
   * The one place the service is built from `env` (owner, 2026-12-02): each
   * Worker request, cron run, and Durable Object event builds it once and
   * hands it to the code that needs it. `run` keeps the work a call starts
   * running. It reads all of `Bindings` until the modules it calls are
   * services of their own.
   */
  static readonly fromEnv = (
    bindings: Bindings,
    run: ThreadsRun = {},
  ): Layer.Layer<Threads> => {
    // What a post or resume runs with: `env`, and the run's own handles.
    const postRun: ThreadPostRun = {
      env: bindings,
      ...(run.waitUntil === undefined ? {} : { waitUntil: run.waitUntil }),
      ...(run.origin === undefined ? {} : { origin: run.origin }),
    };
    // One source-control service for every open this layer makes and every
    // caller that asks for it, built at first use: a layer that only posts
    // never needs one.
    let sourceControl = run.sourceControl;
    const sourceControlForOpens = () => {
      sourceControl ??= sourceControlOf(SourceControl.fromEnv(bindings));
      return sourceControl;
    };
    // The Thread workspaces a new Thread's Orb starts in: the entry's, else
    // built at this layer's first open. Imported then, as the open is: it
    // composes every Orb provider.
    let executionWorkspaces = run.executionWorkspaces;
    const executionWorkspacesForOpens =
      async (): Promise<ExecutionWorkspacesShape> => {
        if (executionWorkspaces === undefined) {
          const module = await import("../execution/execution-workspaces.js");
          executionWorkspaces = module.executionWorkspacesOf(
            module.ExecutionWorkspaces.fromEnv(bindings),
          );
        }
        return executionWorkspaces;
      };
    return Layer.succeed(
      Threads,
      Threads.of({
        open: open(
          bindings,
          run,
          sourceControlForOpens,
          executionWorkspacesForOpens,
        ),
        sourceControl: sourceControlForOpens,
        post: (input) =>
          posted(async () => (await postModule()).postThread(input, postRun)),
        resume: (input) =>
          posted(async () => (await postModule()).resumeThread(input, postRun)),
        read: (input) =>
          Effect.promise(async () =>
            (await postModule()).readThread(input, { env: bindings }),
          ),
        // Flue's router imports the agent, so it is imported at call time,
        // as the functions above are.
        observe: (threadId, options) =>
          Effect.promise(async () =>
            (await import("./agent-routes.js"))
              .threadFlueClient(threadId, bindings)
              .observe(options),
          ),
      }),
    );
  };
}

/** The service as code receives it: built once where its work starts. */
export type ThreadsLayer = Layer.Layer<Threads>;

/** The request's `waitUntil`, where it has an ExecutionContext. */
const requestWaitUntil = (context: HonoContext<AppEnv>) => {
  try {
    const execution = context.executionCtx;
    return (promise: Promise<unknown>) => execution.waitUntil(promise);
  } catch {
    return undefined;
  }
};

/** The service for one request, from its `env` and ExecutionContext. */
const requestThreads = (context: HonoContext<AppEnv>) => {
  const waitUntil = requestWaitUntil(context);
  const executionWorkspaces = context.get("executionWorkspaces");
  return Threads.fromEnv(context.env, {
    sourceControl: requestSourceControl(context),
    ...(executionWorkspaces === undefined ? {} : { executionWorkspaces }),
    ...(waitUntil === undefined ? {} : { waitUntil }),
    origin: new URL(context.req.url).origin,
  });
};

/**
 * Builds the service once where a request enters the Worker; routes take it
 * with `threadsOf`.
 */
export const provideThreads: MiddlewareHandler<AppEnv> = async (
  context,
  next,
) => {
  context.set("threads", requestThreads(context));
  await next();
};

/**
 * The request's Threads service. A route mounted without the app's
 * middleware, as a test mounts one, gets one built for its request.
 */
export const threadsOf = (context: HonoContext<AppEnv>): ThreadsLayer =>
  (context.get("threads") as ThreadsLayer | undefined) ??
  requestThreads(context);

/**
 * Asks the Threads service from code that is not an Effect, as `askModels`
 * does: its refusal is the rejection.
 */
export const withThreads = <A, E>(
  threads: ThreadsLayer,
  question: (threads: ThreadsShape) => Effect.Effect<A, E>,
): Promise<A> =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* question(yield* Threads);
    }).pipe(Effect.provide(threads)),
  );

/**
 * The source-control service the Threads service carries (`sourceControl`),
 * for code a Threads service was handed instead of a source-control one.
 * Undefined for a stand-in service without it.
 */
export const threadsSourceControl = (
  threads: ThreadsLayer,
): SourceControlShape | undefined =>
  Effect.runSync(
    Effect.gen(function* () {
      return yield* Threads;
    }).pipe(Effect.provide(threads)),
  ).sourceControl?.();

/**
 * An open as `POST /v1/threads` answers it, status and body: for callers
 * whose own answer is that route's, such as Mail's Start thread, which the
 * New Thread composer reads as a new Thread's.
 */
export const threadOpenReply = (
  opened: Result.Result<ThreadOpened, ThreadOpenRefusal>,
  requestId: string,
): { readonly status: number; readonly body: unknown } => {
  if (Result.isFailure(opened))
    return threadOpenRefusalReply(opened.failure, requestId);
  const { thread, initialSubmission } = opened.success;
  return {
    status: 201,
    body: {
      status: "success",
      data: thread,
      ...(initialSubmission === undefined ? {} : { initialSubmission }),
    },
  };
};

/**
 * A refused open as one line, with the status `POST /v1/threads` would
 * answer: for callers that report it, such as a plugin's error.
 */
export const openRefusalText = (failure: ThreadOpenRefusal) => {
  const reply = threadOpenRefusalReply(failure, "threads");
  const message = (
    reply.body as { readonly data?: { readonly message?: unknown } }
  ).data?.message;
  return `HTTP ${reply.status}${typeof message === "string" ? `: ${message}` : ""}`;
};
