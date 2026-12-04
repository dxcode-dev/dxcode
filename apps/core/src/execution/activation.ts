import { SourceControlAccessDenied, ThreadId } from "@dx/domain";
import { FlueError, type SandboxFactory } from "@flue/runtime";
import { Effect, Schema } from "effect";
import { RESERVED_SKILL_NAMES } from "../agents/built-in-skill-names.js";
import type { Bindings } from "../http/types.js";
import { executionWorkspaceLogger, threadDaemonLogger } from "../logging.js";
import {
  activeSubmissionId,
  recordActiveSubmissionPhase,
} from "../observability/startup-runtime.js";
import { stepTiming } from "../observability/step-timing.js";
import { observeCall, traceSpan } from "../observability/tracing.js";
import { rememberWorkspaceDisk } from "../orb-disk/note.js";
import {
  isWorkspaceReadOnlyFailure,
  rememberWorkspaceRecovery,
  savedAtText,
  WORKSPACE_READ_ONLY_CODE,
  type WorkspaceRestart,
} from "../orb-disk/read-only.js";
import { decodeD1Binding } from "../persistence/d1-binding.js";
import type {
  DaemonInstallation,
  DaemonInstallOutcome,
  EnsureDaemonInput,
  ExecutionActivation,
  ExecutionActivationFactory,
  ExecutionContext,
  ExecutionGuest,
  ExecutionProvider,
  ExecutionProviderId,
  ExecutionRunAdmission,
  ExecutionRunThread,
  ExecutionWorkspaceCreateOptions,
  ExecutionWorkspaceHandle,
  ExecutionWorkspaceRecovery,
} from "../plugins/execution/provider.js";
import { executionWorkspaceTools } from "../plugins/execution/tools.js";
import { runnablePluginOrb } from "../plugins/services/orb-owner.js";
import {
  publishRealtimeInvalidation,
  publishRealtimeWorkspaceStatus,
} from "../realtime/publication.js";
import { resolveExecutionEnvironment } from "../settings/environment-variables/execution.js";
import { withExecutionEnvironment } from "../settings/environment-variables/sandbox.js";
import type {
  SourceControlShape,
  SourceThread,
  SourceThreadRead,
} from "../source-control/source-control.js";
import {
  SOURCE_WORKSPACE_CWD,
  type SourceWorkspacePreparationPhase,
} from "../source-control/source-workspace.js";
import {
  MUTATION_LEASE_MS,
  makeThreadChangesCoordinator,
} from "../thread-changes/coordinator.js";
import {
  makeThreadChangesRepository,
  type ThreadChangesMutationLease,
} from "../thread-changes/repository-d1.js";
import {
  queueThreadChangesRefresh,
  startThreadDaemonActivation,
  threadSandboxReadiness,
} from "../threads/daemon-client.js";
import { activeSourceThread } from "../threads/threads.js";
import { createWorkspaceActivity, type WorkspaceActivity } from "./activity.js";
import type {
  CloudflareOpenPhase,
  CloudflareOpenPhaseReporter,
} from "./cloudflare/provider.js";
import {
  commandLeaseShared,
  joinCommandScope,
  runSharedMutation,
  runWithCommandLease,
  takeCommandLease,
} from "./command-lease.js";
import {
  authorizeActiveThread,
  commandEnvironmentRevision,
} from "./command-preflight.js";
import {
  commandThread,
  recordCommandThread,
  runWithCommandThread,
} from "./command-thread.js";
import { rememberDxFilesSandbox } from "./dx-files-sandbox.js";
import {
  dxdGuestClient,
  dxdRoutedSandbox,
  threadSandboxTransport,
  type WorkspaceSandboxRoute,
} from "./guest/dxd-guest-client.js";
import { withSandboxTiming } from "./guest/sandbox-timing.js";
import {
  chooseWorkspaceSandboxRoute,
  ownerActivationSettings,
  readOwnerActivationSettings,
} from "./guest/workspace-route.js";
import {
  noOrbBilling,
  type OrbBillingPolicy,
  withOrbBilling,
} from "./orb-billing.js";
import {
  rescueUnsavedWork,
  restoreUnsavedWork,
  type UnsavedWorkRescue,
} from "./read-only-rescue.js";
import {
  activateSourceWorkspace,
  cloneAdditionalRepositories,
  ensureProviderClis,
  installSourceWorkspaceAssets,
  readAdditionalRepositories,
  readSourceWorkspace,
  withSourceRuntimeAdmission,
} from "./source-preparation.js";
import {
  ORB_RESTART_WINDOW_MS,
  prepareWhileOrbAnswers,
} from "./unresponsive-orb.js";
import { withoutRepositorySkills } from "./workspace-context.js";
import {
  markExecutionWorkspaceReady,
  readExecutionWorkspaceReadiness,
  setExecutionWorkspacePreparationStatus,
} from "./workspace-readiness.js";

/**
 * Core's Execution activation pipeline, the same for every provider:
 *
 *   create/connect (provider) → source preparation → `gh` wrapper →
 *   [prepared hook] → readiness → daemon kick → environment, Changes,
 *   source admission, and activity decoration
 *
 * A provider only returns raw handles
 * ([`ExecutionWorkspaceProvider`](../plugins/execution/provider.ts)). The
 * pinned context is resolved once per activation by composition and passed
 * in; nothing here adds a provider call to the wake path, and the only D1
 * read beyond the lifecycle check is a connected source's live grant.
 */

interface ActivityEntry {
  readonly activity: WorkspaceActivity;
  readonly host: {
    setDeadline: (durationMs: number) => Promise<void>;
  };
  residentTerminal?: {
    foregroundCommand: boolean;
    readonly detach: () => void;
  };
}
const activities = new Map<ThreadId, ActivityEntry>();

const residentActivityInitializations = new Map<ThreadId, Promise<void>>();

const sourcePreparationStatus = {
  "cloning-repository": "Cloning repository…",
  "running-setup": "Setting up machine…",
} satisfies Record<SourceWorkspacePreparationPhase, string>;

const openPreparationStatus = {
  "starting-machine": "Starting machine…",
  "waiting-for-machine": "Still starting machine…",
} satisfies Record<CloudflareOpenPhase, string>;

const reportWorkspacePreparation = async (
  bindings: Bindings,
  db: D1Database,
  threadId: ThreadId,
  status: string | null,
) => {
  try {
    await setExecutionWorkspacePreparationStatus(db, threadId, status);
    await publishRealtimeInvalidation(
      bindings,
      threadId,
      "readiness.invalidated",
    );
  } catch {
    executionWorkspaceLogger.warn(
      "Execution workspace preparation status could not be recorded.",
      {
        event: "execution_workspace_preparation_status",
        threadId,
        outcome: "error",
      },
    );
  }
};

/**
 * One activation's status publications, off its critical path: each starts
 * after the previous one settles, so the browser sees them in order, and
 * each publisher logs its own failure.
 */
const statusPublications = () => {
  let last: Promise<unknown> = Promise.resolve();
  return (publish: () => Promise<void>) => {
    last = last.then(publish).catch(() => undefined);
  };
};

const activityFor = (
  threadId: ThreadId,
  setDeadline: (durationMs: number) => Promise<void>,
  inactivityMs?: number,
) => {
  const existing = activities.get(threadId);
  if (existing !== undefined) {
    existing.host.setDeadline = setDeadline;
    return existing.activity;
  }
  const host = { setDeadline };
  let entry: ActivityEntry;
  const activity = createWorkspaceActivity(
    {
      setDeadline: (durationMs) => host.setDeadline(durationMs),
      onIdle: () => {
        if (activities.get(threadId) === entry) activities.delete(threadId);
      },
    },
    undefined,
    inactivityMs,
  );
  entry = {
    host,
    activity,
  };
  activities.set(threadId, entry);
  return activity;
};

