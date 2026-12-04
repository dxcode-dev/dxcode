import {
  type ExecutionCapabilityId,
  type ExecutionPauseResumePreserves,
  executionCapabilitiesForRunnerProfile,
  findOrbProvider,
  isOrbProviderId,
  type OrbProviderCredentials,
  type OrbProviderId,
  type OrbRunnerProfileConfiguration,
  type PluginProviderId,
  type RunnerProfile,
  type ThreadId,
} from "@dx/domain";
import type { Sandbox, SandboxFactory } from "@flue/runtime";
import { Effect, Redacted, Schema } from "effect";
import { readOrbThreadState, runsWithoutOrb } from "../../agents/orb-free.js";
import type { DeploymentOrbs } from "../../execution/deployment-orbs.js";
import {
  registeredDeploymentAccountInactivityMs,
  registeredDeploymentOrbs,
} from "../../execution/deployment-orbs-registration.js";
import type { OrbBillingPolicy } from "../../execution/orb-billing.js";
import {
  rescueUnsavedWork,
  restoreUnsavedWork,
  type UnsavedWorkRescue,
} from "../../execution/read-only-rescue.js";
import {
  type ExecutionCredentialUnavailableReason,
  type ExecutionTargetCredential,
  resolveExecutionTarget,
} from "../../execution/runner-profiles/execution.js";
import type { SourceWorkspaceRuntimeOptions } from "../../execution/source-preparation.js";
import { releaseExecutor } from "../../executor/sandbox.js";
import type { Bindings } from "../../http/types.js";
import { orbProvidersLogger } from "../../logging.js";
import { stepTiming } from "../../observability/step-timing.js";
import type { RestoredWork } from "../../orb-disk/read-only.js";
import { prefetchExecutionEnvironment } from "../../settings/environment-variables/execution.js";
import { drainThreadDaemon } from "../../threads/daemon-client.js";
import {
  deploymentProviders,
  findPlugin,
  findProvider,
  isLocalRuntime,
  providerCapabilities,
} from "../registry.js";
import { executionWorkspaceTools } from "./tools.js";

/**
 * The Execution ("Orb") plugin's provider contract. A provider implements
 * `execution.workspace` and, optionally, `execution.resident-daemon`, as raw
 * handles: Core owns the activation pipeline that turns a handle into the
 * agent's prepared workspace.
 * `execution.pause-resume` is a guarantee about what `release(…, "archive")`
 * and idleness keep. `execution.snapshot`, `execution.usage`, and
 * `execution.display` have IDs but no operations yet, so no provider has
 * them; wiki/plugin-platform-direction.md "Execution roadmap" describes the
 * operations they will add.
 */
export type ExecutionProviderId = OrbProviderId;

/**
 * Whose provider account holds the workspace, and therefore who pays.
 * `providerAccount` names the account a person's or workspace's connection
 * belongs to (the E2B team, the Cloudflare account), which the Thread
 * pinned at creation.
 */
export type ExecutionAccount =
  | { readonly scope: "deployment" }
  /**
   * One of the deployment's own accounts that its admin added (a
   * deployment Orb account, `orb_connection` at scope `deployment`). The
   * deployment pays, as on its own key, but the provider runs it like a
   * connection: its credentials and the target its preparation made.
   */
  | {
      readonly scope: "deployment-account";
      readonly accountId: string;
      readonly providerAccount: string;
    }
  | {
      readonly scope: "workspace";
      readonly workspaceId: string;
      readonly providerAccount: string;
      /** Which of the workspace's connections of the provider. */
      readonly connectionId?: string;
    }
  | {
      readonly scope: "personal";
      readonly userId: string;
      readonly providerAccount: string;
      /** Which of the person's connections of the provider. */
      readonly connectionId?: string;
    };

export type ExecutionProfile = OrbRunnerProfileConfiguration;

/**
 * Resolved by Core for each provider operation; providers never pick an
 * account or read a key from bindings themselves. The account is the one
 * the Thread pinned at creation: the deployment's, or a person's or
 * workspace's own connection.
 */
export interface ExecutionContext {
  readonly account: ExecutionAccount;
  /**
   * The account's credentials, by the provider's connection field IDs (the
   * deployment's E2B key is `apiKey`). Undefined for a deployment provider
   * that needs none (Containers on its binding, the local runtime).
   */
  readonly credentials: Redacted.Redacted<OrbProviderCredentials> | undefined;
  /** The Thread's runner profile; its adapter is this provider. */
  readonly profile: ExecutionProfile;
  /**
   * The Thread's owner as the target read found them, so activation reads
   * them no more; absent for a plugin Orb.
   */
  readonly owner?: ExecutionOwner;
  /**
   * The Thread's Project and whether it was active, as the target read found
   * them, for the run start's source admission; absent for a plugin Orb.
   */
  readonly thread?: ExecutionThread;
  /**
   * How long an idle Orb waits to stop, when the deployment set it for its
   * own account (`DeploymentOrbSettings`); else the provider's default.
   */
  readonly inactivityMs?: number;
}

export interface DaemonCredential {
  readonly id: string;
  readonly key: Redacted.Redacted<string>;
}

export interface EnsureDaemonInput {
  readonly threadId: ThreadId;
  /**
   * A plugin Orb (plugins/services/orb-owner.ts): created when it has no
   * workspace yet, and given no source, Project scripts, or repositories.
   */
  readonly pluginOrb?: true;
  readonly endpoint: string;
  readonly signal?: AbortSignal;
  /**
   * A key minted for this activation, present only when none existed or the
   * guest's was replaced. It may still be in preparation; the activation
   * awaits it before it reaches the workspace.
   */
  readonly credential?: DaemonCredential | Promise<DaemonCredential>;
  /** Mint a key when the guest lost its configuration. */
  readonly mintCredential: () => Promise<DaemonCredential>;
  /**
   * Wait for the resident daemon to register on its own before any guest
   * command touches the installation. Returns true when it did.
   */
  readonly awaitRegistration: (timeoutMs: number) => Promise<boolean>;
}