const handleActivity = (threadId: ThreadId, handle: ExecutionWorkspaceHandle) =>
  activityFor(threadId, handle.setIdleDeadline, handle.inactivityMs);

const residentRefreshFor = (bindings: Bindings, threadId: ThreadId) =>
  bindings.THREAD_EXECUTION === undefined
    ? undefined
    : (refresh: Parameters<typeof queueThreadChangesRefresh>[2]) =>
        queueThreadChangesRefresh(bindings, threadId, refresh);

const kickDaemonActivation = (
  bindings: Bindings,
  threadId: ThreadId,
  submissionId?: string,
) => {
  void startThreadDaemonActivation(bindings, threadId, submissionId);
};

/**
 * Command authorization for a Thread whose commands Changes coordinates: a
 * command that can write files also takes its mutation lease in the same D1
 * batch, written only while the Thread is active (one round trip instead of
 * two). mkdir takes no lease, since directories never show in Changes, and
 * neither does a command whose tool call already holds one
 * (`withOneCommandLease`): it is only authorized.
 */
export const authorizeCommandWithChangesLease =
  (
    db: D1Database,
    threadId: ThreadId,
    /** The run's own admission, which every command also waits for. */
    admitted?: Promise<unknown>,
  ) =>
  async (kind: SandboxCommandKind) => {
    if (kind === "mkdir" || commandLeaseShared()) {
      await Promise.all([authorizeActiveThread(db, threadId), admitted]);
      return undefined;
    }
    // A refused run takes no lease: its admission settles first (it started
    // with the run, so it has usually settled already).
    await admitted;
    const begin = makeThreadChangesRepository(db).beginMutationStatements(
      threadId,
      MUTATION_LEASE_MS,
      { whenActive: true },
    );
    return begin.lease(
      await authorizeActiveThread(db, threadId, begin.statements),
    );
  };

/** A sandbox command that authorization admits. */
export type SandboxCommandKind = "exec" | "writeFile" | "mkdir" | "rm";

export const withCommandActivity = (
  factory: SandboxFactory,
  activityForCommand: () => WorkspaceActivity,
  defaultTimeoutMs: number,
  /**
   * Refuses a command for an inactive Thread. It may also take the Changes
   * mutation lease the command will need, in the same round trip; the
   * command then runs with it (see `takeCommandLease`).
   */
  authorizeCommand: (
    kind: SandboxCommandKind,
  ) => Promise<ThreadChangesMutationLease | undefined | void>,
): SandboxFactory => ({
  async createSandbox(request) {
    const sandbox = await factory.createSandbox(request);
    // A command in a tool call that shares one lease is part of that call
    // from its authorization on (see `withOneCommandLease`).
    // The command's authorization reads the Thread; its source admission
    // takes that read (`commandThread`), within this command only.
    const admitted = <A>(kind: SandboxCommandKind, run: () => Promise<A>) =>
      joinCommandScope(() =>
        runWithCommandThread(async () => {
          const lease = await authorizeCommand(kind);
          return lease === undefined || lease === null
            ? run()
            : runWithCommandLease(lease, run);
        }),
      );
    return {
      ...sandbox,
      exec: (command, options) =>
        admitted("exec", () =>
          activityForCommand().runCommand(
            options?.timeoutMs ?? defaultTimeoutMs,
            () => sandbox.exec(command, options),
          ),
        ),
      writeFile: (path, content) =>
        admitted("writeFile", () =>
          activityForCommand().runCommand(defaultTimeoutMs, () =>
            sandbox.writeFile(path, content),
          ),
        ),
      mkdir: (path, options) =>
        admitted("mkdir", () =>
          activityForCommand().runCommand(defaultTimeoutMs, () =>
            sandbox.mkdir(path, options),
          ),
        ),
      rm: (path, options) =>
        admitted("rm", () =>
          activityForCommand().runCommand(defaultTimeoutMs, () =>
            sandbox.rm(path, options),
          ),
        ),
    };
  },
  ...(factory.tools === undefined ? {} : { tools: factory.tools }),
});

export const withThreadChanges = (
  factory: SandboxFactory,
  input: {
    readonly db: D1Database;
    readonly bucket: R2Bucket;
    readonly threadId: ThreadId;
    readonly onInitialSyncSettled?: () => void;
    readonly residentRefresh?: Parameters<
      typeof makeThreadChangesCoordinator
    >[0]["residentRefresh"];
    readonly waitUntil?: Parameters<
      typeof makeThreadChangesCoordinator
    >[0]["waitUntil"];
  },
): SandboxFactory => ({
  async createSandbox(request) {
    const sandbox = await factory.createSandbox(request);
    const { onInitialSyncSettled, ...coordinatorInput } = input;
    const changes = makeThreadChangesCoordinator({
      ...coordinatorInput,
      sandbox,
    });
    const initialSync = changes
      .sync()
      .then(() => onInitialSyncSettled?.())
      .catch(() => {
        // The next activation repairs a missed capture. Startup must continue.
      });
    const runMutation = <A>(
      operation: () => Promise<A>,
      options?: { readonly detectUnchanged?: boolean },
    ) =>
      // A command in a tool call that already holds a lease runs under it.
      runSharedMutation(operation, async (keep) => {
        // The lease this command's authorization took, if it took one.
        const lease = takeCommandLease();
        await initialSync;
        return changes.runMutation(
          operation,
          lease === undefined && keep === undefined
            ? options
            : {
                ...options,
                ...(lease === undefined ? {} : { lease }),
                ...(keep === undefined ? {} : { keep }),
              },
        );
      });
    return {
      ...sandbox,
      exec: (command, options) =>
        runMutation(() => sandbox.exec(command, options), {
          detectUnchanged: true,
        }),
      writeFile: (path, content) =>
        runMutation(() => sandbox.writeFile(path, content)),
      // Directories alone never show in Changes (Git tracks files), and
      // mkdir changes no file, so it needs no Changes coordination.
      mkdir: (path, options) => sandbox.mkdir(path, options),
      rm: (path, options) => runMutation(() => sandbox.rm(path, options)),
    };
  },
  ...(factory.tools === undefined ? {} : { tools: factory.tools }),
});

export const withThreadChangesIfSourced = async (
  factory: SandboxFactory,
  input: Parameters<typeof withThreadChanges>[1],
): Promise<SandboxFactory> =>
  (await makeThreadChangesRepository(input.db).source(input.threadId)) ===
  undefined
    ? factory
    : withThreadChanges(factory, input);

type SandboxRequest = Parameters<SandboxFactory["createSandbox"]>[0];
type FlueSandbox = Awaited<ReturnType<SandboxFactory["createSandbox"]>>;
const abortError = () => new Error("Daemon activation aborted.");

const throwIfAborted = (signal: AbortSignal | undefined) => {
  if (signal?.aborted) throw abortError();
};

export const assertThreadLifecycleState = async (
  db: D1Database,
  threadId: string,
  lifecycleState: "active" | "archived",
) => {
  const row = await db
    .prepare("SELECT lifecycle_state FROM threads WHERE id = ? LIMIT 1")
    .bind(threadId)
    .first<{ lifecycle_state: string }>();
  if (row?.lifecycle_state !== lifecycleState)
    throw new Error(`Thread is not ${lifecycleState}.`);
};

/**
 * What activation reads from the deployment: its bindings, and source control
 * for its runs. ExecutionWorkspaces.fromEnv hands both in where the Thread
 * workspaces service is built; source control is built on first use.
 */
export interface ExecutionActivationDeployment {
  readonly bindings: Bindings;
  /** How work outlives its call, handed in by the platform. */
  readonly waitUntil: (work: Promise<unknown>) => void;
  readonly sourceControl: () => SourceControlShape;
}