export interface DaemonInstallation {
  readonly releaseLoadedAt?: number;
  readonly installedAt?: number;
  /** Set when the guest was bootstrapped or reconfigured. */
  readonly bootstrapped: boolean;
  /** The workspace handle's `processesStartedAt`, when it reports one. */
  readonly processesStartedAt?: number;
}

type SandboxRequest = Parameters<SandboxFactory["createSandbox"]>[0];
type FlueSandbox = Awaited<ReturnType<SandboxFactory["createSandbox"]>>;

/**
 * Whose workspace it is. Today always a Thread; 4e adds the warm workspace
 * a project snapshot is captured from.
 */
export interface ExecutionWorkspaceOwner {
  readonly threadId: ThreadId;
}

/**
 * A provider snapshot that seeds a new workspace (4e). Only a provider that
 * claims `execution.snapshot` receives one; none does yet.
 */
export interface ExecutionWorkspaceSeed {
  readonly snapshotId: string;
}

/** Whether an existing workspace was running or paused when reached. */
export type ExecutionWorkspaceResidency = "running" | "paused" | "unknown";

export interface ExecutionWorkspaceOpenOptions {
  /**
   * Core's lifecycle admission. A provider that serializes creation runs it
   * again under its own lock, so an archived Thread never gets a workspace.
   */
  readonly authorize: () => Promise<void>;
}

export interface ExecutionWorkspaceCreateOptions
  extends ExecutionWorkspaceOpenOptions {
  readonly seed?: ExecutionWorkspaceSeed;
  /**
   * Called before an existing workspace is resumed, so Core can tell the
   * browser a paused workspace is waking.
   */
  readonly observeResidency?: (
    residency: ExecutionWorkspaceResidency,
  ) => void | Promise<void>;
}

/** The raw guest Core prepares: source, the `gh` wrapper, dxd bootstrap. */
export interface ExecutionGuest {
  readonly commands: {
    readonly run: (
      command: string,
      options?: {
        readonly cwd?: string;
        readonly envs?: Record<string, string>;
        readonly timeoutMs?: number;
      },
    ) => Promise<{
      readonly stdout?: string;
      readonly stderr?: string;
      readonly exitCode?: number;
    }>;
  };
  readonly files: {
    readonly write: (
      path: string,
      content: string | ArrayBuffer,
    ) => Promise<unknown>;
  };
}

/**
 * A provider's raw workspace. Core runs the activation pipeline over it
 * ([`activation.ts`](../../execution/activation.ts)): source preparation,
 * the `gh` wrapper, readiness, the daemon kick, and the environment,
 * Changes, and activity decoration.
 */
export interface ExecutionWorkspaceHandle {
  readonly guest: ExecutionGuest;
  /** The agent's Flue sandbox, rooted at the prepared source directory. */
  readonly sandbox: (cwd: string) => Promise<Sandbox>;
  /**
   * Moves the provider's idle deadline (E2B's sandbox timeout) to
   * `durationMs` from now. Core renews it while the workspace is in use.
   */
  readonly setIdleDeadline: (durationMs: number) => Promise<void>;
  /** How long an idle workspace stays up; Core's default when undefined. */
  readonly inactivityMs?: number;
  /**
   * When the workspace's processes last started (epoch ms), reported only by
   * a provider whose pause and resume restart them (`preserves:
   * "filesystem"`). A Terminal shell that was ready before this time died
   * with the workspace, not on its own.
   */
  readonly processesStartedAt?: number;
  /** Default limit for one agent command. */
  readonly commandTimeoutMs: number;
  /**
   * Only the local development runtime: it prepares source against its own
   * fixture remote instead of the brokered source runtime, so Core installs
   * no `gh` wrapper and keeps scratch Threads out of Changes.
   */
  readonly development?: {
    readonly source: () => Promise<SourceWorkspaceRuntimeOptions>;
  };
  /**
   * A person's own machine (a runner): dx clones the source there but runs
   * none of the repository's setup hooks and installs no tools.
   */
  readonly hostMachine?: true;
}

/** `execution.workspace`: every provider implements it. */
export interface ExecutionWorkspaceProvider<
  Handle extends ExecutionWorkspaceHandle = ExecutionWorkspaceHandle,
> {
  /**
   * The owner's workspace: created on its first activation and returned
   * again afterwards, so it is fixed for the owner's lifetime.
   */
  create(
    context: ExecutionContext,
    owner: ExecutionWorkspaceOwner,
    options: ExecutionWorkspaceCreateOptions,
  ): Promise<Handle>;
  /**
   * `connect` runs `authorize` before it resumes an Orb, beside its own
   * reads, so Core's checks may still be in flight when it is called.
   * Without it, Core finishes them before `connect`.
   */
  readonly connectAuthorizes?: true;
  /** Reconnects to the owner's existing workspace; never creates one. */
  connect(
    context: ExecutionContext,
    owner: ExecutionWorkspaceOwner,
    options: ExecutionWorkspaceOpenOptions,
  ): Promise<Handle>;
  /**
   * Core has drained the resident daemon. `archive`: release what the
   * workspace holds; a provider claiming `execution.pause-resume` pauses it
   * so the next activation resumes it. `destroy`: remove the workspace for
   * good. An archive answers `stopping` when the provider still owes the
   * stop and will finish it on its own (#1740).
   */
  release(
    context: ExecutionContext,
    owner: ExecutionWorkspaceOwner,
    mode: "archive" | "destroy",
  ): Promise<void | "stopping">;
  /**
   * The workspace's filesystem turned read-only: stop it and leave it to
   * start again on the next `create`, keeping its files where the provider
   * can. Unless `discardUnsaved`, a workspace whose current files cannot be
   * kept is left as it is (`unsaved`). Optional; without it Core says it
   * cannot restart the Orb.
   */
  recover?(
    context: ExecutionContext,
    owner: ExecutionWorkspaceOwner,
    options: { readonly discardUnsaved: boolean },
  ): Promise<ExecutionWorkspaceRecovery>;
}