/** Also reads the environment revision in the same round trip (#1493). */
export const assertThreadActive = async (db: D1Database, threadId: string) => {
  try {
    await authorizeActiveThread(db, threadId);
  } catch (cause) {
    // A plugin Orb has no Thread; it may start while it is runnable. The
    // probe runs only where the Thread check already refused.
    if ((await runnablePluginOrb(db, threadId)) === undefined) throw cause;
  }
};

/**
 * A run's Orb start: `authorizeRunStart`, with a source refusal as the run's
 * error. Flue keeps a `FlueError`'s type, message, details, and meta on the
 * failed settlement, so the Thread can say why; the message stays in history.
 */
const admitRunStart = async (
  sourceControl: () => SourceControlShape,
  db: D1Database,
  threadId: string,
  thread: Promise<SourceThread | undefined>,
) => {
  try {
    await sourceControl().authorizeRunStart(threadId, thread);
  } catch (cause) {
    // A plugin Orb has no source to admit.
    if (
      !(cause instanceof SourceControlAccessDenied) &&
      (await runnablePluginOrb(db, threadId)) !== undefined
    )
      return;
    if (!(cause instanceof SourceControlAccessDenied)) throw cause;
    throw new FlueError({
      type: "source_authorization_denied",
      message: "dx can't access this project's source.",
      details:
        "The source connection this Thread uses was revoked or changed. Reconnect or rebind the project's source, then retry.",
      dev: "",
      meta: {
        code: "SOURCE_AUTHORIZATION_DENIED",
        reason: cause.reason,
        action: cause.action,
      },
    });
  }
};

/**
 * Starts a run's own checks: its source admission and whether its workspace
 * still needs a first preparation. Each settles on its own; the activation
 * awaits them, so an early start leaves no unhandled rejection.
 */
const startRunAdmission = (
  sourceControl: () => SourceControlShape,
  db: D1Database,
  threadId: string,
  thread: Promise<SourceThread | undefined>,
): ExecutionRunAdmission => {
  thread.catch(() => undefined);
  const admitted = admitRunStart(sourceControl, db, threadId, thread);
  admitted.catch(() => undefined);
  const firstPreparation = readExecutionWorkspaceReadiness(
    db,
    Schema.decodeUnknownSync(ThreadId)(threadId),
  )
    .then((readiness) => !readiness.ready)
    .catch(() => true);
  return { admitted, firstPreparation };
};

/**
 * The Thread as a run start's source admission takes it: its owner and
 * Project when the target read found it active, else undefined (archived,
 * deleted, or a plugin Orb's). Source control reads no `threads` row, and
 * heals a refused source only for a Thread this says is active.
 * Example: `{ owner: { userId: "usr_1" }, thread: { projectId: "prj_1",
 * active: true } }` → `{ threadId, ownerUserId: "usr_1", projectId:
 * "prj_1" }`.
 */
const runStartThread = (
  threadId: string,
  { owner, thread }: ExecutionRunThread,
): SourceThread | undefined =>
  owner === undefined || thread === undefined || !thread.active
    ? undefined
    : { threadId, ownerUserId: owner.userId, projectId: thread.projectId };

/**
 * The same from an activation's context, which the target read made. A
 * context made without it (no Thread values) reads them in one statement,
 * beside source control's own read.
 */
const contextRunStartThread = (
  db: D1Database,
  threadId: string,
  context: ExecutionContext,
) =>
  context.owner !== undefined && context.thread !== undefined
    ? Promise.resolve(runStartThread(threadId, context))
    : activeSourceThread(db, threadId);

/**
 * The Thread as a source preparation's credentialed steps take it: owner,
 * Project, and whether it was active, from the context's target read (else
 * one read, beside the rest). Undefined for no Thread.
 */
const contextSourceThreadRead = async (
  db: D1Database,
  threadId: string,
  context: ExecutionContext,
  /** The latest Orb start's own read (`authorizeThreadRead`), preferred. */
  authorized?: SourceThreadRead,
): Promise<SourceThreadRead | undefined> => {
  if (authorized !== undefined) return authorized;
  if (context.owner !== undefined && context.thread !== undefined)
    return {
      thread: {
        threadId,
        ownerUserId: context.owner.userId,
        projectId: context.thread.projectId,
      },
      active: context.thread.active,
    };
  const thread = await activeSourceThread(db, threadId);
  return thread === undefined ? undefined : { thread, active: true };
};

/**
 * `assertThreadActive`, answering the Thread as it read it (owner, Project,
 * active) for the source preparation that follows: the read an Orb start's
 * `authorize` makes just before the Orb starts, later than the target read.
 * Undefined for a plugin Orb. No statement of its own.
 */
const authorizeThreadRead = async (
  db: D1Database,
  threadId: string,
): Promise<SourceThreadRead | undefined> => {
  const read = await runWithCommandThread(async () => {
    await assertThreadActive(db, threadId);
    return commandThread();
  });
  // A command authorized by this check (`withCommandActivity` without
  // Changes) hands the same read to its source admission.
  if (read !== undefined) recordCommandThread(read);
  return read;
};

/** Starts a run's checks from the deployment's D1, beside its target read. */
export const admitExecutionRun = (
  deployment: ExecutionActivationDeployment,
  threadId: string,
  target: Promise<ExecutionRunThread>,
): ExecutionRunAdmission =>
  startRunAdmission(
    deployment.sourceControl,
    Effect.runSync(decodeD1Binding(deployment.bindings.DB)),
    threadId,
    target.then((found) => runStartThread(threadId, found)),
  );

/** Failures of the person's own setup or account, not of dx. */
const PERSON_CAUSED_FAILURES = new Set([
  "workspace_disk_full",
  "pre_clone_script_failed",
  "source_authorization_denied",
  "orb_start_refused",
]);

const personCaused = (cause: unknown) =>
  cause instanceof FlueError && PERSON_CAUSED_FAILURES.has(cause.type);

/**
 * Starts a daemon activation's Thread check (`assertThreadActive`) beside
 * its target resolution. It settles on its own, so an early start leaves no
 * unhandled rejection; the activation awaits it before the Orb resumes.
 */
export const admitDaemonActivation = (
  deployment: ExecutionActivationDeployment,
  threadId: string,
): Promise<void> => {
  const active = assertThreadActive(
    Effect.runSync(decodeD1Binding(deployment.bindings.DB)),
    threadId,
  );
  active.catch(() => undefined);
  return active;
};

/**
 * A source preparation that failed in a way the person fixes, as the run's
 * error: Flue settles other activation failures as a generic internal error,
 * so the Thread could not say the disk is full or the project's pre-clone
 * script failed.
 */
const PERSON_FIXED_SOURCE_FAILURES = [
  { code: "WORKSPACE_DISK_FULL", type: "workspace_disk_full" },
  { code: "PRE_CLONE_SCRIPT_FAILED", type: "pre_clone_script_failed" },
] as const;

const asSourceRunError = (cause: unknown): never => {
  const message = cause instanceof Error ? cause.message : "";
  const failure = PERSON_FIXED_SOURCE_FAILURES.find(({ code }) =>
    message.includes(`:${code})`),
  );
  if (failure === undefined) throw cause;
  throw new FlueError({
    type: failure.type,
    message,
    details: "",
    dev: "",
    meta: { code: failure.code },
  });
};

/**
 * An Orb that did not start within its limit (#1956), as the run's error:
 * Flue would settle it as a generic internal error, and the person could
 * not tell that the Orb is only slow, that its files are safe, or that
 * Retry waits for the same start.
 */