/** What a `recover` kept of the workspace's files. */
export interface ExecutionWorkspaceRecovery {
  /**
   * `kept`: as they were. `earlier`: as at the last save (`savedAt`), later
   * changes lost. `lost`: the workspace starts over and is set up again.
   * `unsaved`: not restarted, since its files could not be kept.
   */
  readonly files: "kept" | "earlier" | "lost" | "unsaved";
  /**
   * When the restored files were saved (epoch ms). With `unsaved`, the last
   * good save a restart that drops the unsaved work would start from.
   */
  readonly savedAt?: number;
}

export interface DaemonInstallInput {
  readonly threadId: ThreadId;
  readonly endpoint: string;
  readonly signal?: AbortSignal;
  readonly credential?: DaemonCredential;
  readonly mintCredential: () => Promise<DaemonCredential>;
}

/** What one bootstrap did, for Core's installation timing log. */
export interface DaemonInstallOutcome {
  readonly releaseLoadedAt?: number;
  readonly guest?: string;
}

/**
 * `execution.resident-daemon`: install and start dxd in a prepared
 * workspace when it did not register on its own. The dxd protocol, the
 * Thread execution object, and the registration wait stay core.
 */
export interface ExecutionResidentDaemonProvider<
  Handle extends ExecutionWorkspaceHandle = ExecutionWorkspaceHandle,
> {
  install(
    context: ExecutionContext,
    handle: Handle,
    input: DaemonInstallInput,
  ): Promise<DaemonInstallOutcome>;
}

export interface ExecutionProvider<
  Handle extends ExecutionWorkspaceHandle = ExecutionWorkspaceHandle,
> {
  readonly workspace: ExecutionWorkspaceProvider<Handle>;
  readonly residentDaemon?: ExecutionResidentDaemonProvider<Handle>;
}

/**
 * Core's activation pipeline over one provider's raw handles. Composition
 * gates the daemon operations by capability before calling them.
 */
export interface ExecutionActivation {
  /**
   * `admission` is the run's own checks, started before the Thread's
   * target resolved (`ExecutionActivationFactory.admit`); without it the
   * activation starts them itself.
   */
  readonly activate: (
    context: ExecutionContext,
    request: SandboxRequest,
    admission?: ExecutionRunAdmission,
  ) => Promise<FlueSandbox>;
  readonly reconnect: (
    context: ExecutionContext,
    request: SandboxRequest,
  ) => Promise<FlueSandbox>;
  /**
   * Starts the Thread's own Orb before its first run reaches it, behind the
   * same checks as a run. Prepares no source; the run's activation does.
   */
  readonly prestart?: (
    context: ExecutionContext,
    threadId: ThreadId,
  ) => Promise<void>;
  /**
   * `admission` is the Thread's checks, started beside its target
   * (`ExecutionActivationFactory.admitDaemon` and the workspace policy);
   * without it the activation checks the Thread itself.
   */
  readonly ensureDaemon: (
    context: ExecutionContext,
    input: EnsureDaemonInput,
    admission?: Promise<void>,
  ) => Promise<DaemonInstallation>;
  /**
   * Terminal input renews the workspace's idle deadline. It runs on every
   * input batch, so the context is loaded only when the workspace must be
   * reached. With `wake: false` it renews only a deadline this isolate
   * already tracks and never reaches the provider, which could resume a
   * paused workspace.
   */
  readonly recordResidentTerminalInput: (
    loadContext: () => Promise<ExecutionContext>,
    threadId: ThreadId,
    options?: ResidentActivityOptions,
  ) => Promise<void>;
  /** In-memory activity bookkeeping; reaches no provider API. */
  readonly recordResidentTerminalHeartbeat: (
    threadId: ThreadId,
    foregroundCommand: boolean | undefined,
  ) => void;
}

export interface ResidentActivityOptions {
  /** False: renew only a deadline already tracked; never reach the workspace. */
  readonly wake?: boolean;
}

/**
 * A run's provider-neutral checks in flight: its source admission and
 * whether its workspace still needs a first preparation. The activation
 * awaits them before the Orb starts.
 */
export interface ExecutionRunAdmission {
  readonly admitted: Promise<void>;
  readonly firstPreparation: Promise<boolean>;
}

export type ExecutionActivationFactory = ((
  provider: ExecutionProvider,
) => ExecutionActivation) & {
  /**
   * Starts a run's checks beside its target resolution. `target` is that
   * resolution in flight: the source admission takes the Thread's owner,
   * Project, and whether it is active from it, and reads no `threads` row
   * of its own.
   */
  readonly admit?: (
    threadId: string,
    target: Promise<ExecutionRunThread>,
  ) => ExecutionRunAdmission;
  /** Starts a daemon activation's Thread check beside its target. */
  readonly admitDaemon?: (threadId: string) => Promise<void>;
  /**
   * The Thread's Orb was released (archived or destroyed), so whatever
   * meters its time ends it now. Its failures are logged, never thrown.
   */
  readonly released?: (threadId: ThreadId) => Promise<void>;
};

export class ExecutionProviderUnavailable extends Schema.TaggedError<ExecutionProviderUnavailable>()(
  "ExecutionProviderUnavailable",
  {},
) {}

/**
 * The Thread's pinned credential no longer resolves to its pinned account:
 * the key was removed, policy now denies it, the key belongs to another
 * account, or the owner left the workspace. Never retried on another key.
 */
export class ExecutionCredentialUnavailable extends Schema.TaggedError<ExecutionCredentialUnavailable>()(
  "ExecutionCredentialUnavailable",
  {
    reason: Schema.Literals([
      "removed",
      "policy-denied",
      "account-changed",
      "not-a-member",
      "local-runtime",
    ]),
  },
) {}

export class ExecutionCapabilityUnavailable extends Schema.TaggedError<ExecutionCapabilityUnavailable>()(
  "ExecutionCapabilityUnavailable",
  { capability: Schema.String },
) {}

const isExecutionProviderId = (
  providerId: PluginProviderId,
): providerId is ExecutionProviderId => isOrbProviderId(providerId);

export interface ResolvedExecutionProvider {
  readonly providerId: ExecutionProviderId;
  readonly capabilities: ReadonlyArray<ExecutionCapabilityId>;
  /** What `execution.pause-resume` keeps, when the provider claims it. */
  readonly pauseResumePreserves?: ExecutionPauseResumePreserves;
}

/**
 * The adapters the deployment's own catalog lists sizes for; none when it
 * has no catalog or it cannot be read (readiness reports a bad catalog).
 */
const catalogAdapters = (bindings: Bindings): ReadonlySet<string> => {
  const input = bindings.DX_RUNNER_PROFILE_CATALOG;
  if (input === undefined || input === "") return new Set();
  try {
    const profiles = (JSON.parse(input) as { profiles?: unknown }).profiles;
    return new Set(
      Array.isArray(profiles)
        ? profiles.flatMap((profile) =>
            typeof profile?.adapter === "string" ? [profile.adapter] : [],
          )
        : [],
    );
  } catch {
    return new Set();
  }
};

/**
 * Whether the deployment built its account's Orb targets at deploy time
 * for a provider that needs them. E2B keeps a size's CPU and memory in its
 * template, which the deploy builds into the deployment's team and lists
 * in its catalog; a bound `E2B_API_KEY` alone has no template to start an
 * Orb from (#1936), so the deployment does not offer that account. A
 * provider prepared at runtime, or installed by a binding, needs none.
 */
const deploymentBuiltTargets = (
  providerId: ExecutionProviderId,
  adapters: () => ReadonlySet<string>,
) => {
  const deployment = findOrbProvider(providerId)?.deployment;
  if (
    deployment === undefined ||
    !("secret" in deployment) ||
    "prepared" in deployment
  )
    return true;
  return adapters().has(providerId);
};

/**
 * The deployment's Execution providers, from bindings: E2B when
 * `E2B_API_KEY` is set and the deployment built E2B sizes, and Cloudflare
 * Containers when the `ORB_CONTAINER` namespace is bound (both may be), or
 * the local runtime in development. Empty when none resolves; readiness
 * then fails closed.
 */
export const resolveExecutionProviders = (
  bindings: Bindings,
): ReadonlyArray<ResolvedExecutionProvider> => {
  const plugin = findPlugin("execution");
  if (plugin === undefined) return [];
  let adapters: ReadonlySet<string> | undefined;
  const listed = () => {
    adapters ??= catalogAdapters(bindings);
    return adapters;
  };
  const localRuntime = isLocalRuntime(bindings);
  return deploymentProviders(plugin, bindings).flatMap((providerId) => {
    if (!isExecutionProviderId(providerId)) return [];
    if (!localRuntime && !deploymentBuiltTargets(providerId, listed)) return [];
    const capabilities = providerCapabilities(plugin, providerId).filter(
      (capability): capability is ExecutionCapabilityId =>
        capability.startsWith("execution."),
    );
    if (!capabilities.includes("execution.workspace")) return [];
    const preserves = findProvider(plugin, providerId)?.pauseResumePreserves;
    return [
      {
        providerId,
        capabilities,
        ...(preserves === undefined ||
        !capabilities.includes("execution.pause-resume")
          ? {}
          : { pauseResumePreserves: preserves }),
      },
    ];
  });
};

/**
 * A runner profile is an Execution configuration: its adapter names the
 * provider, and it may rely only on capabilities that provider claims.
 */
export const providerServesProfile = (
  provider: ResolvedExecutionProvider,
  profile: Pick<RunnerProfile, "adapter" | "capabilities">,
): boolean => {
  if (profile.adapter !== provider.providerId) return false;
  const required = executionCapabilitiesForRunnerProfile(profile.capabilities);
  return (
    required?.every((capability) =>
      provider.capabilities.includes(capability),
    ) ?? false
  );
};

/**
 * What Core uses: the deployment's providers, each gated by what it
 * implements. Every operation dispatches to the provider the Thread's runner
 * profile names.
 */