const asOrbStartRunError = (cause: unknown): never => {
  const message = cause instanceof Error ? cause.message : "";
  // A runner Thread whose machine is not connected (asleep, off, or its
  // runner stopped): say so instead of a generic provider error.
  // A runner Thread whose machine was removed: it can never run again.
  if (message.includes("runner:removed:"))
    throw new FlueError({
      type: "runner_removed",
      message: "This Thread's runner was removed.",
      details:
        "Its machine was removed in Settings › Runners, so this Thread can't run again. Start a new Thread on another Orb or a paired machine.",
      dev: "",
      meta: { code: "RUNNER_REMOVED" },
    });
  // A runner Thread's machine lacks git (on a Mac, Apple's Command Line
  // Tools, which only Apple's installer provides): the runner's message says
  // what to install.
  const prerequisite = message.match(/runner:prerequisites:([^\n]*)/);
  if (prerequisite !== null)
    throw new FlueError({
      type: "runner_prerequisites_missing",
      message: "This Thread's runner is missing a prerequisite.",
      details: prerequisite[1].trim(),
      dev: "",
      meta: { code: "RUNNER_PREREQUISITES_MISSING" },
    });
  if (message.includes("runner:offline:"))
    throw new FlueError({
      type: "runner_offline",
      message: "This Thread's runner is offline.",
      details:
        "dx can't reach the machine this Thread runs on. Wake it or start its runner (on a Mac: launchctl kickstart -k gui/$(id -u)/dev.dx.runner), then Retry. Its files are safe on that machine.",
      dev: "",
      meta: { code: "RUNNER_OFFLINE" },
    });
  if (!message.includes(":ORB_START_TIMED_OUT)")) throw cause;
  throw new FlueError({
    type: "orb_start_timed_out",
    message: "The Orb is slow to start.",
    details:
      "It did not start within 5 minutes. Its files are safe. Retry to keep waiting for it.",
    dev: "",
    meta: { code: "ORB_START_TIMED_OUT" },
  });
};

/**
 * The Orb's disk turned read-only or returns I/O errors, as the run's error: the Thread names the
 * cause and what dx did, instead of a generic internal error.
 */
const readOnlyRunError = (details: string) =>
  new FlueError({
    type: "workspace_read_only",
    message: "The Orb's disk is failing: writes fail.",
    details,
    dev: "",
    meta: { code: WORKSPACE_READ_ONLY_CODE },
  });

const stillReadOnly = (recovery: ExecutionWorkspaceRecovery) =>
  `${
    recovery.files === "kept"
      ? "dx restarted the Orb, keeping its files"
      : recovery.files === "earlier"
        ? `dx restarted the Orb from its last save${savedAtText(recovery.savedAt)}`
        : "dx started the Orb over from a fresh image"
  }, but its disk still fails writes. Retry to restart it again.`;

/**
 * Restarts a read-only Orb through its provider, or fails the run saying
 * why it could not. Only a run's own activation restarts one: a reconnect
 * (a Terminal, a run reading its output) never does. The checkout's unsaved
 * work is copied out first, and the provider may drop the Orb's current
 * files only when that copy worked.
 */
const recoverReadOnlyWorkspace = async (
  provider: ExecutionProvider,
  context: ExecutionContext,
  threadId: ThreadId,
  guest: ExecutionGuest,
  existingOnly: boolean,
): Promise<{
  readonly recovery: ExecutionWorkspaceRecovery;
  readonly rescue: UnsavedWorkRescue;
}> => {
  const recover = provider.workspace.recover;
  if (existingOnly || recover === undefined) {
    executionWorkspaceLogger.error("The Orb's disk became read-only.", {
      event: "workspace_read_only",
      threadId,
      outcome: existingOnly ? "reconnect" : "unsupported",
      provider: context.profile.adapter,
    });
    throw readOnlyRunError(
      existingOnly
        ? "dx restarts it when the Thread's next turn starts."
        : "dx can't restart this Orb automatically, so its turns fail until it restarts. Copy out what you need from the Terminal, then start a new Thread.",
    );
  }
  const rescue = await rescueUnsavedWork(guest);
  executionWorkspaceLogger.warn(
    "The Orb's disk became read-only; restarting it.",
    {
      event: "workspace_read_only",
      threadId,
      outcome: "recovering",
      provider: context.profile.adapter,
      rescue: rescue.kind,
      ...(rescue.kind === "archive"
        ? {
            rescueBytes: rescue.bytes.byteLength,
            changes: rescue.changes,
            commits: rescue.commits,
          }
        : {}),
      ...(rescue.kind === "failed" ? { rescueError: rescue.reason } : {}),
    },
  );
  let recovery: ExecutionWorkspaceRecovery;
  try {
    recovery = await recover.call(
      provider.workspace,
      context,
      { threadId },
      { discardUnsaved: rescue.kind !== "failed" },
    );
  } catch (cause) {
    executionWorkspaceLogger.error("The read-only Orb's restart failed.", {
      event: "workspace_read_only",
      threadId,
      outcome: "recovery_failed",
      error: cause instanceof Error ? cause.message.slice(0, 500) : "failed",
    });
    throw readOnlyRunError(
      "dx tried to restart the Orb, but the restart failed. Retry to try again.",
    );
  }
  if (recovery.files === "unsaved") {
    executionWorkspaceLogger.error(
      "The read-only Orb was not restarted: its unsaved work would be lost.",
      {
        event: "workspace_read_only",
        threadId,
        outcome: "unsaved",
        ...(rescue.kind === "failed" ? { rescueError: rescue.reason } : {}),
      },
    );
    throw readOnlyRunError(
      `dx didn't restart the Orb: it can't save the Orb's files, and ${
        rescue.kind === "failed"
          ? rescue.reason
          : "it couldn't copy out the unsaved work"
      }, so a restart would lose that work. The Orb's files can still be read: copy out what you need from the Terminal, then start a new Thread.`,
    );
  }
  return { recovery, rescue };
};

/**
 * Restarts a read-only Orb once and prepares it again: the unsaved work is
 * copied out, the provider restarts the Orb, `reopen` opens it, and the
 * copy is put back in reach when the restart dropped it. Fails the run
 * saying why when the restart is impossible or the disk still fails.
 */