export interface ExecutionWorkspaces {
  readonly providers: ReadonlyArray<ResolvedExecutionProvider>;
  readonly sandboxFactory: SandboxFactory;
  readonly existingSandboxFactory: SandboxFactory;
  /**
   * Thread archived: drain dxd, then release the workspace. `stopping`: the
   * provider still owes the stop and finishes it on its own.
   */
  readonly archive: (threadId: ThreadId) => Promise<void | "stopping">;
  /** Thread deleted: drain dxd, then destroy the workspace. */
  readonly destroy: (threadId: ThreadId) => Promise<void>;
  /**
   * Restarts the Thread's Orb: its provider saves it and stops it, and the
   * next open starts it from that save. Never drops
   * files: `unsaved` when the save failed and the Orb was left running,
   * `unsupported` when the provider can't restart an Orb.
   */
  readonly restart: (
    threadId: ThreadId,
    options?: {
      /**
       * The caller accepted losing what changed since the last save: the
       * checkout's unsaved work is copied out first when it can be, and
       * put in the restarted Orb and the Thread's storage.
       */
      readonly discardUnsaved?: boolean;
    },
  ) => Promise<
    | {
        readonly outcome: "restarted";
        readonly files: "kept" | "earlier" | "lost";
        readonly savedAt?: number;
        /** Only when unsaved work was dropped: what dx copied out. */
        readonly rescue?: "copied" | "nothing" | "failed";
        readonly restored?: RestoredWork;
      }
    | { readonly outcome: "unsaved"; readonly savedAt?: number }
    | { readonly outcome: "unsupported" }
  >;
  /**
   * A new Thread's first message is being dispatched: start its Orb now, so
   * the run finds it starting or up. True when an Orb was started.
   */
  readonly prestart: (threadId: ThreadId) => Promise<boolean>;
  readonly ensureDaemon: (
    input: EnsureDaemonInput,
  ) => Promise<DaemonInstallation>;
  /** The provider the Thread's execution pin names; it never changes. */
  readonly pinnedProvider: (threadId: ThreadId) => Promise<ExecutionProviderId>;
  readonly recordResidentTerminalInput: (
    threadId: ThreadId,
    options?: ResidentActivityOptions,
  ) => Promise<void>;
  readonly recordResidentTerminalHeartbeat: (
    threadId: ThreadId,
    foregroundCommand: boolean | undefined,
  ) => void;
  /**
   * The deployment's Orb billing policy, built once with the service: the
   * one activation admits Orb starts with. Example:
   * `workspaces.orbBilling.meteredOrbUsage`.
   */
  readonly orbBilling: OrbBillingPolicy;
}

/** A Thread's owner: who they are and their experimental features (JSON). */
export interface ExecutionOwner {
  readonly userId: string;
  readonly experimentalFeatures: string | null;
}

/**
 * A Thread's Project and whether it is active, as the target read found
 * them. Whether it is active is never kept past the activation that read it.
 */
export interface ExecutionThread {
  readonly projectId: string;
  readonly active: boolean;
}

/** What a run start's source admission reads from the target. */
export type ExecutionRunThread = Pick<ExecutionTarget, "owner" | "thread">;

/** What one D1 read per operation resolves for a Thread. */
export interface ExecutionTarget {
  readonly profile: ExecutionProfile;
  readonly credential: ExecutionTargetCredential;
  /** The Thread's owner; absent for a plugin Orb. */
  readonly owner?: ExecutionOwner;
  /** The Thread's Project and whether it is active; absent for a plugin Orb. */
  readonly thread?: ExecutionThread;
  /** The workspace policy check, in flight when the caller deferred it. */
  readonly policy?: Promise<void>;
}

/**
 * Loads a Thread's runner profile and pinned credential in one D1 read;
 * releasing skips admission.
 */
export type ExecutionTargetResolver = (
  bindings: Bindings,
  threadId: string,
  options: { readonly admission: boolean; readonly deferPolicy?: boolean },
) => Promise<ExecutionTarget>;

const executionTarget: ExecutionTargetResolver = async (
  bindings,
  threadId,
  options,
) => {
  const target = await Effect.runPromise(
    resolveExecutionTarget(bindings, threadId, options),
  );
  const deferred = "policy" in target ? target.policy : undefined;
  const owner = {
    ...(target.owner === undefined ? {} : { owner: target.owner }),
    ...(target.thread === undefined ? {} : { thread: target.thread }),
  };
  if (deferred === undefined)
    return { profile: target.profile, credential: target.credential, ...owner };
  const policy = Effect.runPromise(deferred);
  policy.catch(() => undefined);
  return {
    profile: target.profile,
    credential: target.credential,
    ...owner,
    policy,
  };
};

const skippedRelease = (
  threadId: string,
  entry: { readonly provider: ResolvedExecutionProvider },
  mode: "archive" | "destroy",
  reason: ExecutionCredentialUnavailableReason,
) =>
  orbProvidersLogger.warn("Execution workspace release skipped.", {
    event: "execution_release_skipped",
    threadId,
    provider: entry.provider.providerId,
    mode,
    reason,
  });

/** Capabilities with operations; the rest exist only as reserved IDs. */
const implementedCapabilities = (
  implementation: ExecutionProvider,
): ReadonlyArray<ExecutionCapabilityId> => [
  "execution.workspace",
  "execution.pause-resume",
  ...(implementation.residentDaemon === undefined
    ? []
    : (["execution.resident-daemon"] as const)),
];

/**
 * The registry's view of an implemented provider that the deployment does
 * not offer: a Thread reaches it only on a person's or workspace's own
 * connection.
 */
const registeredProvider = (
  providerId: ExecutionProviderId,
): ResolvedExecutionProvider | undefined => {
  const plugin = findPlugin("execution");
  if (plugin === undefined || findProvider(plugin, providerId) === undefined)
    return undefined;
  const capabilities = providerCapabilities(plugin, providerId).filter(
    (capability): capability is ExecutionCapabilityId =>
      capability.startsWith("execution."),
  );
  const preserves = findProvider(plugin, providerId)?.pauseResumePreserves;
  return {
    providerId,
    capabilities,
    ...(preserves === undefined ||
    !capabilities.includes("execution.pause-resume")
      ? {}
      : { pauseResumePreserves: preserves }),
  };
};

/**
 * Whether a person or workspace may run this provider on their own
 * account: every Orb provider but the development runtime. The
 * composition root narrows it to the providers with a connector
 * (execution/orb-providers.ts).
 */
const connectableUnlessDevelopment = (providerId: ExecutionProviderId) =>
  findOrbProvider(providerId)?.development !== true;

/**
 * A provider a person or workspace can connect their own account for,
 * whether or not the deployment installed it.
 */
export const connectableExecutionProvider = (
  adapter: string,
): ResolvedExecutionProvider | undefined =>
  isOrbProviderId(adapter) && connectableUnlessDevelopment(adapter)
    ? registeredProvider(adapter)
    : undefined;

/**
 * Composes the providers into what Core uses: Core's activation pipeline
 * over each provider's raw handles. Core resolves the context (the pinned
 * account, its credentials, the Thread's runner profile) once per
 * operation and dispatches to the provider the profile names, so the
 * provider never chooses an account and a Thread never changes provider.
 * Every implemented provider can run on a person's or workspace's
 * connection; only the `resolved` deployment providers run on the
 * deployment's account. A pin the composition cannot serve fails closed,
 * and a capability the provider does not both claim and implement is
 * unavailable. There is no fallback to another provider. `connectable`
 * says which providers a person's or workspace's connection may run (those
 * with a connector).
 */