const restartReadOnlyOrb = async <Prepared>(input: {
  readonly bindings: Bindings;
  readonly provider: ExecutionProvider;
  readonly context: ExecutionContext;
  readonly threadId: ThreadId;
  readonly handle: ExecutionWorkspaceHandle;
  readonly existingOnly: boolean;
  readonly reopen: () => Promise<ExecutionWorkspaceHandle>;
  readonly prepare: (handle: ExecutionWorkspaceHandle) => Promise<Prepared>;
  /** After the restart, before the Orb opens again. */
  readonly onRestarted?: () => void;
}): Promise<{
  readonly handle: ExecutionWorkspaceHandle;
  readonly prepared: Prepared;
  readonly restart: WorkspaceRestart;
}> => {
  const { bindings, threadId } = input;
  const { recovery, rescue } = await recoverReadOnlyWorkspace(
    input.provider,
    input.context,
    threadId,
    input.handle.guest,
    input.existingOnly,
  );
  input.onRestarted?.();
  const handle = await input.reopen();
  let prepared: Prepared;
  try {
    prepared = await input.prepare(handle);
  } catch (again) {
    if (!isWorkspaceReadOnlyFailure(again)) throw again;
    executionWorkspaceLogger.error(
      "The Orb's disk is still read-only after a restart.",
      {
        event: "workspace_read_only",
        threadId,
        outcome: "still_read_only",
        files: recovery.files,
      },
    );
    // Its files are gone either way: keep the copy in Thread storage.
    const kept =
      recovery.files !== "kept" && rescue.kind === "archive"
        ? await restoreUnsavedWork(bindings, threadId, handle.guest, rescue)
        : undefined;
    throw readOnlyRunError(
      `${stillReadOnly(recovery)}${
        kept?.storageFileId === undefined
          ? ""
          : ` A copy of its unsaved work is in the Thread's storage as ${kept.name}.`
      }`,
    );
  }
  // The restart dropped work dx copied out: put the copy back in reach, in
  // the new Orb and in Thread storage.
  const restored =
    recovery.files !== "kept" && rescue.kind === "archive"
      ? await restoreUnsavedWork(bindings, threadId, handle.guest, rescue)
      : undefined;
  executionWorkspaceLogger.info(
    "The Orb was restarted after its disk became read-only.",
    {
      event: "workspace_read_only",
      threadId,
      outcome: "recovered",
      files: recovery.files,
      restored: restored !== undefined,
    },
  );
  return {
    handle,
    prepared,
    restart: restored === undefined ? recovery : { ...recovery, restored },
  };
};

/**
 * The last read-only restart a resident daemon's activation made, per
 * Thread, in this isolate. Every Files read, Terminal, and agent command
 * activates the daemon while it is down, so a disk a restart did not mend
 * would otherwise restart the Orb again on each of them.
 */
const daemonReadOnlyRestartedAt = new Map<string, number>();

export interface ExecutionActivationHooks {
  /**
   * Between source preparation and the workspace's first use, for 4e's warm
   * snapshot capture. Nothing registers one yet.
   */
  readonly prepared?: (event: {
    readonly context: ExecutionContext;
    readonly threadId: ThreadId;
    readonly handle: ExecutionWorkspaceHandle;
    readonly firstPreparation: boolean;
  }) => Promise<void>;
  /** Admits and meters every Orb start; `noOrbBilling` by default. */
  readonly orbBilling?: OrbBillingPolicy;
}

type DaemonInstallationStage = "release" | "workspace" | "source" | "guest";

class DaemonInstallationStageError extends Error {
  constructor(
    readonly stage: DaemonInstallationStage,
    readonly failure: unknown,
  ) {
    super(`Thread daemon installation failed during ${stage}.`);
  }
}

/** How long a resumed guest's daemon gets to reconnect before bootstrap. */
const DAEMON_SELF_REGISTRATION_WAIT_MS = 3_000;

/** Attributes a provider's failure to an installation stage in Core's log. */
export const atDaemonInstallationStage = async <Value>(
  stage: DaemonInstallationStage,
  operation: Promise<Value>,
): Promise<Value> => {
  try {
    return await operation;
  } catch (cause) {
    throw new DaemonInstallationStageError(stage, cause);
  }
};

/** Core's activation pipeline over one provider's raw handles. */
export const makeExecutionActivation = (
  hooks: ExecutionActivationHooks,
  deployment: ExecutionActivationDeployment,
): ExecutionActivationFactory =>
  Object.assign(activationFor(hooks, deployment), {
    admit: (threadId: string, target: Promise<ExecutionRunThread>) =>
      admitExecutionRun(deployment, threadId, target),
    admitDaemon: (threadId: string) =>
      admitDaemonActivation(deployment, threadId),
    released: async (threadId: ThreadId) => {
      await hooks.orbBilling?.orbStopped?.(threadId).catch((error: unknown) => {
        executionWorkspaceLogger.warn(
          "A released Orb's time could not be ended.",
          {
            event: "orb_stop_record_failed",
            threadId,
            error: error instanceof Error ? error.message : String(error),
          },
        );
      });
    },
  });

const activationFor =
  (
    hooks: ExecutionActivationHooks,
    deployment: ExecutionActivationDeployment,
  ) =>
  (unbilledProvider: ExecutionProvider): ExecutionActivation => {
    const provider = withOrbBilling(
      unbilledProvider,
      hooks.orbBilling ?? noOrbBilling,
    );
    const open = async (
      context: ExecutionContext,
      { id }: SandboxRequest,
      existingOnly: boolean,
      started?: ExecutionRunAdmission,
    ): Promise<FlueSandbox> => {
      const { bindings } = deployment;
      const db = await Effect.runPromise(decodeD1Binding(bindings.DB));
      const threadId = Schema.decodeUnknownSync(ThreadId)(id);
      // A run's source admission reads beside the provider's own reads and
      // gates the Orb start through `authorize`, which every provider runs
      // before it starts or resumes an Orb.
      const admission = existingOnly
        ? undefined
        : (started ??
          startRunAdmission(
            deployment.sourceControl,
            db,
            id,
            contextRunStartThread(db, id, context),
          ));
      // Each Orb start or resume reads the Thread again; the source
      // preparation after it takes the latest read, so its credentials
      // follow a read made just before the Orb opened.
      let authorizedRead: SourceThreadRead | undefined;
      const authorize = async () => {
        const [read] = await Promise.all([
          authorizeThreadRead(db, id),
          admission?.admitted,
        ]);
        authorizedRead = read ?? authorizedRead;
      };
      const publish = statusPublications();
      const reportPreparation = (status: string | null) =>
        publish(() =>
          reportWorkspacePreparation(bindings, db, threadId, status),
        );
      // The reads of the preparation after source activation start now, so
      // their round trips overlap the checks and the workspace open.
      // The owner, as the target read found them (else one read): their
      // flag, and the providers they connected whose command-line tool dx
      // installs, every provider asked at once.
      const ownerSettings =
        context.owner === undefined
          ? readOwnerActivationSettings(db, id)
          : Promise.resolve(ownerActivationSettings(context.owner));
      const connectedClis = ownerSettings.then(({ ownerUserId }) =>
        ownerUserId === undefined
          ? []
          : deployment.sourceControl().connectedClis(ownerUserId),
      );
      connectedClis.catch(() => undefined);
      const routeFlag = ownerSettings.then(
        (settings) => settings.dxdWorkspaceRoute,
      );
      routeFlag.catch(() => undefined);
      const additionalRepositories = readAdditionalRepositories(db, id);
      const timing = stepTiming(
        executionWorkspaceLogger,
        "execution_activation_timing",
        {
          threadId,
          provider: context.profile.adapter,
          operation: existingOnly ? "connect" : "create",
        },
      );
      // A reconnect only checks the Thread; a run also its source.
      if (existingOnly) await timing.step("admission", authorize);
      const needsFirstReadiness =
        admission === undefined
          ? false
          : await timing.step("readiness", () => admission.firstPreparation);
      timing.set("firstPreparation", needsFirstReadiness);
      if (needsFirstReadiness) reportPreparation("Preparing workspace…");
      let wakeStatusPublished = false;
      // A refund for an Orb dx could not make usable covers only what this
      // activation's start charged.
      const activationStartedAt = Date.now();
      try {
        const openWorkspace = () =>
          (existingOnly
            ? observeCall(
                "execution.activation.workspace",
                "phase",
                { "dx.operation": "connect" },
                () =>
                  provider.workspace.connect(
                    context,
                    { threadId },
                    { authorize },
                  ),
              )
            : observeCall(
                "execution.activation.workspace",
                "phase",
                { "dx.operation": "create" },
                () => {
                  const options: ExecutionWorkspaceCreateOptions &
                    CloudflareOpenPhaseReporter = {
                    authorize,
                    // A provider that waits on a container start says so;
                    // only a first preparation has a status line to show it.
                    ...(needsFirstReadiness
                      ? {
                          onPreparationPhase: (phase: CloudflareOpenPhase) =>
                            reportPreparation(openPreparationStatus[phase]),
                        }
                      : {}),
                    observeResidency: (observed) => {
                      if (
                        observed === "paused" &&
                        !needsFirstReadiness &&
                        !wakeStatusPublished
                      ) {
                        wakeStatusPublished = true;
                        publish(() =>
                          publishRealtimeWorkspaceStatus(
                            bindings,
                            threadId,
                            "waking",
                          ),
                        );
                      }
                    },
                  };
                  return provider.workspace.create(
                    context,
                    { threadId },
                    options,
                  );
                },
              )
          ).catch(asOrbStartRunError);
        // The Thread's source is read while the Orb opens; a second
        // preparation after a restart reads it again.
        let sourceRecord: ReturnType<typeof readSourceWorkspace> | undefined =
          readSourceWorkspace(deployment.sourceControl(), id);
        const prepareSource = async (handle: ExecutionWorkspaceHandle) => {
          const source = await handle.development?.source();
          const loadedSource = sourceRecord;
          sourceRecord = undefined;
          // Source preparation runs on the raw guest, outside the agent's
          // command leases, and its setup and resume hooks can outlast the
          // provider deadline that create/connect just set. Hold the Thread's
          // activity lease so the idle deadline keeps renewing until it ends.
          const preparation = handleActivity(threadId, handle).retain();
          const sourceStartedAt = Date.now();
          try {
            const sourceCwd = await observeCall(
              "execution.activation.source",
              "phase",
              {},
              () =>
                activateSourceWorkspace(
                  deployment.sourceControl(),
                  db,
                  id,
                  contextSourceThreadRead(db, id, context, authorizedRead),
                  handle.guest,
                  // A runner runs none of the repository's setup hooks.
                  handle.hostMachine !== true,
                  source,
                  // Only a first preparation has a status to show; a ready
                  // workspace's row no longer takes one.
                  needsFirstReadiness
                    ? (phase) =>
                        Effect.sync(() =>
                          reportPreparation(sourcePreparationStatus[phase]),
                        )
                    : undefined,
                  {
                    reserve: context.profile.adapter !== "local",
                    // The turn this activation starts tells its agent.
                    onReading: (reading) =>
                      rememberWorkspaceDisk(threadId, reading),
                  },
                  loadedSource,
                ),
            ).catch(asSourceRunError);
            timing.set("sourceMs", Date.now() - sourceStartedAt);
            // Independent: the `gh` wrapper and the clones write different
            // paths, and neither throws.
            if (source === undefined)
              await Promise.all([
                ensureProviderClis(
                  deployment.sourceControl(),
                  id,
                  handle.guest,
                  connectedClis,
                ),
                cloneAdditionalRepositories(
                  deployment.sourceControl(),
                  db,
                  id,
                  handle.guest,
                  undefined,
                  additionalRepositories,
                ),
              ]);
            await hooks.prepared?.({
              context,
              threadId,
              handle,
              firstPreparation: needsFirstReadiness,
            });
            return { source, sourceCwd };
          } finally {
            preparation.release();
          }
        };
        let handle = await timing.step("workspace", () =>
          openWorkspace().catch(async (cause: unknown) => {
            // A refused admission reports itself, however the provider
            // wrapped the refusal.
            await admission?.admitted;
            throw cause;
          }),
        );
        // Fail closed when a provider opened without calling `authorize`.
        await admission?.admitted;
        void recordActiveSubmissionPhase(bindings, id, "workspace_resolved");
        if (needsFirstReadiness) reportPreparation("Preparing source…");
        let prepared: Awaited<ReturnType<typeof prepareSource>>;
        try {
          // A wedged Orb hangs preparation for good (#1584): restart it.
          prepared = await timing.step("prepare", () =>
            prepareWhileOrbAnswers({
              provider,
              context,
              threadId,
              existingOnly,
              handle,
              prepare: prepareSource,
              reopen: async () => {
                if (needsFirstReadiness)
                  reportPreparation("Restarting machine…");
                else if (!wakeStatusPublished) {
                  wakeStatusPublished = true;
                  publish(() =>
                    publishRealtimeWorkspaceStatus(
                      bindings,
                      threadId,
                      "waking",
                    ),
                  );
                }
                handle = await openWorkspace();
                return handle;
              },
            }),
          );
        } catch (cause) {
          if (!isWorkspaceReadOnlyFailure(cause)) throw cause;
          // Every write fails until the Orb restarts: restart it once and
          // prepare it again, so this turn runs.
          const restarted = await restartReadOnlyOrb({
            bindings: deployment.bindings,
            provider,
            context,
            threadId,
            handle,
            existingOnly,
            reopen: openWorkspace,
            prepare: prepareSource,
            onRestarted: () => {
              if (needsFirstReadiness) reportPreparation("Restarting machine…");
              else if (!wakeStatusPublished) {
                wakeStatusPublished = true;
                publish(() =>
                  publishRealtimeWorkspaceStatus(bindings, threadId, "waking"),
                );
              }
            },
          });
          handle = restarted.handle;
          prepared = restarted.prepared;
          rememberWorkspaceRecovery(threadId, restarted.restart);
        }
        const { source, sourceCwd } = prepared;
        void recordActiveSubmissionPhase(bindings, id, "source_activated");
        if (wakeStatusPublished)
          publish(() =>
            publishRealtimeWorkspaceStatus(bindings, threadId, "ready"),
          );
        if (needsFirstReadiness)
          // Off the agent's path. A status still queued after this matches no
          // row: readiness clears the status and only an unready row takes
          // one. A failed write leaves the next run to prepare it again.
          publish(() =>
            markExecutionWorkspaceReady(db, threadId).then(
              () =>
                publishRealtimeInvalidation(
                  bindings,
                  threadId,
                  "readiness.invalidated",
                ),
              (cause: unknown) => {
                executionWorkspaceLogger.warn(
                  "The workspace's readiness could not be recorded.",
                  {
                    event: "workspace_readiness_record_failed",
                    threadId,
                    error:
                      cause instanceof Error ? cause.message : String(cause),
                  },
                );
              },
            ),
          );
        kickDaemonActivation(bindings, threadId, activeSubmissionId(id));
        const workspace = handle;
        const providerSandbox = () => workspace.sandbox(sourceCwd);
        let routeChoice: Promise<WorkspaceSandboxRoute> | undefined;
        const factory: SandboxFactory = {
          // The dxd workspace route, when the owner turned it on and the
          // Thread's daemon serves it; else the provider's own API.
          createSandbox: async () => {
            const startedAt = Date.now();
            routeChoice ??= chooseWorkspaceSandboxRoute({
              provider: context.profile.adapter,
              flag: routeFlag,
              readiness:
                bindings.THREAD_EXECUTION === undefined
                  ? undefined
                  : (waitMs) =>
                      threadSandboxReadiness(bindings, threadId, waitMs),
            });
            const route = await routeChoice;
            executionWorkspaceLogger.info("The agent's sandbox route.", {
              event: "workspace_sandbox_route",
              threadId,
              provider: context.profile.adapter,
              ...route,
              waitedMs: Date.now() - startedAt,
            });
            const timed = (sandbox: FlueSandbox) =>
              withSandboxTiming(sandbox, (summary) =>
                executionWorkspaceLogger.info("The agent's sandbox timings.", {
                  event: "workspace_sandbox_timing",
                  threadId,
                  provider: context.profile.adapter,
                  route: route.route,
                  ...summary,
                }),
              );
            if (route.route === "provider")
              return timed(await providerSandbox());
            return timed(
              dxdRoutedSandbox({
                client: dxdGuestClient(
                  threadSandboxTransport(bindings, threadId),
                ),
                cwd: sourceCwd,
                provider: providerSandbox,
                onFallback: (operation, cause) =>
                  executionWorkspaceLogger.warn(
                    "A sandbox operation took the provider route.",
                    {
                      event: "workspace_sandbox_route_fallback",
                      threadId,
                      provider: context.profile.adapter,
                      operation,
                      reason: cause.reason,
                    },
                  ),
              }),
            );
          },
          tools: executionWorkspaceTools,
        };
        rememberDxFilesSandbox(
          threadId,
          await withCommandActivity(
            factory,
            () => handleActivity(threadId, handle),
            handle.commandTimeoutMs,
            authorize,
          ).createSandbox({ id }),
        );
        const environmentFactory = context.profile.capabilities.includes(
          "environment-variables",
        )
          ? withExecutionEnvironment(
              factory,
              (activeThreadId) =>
                Effect.runPromise(
                  resolveExecutionEnvironment(bindings, activeThreadId),
                ),
              (activeThreadId) =>
                commandEnvironmentRevision(
                  bindings,
                  Schema.decodeUnknownSync(ThreadId)(activeThreadId),
                ),
            )
          : factory;
        const changesInput = {
          db,
          threadId,
          residentRefresh: residentRefreshFor(bindings, threadId),
          waitUntil: deployment.waitUntil,
          onInitialSyncSettled: () => {
            void recordActiveSubmissionPhase(bindings, id, "changes_synced");
          },
        };
        const changesFactory =
          bindings.DX_STORAGE === undefined ||
          sourceCwd !== SOURCE_WORKSPACE_CWD
            ? environmentFactory
            : source === undefined
              ? withThreadChanges(environmentFactory, {
                  ...changesInput,
                  bucket: bindings.DX_STORAGE,
                })
              : // The development runtime keeps scratch Threads out of Changes.
                await withThreadChangesIfSourced(environmentFactory, {
                  ...changesInput,
                  bucket: bindings.DX_STORAGE,
                });
        // A command Changes coordinates takes its mutation lease in its
        // authorization's batch, written only while the Thread is active:
        // one round trip instead of two. mkdir takes no lease.
        const authorizeCommand =
          changesFactory === environmentFactory
            ? authorize
            : authorizeCommandWithChangesLease(
                db,
                threadId,
                admission?.admitted,
              );
        const flueSandbox = await timing.step("sandbox", () =>
          withCommandActivity(
            withSourceRuntimeAdmission(
              changesFactory,
              deployment.sourceControl(),
              source,
            ),
            () => handleActivity(threadId, handle),
            handle.commandTimeoutMs,
            authorizeCommand,
          ).createSandbox({ id }),
        );
        timing.log("ready");
        const snapshotWorkspaceContext = flueSandbox.snapshotWorkspaceContext;
        // No repository skill may shadow a skill dx mounts itself.
        if (snapshotWorkspaceContext === undefined)
          return withoutRepositorySkills(flueSandbox, RESERVED_SKILL_NAMES);
        return withoutRepositorySkills(
          {
            ...flueSandbox,
            async snapshotWorkspaceContext(root: string) {
              const snapshot = await snapshotWorkspaceContext(root);
              if (!("kind" in snapshot))
                void recordActiveSubmissionPhase(
                  bindings,
                  id,
                  "context_discovered",
                  { operationCount: 1 },
                );
              return snapshot;
            },
          },
          RESERVED_SKILL_NAMES,
        );
      } catch (cause) {
        timing.log("error");
        // dx could not make the Orb usable: the person is not charged for
        // it. Their own setup failing (a pre-clone script, a full disk, a
        // revoked source) or a billing refusal is theirs.
        if (!personCaused(cause))
          await (hooks.orbBilling ?? noOrbBilling)
            .startFailed?.(
              {
                threadId,
                operation: existingOnly ? "connect" : "create",
                account: context.account,
                providerId: context.profile.adapter as ExecutionProviderId,
                runnerProfileId: context.profile.id,
              },
              activationStartedAt,
            )
            .catch((error: unknown) => {
              executionWorkspaceLogger.warn(
                "An unusable Orb's charges could not be refunded.",
                {
                  event: "orb_unusable_refund_failed",
                  threadId,
                  error: error instanceof Error ? error.message : String(error),
                },
              );
            });
        if (needsFirstReadiness) reportPreparation(null);
        // Queued after waking, ready clears it in the browser.
        else if (wakeStatusPublished)
          publish(() =>
            publishRealtimeWorkspaceStatus(bindings, threadId, "ready"),
          );
        throw cause;
      }
    };

    const ensureDaemon = async (
      context: ExecutionContext,
      input: EnsureDaemonInput,
      admission?: Promise<void>,
    ): Promise<DaemonInstallation> => {
      const residentDaemon = provider.residentDaemon;
      if (residentDaemon === undefined)
        throw new Error("The Execution provider hosts no resident daemon.");
      const { bindings } = deployment;
      const startedAt = Date.now();
      const timing: Record<string, number> = {};
      let markedAt = startedAt;
      const mark = (name: string) => {
        const now = Date.now();
        timing[`${name}Ms`] = now - markedAt;
        markedAt = now;
      };
      const logTiming = (
        outcome: "registered" | "bootstrapped",
        guest?: string,
      ) =>
        threadDaemonLogger.info("Thread daemon installation timing.", {
          event: "thread_daemon_installation_timing",
          threadId: input.threadId,
          outcome,
          ...(guest === undefined ? {} : { guest }),
          totalMs: Date.now() - startedAt,
          ...timing,
        });
      const db = await Effect.runPromise(decodeD1Binding(bindings.DB));
      // The Thread's checks, started beside its target (the Thread is active,
      // and the workspace policy admits it), gate the Orb's resume through
      // `authorize`: a provider that declares `connectAuthorizes` runs it
      // beside its own record read and before it resumes an Orb; any other
      // is called only after them. A provider that retries checks the
      // Thread again.
      const admitted = admission ?? assertThreadActive(db, input.threadId);
      admitted.catch(() => undefined);
      let authorized = false;
      // A retry's own read, which the source preparation then prefers; the
      // first check is the one started beside the target read.
      let authorizedRead: SourceThreadRead | undefined;
      const authorize = async () => {
        if (!authorized) {
          authorized = true;
          return admitted;
        }
        authorizedRead =
          (await authorizeThreadRead(db, input.threadId)) ?? authorizedRead;
      };
      let stage: DaemonInstallationStage = "workspace";
      try {
        // A key minted for this activation is stored before the Orb is
        // reached, so a resumed dxd never meets an authority without it.
        const credential = await input.credential;
        // A provider that doesn't run `authorize` itself gets the checks
        // finished before it is called.
        if (provider.workspace.connectAuthorizes !== true) await authorize();
        mark("prepare");
        throwIfAborted(input.signal);
        // A plugin Orb has no agent run to create its workspace first, so
        // its activation creates it (or returns the existing one).
        let handle = await atDaemonInstallationStage(
          "workspace",
          input.pluginOrb === true
            ? provider.workspace.create(
                context,
                { threadId: input.threadId },
                { authorize },
              )
            : provider.workspace.connect(
                context,
                { threadId: input.threadId },
                { authorize },
              ),
        );
        // A provider that never ran `authorize` still installs nothing
        // before the checks pass.
        await atDaemonInstallationStage("workspace", admitted);
        throwIfAborted(input.signal);
        mark("workspace");
        const processes =
          handle.processesStartedAt === undefined
            ? {}
            : { processesStartedAt: handle.processesStartedAt };
        // The connect moved the provider's deadline to its connect timeout; a
        // wake runs no guest command that would publish the inactivity
        // deadline again, so an idle workspace would otherwise stay up that
        // long.
        handleActivity(input.threadId, handle).deadlineReplaced();
        // A paused guest's daemon sees the clock step on resume and
        // re-registers within one round trip. A daemon that registers proves
        // this immutable workspace was already bootstrapped (and its source
        // verified), so a wake runs no guest command at all. A key minted
        // for this activation cannot be in any guest yet: skip the wait.
        const registered =
          credential === undefined &&
          (await input.awaitRegistration(DAEMON_SELF_REGISTRATION_WAIT_MS));
        mark("registrationWait");
        if (registered) {
          logTiming("registered");
          return { bootstrapped: false, ...processes };
        }
        throwIfAborted(input.signal);
        // A bootstrap prepares source and installs dxd on the raw guest; hold
        // the activity lease so that work cannot outlast the connect timeout.
        const preparation = handleActivity(input.threadId, handle).retain();
        let outcome: DaemonInstallOutcome;
        try {
          stage = "source";
          // A plugin Orb has no source, Project, or repositories.
          const source =
            input.pluginOrb === true
              ? undefined
              : await handle.development?.source();
          // A plugin Orb's dxd still serves a workspace root; with no
          // source to check out, the folder is all it needs.
          if (input.pluginOrb === true && handle.hostMachine !== true)
            await handle.guest.commands.run(
              `mkdir -p ${SOURCE_WORKSPACE_CWD}`,
              { timeoutMs: 30_000 },
            );
          if (input.pluginOrb !== true) {
            const prepareSource = async (target: ExecutionWorkspaceHandle) => {
              await activateSourceWorkspace(
                deployment.sourceControl(),
                db,
                input.threadId,
                contextSourceThreadRead(
                  db,
                  input.threadId,
                  context,
                  authorizedRead,
                ),
                target.guest,
                false,
                source,
                undefined,
                { reserve: context.profile.adapter !== "local" },
              );
              throwIfAborted(input.signal);
              mark("source");
              if (source === undefined) {
                await ensureProviderClis(
                  deployment.sourceControl(),
                  input.threadId,
                  target.guest,
                  // The owner, as the target read found them (else one read).
                  (context.owner === undefined
                    ? readOwnerActivationSettings(db, input.threadId)
                    : Promise.resolve(ownerActivationSettings(context.owner))
                  ).then(({ ownerUserId }) =>
                    ownerUserId === undefined
                      ? []
                      : deployment.sourceControl().connectedClis(ownerUserId),
                  ),
                );
                mark("providerClis");
                await cloneAdditionalRepositories(
                  deployment.sourceControl(),
                  db,
                  input.threadId,
                  target.guest,
                );
                mark("additionalRepositories");
              }
            };
            try {
              await prepareSource(handle);
            } catch (cause) {
              // A provider that can't restart an Orb fails as before.
              if (
                !isWorkspaceReadOnlyFailure(cause) ||
                provider.workspace.recover === undefined
              )
                throw cause;
              // Every write fails until the Orb restarts, and every Files
              // read, Terminal, and agent command activates the daemon
              // again: restart it now rather than fail each of them until
              // the next turn's activation does.
              const previous = daemonReadOnlyRestartedAt.get(input.threadId);
              if (
                previous !== undefined &&
                Date.now() - previous < ORB_RESTART_WINDOW_MS
              ) {
                threadDaemonLogger.error(
                  "The Orb's disk is read-only again soon after a restart.",
                  {
                    event: "workspace_read_only",
                    threadId: input.threadId,
                    outcome: "recently_restarted",
                    restartedAt: previous,
                  },
                );
                throw cause;
              }
              daemonReadOnlyRestartedAt.set(input.threadId, Date.now());
              const restarted = await restartReadOnlyOrb({
                bindings: deployment.bindings,
                provider,
                context,
                threadId: input.threadId,
                handle,
                existingOnly: false,
                reopen: () =>
                  provider.workspace.connect(
                    context,
                    { threadId: input.threadId },
                    { authorize },
                  ),
                prepare: prepareSource,
              });
              handle = restarted.handle;
              handleActivity(input.threadId, handle).deadlineReplaced();
            }
          }
          throwIfAborted(input.signal);
          stage = "guest";
          outcome = await residentDaemon.install(context, handle, {
            threadId: input.threadId,
            endpoint: input.endpoint,
            credential,
            mintCredential: input.mintCredential,
            ...(input.signal === undefined ? {} : { signal: input.signal }),
          });
        } finally {
          preparation.release();
        }
        mark("install");
        logTiming("bootstrapped", outcome.guest);
        return {
          ...(outcome.releaseLoadedAt === undefined
            ? {}
            : { releaseLoadedAt: outcome.releaseLoadedAt }),
          installedAt: Date.now(),
          bootstrapped: true,
          // A restart started the Orb's processes over.
          ...(handle.processesStartedAt === undefined
            ? {}
            : { processesStartedAt: handle.processesStartedAt }),
        };
      } catch (cause) {
        const failureStage =
          cause instanceof DaemonInstallationStageError ? cause.stage : stage;
        threadDaemonLogger.error("Thread daemon installation failed.", {
          event: "thread_daemon_installation",
          threadId: input.threadId,
          stage: failureStage,
        });
        throw cause instanceof DaemonInstallationStageError
          ? cause.failure
          : cause;
      }
    };

    const initializeResidentActivity = async (
      loadContext: () => Promise<ExecutionContext>,
      threadId: ThreadId,
    ) => {
      const { bindings } = deployment;
      const context = await loadContext();
      const db = await Effect.runPromise(decodeD1Binding(bindings.DB));
      await assertThreadActive(db, threadId);
      const handle = await provider.workspace.connect(
        context,
        { threadId },
        { authorize: () => assertThreadActive(db, threadId) },
      );
      handleActivity(threadId, handle);
    };

    const recordResidentTerminalInput = async (
      loadContext: () => Promise<ExecutionContext>,
      threadId: ThreadId,
      options?: { readonly wake?: boolean },
    ) => {
      if (!activities.has(threadId)) {
        // Starting to track reaches the provider, which may resume a
        // paused workspace.
        if (options?.wake === false) return;
        let initialization = residentActivityInitializations.get(threadId);
        if (initialization === undefined) {
          initialization = initializeResidentActivity(
            loadContext,
            threadId,
          ).finally(() => {
            residentActivityInitializations.delete(threadId);
          });
          residentActivityInitializations.set(threadId, initialization);
        }
        await initialization;
      }
      const activity = activities.get(threadId)?.activity;
      if (activity === undefined)
        throw new Error("Resident Terminal activity unavailable.");
      activity.recordTerminalInput();
    };

    return {
      activate: (context, request, admission) =>
        traceSpan(
          "execution.activation.open",
          "phase",
          { "dx.thread_id": request.id, "dx.operation": "activate" },
          () => open(context, request, false, admission),
        ),
      reconnect: (context, request) =>
        traceSpan(
          "execution.activation.open",
          "phase",
          { "dx.thread_id": request.id, "dx.operation": "reconnect" },
          () => open(context, request, true),
        ),
      prestart: async (context, threadId) => {
        const db = await Effect.runPromise(
          decodeD1Binding(deployment.bindings.DB),
        );
        const admission = startRunAdmission(
          deployment.sourceControl,
          db,
          threadId,
          contextRunStartThread(db, threadId, context),
        );
        const timing = stepTiming(
          executionWorkspaceLogger,
          "execution_prestart_timing",
          { threadId, provider: context.profile.adapter },
        );
        try {
          const handle = await timing.step("workspace", () =>
            provider.workspace
              .create(
                context,
                { threadId },
                {
                  // The run's own checks gate this start too.
                  authorize: async () => {
                    await Promise.all([
                      assertThreadActive(db, threadId),
                      admission.admitted,
                    ]);
                  },
                },
              )
              .catch(async (cause: unknown) => {
                await admission.admitted;
                throw cause;
              }),
          );
          // A new Orb's first guest command is slow (E2B) and its programs
          // may need installing: do that now. The run's activation checks
          // them again under the same guest lock; a failure here is its to
          // report.
          if (handle.development === undefined)
            await timing
              .step("assets", () =>
                installSourceWorkspaceAssets(
                  deployment.sourceControl(),
                  threadId,
                  handle.guest,
                ),
              )
              .catch(() => timing.set("assetsFailed", true));
          timing.log("ready");
        } catch (cause) {
          timing.log("error");
          throw cause;
        }
      },
      ensureDaemon,
      recordResidentTerminalInput,
      recordResidentTerminalHeartbeat,
    };
  };

const recordResidentTerminalHeartbeat = (
  threadId: ThreadId,
  foregroundCommand: boolean | undefined,
) => {
  const entry = activities.get(threadId);
  if (entry === undefined) return;
  if (foregroundCommand === undefined) {
    entry.residentTerminal?.detach();
    entry.residentTerminal = undefined;
    return;
  }
  if (entry.residentTerminal === undefined) {
    const residentTerminal = {
      foregroundCommand,
      detach: () => {},
    };
    residentTerminal.detach = entry.activity.attachTerminal(
      async () => residentTerminal.foregroundCommand,
    );
    entry.residentTerminal = residentTerminal;
  } else entry.residentTerminal.foregroundCommand = foregroundCommand;
};