export const composeExecutionWorkspaces = (
  bindings: Bindings,
  providers: Readonly<Partial<Record<ExecutionProviderId, ExecutionProvider>>>,
  activation: ExecutionActivationFactory,
  /**
   * The deployment's Orb billing policy: the one `activation` was built with,
   * exposed as the service's `orbBilling`. Required, so a caller that
   * forgets it fails to compile instead of billing nothing.
   */
  orbBilling: OrbBillingPolicy,
  resolved: ReadonlyArray<ResolvedExecutionProvider> = resolveExecutionProviders(
    bindings,
  ),
  resolveTarget: ExecutionTargetResolver = executionTarget,
  connectable: (
    providerId: ExecutionProviderId,
  ) => boolean = connectableUnlessDevelopment,
  deploymentOrbs: DeploymentOrbs = registeredDeploymentOrbs,
): ExecutionWorkspaces => {
  const plugin = findPlugin("execution");
  const deploymentIds = new Set(resolved.map(({ providerId }) => providerId));
  const candidates = [
    ...resolved,
    ...(Object.keys(providers) as Array<ExecutionProviderId>).flatMap(
      (providerId) => {
        if (
          deploymentIds.has(providerId) ||
          findOrbProvider(providerId)?.development === true
        )
          return [];
        const provider = registeredProvider(providerId);
        return provider === undefined ? [] : [provider];
      },
    ),
  ];
  const entries = new Map(
    candidates.flatMap((provider) => {
      const implementation = providers[provider.providerId];
      if (implementation === undefined) return [];
      const implemented = implementedCapabilities(implementation);
      const capabilities = provider.capabilities.filter((capability) =>
        implemented.includes(capability),
      );
      const residentDaemon = capabilities.includes("execution.resident-daemon");
      const secret =
        plugin === undefined
          ? undefined
          : findProvider(plugin, provider.providerId)?.deploymentSecret;
      return [
        [
          provider.providerId,
          {
            provider: { ...provider, capabilities },
            implementation,
            residentDaemon,
            deployment: deploymentIds.has(provider.providerId),
            secret,
            pipeline: activation(
              residentDaemon
                ? implementation
                : { workspace: implementation.workspace },
            ),
          },
        ] as const,
      ];
    }),
  );
  if (entries.size === 0) {
    const unavailable = () =>
      Promise.reject(new ExecutionProviderUnavailable());
    return {
      orbBilling,
      providers: [],
      sandboxFactory: {
        createSandbox: unavailable,
        tools: executionWorkspaceTools,
      },
      existingSandboxFactory: {
        createSandbox: unavailable,
        tools: executionWorkspaceTools,
      },
      archive: unavailable,
      destroy: unavailable,
      restart: async () => ({ outcome: "unsupported" }),
      prestart: async () => false,
      ensureDaemon: unavailable,
      pinnedProvider: unavailable,
      recordResidentTerminalInput: unavailable,
      recordResidentTerminalHeartbeat: () => {},
    };
  }
  type Entry = typeof entries extends Map<unknown, infer Value> ? Value : never;
  // A Thread's provider never changes, so the provider a context named is
  // remembered for terminal input, which must not load a context per batch.
  const threadProviders = new Map<string, Entry>();
  const resolve = async (
    threadId: string,
    admission: boolean,
    deferPolicy = false,
  ) => {
    const target = await resolveTarget(
      bindings,
      threadId,
      deferPolicy ? { admission, deferPolicy } : { admission },
    );
    const entry = entries.get(target.profile.adapter as ExecutionProviderId);
    if (entry === undefined) throw new ExecutionProviderUnavailable();
    threadProviders.set(threadId, entry);
    return { entry, target };
  };
  const contextFor = (
    entry: Entry,
    target: ExecutionTarget,
  ): ExecutionContext => {
    const context = contextOf(entry, target);
    return {
      ...context,
      ...(target.owner === undefined ? {} : { owner: target.owner }),
      ...(target.thread === undefined ? {} : { thread: target.thread }),
    };
  };
  const contextOf = (
    entry: Entry,
    { profile, credential }: ExecutionTarget,
  ): ExecutionContext => {
    if (credential.scope === "unavailable")
      throw new ExecutionCredentialUnavailable({ reason: credential.reason });
    if (credential.scope === "deployment") {
      // The deployment's account runs only a provider it installed.
      if (!entry.deployment) throw new ExecutionProviderUnavailable();
      const key =
        entry.secret === undefined ? "" : (bindings[entry.secret] ?? "").trim();
      if (entry.secret !== undefined && key === "")
        throw new ExecutionProviderUnavailable();
      const inactivityMs =
        deploymentOrbs[entry.provider.providerId]?.inactivityMs;
      return {
        account: { scope: "deployment" },
        credentials: key === "" ? undefined : Redacted.make({ apiKey: key }),
        profile,
        ...(inactivityMs === undefined ? {} : { inactivityMs }),
      };
    }
    // A person's, workspace's, or deployment account's connection runs only
    // a provider that can be connected.
    if (!connectable(entry.provider.providerId))
      throw new ExecutionProviderUnavailable();
    if (credential.scope === "deployment-account") {
      const inactivityMs = registeredDeploymentAccountInactivityMs;
      return {
        account: {
          scope: "deployment-account",
          accountId: credential.ownerId,
          providerAccount: credential.account,
        },
        credentials: credential.credentials,
        profile,
        ...(inactivityMs === undefined ? {} : { inactivityMs }),
      };
    }
    return {
      account:
        credential.scope === "personal"
          ? {
              scope: "personal",
              userId: credential.ownerId,
              providerAccount: credential.account,
              ...(credential.connectionId === undefined
                ? {}
                : { connectionId: credential.connectionId }),
            }
          : {
              scope: "workspace",
              workspaceId: credential.ownerId,
              providerAccount: credential.account,
              ...(credential.connectionId === undefined
                ? {}
                : { connectionId: credential.connectionId }),
            },
      credentials: credential.credentials,
      profile,
    };
  };
  const context = async (
    threadId: string,
    admission: boolean,
  ): Promise<{ readonly context: ExecutionContext; readonly entry: Entry }> => {
    const { entry, target } = await resolve(threadId, admission);
    return { entry, context: contextFor(entry, target) };
  };
  const daemonUnavailable = () =>
    Promise.reject(
      new ExecutionCapabilityUnavailable({
        capability: "execution.resident-daemon",
      }),
    );
  const release = async (
    threadId: ThreadId,
    mode: "archive" | "destroy",
  ): Promise<void | "stopping"> => {
    // A Thread in executor mode has no Orb to release; its executor, if it
    // ever started one, is released instead.
    if (
      bindings.DB !== undefined &&
      runsWithoutOrb(await readOrbThreadState(bindings.DB, threadId))
    ) {
      await releaseExecutor(threadId, mode);
      return;
    }
    // A deleted Thread whose provider this deployment no longer serves (its
    // pin names a provider that is not installed, or not on the account it
    // was pinned to) has nothing dx can reach to destroy, and never will:
    // the provider's idle timeout ends the workspace, as for a missing key.
    // Throwing would only make the deletion cron retry it forever.
    const unreachable = (cause: unknown, provider?: ExecutionProviderId) => {
      if (
        mode !== "destroy" ||
        !(cause instanceof ExecutionProviderUnavailable)
      )
        throw cause;
      orbProvidersLogger.warn("Execution workspace release skipped.", {
        event: "execution_release_skipped",
        threadId,
        ...(provider === undefined ? {} : { provider }),
        mode,
        reason: "provider-unavailable",
      });
    };
    let resolved: Awaited<ReturnType<typeof resolve>>;
    try {
      resolved = await resolve(threadId, false);
    } catch (cause) {
      unreachable(cause);
      return;
    }
    const { entry, target } = resolved;
    // Only a provider that hosts dxd can have a resident daemon to drain.
    // Draining is core (the Thread's execution object), so it runs even when
    // the provider credential is gone.
    if (entry.residentDaemon)
      await drainThreadDaemon(
        bindings,
        threadId,
        mode === "archive" ? "thread-archived" : "thread-deleted",
      );
    if (target.credential.scope === "unavailable") {
      // Releasing never fails for a missing key: the provider's own idle
      // timeout pauses the workspace (E2B does not bill paused sandboxes).
      skippedRelease(threadId, entry, mode, target.credential.reason);
      return;
    }
    let releaseContext: ExecutionContext;
    try {
      releaseContext = contextFor(entry, target);
    } catch (cause) {
      unreachable(cause, entry.provider.providerId);
      return;
    }
    const released = await entry.implementation.workspace.release(
      releaseContext,
      { threadId },
      mode,
    );
    // Released, or stopping on its own: its Orb time ends now.
    await activation.released?.(threadId);
    return released;
  };
  const residentEntries = [...entries.values()].filter(
    ({ residentDaemon }) => residentDaemon,
  );
  return {
    orbBilling,
    providers: [...entries.values()].map(({ provider }) => provider),
    sandboxFactory: {
      createSandbox: async (request) => {
        const timing = stepTiming(
          orbProvidersLogger,
          "execution_target_timing",
          { threadId: request.id },
        );
        // The run's own checks need no target: they read beside it, and the
        // workspace policy check reads beside the provider's own reads. All
        // of them gate the Orb start.
        const resolving = timing.step("target", () =>
          resolve(request.id, true, true),
        );
        const early = activation.admit?.(
          request.id,
          resolving.then(({ target }) => target),
        );
        const { entry, target } = await resolving;
        timing.log("resolved");
        const resolvedContext = contextFor(entry, target);
        // Context discovery needs the environment once the Orb opens; its
        // read runs beside the Orb's checks instead of after them.
        if (
          resolvedContext.profile.capabilities.includes("environment-variables")
        )
          prefetchExecutionEnvironment(bindings, request.id);
        if (early === undefined) {
          await target.policy;
          return entry.pipeline.activate(resolvedContext, request);
        }
        const policy = target.policy;
        if (policy === undefined)
          return entry.pipeline.activate(resolvedContext, request, early);
        const admitted = Promise.all([early.admitted, policy]).then(
          () => undefined,
        );
        admitted.catch(() => undefined);
        return entry.pipeline.activate(resolvedContext, request, {
          ...early,
          admitted,
        });
      },
      tools: executionWorkspaceTools,
    },
    existingSandboxFactory: {
      createSandbox: async (request) => {
        const { context: resolvedContext, entry } = await context(
          request.id,
          true,
        );
        return entry.pipeline.reconnect(resolvedContext, request);
      },
      tools: executionWorkspaceTools,
    },
    archive: (threadId) => release(threadId, "archive"),
    restart: async (threadId, options = {}) => {
      // The Thread's checks and the workspace policy, as for a run: a
      // restart starts the Orb again.
      const { entry, target } = await resolve(threadId, true);
      await target.policy;
      const workspace = entry.implementation.workspace;
      const recover = workspace.recover;
      if (recover === undefined) return { outcome: "unsupported" };
      const resolvedContext = contextFor(entry, target);
      const authorize = async () => undefined;
      if (options.discardUnsaved !== true) {
        const recovery = await recover.call(
          workspace,
          resolvedContext,
          { threadId },
          { discardUnsaved: false },
        );
        return recovery.files === "unsaved"
          ? {
              outcome: "unsaved",
              ...(recovery.savedAt === undefined
                ? {}
                : { savedAt: recovery.savedAt }),
            }
          : { outcome: "restarted", files: recovery.files };
      }
      // A full disk or a wedged filesystem can fail every save (#1614).
      // Copy the checkout's unsaved work out through /dev/shm first, as a
      // read-only Orb's restart does; the person accepted the loss either
      // way.
      const rescue = await workspace
        .connect(resolvedContext, { threadId }, { authorize })
        .then((handle) => rescueUnsavedWork(handle.guest))
        .catch(
          (cause: unknown): UnsavedWorkRescue => ({
            kind: "failed",
            reason: cause instanceof Error ? cause.message : String(cause),
          }),
        );
      const recovery = await recover.call(
        workspace,
        resolvedContext,
        { threadId },
        { discardUnsaved: true },
      );
      if (recovery.files === "unsaved") return { outcome: "unsaved" };
      const restored =
        recovery.files !== "kept" && rescue.kind === "archive"
          ? await workspace
              .connect(resolvedContext, { threadId }, { authorize })
              .then((handle) =>
                restoreUnsavedWork(bindings, threadId, handle.guest, rescue),
              )
              .catch(() => undefined)
          : undefined;
      return {
        outcome: "restarted",
        files: recovery.files,
        ...(recovery.savedAt === undefined
          ? {}
          : { savedAt: recovery.savedAt }),
        rescue:
          rescue.kind === "archive"
            ? "copied"
            : rescue.kind === "none"
              ? "nothing"
              : "failed",
        ...(restored === undefined ? {} : { restored }),
      };
    },
    destroy: async (threadId) => {
      await release(threadId, "destroy");
    },
    prestart: async (threadId) => {
      const { context: resolvedContext, entry } = await context(threadId, true);
      if (entry.pipeline.prestart === undefined) return false;
      await entry.pipeline.prestart(resolvedContext, threadId);
      return true;
    },
    ensureDaemon:
      residentEntries.length === 0
        ? daemonUnavailable
        : async (input) => {
            // The Thread's check reads beside its target, and the workspace
            // policy check beside the provider's own reads; both gate the
            // Orb's resume (`authorize`), as for a run.
            const active = activation.admitDaemon?.(input.threadId);
            const { entry, target } = await resolve(input.threadId, true, true);
            const resolvedContext = contextFor(entry, target);
            if (!entry.residentDaemon) return daemonUnavailable();
            if (active === undefined) {
              await target.policy;
              return entry.pipeline.ensureDaemon(resolvedContext, input);
            }
            const admitted = Promise.all([active, target.policy]).then(
              () => undefined,
            );
            admitted.catch(() => undefined);
            return entry.pipeline.ensureDaemon(
              resolvedContext,
              input,
              admitted,
            );
          },
    pinnedProvider: async (threadId) =>
      (threadProviders.get(threadId) ?? (await resolve(threadId, false)).entry)
        .provider.providerId,
    recordResidentTerminalInput:
      residentEntries.length === 0
        ? daemonUnavailable
        : async (threadId, options) => {
            // Known (or the only daemon provider): the pipeline loads the
            // context only when it must reach the workspace.
            const known =
              threadProviders.get(threadId) ??
              (residentEntries.length === 1 ? residentEntries[0] : undefined);
            if (known !== undefined) {
              if (!known.residentDaemon) return daemonUnavailable();
              return known.pipeline.recordResidentTerminalInput(
                async () => {
                  const loaded = await context(threadId, true);
                  if (loaded.entry !== known)
                    throw new ExecutionProviderUnavailable();
                  return loaded.context;
                },
                threadId,
                options,
              );
            }
            // Finding the provider loads no workspace, but a non-waking
            // record has nothing to renew without one.
            if (options?.wake === false) return;
            const loaded = await context(threadId, true);
            if (!loaded.entry.residentDaemon) return daemonUnavailable();
            return loaded.entry.pipeline.recordResidentTerminalInput(
              async () => loaded.context,
              threadId,
              options,
            );
          },
    // In-memory bookkeeping shared by every pipeline; reaches no provider.
    recordResidentTerminalHeartbeat:
      residentEntries[0]?.pipeline.recordResidentTerminalHeartbeat ??
      (() => {}),
  };
};
