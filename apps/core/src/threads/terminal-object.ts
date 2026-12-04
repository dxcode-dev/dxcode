import { DurableObject } from "cloudflare:workers";
import {
  isOrbDiskPressure,
  THREAD_CHANGES_SUBPROTOCOL,
  THREAD_TERMINAL_SESSION_LIMIT,
  THREAD_TERMINAL_SUBPROTOCOL,
  ThreadFilesPath,
  type ThreadTerminalId,
  ThreadTerminalIdSchema,
  type ThreadTerminalServerPhase,
} from "@dx/api";
import {
  type OrbProviderId,
  SourceControlAccessDenied,
  ThreadId,
  WorkloadIdentityUnauthorized,
} from "@dx/domain";
import { Effect, Option, Redacted, Schema } from "effect";
import { canReadAttachment, userPrincipal } from "../attachments/access.js";
import {
  attachmentResponseType,
  findAttachment,
  isAttachmentId,
} from "../attachments/store.js";
import { attachmentTransfer } from "../attachments/transfer.js";
import {
  confirmThreadDaemonApiKey,
  mintThreadDaemonApiKey,
  revokeEarlierThreadDaemonApiKeys,
  revokeThreadDaemonApiKey,
  threadDaemonApiKeyHash,
  threadDaemonBearer,
  verifyThreadDaemonApiKey,
} from "../auth/daemon-api-key.js";
import {
  type BrowserSessionBinding,
  closeForEndedSession,
  enforceBrowserSessions,
  readBrowserSessionHeaders,
  SESSION_ENDED_CLOSE_CODE,
  sessionSocketCheckMs,
} from "../auth/session-sockets.js";
import { decodeBase64Url, encodeBase64Url } from "../encoding/base64.js";
import { utf8ByteLength, utf8ExceedsBytes } from "../encoding/utf8.js";
import {
  type DaemonGeneration,
  DaemonGeneration as DaemonGenerationSchema,
  DX_CO_AUTHOR,
  DXD_HEARTBEAT_INTERVAL_MS,
  DXD_HEARTBEAT_LEASE_MS,
  DXD_MAX_CHANGES_CANDIDATE_BYTES,
  DXD_MAX_CLIENT_FRAME_BYTES,
  DXD_MAX_CONTROL_FRAME_BYTES,
  DXD_MAX_ENVIRONMENT_REQUEST_FRAME_BYTES,
  DXD_MAX_PLUGIN_CAPABILITY_FRAME_BYTES,
  DXD_MAX_REQUEST_FRAME_BYTES,
  DXD_MAX_RESPONSE_FRAME_BYTES,
  DXD_MAX_SERVICE_FRAME_BYTES,
  DXD_MAX_WORKLOAD_IDENTITY_FRAME_BYTES,
  DXD_MCP_START_TIMEOUT_MS,
  DXD_PLUGIN_START_TIMEOUT_MS,
  DXD_PROTOCOL_MAJOR,
  DXD_PROXY_MAX_HEAD_FRAME_BYTES,
  DXD_PROXY_MAX_STREAM_ID,
  DXD_RELEASE,
  DXD_SANDBOX_CHUNK_HEADER,
  DXD_SANDBOX_MAX_WRITE_BYTES,
  DXD_TERMINAL_MAX_FRAME_BYTES,
  DXD_TERMINAL_SEND_BUFFER_BYTES,
  DXD_TERMINAL_VERSION,
  DXD_WORKLOAD_IDENTITY_VERSION,
  type DxdChangesCandidateEvent,
  DxdChangesCandidateMessage,
  type DxdChangesRefresh,
  DxdChangesRefreshMessage,
  DxdClientControlMessage,
  type DxdClientTerminalControl,
  type DxdCoreTerminalControl,
  DxdDesktopEnsureResult,
  type DxdDiskUsage,
  DxdEnvironmentActivateResult,
  DxdFilesListResult,
  DxdFilesOperation,
  DxdFilesReadResult,
  DxdMcpRequestOperation,
  type DxdOperation,
  DxdPluginCapabilityMessage,
  DxdPluginInvokeOperation,
  type DxdPluginResult,
  DxdPluginStatusOperation,
  DxdPluginStopOperation,
  DxdProxyClientMessage,
  DxdProxyPortsResult,
  DxdResponseEnvelope,
  DxdSandboxOperation,
  DxdServiceRequestMessage,
  DxdServicesEnsureResult,
  DxdServicesManifestsResult,
  DxdServicesRememberResult,
  DxdStorageOperation,
  type DxdTerminalHeartbeat,
  DxdTreeResult,
  DxdUpdateMessage,
  type DxdWorkloadIdentityRequest,
  DxdWorkloadIdentityRequestMessage,
  decodeDxdSandboxChunkFrame,
  dxdAcceptsCoAuthor,
  dxdAcceptsCurrentEnvironment,
  dxdAcceptsLowercaseEnvironmentNames,
  dxdGitHostsField,
  dxdOperationAnswersChunks,
  dxdSandboxTakesPayload,
  encodeDxdSandboxWriteFrame,
  environmentActivationDigest,
  isDxdProxyFrame,
  isDxdSandboxChunkFrame,
} from "../execution/dxd/dxd.js";
import {
  ExecutionWorkspaces,
  type ExecutionWorkspacesLayer,
  type ExecutionWorkspacesShape,
  executionWorkspacesOf,
} from "../execution/execution-workspaces.js";
import { loadDaemonReleaseMetadata } from "../execution/guest/daemon-release.js";
import { registeredOrbBilling } from "../execution/orb-billing-registration.js";
import { readBoundedText } from "../http/bounded-body.js";
import type { Bindings } from "../http/types.js";
import { threadDaemonLogger } from "../logging.js";
import { traceInvocation } from "../observability/boundaries.js";
import {
  type StartupPhaseObservation,
  StartupRequestId,
  StartupSubmissionId,
  StartupTraceCorrelation,
} from "../observability/startup-phase.js";
import {
  recordStartupPhases,
  startupObservation,
  startupServerTiming,
} from "../observability/startup-runtime.js";
import { serveOrbDisk } from "../orb-disk/execution-object.js";
import {
  OrbPressureMonitor,
  serveOrbMemory,
} from "../orb-memory/execution-object.js";
import { OrbMetricSamples } from "../orb-metrics/samples.js";
import {
  NO_ORB_RUNS,
  ORB_RUNS_STORAGE_KEY,
  type OrbRuns,
  orbRunEnded,
  orbRunStarted,
  summarizeOrbRuns,
} from "../orb-usage/runs.js";
import { decodeD1Binding } from "../persistence/d1-binding.js";
import {
  DraftStore,
  type DraftViewState,
  type SetDraftViewStateResult,
  type StoredDraft,
} from "../plugins/drafts/store.js";
import {
  OrbCapabilityRelay,
  type OrbCapabilityTarget,
} from "../plugins/hosts/orb/capability-relay.js";
import {
  OrbUsageBatch,
  type OrbUsageBilling,
} from "../plugins/hosts/orb/usage-batch.js";
import { pluginOrbEnvironmentReads } from "../plugins/services/orb-environment.js";
import { handleServiceRequest } from "../plugins/services/requests.js";
import { DESKTOP_GATEWAY_PORT, INTERNAL_GUEST_PORTS } from "../portals/host.js";
import { proxyPublicLink } from "../portals/relay.js";
import {
  publishChangesInvalidation,
  publishRealtimeInvalidation,
} from "../realtime/publication.js";
import { environmentActivationOperation } from "../settings/environment-variables/activation.js";
import {
  executionEnvironmentRevisionsEqual,
  resolveExecutionEnvironment,
  resolveExecutionEnvironmentRevision,
} from "../settings/environment-variables/execution.js";
import { resolveExecutionSigningPlan } from "../settings/keys/execution.js";
import { signGitPayload } from "../settings/keys/ssh-ed25519.js";
import {
  SourceControl,
  type SourceControlShape,
  type SourceThread,
  sourceControlOf,
  type ThreadGitHost,
} from "../source-control/source-control.js";
import { repairCandidatePatches } from "../thread-changes/candidate.js";
import {
  markResidentThreadChangesDirty,
  usableResidentCapture,
} from "../thread-changes/coordinator.js";
import {
  makeThreadChangesRepository,
  type ThreadChangesCaptureLease,
  type ThreadChangesSource,
} from "../thread-changes/repository-d1.js";
import { publishThreadChangesResidentCandidate } from "../thread-changes/resident-publisher.js";
import { serveDesktopWindows } from "../thread-desktop/execution-object.js";
import {
  mergeServicesManifests,
  SERVICES_MANIFEST_PATH,
  type ThreadServices,
} from "../thread-services/manifest.js";
import { serveDaemonStorage } from "../thread-storage/daemon.js";
import {
  clearOrbRunning,
  markOrbRunning,
} from "../thread-usage/orb-running.js";
import { recordOrbSession } from "../thread-usage/orb-sessions.js";
import { workloadIdentityBroker } from "../workload-identity/broker.js";
import {
  type DaemonActivationMilestones,
  DaemonReadiness,
  daemonFailureResponse,
  FILES_ROOT_SNAPSHOT_HEADER,
  residentThreadDaemonEndpoint,
  SANDBOX_OPERATION_HEADER,
} from "./daemon-client.js";
import { MAX_PLUGIN_DRAFT_BODY_BYTES } from "./daemon-ingress.js";
import { WARM_PATH, warmResponse } from "./initial-objects.js";
import {
  HOP_BY_HOP_HEADERS,
  type ProxyBrowserAttachment,
  proxyBrowserTag,
  proxyFailure,
  proxyFailureReason,
  ResidentProxyRelay,
} from "./resident-proxy-relay.js";
import type {
  ResidentTerminalMetadata,
  ResidentTerminalTransport,
} from "./resident-terminal-relay.js";
import { ResidentTerminals } from "./resident-terminals.js";
import { nativeGitCredentialFor } from "./source-thread.js";

const ACTIVATION_TIMEOUT_MS = 30_000;
const TRANSIENT_ACTIVATION_RETRY_MS = 250;
export const DAEMON_ACTIVATION_DEADLINE_MS = 90_000;
/** The shortest time between two daemon re-keys of a Thread (#1584). */
export const DAEMON_REKEY_INTERVAL_MS = 60_000;
const REKEYED_AT_STORAGE_KEY = "daemon-rekeyed-at";
const MINTED_KEY_HASHES_STORAGE_KEY = "daemon-minted-key-hashes";
/** How many of the Thread's recent daemon keys `#mintedKeyHashes` keeps. */
const MINTED_KEY_HASHES_LIMIT = 16;
/** A Terminal warm-up starts at most once per this interval per Thread. */
export const TERMINAL_WARM_INTERVAL_MS = 30_000;
export const DAEMON_ACTIVATION_GRACE_MS = 90_000;
const DAEMON_REQUEST_TIMEOUT_MS = 5_000;
/**
 * A storage transfer moves up to 200 files of up to 500 MB each. dxd stops
 * a minute earlier (`TRANSFER_BUDGET` in `apps/dxd/src/storage.rs`), so a
 * file never lands after this gives up.
 */
const STORAGE_TRANSFER_TIMEOUT_MS = 15 * 60_000;
/** How often a running transfer counts as workspace activity. */
const STORAGE_TRANSFER_ACTIVITY_MS = 60_000;
/** Orb plugin calls in flight at once, of the shared daemon request slots. */
const MAX_CONCURRENT_ORB_PLUGIN_CALLS = 8;
/** How long a transfer waits for an older daemon to update itself. */
const STORAGE_DAEMON_UPDATE_WAIT_MS = 120_000;
/** The image's desktop start script waits up to 45 s for its gateway. */
const DESKTOP_ENSURE_TIMEOUT_MS = 50_000;
/** How long a request waits for a service it started to listen. */
const SERVICE_START_WAIT_MS = 30_000;
/**
 * Ports someone opened through a Portal, with when they last did: the
 * Portal list shows them besides declared services. Port → epoch ms.
 */
const PORTAL_OPENED_STORAGE_KEY = "portal-opened-ports";
/** An opened port leaves the list this long after it was last opened. */
const PORTAL_OPENED_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
const MAX_PORTAL_OPENED = 16;
/** A port served again within this long is not recorded again. */
const PORTAL_OPENED_RECORD_INTERVAL_MS = 60_000;
const READINESS_PROBE_TIMEOUT_MS = 1_000;
/** How late a heartbeat may be before a browser's liveness miss is probed. */
const TERMINAL_LIVENESS_GRACE_MS = 500;
/**
 * The probe after such a miss. The heartbeat is already late, so a paused
 * guest is fenced about three seconds after its last heartbeat rather than
 * the four a probe-free fence waits; a live daemon answers in tens of ms.
 */
const TERMINAL_LIVENESS_PROBE_TIMEOUT_MS = 500;
const MAX_PENDING_DAEMON_REQUESTS = 32;
/** The longest a caller may wait for the dxd workspace route to be ready. */
const SANDBOX_READY_MAX_WAIT_MS = 30_000;
/** A sandbox file operation, or one 4 MiB range of a read. */
const SANDBOX_REQUEST_TIMEOUT_MS = 60_000;
/**
 * Beyond a command's own limit: dxd kills its process group at the limit
 * and five seconds later with SIGKILL, then answers.
 */
const SANDBOX_EXEC_MARGIN_MS = 30_000;

/** How long an `applying` report keeps the next loss and registration quiet. */
const PLANNED_HANDOFF_MS = 10_000;
const gitCommitIdentity = /^(.+) <([^<>\r\n]+)> \d+ [+-]\d{4}$/;

/**
 * Accept only the unsigned header grammar Git gives an SSH signing program.
 * In particular, do not infer a commit from identities found in arbitrary
 * data: the managed signer must never become a general-purpose signing oracle.
 */
export const nativeGitCommitIdentities = (text: string) => {
  const end = text.indexOf("\n\n");
  if (end < 0) return undefined;
  const lines = text.slice(0, end).split("\n");
  if (!/^tree [0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(lines[0] ?? ""))
    return undefined;

  let index = 1;
  while (/^parent [0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(lines[index] ?? ""))
    index += 1;
  const author =
    lines[index]?.match(/^author (.+)$/)?.[1].match(gitCommitIdentity) ??
    undefined;
  if (author === undefined) return undefined;
  index += 1;
  const committer =
    lines[index]?.match(/^committer (.+)$/)?.[1].match(gitCommitIdentity) ??
    undefined;
  if (committer === undefined) return undefined;
  index += 1;

  let mergetagOpen = false;
  let mergetagHasContinuation = false;
  for (; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (line.startsWith(" ")) {
      if (!mergetagOpen) return undefined;
      mergetagHasContinuation = true;
      continue;
    }
    // These are the optional headers Git can emit before it asks its signing
    // program to sign an otherwise unsigned commit object. gpgsig is excluded:
    // a payload already carrying a signature is not an unsigned commit.
    if (/^encoding [^\s]+$/.test(line)) {
      if (mergetagOpen && !mergetagHasContinuation) return undefined;
      mergetagOpen = false;
      continue;
    }
    if (
      /^mergetag object [0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(line) &&
      (!mergetagOpen || mergetagHasContinuation)
    ) {
      mergetagOpen = true;
      mergetagHasContinuation = false;
      continue;
    }
    return undefined;
  }
  if (mergetagOpen && !mergetagHasContinuation) return undefined;
  return { author, committer };
};
const MAX_PENDING_WORKLOAD_IDENTITY_REQUESTS = 32;
const HEARTBEAT_PERSIST_INTERVAL_MS = 10_000;
const AUTHORITY_STORAGE_KEY = "daemon-authority";
/** The Thread's owner, kept after the first read: it never changes. */
const THREAD_OWNER_STORAGE_KEY = "thread-owner";
/** Set once this object serves a plugin Orb (plugins/services/orb-owner.ts). */
const PLUGIN_ORB_STORAGE_KEY = "plugin-orb";
const ACTIVATION_ATTEMPT_STORAGE_KEY = "daemon-activation-attempt";
const ENVIRONMENT_GENERATION_STORAGE_KEY = "environment-next-generation";
const APPLIED_ENVIRONMENT_STORAGE_KEY = "environment-applied";
const RESIDENT_READY_STORAGE_KEY = "terminal-resident-ready";
/** The other Terminals' ready markers, by Terminal. */
const OTHER_RESIDENT_READY_STORAGE_KEY = "terminal-resident-ready-others";
/** Terminals closed while no daemon was connected; ended on registration. */
const PENDING_TERMINAL_CLOSES_STORAGE_KEY = "terminal-pending-closes";
/** The last root listing per worktree, served while a paused Orb wakes. */
const FILES_ROOT_SNAPSHOT_STORAGE_PREFIX = "files-root-snapshot:";
const FilesRootSnapshot = Schema.Struct({
  savedAt: Schema.Number,
  result: DxdTreeResult,
});

/** When Core first saw a Terminal resident generation ready. */
const ResidentReadyMarker = Schema.Struct({
  residentGeneration: Schema.String,
  at: Schema.Number,
});
type ResidentReadyMarker = typeof ResidentReadyMarker.Type;

const EnvironmentRevision = Schema.Struct({
  personal: Schema.Struct({
    targetId: Schema.String,
    revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
  project: Schema.Struct({
    targetId: Schema.String,
    revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
  workspace: Schema.Struct({
    targetId: Schema.NullOr(Schema.String),
    revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
});

const AppliedEnvironmentMarker = Schema.Struct({
  version: Schema.Literal(1),
  daemonGeneration: DaemonGenerationSchema,
  connectionNonce: Schema.String,
  appliedGeneration: Schema.Int.check(Schema.isGreaterThan(0)),
  revisions: EnvironmentRevision,
});
type AppliedEnvironmentMarker = typeof AppliedEnvironmentMarker.Type;

const DaemonActivationObservation = Schema.Struct({
  submissionId: Schema.Union([StartupSubmissionId, Schema.Literal("")]),
  startedAt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
type DaemonActivationObservation = typeof DaemonActivationObservation.Type;

const DaemonActivationAttempt = Schema.Struct({
  activationId: StartupRequestId,
  threadId: ThreadId,
  deadlineAt: Schema.Int.check(Schema.isGreaterThan(0)),
  submissions: Schema.Array(DaemonActivationObservation),
});
type DaemonActivationAttempt = typeof DaemonActivationAttempt.Type;

const LegacyDaemonActivationAttempt = Schema.Struct({
  activationId: StartupRequestId,
  threadId: ThreadId,
  submissionId: StartupSubmissionId,
  startedAt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  deadlineAt: Schema.Int.check(Schema.isGreaterThan(0)),
});

interface DaemonActivation {
  readonly id: string;
  readonly threadId: ThreadId;
  readonly startedAt: number;
  readonly response: Promise<Response>;
  readonly work: Promise<Response>;
  retained: Promise<void>;
  readonly observations: Map<string, DaemonActivationObservation>;
  persistence: Promise<void>;
  retainedByContext: boolean;
}

interface DaemonActivationTimingObservation {
  readonly submissionId: string;
  readonly startedAt: number;
}

interface DaemonAuthority {
  readonly threadId: string;
  readonly generation: DaemonGeneration;
  readonly apiKeyId: string;
  /**
   * SHA-256 of the key `apiKeyId` names. Every revocation goes through this
   * object and replaces or drops the authority with it, so a registration is
   * admitted by this hash without D1.
   */
  readonly apiKeyHash?: string;
  readonly release: typeof DXD_RELEASE;
  readonly protocolMajor: typeof DXD_PROTOCOL_MAJOR;
  readonly terminalVersion: typeof DXD_TERMINAL_VERSION;
  readonly workloadIdentityVersion: typeof DXD_WORKLOAD_IDENTITY_VERSION;
  readonly runtimeProvider: OrbProviderId;
  readonly runtimeAssurance: "dx_dxd_channel_v1" | "dx_provider_attested_v1";
  readonly attachmentNonce?: string;
  readonly lastSeen?: number;
  /** Release the connected daemon reported; differs from `release` until it updates. */
  readonly daemonRelease?: string;
  /** The connected daemon waits for a `chunk-ack` per `DXF1` frame. */
  readonly chunkAcks?: boolean;
  /** The connected daemon serves `proxy.open` streams (Portals, Desktop). */
  readonly proxy?: boolean;
  /** The connected daemon reports memory and serves `memory.*` operations. */
  readonly memory?: boolean;
  /** The connected daemon reports its disk and serves `disk.*` operations. */
  readonly disk?: boolean;
  /** The connected daemon serves `storage.export` and `storage.import`. */
  readonly storage?: boolean;
  /** The connected daemon runs plugins' local MCP servers (`mcp.request`). */
  readonly mcp?: boolean;
  /** The connected daemon runs Terminals besides `default`. */
  readonly terminalSessions?: boolean;
  /** The connected daemon lists, opens, and focuses Desktop windows. */
  readonly desktop?: boolean;
  /** The connected daemon runs plugins’ Orb processes (`plugin.*`). */
  readonly pluginHost?: boolean;
  /** The daemon runs draft plugins from a folder (`plugin.invoke` `folder`). */
  readonly pluginDrafts?: boolean;
  /** The connected daemon supervises plugin services (`service.*`). */
  readonly serviceHost?: boolean;
  /** The connected daemon serves the agent's workspace route (`sandbox.*`). */
  readonly sandbox?: boolean;
  /** The daemon remembers and recovers undeclared Portal servers. */
  readonly portalRecovery?: boolean;
}

interface DaemonAttachment {
  readonly kind: "daemon";
  /** Admitted by stored hash; D1 has not confirmed the key yet. */
  readonly confirming?: true;
  readonly generation?: DaemonGeneration;
  readonly nonce?: string;
  readonly terminal?: DxdTerminalHeartbeat;
  /** Every Terminal besides `default`, as the last heartbeat listed them. */
  readonly terminals?: ReadonlyArray<DxdTerminalHeartbeat>;
}

interface ResidentBrowserAttachment {
  readonly kind: "resident-browser";
  readonly threadId: ThreadId;
  readonly daemonGeneration?: DaemonGeneration;
  readonly nonce?: string;
  /** Which Terminal; absent for `default`. */
  readonly terminalId?: ThreadTerminalId;
  readonly terminal: ResidentTerminalMetadata;
  /** The browser session that opened the socket; it closes when that ends. */
  readonly session?: BrowserSessionBinding;
}

interface ChangesBrowserAttachment {
  readonly kind: "changes-browser";
  readonly threadId: ThreadId;
  readonly session?: BrowserSessionBinding;
}

type SocketAttachment =
  | DaemonAttachment
  | ResidentBrowserAttachment
  | ChangesBrowserAttachment
  | ProxyBrowserAttachment;

interface PendingDaemonRequest {
  readonly authority: Pick<DaemonAuthority, "threadId" | "generation">;
  readonly operation: DxdOperation;
  /** Raw bytes a `sandbox.write` or `sandbox.stage` carries in `DXW1`. */
  readonly payload?: Uint8Array;
  readonly maximumBytes: number;
  readonly resumable: boolean;
  readonly deadline: number;
  readonly timeout: ReturnType<typeof setTimeout>;
  readonly resolve: (response: Response) => void;
  socket?: WebSocket;
  dispatched: boolean;
  /** A sandbox chunk that dxd is still sending as consecutive `DXF1` frames. */
  sandboxChunk?: SandboxChunkAssembly;
}

interface SandboxChunkAssembly {
  readonly version: string;
  readonly sizeBytes: number;
  readonly bytes: Uint8Array<ArrayBuffer>;
  received: number;
}

type ReadinessProbeResult = "ready" | "changed" | "timeout" | "drained";

/** What an environment activation reads from D1 before it reaches dxd. */
interface EnvironmentReads {
  readonly snapshot: Effect.Success<
    ReturnType<typeof resolveExecutionEnvironment>
  >;
  readonly signing: Effect.Success<
    ReturnType<typeof resolveExecutionSigningPlan>
  >;
  readonly gitHosts: ReadonlyArray<ThreadGitHost>;
  readonly times: {
    readonly environmentMs: number;
    readonly signingMs: number;
    readonly gitHostsMs: number;
  };
}

const randomBase64Url = (byteLength: number) =>
  encodeBase64Url(crypto.getRandomValues(new Uint8Array(byteLength)));

const boundedTimestamp = (value: string | null) => {
  if (value === null || !/^\d{13}$/.test(value)) return undefined;
  const timestamp = Number(value);
  return Number.isSafeInteger(timestamp) ? timestamp : undefined;
};

const boundedDuration = (value: string | null) => {
  if (value === null || !/^\d{1,8}$/.test(value)) return undefined;
  const duration = Number(value);
  return Number.isSafeInteger(duration) ? duration : undefined;
};

const isTerminalControl = (
  control: typeof DxdClientControlMessage.Type,
): control is DxdClientTerminalControl => control.type.startsWith("terminal.");

export class ThreadExecutionObject extends DurableObject<Bindings> {
  /**
   * The Thread workspaces, built once where this object starts, from its
   * `env`, at first use.
   */
  #workspacesLayer: ExecutionWorkspacesLayer | undefined;
  #builtWorkspaces: ExecutionWorkspacesShape | undefined;
  get #workspaces(): ExecutionWorkspacesShape {
    this.#workspacesLayer ??= ExecutionWorkspaces.fromEnv(this.env, {
      waitUntil: (work) => this.ctx.waitUntil(work),
    });
    this.#builtWorkspaces ??= executionWorkspacesOf(this.#workspacesLayer);
    return this.#builtWorkspaces;
  }
  readonly #terminals = new ResidentTerminals();
  readonly #proxyRelay = new ResidentProxyRelay({
    daemon: () => {
      const socket = this.#currentDaemonSocket();
      const authority = this.#authority;
      if (
        socket === undefined ||
        authority?.proxy !== true ||
        authority.attachmentNonce === undefined
      )
        return undefined;
      return { socket, nonce: authority.attachmentNonce };
    },
    acceptBrowser: (server, attachment) => {
      this.ctx.acceptWebSocket(server, [proxyBrowserTag(attachment.streamId)]);
      server.serializeAttachment(attachment);
    },
    browsers: (streamId) =>
      streamId === undefined
        ? this.ctx
            .getWebSockets()
            .filter(
              (socket) =>
                (socket.deserializeAttachment() as SocketAttachment | undefined)
                  ?.kind === "proxy-browser",
            )
        : this.ctx.getWebSockets(proxyBrowserTag(streamId)),
    activity: (wake) => this.#recordProxyActivity(wake),
  });
  /** When proxied traffic last renewed the workspace's inactivity deadline. */
  #proxyActivityAt = 0;
  /** Tells the Thread's viewers when its Orb comes under memory pressure. */
  readonly #orbMemory = new OrbPressureMonitor((threadId, usage) => {
    threadDaemonLogger.info("Thread Orb memory pressure.", {
      event: "orb_memory_pressure",
      threadId,
      usedBytes: usage.usedBytes,
      totalBytes: usage.totalBytes,
    });
    this.ctx.waitUntil(
      publishRealtimeInvalidation(
        this.env,
        threadId,
        "memory.invalidated",
      ).catch(() => undefined),
    );
  });
  /** Tells the Thread's viewers when its Orb's disk starts filling up. */
  readonly #orbDisk = new OrbPressureMonitor((threadId, usage) => {
    threadDaemonLogger.info("Thread Orb disk pressure.", {
      event: "orb_disk_pressure",
      threadId,
      usedBytes: usage.usedBytes,
      totalBytes: usage.totalBytes,
    });
    this.ctx.waitUntil(
      publishRealtimeInvalidation(this.env, threadId, "disk.invalidated").catch(
        () => undefined,
      ),
    );
  }, isOrbDiskPressure);
  /** The connected daemon's last disk reading. Ephemeral, like the monitor. */
  #orbDiskUsage: DxdDiskUsage | undefined;
  /** In-flight `services.ensure` attempts by guest port. */
  readonly #serviceEnsures = new Map<number, Promise<boolean>>();
  /** When each port served through a Portal was last recorded as opened. */
  readonly #portalOpenedRecorded = new Map<number, number>();
  /** The in-flight `desktop.ensure`, shared by the Desktop's channels. */
  #desktopEnsure?: Promise<DxdDesktopEnsureResult | undefined>;
  #authority?: DaemonAuthority;
  #activation?: DaemonActivation;
  #activationId?: string;
  #drainEpoch = 0;
  /**
   * This object serves a plugin Orb, not a Thread's: its activation creates
   * the workspace with no source, and its environment is empty.
   */
  #pluginOrb = false;
  #builtSourceControl:
    | {
        readonly db: D1Database | undefined;
        readonly service: SourceControlShape;
      }
    | undefined;

  /**
   * Source control for this object, built once from its env with the D1 the
   * object decoded (`decodeD1Binding`), as its other reads use.
   */
  #sourceControlWith(db: D1Database | undefined): SourceControlShape {
    const built = this.#builtSourceControl;
    if (built !== undefined && built.db === db) return built.service;
    this.#builtSourceControl = {
      db,
      service: sourceControlOf(
        SourceControl.fromEnv(
          { ...this.env, DB: db },
          { waitUntil: (promise) => this.ctx.waitUntil(promise) },
        ),
      ),
    };
    return this.#builtSourceControl.service;
  }

  /** Source control for what needs no D1: facts and error descriptions. */
  get #sourceControl(): SourceControlShape {
    return (
      this.#builtSourceControl?.service ?? this.#sourceControlWith(this.env.DB)
    );
  }
  /** The next activation delivers a new daemon key instead of a nudge. */
  #rekey = false;
  /**
   * SHA-256 of the daemon keys this object minted for its Thread, newest
   * last. A daemon presenting one of them that the authority no longer
   * holds is stale (#1584) and earns a re-key; any other key is a guess,
   * which never does (#2671). Undefined: stored by a release before this
   * list was kept, so any wrong key re-keys until the next mint starts it.
   */
  #mintedKeyHashes: ReadonlyArray<string> | undefined;
  #readinessProbe?: {
    readonly socket: WebSocket;
    readonly generation: DaemonGeneration;
    readonly nonce: string;
    readonly requestId: string;
    readonly deadline: number;
    readonly settle: (
      result: "ready" | "changed" | "timeout" | "drained",
    ) => void;
  };
  /** Outcome of the in-flight `#readinessProbe`, shared by concurrent callers. */
  #readinessProbeResult?: Promise<ReadinessProbeResult>;
  #connectionRecovery?: Promise<void>;
  #connectionRecoveryWake?: (reason: "registered" | "activated") => void;
  #repair?: Promise<void>;
  #environmentReady = false;
  #nextEnvironmentGeneration = 1;
  #environmentActivation?: Promise<void>;
  #environmentDirty = false;
  /** When a person pointing at the Terminal last started a warm-up. */
  #terminalWarmedAt?: number;
  /**
   * The repair's D1 reads, started when a wake starts so they run beside the
   * Orb's restore instead of after its daemon registers. Used at most once;
   * an environment refresh drops them.
   */
  #environmentReads?: {
    readonly threadId: ThreadId;
    readonly startedAt: number;
    readonly reads: Promise<EnvironmentReads>;
  };
  #appliedEnvironment?: AppliedEnvironmentMarker;
  #terminalHeartbeat?: DxdTerminalHeartbeat;
  /** Every Terminal besides `default`, from the same heartbeat. */
  #otherTerminalHeartbeats: ReadonlyArray<DxdTerminalHeartbeat> = [];
  /** Terminals closed while no daemon was connected. */
  #pendingTerminalCloses: ReadonlyArray<ThreadTerminalId> = [];
  #lastPersistedHeartbeatAt?: number;
  /**
   * When this instance last heard the daemon itself. Unlike `lastSeen`, it is
   * never restored after hibernation, so a paused guest cannot look live.
   */
  #lastHeartbeatAt?: number;
  /** Pending D1 confirmations for daemons admitted by stored key hash. */
  readonly #daemonConfirmations = new WeakMap<WebSocket, Promise<boolean>>();
  /** When the scheduled alarm next checks the daemon heartbeat lease. */
  #leaseCheckAt?: number;
  /**
   * When the alarm next checks the browser sessions behind this object's
   * sockets (auth/session-sockets.ts). Memory only: every alarm runs the
   * check, so a wake that lost it loses nothing.
   */
  #sessionCheckAt?: number;
  #terminalResetRequired = false;
  /**
   * Until when the daemon's own release swap (`update-status: applying`)
   * explains a closed socket: attached browsers are reattached silently.
   */
  #plannedHandoffUntil?: number;
  readonly #readinessWaiters = new Set<() => void>();
  readonly #terminalWaiters = new Set<(state: DxdTerminalHeartbeat) => void>();
  readonly #pendingRequests = new Map<string, PendingDaemonRequest>();
  /** Orb plugin calls in flight, each with its Worker’s capabilities. */
  readonly #orbCapabilities = new OrbCapabilityRelay();
  #orbUsageBatch: OrbUsageBatch | undefined;
  /** Orb plugin usage, batched here and flushed once a minute. */
  get #orbUsage() {
    this.#orbUsageBatch ??= new OrbUsageBatch({
      storage: this.ctx.storage,
      db: () => this.env.DB,
      waitUntil: (promise) => this.ctx.waitUntil(promise),
    });
    return this.#orbUsageBatch;
  }
  readonly #filesRootSnapshotVersions = new Map<string, string>();
  readonly #pendingWorkloadIdentityRequests = new Set<string>();
  #observingChanges?: Promise<void>;
  #changesObserved = false;
  /** A Thread's Changes source is immutable once it exists. */
  #changesSource?: ThreadChangesSource;
  /** Last fingerprint seen in D1 or published here; `null` = no capture yet. */
  #changesFingerprint?: string | null;
  /** The latest resident dirty mark; publication must not overtake it. */
  #changesMarked: Promise<void> = Promise.resolve();
  /** The capture lease the next candidate publishes under. */
  #heldCapture?: ThreadChangesCaptureLease;
  /**
   * The latest Changes refresh that arrived before the daemon was ready; it
   * is sent once the daemon is. One is enough: a newer one supersedes it.
   */
  #pendingChangesRefresh?: string;
  /** Candidates publish one at a time, so they never contend for the lease. */
  #publishingChanges: Promise<void> = Promise.resolve();
  /** The resident Core last saw become ready, and when. */
  readonly #residentReady = new Map<ThreadTerminalId, ResidentReadyMarker>();
  /**
   * When the workspace's processes last started, from the latest daemon
   * activation; only providers whose pause restarts processes report it.
   */
  #processesStartedAt?: number;
  /** When the Orb ran, for Settings → Usage → Orb (`orb-usage/runs.ts`). */
  #orbRuns: OrbRuns = NO_ORB_RUNS;
  #orbMetricSamples: OrbMetricSamples | undefined;

  #orbMetrics() {
    this.#orbMetricSamples ??= new OrbMetricSamples(this.ctx.storage.sql);
    return this.#orbMetricSamples;
  }

  /** Writes to `orb_running`, in the order the runs changed. */
  #orbRunningWrites: Promise<void> = Promise.resolve();

  /**
   * Mirrors the open run into D1's `orb_running`, which the deployment's
   * admin lists: marked while a run is open, cleared once it ends. Off the
   * request path; writes keep their order, so an end followed by a new start
   * leaves the new start.
   */
  #syncOrbRunning(threadId: string) {
    const db = this.env.DB;
    if (db === undefined) return;
    const since = this.#orbRuns.since;
    const write = this.#orbRunningWrites
      .then(() =>
        since === undefined
          ? clearOrbRunning(db, threadId)
          : markOrbRunning(db, threadId, since),
      )
      .then(
        () => undefined,
        (error: unknown) => {
          threadDaemonLogger.warn("Running Orb could not be recorded.", {
            event: "orb_running_record_failed",
            threadId,
            error: error instanceof Error ? error.message : String(error),
          });
        },
      );
    this.#orbRunningWrites = write;
    this.ctx.waitUntil(write);
  }

  /**
   * Ends the open Orb run at `at` and records it as one of the Thread's Orb
   * sessions (its Cost & Usage), after the response, off the request path.
   */
  #endOrbRun(threadId: string, at: number, now: number) {
    const since = this.#orbRuns.since;
    this.#orbRuns = orbRunEnded(this.#orbRuns, at, now);
    if (since === undefined || this.env.DB === undefined) return;
    this.#syncOrbRunning(threadId);
    const db = this.env.DB;
    this.ctx.waitUntil(
      recordOrbSession(
        db,
        this.env.DX_RUNNER_PROFILE_CATALOG,
        registeredOrbBilling(this.env),
        {
          threadId,
          startedAt: since,
          endedAt: Math.max(since, at),
        },
      ).catch((error: unknown) => {
        threadDaemonLogger.warn("Orb session could not be recorded.", {
          event: "orb_session_record_failed",
          threadId,
          error: error instanceof Error ? error.message : String(error),
        });
      }),
    );
  }

  constructor(ctx: DurableObjectState, env: Bindings) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.#authority = await ctx.storage.get<DaemonAuthority>(
        AUTHORITY_STORAGE_KEY,
      );
      this.#pluginOrb =
        (await ctx.storage.get<boolean>(PLUGIN_ORB_STORAGE_KEY)) === true;
      this.#mintedKeyHashes = await ctx.storage.get<ReadonlyArray<string>>(
        MINTED_KEY_HASHES_STORAGE_KEY,
      );
      this.#orbRuns =
        (await ctx.storage.get<OrbRuns>(ORB_RUNS_STORAGE_KEY)) ?? NO_ORB_RUNS;
      this.#lastPersistedHeartbeatAt = this.#authority?.lastSeen;
      const storedEnvironmentGeneration = await ctx.storage.get<number>(
        ENVIRONMENT_GENERATION_STORAGE_KEY,
      );
      if (
        Number.isSafeInteger(storedEnvironmentGeneration) &&
        (storedEnvironmentGeneration as number) >= 1
      )
        this.#nextEnvironmentGeneration = storedEnvironmentGeneration as number;
      const storedAppliedEnvironment = Schema.decodeUnknownOption(
        AppliedEnvironmentMarker,
      )(await ctx.storage.get(APPLIED_ENVIRONMENT_STORAGE_KEY));
      this.#appliedEnvironment = Option.isSome(storedAppliedEnvironment)
        ? storedAppliedEnvironment.value
        : undefined;
      const storedResidentReady = Schema.decodeUnknownOption(
        ResidentReadyMarker,
      )(await ctx.storage.get(RESIDENT_READY_STORAGE_KEY));
      if (Option.isSome(storedResidentReady))
        this.#residentReady.set("default", storedResidentReady.value);
      // Keys are checked one by one: a Record keyed by the Terminal id
      // schema never decodes.
      const storedOthers = Schema.decodeUnknownOption(
        Schema.Record(Schema.String, ResidentReadyMarker),
      )(await ctx.storage.get(OTHER_RESIDENT_READY_STORAGE_KEY));
      if (Option.isSome(storedOthers))
        for (const [key, marker] of Object.entries(storedOthers.value)) {
          const terminal = Schema.decodeUnknownOption(ThreadTerminalIdSchema)(
            key,
          );
          if (Option.isSome(terminal) && terminal.value !== "default")
            this.#residentReady.set(terminal.value, marker);
        }
      const pendingCloses = Schema.decodeUnknownOption(
        Schema.Array(ThreadTerminalIdSchema),
      )(await ctx.storage.get(PENDING_TERMINAL_CLOSES_STORAGE_KEY));
      if (Option.isSome(pendingCloses))
        this.#pendingTerminalCloses = pendingCloses.value;
      let authority = this.#authority;
      const expectedAuthority = authority;
      const daemonSocket =
        expectedAuthority === undefined
          ? undefined
          : ctx.getWebSockets().find((candidate) => {
              const daemon = candidate.deserializeAttachment() as
                | DaemonAttachment
                | undefined;
              return (
                daemon?.kind === "daemon" &&
                daemon.generation === expectedAuthority.generation &&
                daemon.nonce === expectedAuthority.attachmentNonce
              );
            });
      const daemonAttachment = daemonSocket?.deserializeAttachment() as
        | DaemonAttachment
        | undefined;
      if (
        authority?.lastSeen !== undefined &&
        daemonSocket !== undefined &&
        Date.now() - authority.lastSeen <=
          DXD_HEARTBEAT_LEASE_MS + HEARTBEAT_PERSIST_INTERVAL_MS
      ) {
        authority = { ...authority, lastSeen: Date.now() };
        this.#authority = authority;
      }
      const marker = this.#appliedEnvironment;
      if (
        authority?.attachmentNonce !== undefined &&
        authority.lastSeen !== undefined &&
        Date.now() - authority.lastSeen <= DXD_HEARTBEAT_LEASE_MS &&
        daemonAttachment?.terminal !== undefined &&
        marker?.daemonGeneration === authority.generation &&
        marker.connectionNonce === authority.attachmentNonce
      ) {
        try {
          const currentRevision = await Effect.runPromise(
            resolveExecutionEnvironmentRevision(env, authority.threadId),
          );
          if (
            executionEnvironmentRevisionsEqual(
              marker.revisions,
              currentRevision,
            )
          ) {
            this.#environmentReady = true;
            this.#terminalHeartbeat = daemonAttachment.terminal;
            this.#otherTerminalHeartbeats = daemonAttachment.terminals ?? [];
          }
        } catch {
          // A wake without a current revision proof must reactivate normally.
        }
      }
      if (!this.#environmentReady && this.#appliedEnvironment !== undefined) {
        this.#appliedEnvironment = undefined;
        await ctx.storage.delete(APPLIED_ENVIRONMENT_STORAGE_KEY);
      }
      const daemonLive =
        authority?.lastSeen !== undefined &&
        daemonSocket !== undefined &&
        Date.now() - authority.lastSeen <= DXD_HEARTBEAT_LEASE_MS;
      let restoredWhilePaused = false;
      for (const socket of ctx.getWebSockets()) {
        const attachment = socket.deserializeAttachment() as
          | SocketAttachment
          | undefined;
        if (attachment?.kind !== "resident-browser") continue;
        const terminalId = attachment.terminalId ?? "default";
        const transport = this.#residentTransport(
          attachment.threadId,
          terminalId,
          () => {},
          socket,
          attachment.session,
        );
        if (attachment.terminal.requested && !daemonLive) {
          // Paused or gone: an immediate reconnect would make a retained,
          // hidden Terminal wake the workspace. Wait for the daemon instead.
          if (
            this.#terminals.restore(
              terminalId,
              socket,
              attachment.terminal,
              transport,
              true,
            )
          )
            restoredWhilePaused = true;
          else this.#closeResidentBrowserForPause(socket);
          continue;
        }
        const daemonConnected =
          authority !== undefined && daemonSocket !== undefined;
        const fenced =
          !attachment.terminal.requested ||
          (authority !== undefined &&
            authority.threadId === attachment.threadId &&
            authority.generation === attachment.daemonGeneration &&
            authority.release === DXD_RELEASE &&
            authority.protocolMajor === DXD_PROTOCOL_MAJOR &&
            authority.terminalVersion === DXD_TERMINAL_VERSION &&
            authority.workloadIdentityVersion ===
              DXD_WORKLOAD_IDENTITY_VERSION &&
            authority.attachmentNonce !== undefined &&
            authority.attachmentNonce === attachment.nonce &&
            authority.lastSeen !== undefined &&
            Date.now() - authority.lastSeen <= DXD_HEARTBEAT_LEASE_MS &&
            daemonConnected);
        if (
          !fenced ||
          !this.#terminals.restore(
            terminalId,
            socket,
            attachment.terminal,
            transport,
          )
        )
          this.#closeResidentBrowserForReconnect(socket);
      }
      // A lost connection is known: tell the restored attachments now.
      if (restoredWhilePaused && authority?.attachmentNonce === undefined)
        this.#terminals.workspacePaused();
    });
  }

  fetch(request: Request): Promise<Response> {
    return traceInvocation("ThreadExecutionObject.fetch", request, () =>
      this.#fetch(request),
    );
  }

  /**
   * The Orb plugin host: one `plugin.invoke`,
   * `plugin.status`, or `plugin.stop` for this Thread’s Orb. An invoke wakes
   * the Orb, waits for a daemon that runs plugin processes, and relays the
   * process’s capability calls to `capabilities` (the calling Worker’s
   * PluginHost) until it answers. Status and stop never wake the Orb.
   */
  /**
   * A plugin Orb's service supervisor (plugins/services/host.ts): one
   * `service.*` operation. `service.ensure` and `service.call` wake the Orb
   * (creating it the first time) and wait for a daemon that supervises
   * services; `service.status`, `service.logs`, and `service.stop` never
   * wake it. The first call marks this object as a plugin Orb's.
   */
  async pluginService(
    orbId: string,
    operation: { readonly operation: string } & Record<string, unknown>,
    timeoutMs: number,
  ): Promise<
    | { readonly kind: "result"; readonly value: unknown }
    | {
        readonly kind: "daemon";
        readonly outcome: "known" | "unknown" | "outdated" | "asleep";
      }
  > {
    const id = Schema.decodeUnknownOption(ThreadId)(orbId);
    if (Option.isNone(id)) return { kind: "daemon", outcome: "known" };
    if (!this.#pluginOrb) {
      this.#pluginOrb = true;
      await this.ctx.storage.put(PLUGIN_ORB_STORAGE_KEY, true);
    }
    const wakes =
      operation.operation === "service.ensure" ||
      operation.operation === "service.call";
    if (wakes) {
      if (!(await this.#activateWithRetry(id.value)).ok)
        return { kind: "daemon", outcome: "known" };
      const updateDeadline = Date.now() + STORAGE_DAEMON_UPDATE_WAIT_MS;
      while (
        this.#authority?.threadId === id.value &&
        this.#authority.serviceHost !== true &&
        Date.now() < updateDeadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        if (
          this.#currentDaemonSocket() === undefined &&
          !(await this.#activateWithRetry(id.value)).ok
        )
          return { kind: "daemon", outcome: "known" };
      }
    } else if (
      this.#authority?.threadId !== id.value ||
      this.#currentDaemonSocket() === undefined
    )
      return { kind: "daemon", outcome: "asleep" };
    const current = this.#authority;
    if (current?.threadId !== id.value)
      return { kind: "daemon", outcome: "known" };
    if (current.serviceHost !== true)
      return { kind: "daemon", outcome: "outdated" };
    // A call keeps the Orb awake while it runs, as an MCP request does.
    const recordActivity = () =>
      this.#workspaces
        .recordResidentTerminalInput(id.value)
        .catch(() => undefined);
    let activity: ReturnType<typeof setInterval> | undefined;
    if (wakes) {
      await recordActivity();
      activity = setInterval(
        () => void recordActivity(),
        STORAGE_TRANSFER_ACTIVITY_MS,
      );
    }
    try {
      const response = await this.#dispatchDaemonOperation(
        current,
        operation as unknown as DxdOperation,
        DXD_MAX_REQUEST_FRAME_BYTES,
        timeoutMs,
      );
      if (!response.ok) {
        const failure = (await response.json().catch(() => undefined)) as
          | { outcome?: "known" | "unknown" }
          | undefined;
        return {
          kind: "daemon",
          outcome: failure?.outcome === "unknown" ? "unknown" : "known",
        };
      }
      return { kind: "result", value: await response.json() };
    } finally {
      if (activity !== undefined) clearInterval(activity);
    }
  }

  /** Keeps a plugin Orb awake for `keepRunning` services (the minute sweep). */
  async keepPluginOrbAwake(orbId: string): Promise<boolean> {
    const id = Schema.decodeUnknownOption(ThreadId)(orbId);
    if (Option.isNone(id) || !this.#pluginOrb) return false;
    if (
      this.#authority?.threadId !== id.value ||
      this.#currentDaemonSocket() === undefined
    )
      return false;
    await this.#workspaces
      .recordResidentTerminalInput(id.value)
      .catch(() => undefined);
    return true;
  }

  async orbPlugin(
    threadId: string,
    raw: unknown,
    capabilities?: OrbCapabilityTarget,
    billing?: OrbUsageBilling,
  ): Promise<
    | DxdPluginResult
    | {
        readonly kind: "daemon";
        readonly outcome: "known" | "unknown" | "outdated" | "invalid";
      }
  > {
    const id = Schema.decodeUnknownOption(ThreadId)(threadId);
    if (Option.isNone(id)) return { kind: "daemon", outcome: "known" };
    const invoke = Schema.decodeUnknownOption(DxdPluginInvokeOperation)(raw, {
      onExcessProperty: "error",
    });
    const other = Option.isSome(invoke)
      ? Option.none()
      : Schema.decodeUnknownOption(
          Schema.Union([DxdPluginStatusOperation, DxdPluginStopOperation]),
        )(raw, { onExcessProperty: "error" });
    if (Option.isNone(invoke) && Option.isNone(other))
      return { kind: "daemon", outcome: "invalid" };
    // Orb calls may run for minutes; they must never take every shared
    // daemon request slot from Files, Changes, and MCP.
    if (
      Option.isSome(invoke) &&
      this.#orbCapabilities.size >= MAX_CONCURRENT_ORB_PLUGIN_CALLS
    )
      return {
        kind: "unavailable",
        reason: "busy",
        message: `At most ${MAX_CONCURRENT_ORB_PLUGIN_CALLS} plugin calls run in an Orb at once; try again shortly.`,
      };
    if (Option.isSome(invoke)) {
      if (!(await this.#activateWithRetry(id.value)).ok)
        return { kind: "daemon", outcome: "known" };
      // A daemon that just woke may still be updating itself, as for MCP.
      const updateDeadline = Date.now() + STORAGE_DAEMON_UPDATE_WAIT_MS;
      while (
        this.#authority?.threadId === id.value &&
        this.#authority.pluginHost !== true &&
        Date.now() < updateDeadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        if (
          this.#currentDaemonSocket() === undefined &&
          !(await this.#activateWithRetry(id.value)).ok
        )
          return { kind: "daemon", outcome: "known" };
      }
    } else if (
      this.#authority?.threadId !== id.value ||
      this.#currentDaemonSocket() === undefined
    )
      // Asleep or gone: nothing of the plugin runs, and asking must not wake it.
      return Option.getOrThrow(other).operation === "plugin.stop"
        ? { kind: "stopped", count: 0 }
        : { kind: "status", state: "cold", since: Date.now() };
    const current = this.#authority;
    if (current?.threadId !== id.value)
      return { kind: "daemon", outcome: "known" };
    if (
      current.pluginHost !== true ||
      (Option.isSome(invoke) &&
        invoke.value.process.folder !== undefined &&
        current.pluginDrafts !== true)
    )
      return { kind: "daemon", outcome: "outdated" };
    const socket = this.#currentDaemonSocket();
    if (socket === undefined) return { kind: "daemon", outcome: "known" };
    const operation = Option.isSome(invoke)
      ? invoke.value
      : Option.getOrThrow(other);
    const requestId = randomBase64Url(18);
    const started = Date.now();
    const close =
      Option.isSome(invoke) && capabilities !== undefined
        ? this.#orbCapabilities.open(requestId, {
            socket,
            generation: current.generation,
            target: capabilities,
          })
        : () => undefined;
    // A running call keeps the Orb awake, as an MCP request does.
    const recordActivity = () =>
      this.#workspaces
        .recordResidentTerminalInput(id.value)
        .catch(() => undefined);
    let activity: ReturnType<typeof setInterval> | undefined;
    if (Option.isSome(invoke)) {
      await recordActivity();
      activity = setInterval(
        () => void recordActivity(),
        STORAGE_TRANSFER_ACTIVITY_MS,
      );
    }
    try {
      const response = await this.#dispatchDaemonOperation(
        current,
        operation,
        DXD_MAX_REQUEST_FRAME_BYTES,
        Option.isSome(invoke)
          ? DXD_PLUGIN_START_TIMEOUT_MS + invoke.value.timeoutMs + 10_000
          : 15_000,
        requestId,
      );
      if (!response.ok) {
        const failure = (await response.json().catch(() => undefined)) as
          | { outcome?: "known" | "unknown" }
          | undefined;
        return {
          kind: "daemon",
          outcome: failure?.outcome === "unknown" ? "unknown" : "known",
        };
      }
      const result = (await response.json()) as DxdPluginResult;
      // "Send the runtime" is dx's own handshake, not a plugin call.
      const handshake =
        result.kind === "unavailable" && result.reason === "runtime";
      if (Option.isSome(invoke) && billing !== undefined && !handshake)
        this.#orbUsage.record(
          billing,
          result.kind === "result" ? "success" : "error",
          started,
          Date.now(),
        );
      if (Option.isNone(invoke) && operation.operation === "plugin.stop")
        this.ctx.waitUntil(this.#orbUsage.flush("stopped"));
      return result;
    } finally {
      close();
      if (activity !== undefined) clearInterval(activity);
    }
  }

  async #fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    // A new Thread wakes this object early; see initial-objects.ts.
    if (path === WARM_PATH && request.method === "GET") return warmResponse();
    if (path === "/daemon/activate") return this.#activate(request);
    if (path === "/daemon/request") return this.#requestDaemon(request);
    if (path === "/daemon/drain") return this.#drainDaemon(request);
    if (path === "/daemon/socket") return this.#acceptDaemon(request);
    if (path === "/daemon/attachment")
      return this.#serveDaemonAttachment(request);
    if (path === "/daemon/storage") return this.#serveDaemonStorage(request);
    if (path === "/daemon/plugin-draft")
      return this.#serveDaemonPluginDraft(request);
    if (path === "/environment/refresh")
      return this.#refreshEnvironment(request);
    if (path === "/changes/refresh") return this.#queueChangesRefresh(request);
    if (path === "/changes/events") return this.#acceptChangesObserver(request);
    if (
      path === "/proxy/http" ||
      path === "/proxy/websocket" ||
      path === "/proxy/ports"
    )
      return this.#proxy(request, path);
    if (path === "/proxy/public-revoked")
      return this.#closePublicPortal(request);
    if (path === "/desktop/windows") return this.#serveDesktopWindows(request);
    if (path === "/orb/memory" || path === "/orb/memory/stop")
      return this.#serveOrbMemory(request, path);
    if (path === "/orb/disk" || path === "/orb/disk/delete")
      return this.#serveOrbDisk(request, path);
    if (path === "/orb/usage") return this.#serveOrbUsage(request);
    if (path === "/orb/metrics") {
      if (request.method !== "GET") return new Response(null, { status: 405 });
      return Response.json(this.#orbMetrics().read());
    }
    if (path === "/storage/transfer") return this.#transferStorage(request);
    if (path === "/mcp/request") return this.#requestMcp(request);
    if (path === "/sandbox/ready") return this.#sandboxReadiness(request);
    if (path === "/sandbox/request") return this.#requestSandbox(request);
    if (path === "/terminal/close") return this.#closeTerminal(request);
    if (path === "/diagnostics") return this.#diagnostics(request);
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
      return new Response(null, { status: 404 });
    const threadId = Schema.decodeUnknownOption(ThreadId)(
      request.headers.get("x-dx-thread-id"),
    );
    if (Option.isNone(threadId)) return new Response(null, { status: 404 });
    const requestId = Schema.decodeUnknownOption(StartupRequestId)(
      request.headers.get("x-dx-request-id"),
    );
    const startedAt = boundedTimestamp(request.headers.get("x-dx-started-at"));
    const admittedDuration = boundedDuration(
      request.headers.get("x-dx-admitted-duration"),
    );
    const authenticatedDuration = boundedDuration(
      request.headers.get("x-dx-authenticated-duration"),
    );
    const authorizedDuration = boundedDuration(
      request.headers.get("x-dx-authorized-duration"),
    );
    if (
      Option.isNone(requestId) ||
      startedAt === undefined ||
      authenticatedDuration === undefined ||
      authorizedDuration === undefined ||
      admittedDuration === undefined ||
      authenticatedDuration > authorizedDuration ||
      authorizedDuration > admittedDuration
    )
      return new Response(null, { status: 404 });
    if (request.headers.get("x-dx-terminal-route") !== "resident")
      return new Response(null, { status: 404 });
    const terminalId = Schema.decodeUnknownOption(ThreadTerminalIdSchema)(
      request.headers.get("x-dx-terminal-id") ?? "default",
    );
    if (Option.isNone(terminalId)) return new Response(null, { status: 404 });
    const correlation = Schema.decodeUnknownSync(StartupTraceCorrelation)({
      journey: "terminal",
      requestId: requestId.value,
      threadId: threadId.value,
    });
    const initialObservations = [
      startupObservation(correlation, "request_received", startedAt, startedAt),
      startupObservation(
        correlation,
        "authenticated",
        startedAt,
        startedAt + authenticatedDuration,
      ),
      startupObservation(
        correlation,
        "thread_authorized",
        startedAt,
        startedAt + authorizedDuration,
      ),
      startupObservation(
        correlation,
        "websocket_admitted",
        startedAt,
        startedAt + admittedDuration,
      ),
      startupObservation(correlation, "durable_object_reached", startedAt),
    ];
    const observed = new Set(initialObservations.map(({ phase }) => phase));
    let delivery = recordStartupPhases(this.env.DB, initialObservations);
    this.ctx.waitUntil(delivery);
    const record = (
      phase: ThreadTerminalServerPhase,
      outcome: "reached" | "failed" = "reached",
    ) => {
      if (observed.has(phase)) return;
      const observation = startupObservation(
        correlation,
        phase,
        startedAt,
        Date.now(),
        { outcome },
      );
      observed.add(phase);
      delivery = delivery.then(() =>
        recordStartupPhases(this.env.DB, [observation]),
      );
      this.ctx.waitUntil(delivery);
    };

    const session = readBrowserSessionHeaders(request.headers);
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    this.#terminals.attach(
      terminalId.value,
      server,
      this.#residentTransport(
        threadId.value,
        terminalId.value,
        record,
        server,
        session,
      ),
      false,
    );
    if (session !== undefined) await this.#watchSessions();
    return new Response(null, {
      status: 101,
      webSocket: client,
      headers: {
        "Server-Timing": startupServerTiming(initialObservations),
        "Sec-WebSocket-Protocol": THREAD_TERMINAL_SUBPROTOCOL,
      },
    });
  }

  alarm() {
    return traceInvocation("ThreadExecutionObject.alarm", undefined, () =>
      this.#alarm(),
    );
  }

  async #alarm() {
    const now = Date.now();
    this.#leaseCheckAt = undefined;
    await this.#enforceSessions();
    const expired = await this.#expiredDaemonSocket(now);
    if (expired !== undefined) await this.#loseDaemonConnection(expired, true);
    const attempt = await this.#readDaemonActivationAttempt();
    let attemptCheckAt: number | undefined;
    if (attempt !== undefined) {
      if (Date.now() < attempt.deadlineAt)
        attemptCheckAt = attempt.deadlineAt + 1_000;
      else if (
        this.#activation !== undefined &&
        this.#activation.id === attempt.activationId
      )
        attemptCheckAt = Date.now() + 30_000;
      else {
        await Promise.all(
          attempt.submissions.map((observation) =>
            this.#recordDaemonActivationFailure(attempt, observation),
          ),
        );
        await this.ctx.storage.delete(ACTIVATION_ATTEMPT_STORAGE_KEY);
      }
    }
    if (
      attemptCheckAt === undefined &&
      this.#leaseCheckAt === undefined &&
      this.#sessionCheckAt === undefined
    )
      await this.ctx.storage.deleteAlarm();
    else
      await this.ctx.storage.setAlarm(
        Math.min(
          ...[attemptCheckAt, this.#leaseCheckAt, this.#sessionCheckAt].filter(
            (value): value is number => value !== undefined,
          ),
        ),
      );
  }

  /**
   * Closes the browser sockets whose session ended, and keeps checking while
   * any socket still has a session. A failed read keeps the sockets and
   * checks again.
   */
  async #enforceSessions() {
    this.#sessionCheckAt = undefined;
    const db = this.env.DB;
    if (db === undefined) return;
    let watching = true;
    try {
      watching = await enforceBrowserSessions(db, this.ctx.getWebSockets(), {
        binding: (socket) => this.#browserSessionOf(socket),
        renew: (socket, expiresAt) => {
          const attachment = socket.deserializeAttachment() as
            | SocketAttachment
            | undefined;
          if (attachment === undefined || attachment.kind === "daemon") return;
          if (attachment.session === undefined) return;
          socket.serializeAttachment({
            ...attachment,
            session: { ...attachment.session, expiresAt },
          });
        },
        end: (socket) => {
          const attachment = socket.deserializeAttachment() as
            | SocketAttachment
            | undefined;
          if (attachment?.kind === "resident-browser")
            this.#terminals.endSession(socket, SESSION_ENDED_CLOSE_CODE);
          else if (attachment?.kind === "proxy-browser")
            this.#proxyRelay.endSession(socket, attachment);
          else closeForEndedSession(socket);
        },
      });
    } catch {
      threadDaemonLogger.warn("Browser session check failed.", {
        event: "browser_session_check_failed",
      });
    }
    if (watching)
      this.#sessionCheckAt = Date.now() + sessionSocketCheckMs(this.env);
  }

  #browserSessionOf(socket: WebSocket) {
    const attachment = socket.deserializeAttachment() as
      | SocketAttachment
      | undefined;
    return attachment === undefined || attachment.kind === "daemon"
      ? undefined
      : attachment.session;
  }

  /** Starts checking sessions after accepting a socket that has one. */
  async #watchSessions() {
    if (this.#sessionCheckAt !== undefined) return;
    this.#sessionCheckAt = Date.now() + sessionSocketCheckMs(this.env);
    await this.#scheduleAlarm().catch(() => undefined);
  }

  /**
   * Whether the Orb runs, when it paused, and how long it ran in the last
   * 24 hours, from this object's own record. Reads nothing from the Orb.
   */
  async #serveOrbUsage(request: Request) {
    if (request.method !== "GET") return new Response(null, { status: 405 });
    const now = Date.now();
    const live = this.#isTransportReady(now) && this.#isHeartbeatFresh(now);
    if (live && this.#orbRuns.since === undefined) {
      // Connected before this record existed: count from now.
      this.#orbRuns = orbRunStarted(this.#orbRuns, now);
      if (this.#authority !== undefined)
        this.#syncOrbRunning(this.#authority.threadId);
      await this.ctx.storage.put(ORB_RUNS_STORAGE_KEY, this.#orbRuns);
    }
    return Response.json(
      summarizeOrbRuns(
        this.#orbRuns,
        now,
        live,
        this.#lastHeartbeatAt ?? this.#authority?.lastSeen,
      ),
    );
  }

  /**
   * The Desktop's windows for an already authorized caller: a listing, or
   * opening or focusing one, relayed only to a live daemon. None wakes a
   * paused workspace.
   */
  #serveDesktopWindows(request: Request) {
    const threadId = Schema.decodeUnknownOption(ThreadId)(
      request.headers.get("x-dx-thread-id"),
    );
    if (Option.isNone(threadId)) return new Response(null, { status: 404 });
    const authority = this.#authority;
    return serveDesktopWindows(request, threadId.value, {
      threadId: authority?.threadId,
      running: this.#isTransportReady() && this.#isHeartbeatFresh(),
      desktop: authority?.desktop === true,
      dispatch: (operation, timeoutMs) =>
        authority === undefined
          ? Promise.resolve(daemonFailureResponse("known"))
          : this.#dispatchDaemonOperation(
              authority,
              operation,
              DXD_MAX_REQUEST_FRAME_BYTES,
              timeoutMs,
            ),
    });
  }

  /**
   * Orb memory for an already authorized caller: a snapshot or a stop,
   * relayed only to a live daemon. Neither wakes a paused workspace nor
   * renews its inactivity deadline.
   */
  #serveOrbMemory(request: Request, path: "/orb/memory" | "/orb/memory/stop") {
    const threadId = Schema.decodeUnknownOption(ThreadId)(
      request.headers.get("x-dx-thread-id"),
    );
    if (Option.isNone(threadId)) return new Response(null, { status: 404 });
    const authority = this.#authority;
    return serveOrbMemory(request, path, threadId.value, {
      threadId: authority?.threadId,
      running: this.#isTransportReady() && this.#isHeartbeatFresh(),
      memory: authority?.memory === true,
      dispatch: (operation) =>
        authority === undefined
          ? Promise.resolve(daemonFailureResponse("known"))
          : this.#dispatchDaemonOperation(
              authority,
              operation,
              DXD_MAX_REQUEST_FRAME_BYTES,
              DAEMON_REQUEST_TIMEOUT_MS,
            ),
    });
  }

  /**
   * Move files between this Thread's Orb and Thread storage for the agent's
   * thread file tools (`thread-storage/agent-tools.ts`), after they have
   * authorized the call. Wakes a paused Orb, waits for a daemon that has
   * not yet updated to one that serves storage, and counts as workspace
   * activity while it runs. The daemon moves the bytes straight to or from
   * R2; only its JSON answer passes through here.
   */
  async #transferStorage(request: Request): Promise<Response> {
    if (
      request.method !== "POST" ||
      request.headers.get("x-dx-storage-transfer") !== "1"
    )
      return new Response(null, { status: 404 });
    const threadId = Schema.decodeUnknownOption(ThreadId)(
      request.headers.get("x-dx-thread-id"),
    );
    if (Option.isNone(threadId)) return new Response(null, { status: 404 });
    let operation: DxdStorageOperation;
    try {
      operation = Schema.decodeUnknownSync(DxdStorageOperation)(
        await request.json(),
        { onExcessProperty: "error" },
      );
    } catch {
      return new Response(null, { status: 400 });
    }
    if (!(await this.#activateWithRetry(threadId.value)).ok)
      return daemonFailureResponse("known");
    // An older daemon was admitted and asked to update itself; its
    // successor registers with the `storage` capability.
    const updateDeadline = Date.now() + STORAGE_DAEMON_UPDATE_WAIT_MS;
    while (
      this.#authority?.threadId === threadId.value &&
      this.#authority.storage !== true &&
      Date.now() < updateDeadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      if (
        this.#currentDaemonSocket() === undefined &&
        !(await this.#activateWithRetry(threadId.value)).ok
      )
        return daemonFailureResponse("known");
    }
    const current = this.#authority;
    if (current?.threadId !== threadId.value)
      return daemonFailureResponse("known");
    if (current.storage !== true)
      return Response.json(
        { kind: "unavailable", reason: "outdated" },
        { status: 409 },
      );
    const recordActivity = () =>
      this.#workspaces
        .recordResidentTerminalInput(threadId.value)
        .catch(() => undefined);
    await recordActivity();
    const activity = setInterval(
      () => void recordActivity(),
      STORAGE_TRANSFER_ACTIVITY_MS,
    );
    try {
      return await this.#dispatchDaemonOperation(
        current,
        operation,
        DXD_MAX_REQUEST_FRAME_BYTES,
        STORAGE_TRANSFER_TIMEOUT_MS,
      );
    } finally {
      clearInterval(activity);
    }
  }

  /**
   * Relay one request to a plugin's local MCP server for an already
   * authorized caller (`plugins/code/local-mcp.ts`): wake the Orb, wait for
   * an older daemon to update to one with the `mcp` capability, and count
   * the call as workspace activity while dxd starts the server and answers.
   */
  async #requestMcp(request: Request): Promise<Response> {
    if (
      request.method !== "POST" ||
      request.headers.get("x-dx-mcp-request") !== "1"
    )
      return new Response(null, { status: 404 });
    const threadId = Schema.decodeUnknownOption(ThreadId)(
      request.headers.get("x-dx-thread-id"),
    );
    if (Option.isNone(threadId)) return new Response(null, { status: 404 });
    let operation: DxdMcpRequestOperation;
    try {
      operation = Schema.decodeUnknownSync(DxdMcpRequestOperation)(
        await request.json(),
        { onExcessProperty: "error" },
      );
    } catch {
      return new Response(null, { status: 400 });
    }
    if (!(await this.#activateWithRetry(threadId.value)).ok)
      return daemonFailureResponse("known");
    const updateDeadline = Date.now() + STORAGE_DAEMON_UPDATE_WAIT_MS;
    while (
      this.#authority?.threadId === threadId.value &&
      this.#authority.mcp !== true &&
      Date.now() < updateDeadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      if (
        this.#currentDaemonSocket() === undefined &&
        !(await this.#activateWithRetry(threadId.value)).ok
      )
        return daemonFailureResponse("known");
    }
    const current = this.#authority;
    if (current?.threadId !== threadId.value)
      return daemonFailureResponse("known");
    if (current.mcp !== true)
      return Response.json(
        { kind: "unavailable", reason: "outdated" },
        { status: 409 },
      );
    const recordActivity = () =>
      this.#workspaces
        .recordResidentTerminalInput(threadId.value)
        .catch(() => undefined);
    await recordActivity();
    const activity = setInterval(
      () => void recordActivity(),
      STORAGE_TRANSFER_ACTIVITY_MS,
    );
    try {
      return await this.#dispatchDaemonOperation(
        current,
        operation,
        DXD_MAX_REQUEST_FRAME_BYTES,
        // dxd may start the server (up to its start limit) before the call.
        DXD_MCP_START_TIMEOUT_MS + operation.timeoutMs + 10_000,
      );
    } finally {
      clearInterval(activity);
    }
  }

  /** A transport that answers now: registered, current, and heard lately. */
  #sandboxTransportLive(threadId: ThreadId) {
    return (
      this.#authority?.threadId === threadId &&
      this.#isTransportReady() &&
      this.#isHeartbeatFresh()
    );
  }

  /**
   * Whether the agent's next sandbox may take the dxd workspace route
   * (`execution/guest/dxd-guest-client.ts`): wakes the transport and waits
   * up to the caller's bound for a daemon with the `sandbox` capability,
   * including an older one updating itself. Never waits for the
   * environment or `.agents/resume`.
   */
  async #sandboxReadiness(request: Request): Promise<Response> {
    if (
      request.method !== "POST" ||
      request.headers.get("x-dx-sandbox-ready") !== "1"
    )
      return new Response(null, { status: 404 });
    const threadId = Schema.decodeUnknownOption(ThreadId)(
      request.headers.get("x-dx-thread-id"),
    );
    if (Option.isNone(threadId)) return new Response(null, { status: 404 });
    const waitMs = Math.min(
      Math.max(Number(request.headers.get("x-dx-sandbox-wait-ms")) || 0, 0),
      SANDBOX_READY_MAX_WAIT_MS,
    );
    const deadline = Date.now() + waitMs;
    const remaining = () => Math.max(deadline - Date.now(), 0);
    if (!this.#sandboxTransportLive(threadId.value)) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        this.#activateForFilesRead(threadId.value).catch(() => false),
        new Promise((resolve) => {
          timer = setTimeout(resolve, remaining());
        }),
      ]);
      clearTimeout(timer);
      if (!this.#sandboxTransportLive(threadId.value))
        return Response.json({ ready: false, reason: "not-ready" });
    }
    // An older daemon was admitted and asked to update itself; its
    // successor registers with the capability.
    while (
      this.#authority?.threadId === threadId.value &&
      this.#authority.sandbox !== true &&
      remaining() > 0
    )
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(500, remaining())),
      );
    if (!this.#sandboxTransportLive(threadId.value))
      return Response.json({ ready: false, reason: "not-ready" });
    if (this.#authority?.sandbox !== true)
      return Response.json({ ready: false, reason: "outdated" });
    return Response.json({
      ready: true,
      release: this.#authority.daemonRelease ?? null,
    });
  }

  /**
   * One operation of the agent's sandbox on the dxd workspace route, for a
   * caller the agent's own command authorization already admitted. A ready
   * daemon heard lately gets it at once; otherwise this wakes the transport
   * and waits for it, never for the environment. Every sandbox operation is
   * resumable: across a reconnect it is resent, and dxd answers a resend
   * without repeating the work. `sandbox.write` and `sandbox.stage` carry
   * their raw bytes as the body, with the operation in a header.
   */
  async #requestSandbox(request: Request): Promise<Response> {
    if (
      request.method !== "POST" ||
      request.headers.get("x-dx-sandbox-request") !== "1"
    )
      return new Response(null, { status: 404 });
    const threadId = Schema.decodeUnknownOption(ThreadId)(
      request.headers.get("x-dx-thread-id"),
    );
    if (Option.isNone(threadId)) return new Response(null, { status: 404 });
    let operation: DxdSandboxOperation;
    let payload: Uint8Array | undefined;
    try {
      const header = request.headers.get(SANDBOX_OPERATION_HEADER);
      if (header === null) {
        const body = await request.text();
        if (utf8ExceedsBytes(body, DXD_MAX_REQUEST_FRAME_BYTES))
          return new Response(null, { status: 400 });
        operation = Schema.decodeUnknownSync(DxdSandboxOperation)(
          JSON.parse(body),
          { onExcessProperty: "error" },
        );
      } else {
        operation = Schema.decodeUnknownSync(DxdSandboxOperation)(
          JSON.parse(header),
          { onExcessProperty: "error" },
        );
        payload = new Uint8Array(await request.arrayBuffer());
      }
    } catch {
      return new Response(null, { status: 400 });
    }
    if (
      dxdSandboxTakesPayload(operation) !== (payload !== undefined) ||
      (payload?.byteLength ?? 0) > DXD_SANDBOX_MAX_WRITE_BYTES
    )
      return new Response(null, { status: 400 });
    if (
      !this.#sandboxTransportLive(threadId.value) &&
      !(await this.#activateForFilesRead(threadId.value).catch(() => false))
    )
      return daemonFailureResponse("known");
    const authority = this.#authority;
    if (authority?.threadId !== threadId.value)
      return daemonFailureResponse("known");
    if (authority.sandbox !== true)
      return Response.json(
        { kind: "unavailable", reason: "outdated" },
        { status: 409 },
      );
    return this.#dispatchDaemonOperation(
      authority,
      operation,
      DXD_MAX_REQUEST_FRAME_BYTES,
      operation.operation === "sandbox.exec"
        ? operation.timeoutMs + SANDBOX_EXEC_MARGIN_MS
        : SANDBOX_REQUEST_TIMEOUT_MS,
      undefined,
      payload,
    );
  }

  /**
   * Orb disk for an already authorized caller: usage from the last
   * heartbeat, a folder snapshot, or a delete, relayed only to a live
   * daemon. None wakes a paused workspace or renews its inactivity deadline.
   */
  /**
   * What this object holds about its Orb, for a bug report: the daemon's
   * release, capabilities, and liveness, the activation and environment
   * state, the terminal, open sockets by kind, and pending requests. Never
   * the daemon key, its hash, or attachment nonces.
   */
  #diagnostics(request: Request) {
    const threadId = request.headers.get("x-dx-thread-id");
    const authority = this.#authority;
    if (
      threadId === null ||
      (authority !== undefined && authority.threadId !== threadId)
    )
      return new Response(null, { status: 404 });
    const now = Date.now();
    const ago = (at: number | undefined) =>
      at === undefined ? null : Math.max(now - at, 0);
    const until = (at: number | undefined) =>
      at === undefined ? null : at - now;
    const sockets: Record<string, number> = {};
    for (const socket of this.ctx.getWebSockets()) {
      const kind =
        (socket.deserializeAttachment() as { kind?: unknown } | null)?.kind ??
        "unknown";
      const key = typeof kind === "string" ? kind : "unknown";
      sockets[key] = (sockets[key] ?? 0) + 1;
    }
    return Response.json({
      capturedAt: new Date(now).toISOString(),
      daemon:
        authority === undefined
          ? null
          : {
              connected: this.#currentDaemonSocket() !== undefined,
              generation: authority.generation,
              release: authority.release,
              daemonRelease: authority.daemonRelease ?? null,
              protocolMajor: authority.protocolMajor,
              terminalVersion: authority.terminalVersion,
              runtimeProvider: authority.runtimeProvider,
              runtimeAssurance: authority.runtimeAssurance,
              capabilities: {
                proxy: authority.proxy === true,
                memory: authority.memory === true,
                disk: authority.disk === true,
                storage: authority.storage === true,
                mcp: authority.mcp === true,
                chunkAcks: authority.chunkAcks === true,
              },
              lastSeenAgoMs: ago(authority.lastSeen),
              heartbeatAgoMs: ago(this.#lastHeartbeatAt),
            },
      activation:
        this.#activation === undefined
          ? null
          : {
              id: this.#activation.id,
              startedAgoMs: ago(this.#activation.startedAt),
            },
      environment: {
        ready: this.#environmentReady,
        dirty: this.#environmentDirty,
        nextGeneration: this.#nextEnvironmentGeneration,
        applied: this.#appliedEnvironment !== undefined,
      },
      terminal: this.#terminalHeartbeat ?? null,
      terminals: this.#otherTerminalHeartbeats,
      pendingTerminalCloses: this.#pendingTerminalCloses,
      terminalResetRequired: this.#terminalResetRequired,
      disk: this.#orbDiskUsage ?? null,
      processesStartedAgoMs: ago(this.#processesStartedAt),
      plannedHandoffInMs: until(this.#plannedHandoffUntil),
      leaseCheckInMs: until(this.#leaseCheckAt),
      pendingDaemonRequests: this.#pendingRequests.size,
      changesObserved: this.#changesObserved,
      sockets,
    });
  }

  #serveOrbDisk(request: Request, path: "/orb/disk" | "/orb/disk/delete") {
    const threadId = Schema.decodeUnknownOption(ThreadId)(
      request.headers.get("x-dx-thread-id"),
    );
    if (Option.isNone(threadId)) return new Response(null, { status: 404 });
    const authority = this.#authority;
    return serveOrbDisk(request, path, threadId.value, {
      threadId: authority?.threadId,
      running: this.#isTransportReady() && this.#isHeartbeatFresh(),
      disk: authority?.disk === true,
      usage: this.#orbDiskUsage,
      dispatch: (operation) =>
        authority === undefined
          ? Promise.resolve(daemonFailureResponse("known"))
          : this.#dispatchDaemonOperation(
              authority,
              operation,
              DXD_MAX_REQUEST_FRAME_BYTES,
              DAEMON_REQUEST_TIMEOUT_MS,
            ),
    });
  }

  /**
   * The owner made a port private: anonymous visitors' sockets that came
   * through its public link close (portals/routes.ts, #2670).
   */
  #closePublicPortal(request: Request) {
    const threadId = request.headers.get("x-dx-thread-id");
    const port = Number(request.headers.get("x-dx-proxy-port"));
    if (
      request.method !== "POST" ||
      threadId === null ||
      (this.#authority !== undefined &&
        this.#authority.threadId !== threadId) ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65_535
    )
      return new Response(null, { status: 404 });
    this.#proxyRelay.closePublic(port);
    return new Response(null, { status: 204 });
  }

  /**
   * Portal and Desktop traffic for an already authorized caller. A request
   * that may wake (`x-dx-proxy-wake: 1`) goes through the same wake gate as
   * Files reads; one that may not answers `workspace-paused` instead.
   */
  async #proxy(request: Request, path: string): Promise<Response> {
    const threadId = Schema.decodeUnknownOption(ThreadId)(
      request.headers.get("x-dx-thread-id"),
    );
    if (Option.isNone(threadId)) return new Response(null, { status: 404 });
    const wake = request.headers.get("x-dx-proxy-wake") === "1";
    const desktop = request.headers.get("x-dx-proxy-prepare") === "desktop";
    // Only the Portal relay says so; every other caller is a signed-in user.
    const anonymous = request.headers.get("x-dx-proxy-anonymous") === "1";
    const websocket = path === "/proxy/websocket";
    if (
      websocket !==
      (request.headers.get("upgrade")?.toLowerCase() === "websocket")
    )
      return proxyFailure("invalid-request");
    let target = "/";
    let port = 0;
    if (path !== "/proxy/ports") {
      const portHeader = request.headers.get("x-dx-proxy-port") ?? "";
      port = /^[1-9][0-9]{0,4}$/.test(portHeader) ? Number(portHeader) : 0;
      target = request.headers.get("x-dx-proxy-target") ?? "";
      if (
        port < 1 ||
        port > 65_535 ||
        !target.startsWith("/") ||
        target.length > 8_192 ||
        !/^[\x21-\x7e]+$/.test(target)
      )
        return proxyFailure("invalid-request");
      // dx's own ports are never a Portal; only the Desktop route, which
      // alone sets the Desktop flag, reaches its gateway.
      if (
        INTERNAL_GUEST_PORTS.has(port) &&
        !(desktop && port === DESKTOP_GATEWAY_PORT)
      )
        return proxyFailure("invalid-request");
    }
    const available = wake
      ? await this.#activateForFilesRead(threadId.value)
      : this.#authority?.threadId === threadId.value &&
        this.#isTransportReady() &&
        this.#isHeartbeatFresh();
    if (!available)
      return proxyFailure(wake ? "workspace-unavailable" : "workspace-paused");
    const authority = this.#authority;
    if (authority?.threadId !== threadId.value || authority.proxy !== true)
      return proxyFailure("workspace-unavailable");
    if (path === "/proxy/ports") {
      const response = await this.#dispatchDaemonOperation(
        authority,
        { operation: "proxy.ports" },
        DXD_MAX_REQUEST_FRAME_BYTES,
        DAEMON_REQUEST_TIMEOUT_MS,
      );
      if (!response.ok) return proxyFailure("workspace-unavailable");
      const result = Schema.decodeUnknownOption(DxdProxyPortsResult)(
        await response.json(),
        { onExcessProperty: "error" },
      );
      if (Option.isNone(result)) return proxyFailure("workspace-unavailable");
      const [declared, opened] = await Promise.all([
        this.#readThreadServices(authority),
        this.#portalOpenedPorts(),
      ]);
      const exposed = new Map<
        number,
        { port: number; name?: string; declared: boolean }
      >();
      for (const port of opened.keys())
        exposed.set(port, { port, declared: false });
      for (const port of declared?.ports ?? [])
        exposed.set(port, { port, declared: true });
      for (const service of declared?.services ?? [])
        exposed.set(service.port, {
          port: service.port,
          name:
            service.checkout === undefined
              ? service.name
              : `${service.checkout}/${service.name}`,
          declared: true,
        });
      return Response.json(
        {
          ports: result.value.ports,
          exposed: [...exposed.values()],
          manifest: declared?.file ?? "invalid",
        },
        { headers: { "cache-control": "no-store" } },
      );
    }
    if (desktop) {
      const desktop = await this.#ensureDesktop(authority);
      if (desktop?.kind !== "ready")
        return proxyFailure(
          desktop?.reason === "unsupported"
            ? "desktop-unsupported"
            : "desktop-unavailable",
        );
    }
    const host =
      request.headers.get("x-dx-proxy-host") ?? `localhost:${String(port)}`;
    const headers: Array<readonly [string, string]> = [["Host", host]];
    for (const [name, value] of request.headers) {
      const lower = name.toLowerCase();
      if (
        lower === "host" ||
        lower.startsWith("x-dx-") ||
        lower.startsWith("cf-") ||
        HOP_BY_HOP_HEADERS.has(lower) ||
        (websocket && lower.startsWith("sec-websocket-"))
      )
        continue;
      headers.push([name, value]);
    }
    if (websocket) {
      const session = readBrowserSessionHeaders(request.headers);
      // An anonymous visitor's socket stays bound to the public link it came
      // through, so revoking or expiring the link closes it (#2670).
      const publicLink = anonymous
        ? proxyPublicLink(request.headers, port)
        : undefined;
      if (anonymous && publicLink === undefined)
        return proxyFailure("invalid-request");
      const response = await this.#proxyRelay.websocket({
        port,
        target,
        headers,
        protocols: (request.headers.get("sec-websocket-protocol") ?? "")
          .split(",")
          .map((protocol) => protocol.trim())
          .filter((protocol) => protocol.length > 0),
        wake,
        anonymous,
        ...(session === undefined ? {} : { session }),
        ...(publicLink === undefined ? {} : { publicLink }),
      });
      if (session !== undefined && response.status === 101)
        await this.#watchSessions();
      return response;
    }
    const idempotent = request.method === "GET" || request.method === "HEAD";
    const exchange = () =>
      this.#proxyRelay.http({
        port,
        target,
        method: request.method,
        headers,
        body: idempotent ? null : request.body,
        wake,
        anonymous,
      });
    const response = await exchange();
    // The Desktop's gateway is dx's own, never a Portal.
    const portal = !desktop;
    if (portal && proxyFailureReason(response) === undefined)
      this.#recordPortalOpened(authority, port);
    // Nothing listens: a declared service for this port starts, and the
    // request is served once it listens. Only a request without a body can
    // be sent again. The relay's own failure is known without a header, so
    // a guest cannot trigger this.
    if (
      !idempotent ||
      proxyFailureReason(response) !== "upstream-unreachable" ||
      !(await this.#ensureService(authority, port))
    )
      return response;
    const deadline = Date.now() + SERVICE_START_WAIT_MS;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 400));
      const retried = await exchange();
      if (proxyFailureReason(retried) !== "upstream-unreachable") {
        if (portal && proxyFailureReason(retried) === undefined)
          this.#recordPortalOpened(authority, port);
        return retried;
      }
    }
    return proxyFailure("service-starting");
  }

  /**
   * The services the Thread's checkouts declare in `.dx/services.yaml`: the
   * primary's and, from a daemon with `portalRecovery`, each repository's
   * under `~/workspace/repos`. `undefined` when they cannot be read.
   */
  async #readThreadServices(
    authority: DaemonAuthority,
  ): Promise<ThreadServices | undefined> {
    if (authority.portalRecovery === true) {
      const read = await this.#dispatchDaemonOperation(
        authority,
        { operation: "services.manifests" },
        DXD_MAX_REQUEST_FRAME_BYTES,
        DAEMON_REQUEST_TIMEOUT_MS,
      ).catch(() => undefined);
      if (read === undefined) return undefined;
      if (!read.ok) {
        await read.body?.cancel();
        return undefined;
      }
      const result = Schema.decodeUnknownOption(DxdServicesManifestsResult)(
        await read.json(),
      );
      return Option.isSome(result)
        ? mergeServicesManifests(result.value.manifests)
        : undefined;
    }
    const read = await this.#dispatchDaemonOperation(
      authority,
      {
        operation: "files.read",
        path: Schema.decodeUnknownSync(ThreadFilesPath)(SERVICES_MANIFEST_PATH),
      },
      DXD_MAX_REQUEST_FRAME_BYTES,
      DAEMON_REQUEST_TIMEOUT_MS,
    ).catch(() => undefined);
    if (read === undefined) return undefined;
    if (!read.ok) {
      await read.body?.cancel();
      return undefined;
    }
    const manifest = Schema.decodeUnknownOption(DxdFilesReadResult)(
      await read.json(),
    );
    if (Option.isSome(manifest) && manifest.value.kind === "missing")
      return mergeServicesManifests([]);
    if (Option.isNone(manifest) || manifest.value.kind !== "editable")
      return undefined;
    return mergeServicesManifests([{ content: manifest.value.content }]);
  }

  /** Ports opened through a Portal within `PORTAL_OPENED_TTL_MS`. */
  async #portalOpenedPorts() {
    const stored =
      (await this.ctx.storage.get<Record<string, number>>(
        PORTAL_OPENED_STORAGE_KEY,
      )) ?? {};
    const since = Date.now() - PORTAL_OPENED_TTL_MS;
    return new Map(
      Object.entries(stored)
        .map(([port, at]) => [Number(port), at] as const)
        .filter(([, at]) => at >= since),
    );
  }

  /**
   * A Portal served `port`: list it from now on, and have the daemon
   * remember its process so an undeclared server can be run again. At most
   * once a minute per port.
   */
  #recordPortalOpened(authority: DaemonAuthority, port: number) {
    const now = Date.now();
    const last = this.#portalOpenedRecorded.get(port);
    if (last !== undefined && now - last < PORTAL_OPENED_RECORD_INTERVAL_MS)
      return;
    this.#portalOpenedRecorded.set(port, now);
    this.ctx.waitUntil(
      (async () => {
        const opened = await this.#portalOpenedPorts();
        opened.set(port, now);
        const kept = [...opened.entries()]
          .sort((left, right) => right[1] - left[1])
          .slice(0, MAX_PORTAL_OPENED);
        await this.ctx.storage.put(
          PORTAL_OPENED_STORAGE_KEY,
          Object.fromEntries(kept.map(([key, at]) => [String(key), at])),
        );
        if (authority.portalRecovery !== true) return;
        const remembered = await this.#dispatchDaemonOperation(
          authority,
          { operation: "services.remember", port },
          DXD_MAX_REQUEST_FRAME_BYTES,
          DAEMON_REQUEST_TIMEOUT_MS,
        );
        if (remembered.ok)
          Schema.decodeUnknownOption(DxdServicesRememberResult)(
            await remembered.json(),
          );
        else await remembered.body?.cancel();
      })().catch(() => undefined),
    );
  }

  /**
   * Start the service the Thread's `.dx/services.yaml` declares for `port`,
   * or else run again the undeclared server a Portal served there before;
   * false when there is neither or it cannot start. Concurrent requests for
   * one port share the attempt.
   */
  #ensureService(authority: DaemonAuthority, port: number) {
    const inFlight = this.#serviceEnsures.get(port);
    if (inFlight !== undefined) return inFlight;
    const started = async (response: Response) => {
      if (!response.ok) {
        await response.body?.cancel();
        return false;
      }
      const result = Schema.decodeUnknownOption(DxdServicesEnsureResult)(
        await response.json(),
      );
      return (
        Option.isSome(result) &&
        result.value.kind === "services" &&
        result.value.services.some((status) => status.state !== "failed")
      );
    };
    const ensure = (async () => {
      const service = (
        await this.#readThreadServices(authority)
      )?.services.find((candidate) => candidate.port === port);
      if (service !== undefined)
        return started(
          await this.#dispatchDaemonOperation(
            authority,
            {
              operation: "services.ensure",
              services: [
                {
                  name: service.name,
                  command: service.command,
                  ...(service.cwd === undefined ? {} : { cwd: service.cwd }),
                  port: service.port,
                  env: service.env,
                  ...(service.checkout === undefined
                    ? {}
                    : { checkout: service.checkout }),
                },
              ],
            },
            DXD_MAX_REQUEST_FRAME_BYTES,
            DAEMON_REQUEST_TIMEOUT_MS,
          ),
        );
      if (authority.portalRecovery !== true) return false;
      return started(
        await this.#dispatchDaemonOperation(
          authority,
          { operation: "services.recover", port },
          DXD_MAX_REQUEST_FRAME_BYTES,
          DAEMON_REQUEST_TIMEOUT_MS,
        ),
      );
    })()
      .catch(() => false)
      .finally(() => {
        this.#serviceEnsures.delete(port);
      });
    this.#serviceEnsures.set(port, ensure);
    return ensure;
  }

  /** Concurrent Desktop channels share one start; a later one checks again. */
  #ensureDesktop(authority: DaemonAuthority) {
    if (this.#desktopEnsure !== undefined) return this.#desktopEnsure;
    const ensure = this.#dispatchDaemonOperation(
      authority,
      { operation: "desktop.ensure" },
      DXD_MAX_REQUEST_FRAME_BYTES,
      DESKTOP_ENSURE_TIMEOUT_MS,
    )
      .then(async (response) => {
        if (!response.ok) return undefined;
        return Option.getOrUndefined(
          Schema.decodeUnknownOption(DxdDesktopEnsureResult)(
            await response.json(),
            { onExcessProperty: "error" },
          ),
        );
      })
      .catch(() => undefined)
      .finally(() => {
        if (this.#desktopEnsure === ensure) this.#desktopEnsure = undefined;
      });
    this.#desktopEnsure = ensure;
    return ensure;
  }

  /**
   * Proxied traffic renews the inactivity deadline, at most twice a minute.
   * Traffic that may not wake the workspace (a WebSocket and its messages)
   * renews only a deadline this isolate already tracks: reaching the
   * provider to start tracking could resume a workspace that just paused.
   */
  #recordProxyActivity(wake: boolean) {
    const threadId = this.#authority?.threadId;
    const now = Date.now();
    if (threadId === undefined || now - this.#proxyActivityAt < 30_000) return;
    this.#proxyActivityAt = now;
    this.ctx.waitUntil(
      this.#workspaces
        .recordResidentTerminalInput(
          Schema.decodeUnknownSync(ThreadId)(threadId),
          { wake },
        )
        .catch(() => undefined),
    );
  }

  async #acceptChangesObserver(request: Request): Promise<Response> {
    const threadId = Schema.decodeUnknownOption(ThreadId)(
      request.headers.get("x-dx-thread-id"),
    );
    if (
      Option.isNone(threadId) ||
      request.headers.get("upgrade")?.toLowerCase() !== "websocket" ||
      request.headers.get("sec-websocket-protocol") !==
        THREAD_CHANGES_SUBPROTOCOL
    )
      return new Response(null, { status: 404 });
    if (
      this.ctx
        .getWebSockets()
        .filter(
          (socket) =>
            (socket.deserializeAttachment() as SocketAttachment | undefined)
              ?.kind === "changes-browser",
        ).length >= 16
    )
      return new Response(null, { status: 429 });
    const session = readBrowserSessionHeaders(request.headers);
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    pair[1].serializeAttachment({
      kind: "changes-browser",
      threadId: threadId.value,
      ...(session === undefined ? {} : { session }),
    } satisfies ChangesBrowserAttachment);
    if (session !== undefined) await this.#watchSessions();
    // Initial notification closes the race between the HTTP read and subscription.
    pair[1].send(JSON.stringify({ type: "changes-updated" }));
    return new Response(null, {
      status: 101,
      webSocket: pair[0],
      headers: { "Sec-WebSocket-Protocol": THREAD_CHANGES_SUBPROTOCOL },
    });
  }

  #notifyChanges(threadId: string) {
    for (const socket of this.ctx.getWebSockets()) {
      const attachment = socket.deserializeAttachment() as
        | SocketAttachment
        | undefined;
      if (
        attachment?.kind !== "changes-browser" ||
        attachment.threadId !== threadId
      )
        continue;
      try {
        socket.send(JSON.stringify({ type: "changes-updated" }));
      } catch {
        /* A disconnected observer recovers through its next HTTP read. */
      }
    }
  }

  #observeChanges(socket: WebSocket, threadId: ThreadId) {
    this.#changesObserved = true;
    if (this.#observingChanges !== undefined || this.env.DB === undefined)
      return;
    const db = this.env.DB;
    this.#observingChanges = (async () => {
      // Start after the assignment below, so the finally can clear it.
      await undefined;
      try {
        while (
          this.#changesObserved &&
          this.#currentDaemonSocket() === socket
        ) {
          this.#changesObserved = false;
          this.#changesSource ??=
            await makeThreadChangesRepository(db).source(threadId);
          // Source preparation has not finished: nothing to capture against yet.
          if (this.#changesSource === undefined) return;
          // With a known fingerprint the refresh goes out before the D1 mark, so
          // the capture overlaps it; publication waits for the mark.
          const token = crypto.randomUUID();
          const expected = this.#changesFingerprint;
          const early =
            expected === undefined
              ? undefined
              : ({
                  type: "changes-refresh",
                  token,
                  source: {
                    baseline: this.#changesSource.baseline,
                    defaultBranch: this.#changesSource.defaultBranch,
                  },
                  ...(expected === null
                    ? {}
                    : { expectedFingerprint: expected }),
                } satisfies DxdChangesRefresh);
          if (early !== undefined) socket.send(JSON.stringify(early));
          const marking = markResidentThreadChangesDirty({
            db,
            threadId,
            source: this.#changesSource,
            token,
            ...(this.#heldCapture === undefined
              ? {}
              : { held: this.#heldCapture }),
          });
          this.#changesMarked = marking.then(
            () => undefined,
            () => undefined,
          );
          const { refresh, capture } = await marking;
          this.#heldCapture = capture;
          this.#changesFingerprint = refresh.expectedFingerprint ?? null;
          if (this.#currentDaemonSocket() !== socket) return;
          // Another publisher moved the fingerprint: ask again with D1's value
          // (same token), so an unchanged capture can still be confirmed.
          if (
            early === undefined ||
            early.expectedFingerprint !== refresh.expectedFingerprint
          )
            socket.send(JSON.stringify(refresh));
          this.#notifyChanges(threadId);
        }
      } finally {
        // Cleared in the same turn as the last flag check: a hint arriving
        // after it starts a new loop instead of being lost.
        this.#observingChanges = undefined;
      }
    })().catch(() => {
      threadDaemonLogger.warn(
        "Changes observation could not request a capture.",
        {
          event: "thread_changes_observation_failed",
          threadId,
        },
      );
    });
    this.ctx.waitUntil(this.#observingChanges);
  }

  #publishChanges(
    socket: WebSocket,
    threadId: ThreadId,
    candidate: DxdChangesCandidateEvent,
  ) {
    const published = this.#publishingChanges.then(async () => {
      await this.#changesMarked;
      await this.#publishCandidate(socket, threadId, candidate);
    });
    this.#publishingChanges = published.catch(() => undefined);
    return published;
  }

  async #publishCandidate(
    socket: WebSocket,
    threadId: ThreadId,
    candidate: DxdChangesCandidateEvent,
  ) {
    if (this.env.DB === undefined || this.env.DX_STORAGE === undefined) return;
    // The next candidate publishes under the lease the latest mark took. Its
    // read decides: a candidate for another refresh (a Files save, an older
    // hint) is superseded and asks again with the newest token.
    const held = this.#heldCapture;
    this.#heldCapture = undefined;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (this.#currentDaemonSocket() !== socket) {
        await held?.release().catch(() => undefined);
        return;
      }
      const capture =
        attempt === 0 && usableResidentCapture(held) ? held : undefined;
      if (attempt === 0 && held !== undefined && capture === undefined)
        await held.release().catch(() => undefined);
      const outcome = await publishThreadChangesResidentCandidate({
        db: this.env.DB,
        bucket: this.env.DX_STORAGE,
        threadId,
        candidate,
        ...(capture === undefined ? {} : { capture }),
        onCommitted: (fingerprint, summaryChanged) => {
          this.#changesFingerprint = fingerprint;
          this.#notifyChanges(threadId);
          this.ctx.waitUntil(
            publishChangesInvalidation(
              this.env,
              threadId,
              summaryChanged,
            ).catch(() => undefined),
          );
        },
        // Its Space's chart and lists show it shipped.
        onShipped: () => {
          this.ctx.waitUntil(
            publishRealtimeInvalidation(
              this.env,
              threadId,
              "thread.invalidated",
            ).catch(() => undefined),
          );
        },
      });
      if (outcome === "published" || outcome === "unchanged") return;
      if (outcome === "superseded") {
        // Activation may supersede the observer's first token without queuing a
        // resident capture. Request fresh work, never replay the stale candidate.
        const repository = makeThreadChangesRepository(this.env.DB);
        const [state, source] = await Promise.all([
          repository.read(threadId),
          repository.source(threadId),
        ]);
        if (
          state?.dirtySince !== undefined &&
          state.refreshToken !== undefined &&
          source !== undefined &&
          this.#currentDaemonSocket() === socket
        ) {
          socket.send(
            JSON.stringify({
              type: "changes-refresh",
              token: state.refreshToken,
              source: {
                baseline: source.baseline,
                defaultBranch: source.defaultBranch,
              },
              ...(state.latestFingerprint === undefined
                ? {}
                : { expectedFingerprint: state.latestFingerprint }),
            } satisfies DxdChangesRefresh),
          );
        }
        return;
      }
      if (outcome !== "busy" && outcome !== "unavailable") return;
      if (attempt < 2)
        await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
    }
  }

  async #activate(request: Request): Promise<Response> {
    if (
      request.method !== "POST" ||
      request.headers.get("x-dx-daemon-activate") !== "1"
    )
      return new Response(null, { status: 404 });
    const threadId = Schema.decodeUnknownOption(ThreadId)(
      request.headers.get("x-dx-thread-id"),
    );
    if (Option.isNone(threadId)) return new Response(null, { status: 404 });
    const submissionId = request.headers.get("x-dx-submission-id") ?? "";
    const requestedAt = Date.now();
    if (request.headers.get("x-dx-terminal-warm") === "1") {
      // Pointing at the Terminal wakes a billed Orb: at most once per
      // interval for this Thread, whichever browser or tab asks.
      const throttled =
        this.#terminalWarmedAt !== undefined &&
        requestedAt - this.#terminalWarmedAt < TERMINAL_WARM_INTERVAL_MS;
      const outcome = throttled
        ? "throttled"
        : this.#isReady()
          ? "ready"
          : "waking";
      threadDaemonLogger.info("Thread Terminal warm-up.", {
        event: "thread_terminal_warm",
        threadId: threadId.value,
        outcome,
      });
      if (throttled) return new Response(null, { status: 202 });
      this.#terminalWarmedAt = requestedAt;
    }
    const activation = this.#activationForThread(threadId.value);
    if (request.headers.get("x-dx-daemon-activate-mode") === "background") {
      this.#retainDaemonActivation(activation);
      if (submissionId !== "" && !activation.observations.has(submissionId)) {
        const observation = Schema.decodeUnknownSync(
          DaemonActivationObservation,
        )({ submissionId, startedAt: requestedAt });
        activation.observations.set(submissionId, observation);
        const observed = this.#recordDaemonActivation(activation, observation);
        this.ctx.waitUntil(observed.catch(() => undefined));
      }
      return Response.json(
        { ready: false, activationId: activation.id },
        { status: 202 },
      );
    }
    return (await activation.response).clone();
  }

  #activationForThread(threadId: ThreadId): DaemonActivation {
    if (this.#activation !== undefined) return this.#activation;
    const id = crypto.randomUUID();
    const startedAt = Date.now();
    this.#activationId = id;
    let activation: DaemonActivation | undefined;
    const controller = new AbortController();
    const work = this.#prepareForThread(
      threadId,
      this.#drainEpoch,
      controller.signal,
    ).catch(() => new Response(null, { status: 503 }));
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<Response>((resolve) => {
      timeout = setTimeout(() => {
        controller.abort();
        if (activation !== undefined) this.#retainDaemonActivation(activation);
        resolve(new Response(null, { status: 503 }));
      }, DAEMON_ACTIVATION_DEADLINE_MS);
    });
    const response = Promise.race([work, deadline]).finally(() => {
      if (timeout !== undefined) clearTimeout(timeout);
    });
    activation = {
      id,
      threadId,
      startedAt,
      response,
      work,
      retained: Promise.resolve(),
      observations: new Map(),
      persistence: Promise.resolve(),
      retainedByContext: false,
    };
    if (this.env.DB !== undefined) {
      const observation = Schema.decodeUnknownSync(DaemonActivationObservation)(
        {
          submissionId: "",
          startedAt,
        },
      );
      activation.observations.set("", observation);
      activation.persistence = this.#recordDaemonActivation(
        activation,
        observation,
      ).catch(() => undefined);
    }
    activation.retained = response.then(
      () =>
        new Promise<void>((resolve) => {
          const grace = setTimeout(resolve, DAEMON_ACTIVATION_GRACE_MS);
          void work.then(
            () => {
              clearTimeout(grace);
              resolve();
            },
            () => {
              clearTimeout(grace);
              resolve();
            },
          );
        }),
    );
    this.#activation = activation;
    void work
      .then(() => this.#finishDaemonActivation(activation))
      .catch(() => undefined);
    void activation.retained
      .then(() => this.#finishDaemonActivation(activation))
      .catch(() => undefined);
    return activation;
  }

  async #activateWithRetry(threadId: ThreadId) {
    let response = await this.#activationForThread(threadId).response;
    if (response.ok) return response;
    await new Promise((resolve) =>
      setTimeout(resolve, TRANSIENT_ACTIVATION_RETRY_MS),
    );
    response = await this.#activationForThread(threadId).response;
    return response;
  }

  async #activateForFilesRead(threadId: ThreadId) {
    // A ready daemon needs only the live round trip an activation would
    // make; skipping the activation record keeps storage and D1 writes off
    // every Files request.
    if (
      this.#authority?.threadId === threadId &&
      this.#activation === undefined &&
      this.#isReady()
    ) {
      const result = await this.#probeReadiness();
      if (
        result === "ready" &&
        this.#authority?.threadId === threadId &&
        this.#isTransportReady()
      )
        return true;
    }
    const activation = this.#activateWithRetry(threadId);
    let removeWaiter: () => void = () => undefined;
    const transport = new Promise<boolean>((resolve) => {
      const ready = () => {
        if (
          this.#authority?.threadId !== threadId ||
          !this.#isTransportReady() ||
          !this.#isHeartbeatFresh()
        )
          return;
        this.#readinessWaiters.delete(ready);
        resolve(true);
      };
      removeWaiter = () => this.#readinessWaiters.delete(ready);
      this.#readinessWaiters.add(ready);
      // A repair exists only after a newly registered transport has started
      // activation. Other attached transports still need the live probe.
      if (this.#repair !== undefined) ready();
    });
    const available = await Promise.race([
      transport,
      activation.then(
        (response) => response.ok,
        () => false,
      ),
    ]);
    removeWaiter();
    return (
      available &&
      this.#authority?.threadId === threadId &&
      this.#isTransportReady()
    );
  }

  #retainDaemonActivation(activation: DaemonActivation) {
    if (activation.retainedByContext) return;
    activation.retainedByContext = true;
    this.ctx.waitUntil(activation.retained.catch(() => undefined));
  }

  async #finishDaemonActivation(activation: DaemonActivation) {
    if (this.#activation !== activation) return;
    this.#activation = undefined;
    this.#activationId = undefined;
    await activation.persistence;
    const stored = await this.#readDaemonActivationAttempt();
    if (stored?.activationId === activation.id) {
      await this.ctx.storage.delete(ACTIVATION_ATTEMPT_STORAGE_KEY);
      await this.#scheduleAlarm();
    }
  }

  async #readDaemonActivationAttempt(): Promise<
    DaemonActivationAttempt | undefined
  > {
    const raw = await this.ctx.storage.get(ACTIVATION_ATTEMPT_STORAGE_KEY);
    const attempt = Schema.decodeUnknownOption(DaemonActivationAttempt)(raw);
    if (Option.isSome(attempt)) return attempt.value;
    const legacy = Schema.decodeUnknownOption(LegacyDaemonActivationAttempt)(
      raw,
    );
    if (Option.isNone(legacy)) return undefined;
    return {
      activationId: legacy.value.activationId,
      threadId: legacy.value.threadId,
      deadlineAt: legacy.value.deadlineAt,
      submissions: [
        {
          submissionId: legacy.value.submissionId,
          startedAt: legacy.value.startedAt,
        },
      ],
    };
  }

  #persistDaemonActivation(activation: DaemonActivation) {
    activation.persistence = activation.persistence
      .catch(() => undefined)
      .then(async () => {
        if (this.#activation !== activation) return;
        const attempt = Schema.decodeUnknownSync(DaemonActivationAttempt)({
          activationId: activation.id,
          threadId: activation.threadId,
          deadlineAt: activation.startedAt + DAEMON_ACTIVATION_DEADLINE_MS,
          submissions: [...activation.observations.values()],
        });
        await this.ctx.storage.put(ACTIVATION_ATTEMPT_STORAGE_KEY, attempt);
        await this.#scheduleAlarm(attempt.deadlineAt + 1_000);
      });
    return activation.persistence;
  }

  /**
   * A daemon activation's startup phases, written to D1 against the Thread.
   * A plugin Orb's ID names no Thread row (plugins/services/orb-owner.ts),
   * so the rows would only fail the table's Thread foreign key: none are
   * written for it.
   */
  #recordActivationPhases(
    observations: ReadonlyArray<StartupPhaseObservation>,
  ) {
    if (this.#pluginOrb) return Promise.resolve();
    return recordStartupPhases(this.env.DB, observations);
  }

  async #recordDaemonActivationFailure(
    attempt: {
      readonly activationId: string;
      readonly threadId: ThreadId;
    },
    observation: DaemonActivationTimingObservation,
  ) {
    if (this.env.DB === undefined) return;
    const correlation = Schema.decodeUnknownSync(StartupTraceCorrelation)({
      journey: "submission_daemon_activation",
      requestId: attempt.activationId,
      threadId: attempt.threadId,
      submissionId: observation.submissionId,
    });
    await this.#recordActivationPhases([
      startupObservation(
        correlation,
        "workspace_ready",
        observation.startedAt,
        Date.now(),
        { outcome: "failed" },
      ),
    ]);
  }

  async #recordDaemonActivation(
    activation: DaemonActivation,
    observation: DaemonActivationTimingObservation,
  ) {
    if (this.env.DB === undefined) return;
    const correlation = Schema.decodeUnknownSync(StartupTraceCorrelation)({
      journey: "submission_daemon_activation",
      requestId: activation.id,
      threadId: activation.threadId,
      submissionId: observation.submissionId,
    });
    try {
      await this.#persistDaemonActivation(activation);
      await this.#recordActivationPhases([
        startupObservation(
          correlation,
          "requested",
          observation.startedAt,
          observation.startedAt,
        ),
      ]);
      const response = await activation.response.catch(() => undefined);
      if (response === undefined || !response.ok) {
        await this.#recordDaemonActivationFailure(
          { activationId: activation.id, threadId: activation.threadId },
          observation,
        );
        return;
      }
      const decoded = Schema.decodeUnknownSync(DaemonReadiness)(
        await response.clone().json(),
      );
      const milestones = decoded.activationMilestones;
      if (
        milestones !== undefined &&
        milestones.releaseLoadedAt >= observation.startedAt
      ) {
        await this.#recordActivationPhases([
          startupObservation(
            correlation,
            "release_loaded",
            observation.startedAt,
            milestones.releaseLoadedAt,
          ),
          startupObservation(
            correlation,
            "installed",
            observation.startedAt,
            milestones.installedAt,
          ),
          startupObservation(
            correlation,
            "connected",
            observation.startedAt,
            milestones.connectedAt,
          ),
          startupObservation(
            correlation,
            "environment_ready",
            observation.startedAt,
            milestones.environmentReadyAt,
          ),
        ]);
      }
      await this.#recordActivationPhases([
        startupObservation(
          correlation,
          "workspace_ready",
          observation.startedAt,
        ),
      ]);
    } catch {
      await this.#recordDaemonActivationFailure(
        { activationId: activation.id, threadId: activation.threadId },
        observation,
      );
    }
  }

  async #prepareForThread(
    threadId: ThreadId,
    epoch: number,
    signal: AbortSignal,
  ): Promise<Response> {
    if (signal.aborted) return new Response(null, { status: 503 });
    if (epoch !== this.#drainEpoch) return new Response(null, { status: 503 });
    const existing = this.#authority;
    if (
      existing?.threadId === threadId &&
      existing.release === DXD_RELEASE &&
      existing.protocolMajor === DXD_PROTOCOL_MAJOR &&
      existing.terminalVersion === DXD_TERMINAL_VERSION &&
      existing.workloadIdentityVersion === DXD_WORKLOAD_IDENTITY_VERSION &&
      existing.attachmentNonce !== undefined &&
      !this.#isTransportReady()
    )
      await this.#expireCurrentDaemonConnection();
    if (this.#connectionRecovery !== undefined && !this.#isTransportReady()) {
      this.#connectionRecoveryWake?.("activated");
    }
    if (this.#connectionRecovery !== undefined) {
      await this.#connectionRecovery;
    }
    if (signal.aborted) return new Response(null, { status: 503 });
    if (epoch !== this.#drainEpoch) return new Response(null, { status: 503 });
    if (
      this.#isTransportReady() &&
      this.#repair === undefined &&
      this.#environmentActivation === undefined
    ) {
      const result = await this.#probeReadiness();
      if (result === "drained" || epoch !== this.#drainEpoch)
        return new Response(null, { status: 503 });
      if (result !== "ready" || !this.#isTransportReady())
        return this.#prepareForThread(threadId, epoch, signal);
    }
    if (
      this.#isTransportReady() &&
      this.#repair === undefined &&
      !this.#environmentReady
    ) {
      try {
        await (this.#environmentActivation ??
          this.#activateEnvironment(threadId));
      } catch {
        return new Response(null, { status: 503 });
      }
      if (signal.aborted) return new Response(null, { status: 503 });
      return this.#isReady()
        ? this.#readyResponse()
        : new Response(null, { status: 503 });
    }
    if (this.#isTransportReady() && this.#repair !== undefined) {
      try {
        await this.#repair;
      } catch {
        return new Response(null, { status: 503 });
      }
      if (signal.aborted) return new Response(null, { status: 503 });
      return this.#isReady()
        ? this.#readyResponse()
        : new Response(null, { status: 503 });
    }
    if (this.#isReady()) return this.#readyResponse();
    this.#terminals.workspaceWaking();
    return this.#runActivationBeforeDeadline(threadId, epoch, signal);
  }

  /** `overdueTimeoutMs`: the caller already saw a heartbeat arrive late. */
  async #probeReadiness(overdueTimeoutMs?: number) {
    const socket = this.#currentDaemonSocket();
    const authority = this.#authority;
    if (socket === undefined || authority?.attachmentNonce === undefined)
      return "changed" as const;
    const nonce = authority.attachmentNonce;
    // Silent for two heartbeat intervals, as the browser's liveness check
    // sees it: the guest is paused or gone, and a probe would only add its
    // timeout to the wake.
    if (
      this.#lastHeartbeatAt !== undefined &&
      Date.now() - this.#lastHeartbeatAt >= 2 * DXD_HEARTBEAT_INTERVAL_MS
    ) {
      await this.#loseDaemonConnection(socket, true);
      return "timeout" as const;
    }
    // Concurrent callers share one round trip on the same connection.
    const inFlight = this.#readinessProbe;
    if (
      inFlight?.socket === socket &&
      inFlight.nonce === nonce &&
      this.#readinessProbeResult !== undefined
    )
      return this.#readinessProbeResult;
    // A busy daemon still heartbeats on its control lane, so only a daemon
    // heard recently gets the normal request budget for work ahead of the
    // ping; a silent one (a paused guest) is fenced after the short probe.
    const timeoutMs =
      overdueTimeoutMs ??
      (this.#pendingRequests.size === 0 || !this.#isHeartbeatFresh()
        ? READINESS_PROBE_TIMEOUT_MS
        : DAEMON_REQUEST_TIMEOUT_MS);
    const settled = new Promise<ReadinessProbeResult>((resolve) => {
      const timeout = setTimeout(() => probe.settle("timeout"), timeoutMs);
      const probe = {
        socket,
        generation: authority.generation,
        nonce,
        requestId: randomBase64Url(18),
        deadline: Date.now() + timeoutMs,
        settle: (result: "ready" | "changed" | "timeout" | "drained") => {
          clearTimeout(timeout);
          if (this.#readinessProbe === probe) this.#readinessProbe = undefined;
          resolve(result);
        },
      };
      this.#readinessProbe = probe;
      try {
        socket.send(
          JSON.stringify({
            type: "readiness-ping",
            generation: probe.generation,
            requestId: probe.requestId,
          }),
        );
      } catch {
        probe.settle("timeout");
      }
    });
    this.#readinessProbeResult = settled;
    const result = await settled;
    // A heartbeat lease can outlive a paused guest. Prove a live round trip
    // before dispatch, without ever replaying a feature operation to wake it.
    if (
      result === "timeout" &&
      this.#authority?.generation === authority.generation &&
      this.#authority.attachmentNonce === nonce
    )
      await this.#loseDaemonConnection(socket, true);
    return result;
  }

  async #runActivationBeforeDeadline(
    threadId: ThreadId,
    epoch: number,
    signal: AbortSignal,
  ): Promise<Response> {
    const endpoint =
      this.env.DX_DXD_PUBLIC_URL === undefined
        ? undefined
        : residentThreadDaemonEndpoint(this.env.DX_DXD_PUBLIC_URL, threadId);
    if (endpoint === undefined) return new Response(null, { status: 503 });
    let stage: "credential" | "install" | "registration" | "environment" =
      "credential";
    const wakeStartedAt = Date.now();
    this.#prefetchEnvironmentReads(threadId);
    let credential:
      | Promise<{ id: string; key: Redacted.Redacted<string> }>
      | undefined;
    try {
      const existing = this.#authority;
      const known = existing?.threadId === threadId ? existing : undefined;
      // The Orb may not hold this authority's key (#1584): an install
      // failed after its key was minted, or the Orb's dxd presented another
      // key. A nudge would only replay the stale one, so this activation
      // delivers a new key.
      const mints =
        known === undefined ||
        (this.#rekey && (await this.#rekeyAllowed(threadId)));
      let providerResolvedAt = Date.now();
      let keyPreparedAt = providerResolvedAt;
      // A new key is prepared beside the install's own reads (the Thread's
      // target and checks), and the install awaits it before it reaches the
      // Orb, so a resumed dxd never sees an authority without it.
      // Until an install with a new key succeeds, the Orb may not hold it,
      // whatever ends this activation first.
      if (mints) this.#rekey = true;
      credential = mints
        ? this.#prepareDaemonKey(threadId, known, epoch, signal, {
            providerResolved: () => {
              providerResolvedAt = Date.now();
            },
          }).finally(() => {
            keyPreparedAt = Date.now();
          })
        : undefined;
      credential?.catch(() => undefined);
      if (!mints && known !== undefined) {
        // One generation per Thread for its whole life, and the provider
        // it was created on, which never changes. Only Core's own expected
        // versions are refreshed here.
        const authority: DaemonAuthority = {
          ...known,
          runtimeProvider: await this.#runtimeProvider(threadId, known, () => {
            providerResolvedAt = Date.now();
          }),
          release: DXD_RELEASE,
          protocolMajor: DXD_PROTOCOL_MAJOR,
          terminalVersion: DXD_TERMINAL_VERSION,
          workloadIdentityVersion: DXD_WORKLOAD_IDENTITY_VERSION,
        };
        this.#authority = authority;
        await this.ctx.storage.put(AUTHORITY_STORAGE_KEY, authority);
      }
      if (signal.aborted || epoch !== this.#drainEpoch)
        throw new Error("activation deadline exceeded");
      stage = "install";
      const installStartedAt = Date.now();
      const installation = await this.#workspaces.ensureDaemon({
        threadId,
        ...(this.#pluginOrb ? { pluginOrb: true as const } : {}),
        endpoint,
        signal,
        credential,
        mintCredential: async () => {
          const minted = await mintThreadDaemonApiKey(this.env, threadId);
          const apiKeyHash = threadDaemonApiKeyHash(Redacted.value(minted.key));
          const current = this.#authority;
          await this.#rememberDaemonKey(apiKeyHash, current?.apiKeyHash);
          if (current?.threadId === threadId) {
            const previousKeyId = current.apiKeyId;
            this.#authority = { ...current, apiKeyId: minted.id, apiKeyHash };
            await this.ctx.storage.put(AUTHORITY_STORAGE_KEY, this.#authority);
            if (previousKeyId !== minted.id)
              await revokeEarlierThreadDaemonApiKeys(
                this.env,
                threadId,
                minted.id,
              );
          }
          return minted;
        },
        // A resumed guest still runs its daemon, which reconnects on its own
        // within a few hundred milliseconds. Give it that chance before any
        // guest command touches the installation.
        awaitRegistration: (timeoutMs) => this.#awaitTransport(timeoutMs),
      });
      if (mints) this.#rekey = false;
      if (epoch !== this.#drainEpoch)
        throw new Error("activation cancelled by drain");
      this.#processesStartedAt = installation.processesStartedAt;
      const installedAt = Date.now();
      stage = "registration";
      if (!this.#isTransportReady()) {
        await new Promise<void>((resolve, reject) => {
          let timeout: ReturnType<typeof setTimeout>;
          let settled = false;
          const settle = (callback: () => void) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            this.#readinessWaiters.delete(ready);
            callback();
          };
          const ready = () => settle(resolve);
          this.#readinessWaiters.add(ready);
          timeout = setTimeout(() => {
            settle(() => reject(new Error("timeout")));
          }, ACTIVATION_TIMEOUT_MS);
        });
      }
      if (epoch !== this.#drainEpoch)
        throw new Error("activation cancelled by drain");
      const connectedAt = Date.now();
      stage = "environment";
      await this.#repair;
      if (epoch !== this.#drainEpoch)
        throw new Error("activation cancelled by drain");
      if (!this.#isReady()) throw new Error("not ready");
      threadDaemonLogger.info("Thread daemon wake timing.", {
        event: "thread_daemon_wake_timing",
        threadId,
        providerMs: providerResolvedAt - wakeStartedAt,
        credentialMs: keyPreparedAt - wakeStartedAt,
        installMs: installedAt - installStartedAt,
        registrationMs: connectedAt - installedAt,
        repairMs: Date.now() - connectedAt,
        totalMs: Date.now() - wakeStartedAt,
      });
      const activationMilestones =
        installation.releaseLoadedAt === undefined ||
        installation.installedAt === undefined
          ? undefined
          : {
              releaseLoadedAt: installation.releaseLoadedAt,
              installedAt: installation.installedAt,
              connectedAt,
              environmentReadyAt: Date.now(),
            };
      return this.#readyResponse(activationMilestones);
    } catch {
      // A wake that ends before it used its new key ends only once the key
      // is stored or revoked, so the next wake never mints beside it (each
      // key's revocation of earlier keys would revoke the other).
      await credential?.catch(() => undefined);
      threadDaemonLogger.error("Thread daemon activation failed.", {
        event: "thread_daemon_activation",
        threadId,
        stage,
      });
      return new Response(null, { status: 503 });
    }
  }

  /** Resolve true once a daemon registers, or false after `timeoutMs`. */
  #awaitTransport(timeoutMs: number): Promise<boolean> {
    if (this.#isTransportReady()) return Promise.resolve(true);
    return new Promise((resolve) => {
      let timeout: ReturnType<typeof setTimeout>;
      const ready = () => {
        clearTimeout(timeout);
        this.#readinessWaiters.delete(ready);
        resolve(true);
      };
      this.#readinessWaiters.add(ready);
      timeout = setTimeout(() => {
        this.#readinessWaiters.delete(ready);
        resolve(false);
      }, timeoutMs);
    });
  }

  #readyResponse(activationMilestones?: DaemonActivationMilestones) {
    return Response.json({
      ready: true,
      activationId: this.#activationId,
      release: DXD_RELEASE,
      protocolMajor: DXD_PROTOCOL_MAJOR,
      ...(activationMilestones === undefined ? {} : { activationMilestones }),
    });
  }

  /**
   * The state of `terminal` from the connected daemon's latest heartbeat: a
   * Terminal the daemon does not list is absent. `undefined` until the
   * connected daemon's first heartbeat.
   */
  #terminalState(terminal: ThreadTerminalId): DxdTerminalHeartbeat | undefined {
    if (this.#terminalHeartbeat === undefined || terminal === "default")
      return this.#terminalHeartbeat;
    return (
      this.#otherTerminalHeartbeats.find(
        (candidate) => candidate.terminal === terminal,
      ) ?? {
        terminalVersion: DXD_TERMINAL_VERSION,
        terminal,
        state: "absent",
      }
    );
  }

  #awaitTerminalHeartbeat(
    terminal: ThreadTerminalId,
  ): Promise<DxdTerminalHeartbeat> {
    const known = this.#terminalState(terminal);
    if (known !== undefined) return Promise.resolve(known);
    return new Promise((resolve, reject) => {
      let timeout: ReturnType<typeof setTimeout>;
      const ready = () => {
        clearTimeout(timeout);
        this.#terminalWaiters.delete(ready);
        const state = this.#terminalState(terminal);
        if (state === undefined) reject(new Error("terminal heartbeat lost"));
        else resolve(state);
      };
      this.#terminalWaiters.add(ready);
      timeout = setTimeout(() => {
        this.#terminalWaiters.delete(ready);
        reject(new Error("terminal heartbeat timeout"));
      }, DXD_HEARTBEAT_LEASE_MS);
    });
  }

  /** Whether the Thread already runs its most Terminals besides `terminal`. */
  #terminalLimitReached(terminal: ThreadTerminalId) {
    const running = [
      this.#terminalHeartbeat,
      ...this.#otherTerminalHeartbeats,
    ].filter(
      (state) =>
        state !== undefined &&
        state.state !== "absent" &&
        state.terminal !== terminal,
    ).length;
    return running >= THREAD_TERMINAL_SESSION_LIMIT;
  }

  #clearTerminalHeartbeats() {
    this.#terminalHeartbeat = undefined;
    this.#otherTerminalHeartbeats = [];
  }

  /** Whether any Terminal's shell runs a command in its foreground. */
  #terminalForegroundCommand() {
    return [this.#terminalHeartbeat, ...this.#otherTerminalHeartbeats].some(
      (state) =>
        state !== undefined &&
        state.state !== "absent" &&
        state.foregroundCommand,
    );
  }

  /**
   * Record one Terminal's state. A heartbeat passes every other Terminal as
   * `others`, which replaces what Core knew of them.
   */
  #publishTerminalHeartbeat(
    state: DxdTerminalHeartbeat,
    others?: ReadonlyArray<DxdTerminalHeartbeat>,
  ) {
    if (others !== undefined) this.#otherTerminalHeartbeats = others;
    if (state.terminal === "default") this.#terminalHeartbeat = state;
    else
      this.#otherTerminalHeartbeats = [
        ...this.#otherTerminalHeartbeats.filter(
          (candidate) => candidate.terminal !== state.terminal,
        ),
        state,
      ];
    for (const current of [
      this.#terminalHeartbeat,
      ...this.#otherTerminalHeartbeats,
    ]) {
      if (
        current?.state !== "ready" ||
        this.#residentReady.get(current.terminal)?.residentGeneration ===
          current.residentGeneration
      )
        continue;
      const marker = {
        residentGeneration: current.residentGeneration,
        at: Date.now(),
      };
      this.#residentReady.set(current.terminal, marker);
      if (current.terminal === "default")
        void this.ctx.storage
          .put(RESIDENT_READY_STORAGE_KEY, marker)
          .catch(() => undefined);
      else this.#persistOtherResidentReady();
    }
    for (const resolve of this.#terminalWaiters) resolve(state);
    this.#terminalWaiters.clear();
  }

  /**
   * End Terminal `terminal` (never `default`): its browsers are told it
   * closed, and the daemon ends its tmux session and shells now, or on its
   * next registration when none is connected. Never wakes the workspace.
   */
  async #closeTerminal(request: Request) {
    if (
      request.method !== "POST" ||
      request.headers.get("x-dx-terminal-close") !== "1"
    )
      return new Response(null, { status: 404 });
    const threadId = Schema.decodeUnknownOption(ThreadId)(
      request.headers.get("x-dx-thread-id"),
    );
    const terminal = Schema.decodeUnknownOption(ThreadTerminalIdSchema)(
      request.headers.get("x-dx-terminal-id"),
    );
    if (
      Option.isNone(threadId) ||
      Option.isNone(terminal) ||
      terminal.value === "default"
    )
      return new Response(null, { status: 404 });
    const authority = this.#authority;
    if (authority !== undefined && authority.threadId !== threadId.value)
      return new Response(null, { status: 404 });
    this.#terminals.terminalClosed(terminal.value);
    this.#otherTerminalHeartbeats = this.#otherTerminalHeartbeats.filter(
      (candidate) => candidate.terminal !== terminal.value,
    );
    if (this.#residentReady.delete(terminal.value))
      this.#persistOtherResidentReady();
    let sent = false;
    if (
      this.#currentDaemonSocket() !== undefined &&
      this.#authority?.terminalSessions === true
    )
      try {
        this.#sendTerminalControl({
          terminalVersion: DXD_TERMINAL_VERSION,
          type: "terminal.close",
          terminal: terminal.value,
        });
        sent = true;
      } catch {
        // Ended on the next registration instead.
      }
    if (!sent && !this.#pendingTerminalCloses.includes(terminal.value)) {
      this.#pendingTerminalCloses = [
        ...this.#pendingTerminalCloses,
        terminal.value,
      ].slice(-64);
      await this.ctx.storage.put(
        PENDING_TERMINAL_CLOSES_STORAGE_KEY,
        this.#pendingTerminalCloses,
      );
    }
    return new Response(null, { status: 204 });
  }

  #persistOtherResidentReady() {
    const others = Object.fromEntries(
      [...this.#residentReady].filter(([terminal]) => terminal !== "default"),
    );
    void this.ctx.storage
      .put(OTHER_RESIDENT_READY_STORAGE_KEY, others)
      .catch(() => undefined);
  }

  /** Ends the Terminals closed while no daemon was connected. */
  #sendPendingTerminalCloses() {
    if (
      this.#pendingTerminalCloses.length === 0 ||
      this.#authority?.terminalSessions !== true
    )
      return;
    for (const terminal of this.#pendingTerminalCloses)
      this.#sendTerminalControl({
        terminalVersion: DXD_TERMINAL_VERSION,
        type: "terminal.close",
        terminal,
      });
    this.#pendingTerminalCloses = [];
    void this.ctx.storage
      .delete(PENDING_TERMINAL_CLOSES_STORAGE_KEY)
      .catch(() => undefined);
  }

  #sendTerminalControl(control: DxdCoreTerminalControl) {
    const socket = this.#currentDaemonSocket();
    if (socket === undefined) {
      void this.#expireCurrentDaemonConnection();
      throw new Error("daemon unavailable");
    }
    const encoded = JSON.stringify(control);
    if (utf8ExceedsBytes(encoded, DXD_MAX_CONTROL_FRAME_BYTES))
      throw new Error("terminal control too large");
    try {
      socket.send(encoded);
    } catch {
      this.#loseDaemonConnection(socket, true);
      throw new Error("daemon unavailable");
    }
  }

  #sendTerminalBinary(frame: Uint8Array) {
    const socket = this.#currentDaemonSocket();
    if (socket === undefined) {
      void this.#expireCurrentDaemonConnection();
      throw new Error("daemon unavailable");
    }
    if (
      frame.byteLength < 1 ||
      frame.byteLength > DXD_TERMINAL_MAX_FRAME_BYTES ||
      !this.#canSendTerminalBinary(frame.byteLength)
    )
      throw new Error("daemon unavailable");
    try {
      socket.send(frame);
    } catch {
      void this.#loseDaemonConnection(socket, true);
      throw new Error("daemon unavailable");
    }
  }

  #canSendTerminalBinary(frameBytes: number) {
    const socket = this.#currentDaemonSocket();
    const bufferedAmount = socket?.bufferedAmount;
    const permitted =
      socket !== undefined &&
      frameBytes >= 1 &&
      frameBytes <= DXD_TERMINAL_MAX_FRAME_BYTES &&
      (typeof bufferedAmount !== "number" ||
        bufferedAmount + frameBytes <= DXD_TERMINAL_SEND_BUFFER_BYTES);
    if (!permitted && socket !== undefined)
      threadDaemonLogger.warn("Thread daemon input is backpressured.", {
        event: "thread_daemon_input_backpressure",
        bufferedAmount,
        frameBytes,
      });
    return permitted;
  }

  #residentTransport(
    threadId: ThreadId,
    terminalId: ThreadTerminalId,
    record: (phase: ThreadTerminalServerPhase) => void,
    socket: WebSocket,
    session: BrowserSessionBinding | undefined,
  ): ResidentTerminalTransport {
    return {
      activate: async () => {
        const response = await this.#activateWithRetry(threadId);
        if (!response.ok) throw new Error("resident daemon unavailable");
        return this.#awaitTerminalHeartbeat(terminalId);
      },
      exitedTerminal: async (stop) => {
        while (!stop()) {
          const state =
            this.#currentDaemonSocket() === undefined
              ? undefined
              : this.#terminalState(terminalId);
          if (state?.state === "exited") return state;
          await new Promise<void>((resolve) =>
            this.#terminalWaiters.add(() => resolve()),
          );
        }
        return new Promise<DxdTerminalHeartbeat>(() => undefined);
      },
      refreshEnvironment: async () => {
        await this.#activateEnvironment(threadId);
        return this.#awaitTerminalHeartbeat(terminalId);
      },
      // The resident's shell was ready before the workspace's processes last
      // started, so it died with a provider wake that restarts processes
      // (Containers), not on its own: open a new one, as the user would.
      restartedWithWorkspace: (residentGeneration) =>
        this.#processesStartedAt !== undefined &&
        this.#residentReady.get(terminalId)?.residentGeneration ===
          residentGeneration &&
        (this.#residentReady.get(terminalId)?.at ?? Infinity) <
          this.#processesStartedAt,
      checkLiveness: () => this.#checkTerminalLiveness(threadId),
      terminalLimitReached: () => this.#terminalLimitReached(terminalId),
      terminalSessions: () => this.#authority?.terminalSessions === true,
      sendControl: (control) => this.#sendTerminalControl(control),
      sendBinary: (frame) => this.#sendTerminalBinary(frame),
      canSendBinary: (frameBytes) => this.#canSendTerminalBinary(frameBytes),
      beforeInput: () => this.#beforeResidentInput(threadId),
      persist: (terminal) => {
        const authority = this.#authority;
        const daemonIdentity =
          authority !== undefined && authority.threadId === threadId
            ? {
                daemonGeneration: authority.generation,
                nonce: authority.attachmentNonce,
              }
            : {};
        // A renewed expiry lives only on the attachment.
        const previous = socket.deserializeAttachment() as
          | SocketAttachment
          | undefined;
        const bound =
          (previous?.kind === "resident-browser"
            ? previous.session
            : undefined) ?? session;
        socket.serializeAttachment({
          kind: "resident-browser",
          threadId,
          ...daemonIdentity,
          ...(terminalId === "default" ? {} : { terminalId }),
          terminal,
          ...(bound === undefined ? {} : { session: bound }),
        } satisfies ResidentBrowserAttachment);
      },
      record,
    };
  }

  /**
   * A present browser's Terminal missed a heartbeat, or a restored Terminal
   * asks whether it may attach without waking the Orb. A daemon whose socket
   * is gone is fenced. One heard within one interval (plus grace) is live and
   * only the browser leg was late;
   * otherwise one readiness round trip decides, and a silent daemon is fenced
   * here, on the browser's existing socket, instead of after the browser
   * reconnects through a cold Worker.
   */
  async #checkTerminalLiveness(threadId: ThreadId) {
    const startedAt = Date.now();
    const silentMs =
      this.#lastHeartbeatAt === undefined
        ? undefined
        : startedAt - this.#lastHeartbeatAt;
    let outcome: "fresh" | "ready" | "fenced";
    // A daemon that left (its Orb paused) is not live however recent its
    // last heartbeat: a Thread reopened right after a pause woke the Orb.
    if (this.#currentDaemonSocket() === undefined) {
      await this.#expireCurrentDaemonConnection();
      outcome = "fenced";
    } else if (
      silentMs !== undefined &&
      silentMs < DXD_HEARTBEAT_INTERVAL_MS + TERMINAL_LIVENESS_GRACE_MS
    )
      outcome = "fresh";
    else
      outcome =
        (await this.#probeReadiness(TERMINAL_LIVENESS_PROBE_TIMEOUT_MS)) ===
        "ready"
          ? "ready"
          : "fenced";
    threadDaemonLogger.info("Thread Terminal liveness check.", {
      event: "thread_daemon_liveness_check",
      threadId,
      outcome,
      silentMs,
      checkMs: Date.now() - startedAt,
    });
    return outcome !== "fenced";
  }

  #closeResidentBrowserForReconnect(socket: WebSocket) {
    try {
      socket.send(
        JSON.stringify({
          v: 1,
          type: "error",
          code: "reconnect-required",
          retry: "immediate-once",
        }),
      );
      socket.close(1012, "");
    } catch {
      // A hibernated peer may already have disconnected.
    }
  }

  #closeResidentBrowserForPause(socket: WebSocket) {
    try {
      socket.send(
        JSON.stringify({
          v: 1,
          type: "error",
          code: "workspace-paused",
          retry: "on-focus",
        }),
      );
      socket.close(1000, "");
    } catch {
      // A hibernated peer may already have disconnected.
    }
  }

  async #beforeResidentInput(threadId: ThreadId) {
    if (this.#currentDaemonSocket() === undefined) {
      void this.#expireCurrentDaemonConnection();
      throw new Error("resident daemon unavailable");
    }
    if (!this.#environmentReady) await this.#activateEnvironment(threadId);
    // Terminal input holds no Changes lease: dxd's filesystem observer
    // reports every mutation it causes, so captures stay complete.
    await this.#workspaces.recordResidentTerminalInput(threadId);
  }

  async #requestDaemon(request: Request): Promise<Response> {
    if (
      request.method !== "POST" ||
      request.headers.get("x-dx-daemon-request") !== "1"
    )
      return new Response(null, { status: 404 });
    const threadId = Schema.decodeUnknownOption(ThreadId)(
      request.headers.get("x-dx-thread-id"),
    );
    if (Option.isNone(threadId)) return new Response(null, { status: 503 });
    if (this.#pendingRequests.size >= MAX_PENDING_DAEMON_REQUESTS)
      return daemonFailureResponse("known");
    let operation: typeof DxdFilesOperation.Type;
    try {
      const body = await request.text();
      if (utf8ExceedsBytes(body, DXD_MAX_REQUEST_FRAME_BYTES))
        return new Response(null, { status: 400 });
      operation = Schema.decodeUnknownSync(DxdFilesOperation)(
        JSON.parse(body),
        {
          onExcessProperty: "error",
        },
      );
    } catch {
      return new Response(null, { status: 400 });
    }
    const readOnly =
      operation.operation === "files.list" ||
      operation.operation === "files.read" ||
      operation.operation === "files.readSandbox";
    const rootListing =
      operation.operation === "files.list" &&
      operation.path === null &&
      operation.cursor === undefined
        ? (operation.worktree ?? "primary")
        : undefined;
    if (
      rootListing !== undefined &&
      request.headers.get("x-dx-files-snapshot") === "allow" &&
      !(
        this.#authority?.threadId === threadId.value &&
        this.#activation === undefined &&
        this.#isReady() &&
        this.#isHeartbeatFresh()
      )
    ) {
      const snapshot = await this.#filesRootSnapshot(rootListing);
      if (snapshot !== undefined) {
        // The Orb wakes behind the snapshot; the caller's live read follows.
        this.ctx.waitUntil(
          this.#activateForFilesRead(threadId.value).catch(() => false),
        );
        return Response.json(snapshot.result, {
          headers: {
            [FILES_ROOT_SNAPSHOT_HEADER]: new Date(
              snapshot.savedAt,
            ).toISOString(),
          },
        });
      }
    }
    const startedAt = Date.now();
    const available = readOnly
      ? await this.#activateForFilesRead(threadId.value)
      : (await this.#activateWithRetry(threadId.value)).ok;
    if (!available) return daemonFailureResponse("known");
    const activatedAt = Date.now();
    const authority = this.#authority;
    if (
      authority === undefined ||
      threadId.value !== authority.threadId ||
      this.#pendingRequests.size >= MAX_PENDING_DAEMON_REQUESTS
    )
      return daemonFailureResponse("known");
    const response = await this.#dispatchDaemonOperation(
      authority,
      operation,
      DXD_MAX_REQUEST_FRAME_BYTES,
      DAEMON_REQUEST_TIMEOUT_MS,
    );
    if (!response.ok) return response;
    if (rootListing !== undefined)
      await this.#saveFilesRootSnapshot(rootListing, response.clone());
    const timed = new Response(response.body, response);
    timed.headers.set(
      "server-timing",
      `dx_activate;dur=${activatedAt - startedAt}, dx_daemon;dur=${Date.now() - activatedAt}`,
    );
    return timed;
  }

  /** The last root listing per worktree, for `#requestDaemon` to serve. */
  async #filesRootSnapshot(worktree: string) {
    try {
      const stored = Schema.decodeUnknownSync(FilesRootSnapshot)(
        await this.ctx.storage.get(
          `${FILES_ROOT_SNAPSHOT_STORAGE_PREFIX}${worktree}`,
        ),
      );
      this.#filesRootSnapshotVersions.set(worktree, stored.result.version);
      return stored;
    } catch {
      return undefined;
    }
  }

  /** Stores a live root listing when its version changed. Never throws. */
  async #saveFilesRootSnapshot(worktree: string, response: Response) {
    try {
      const result = Schema.decodeUnknownSync(DxdFilesListResult)(
        await response.json(),
      );
      if (
        result.kind !== "tree" ||
        this.#filesRootSnapshotVersions.get(worktree) === result.version
      )
        return;
      // Only the first page: a snapshot offers no cursor into a listing
      // that may have changed.
      const { nextIndex: _nextIndex, ...firstPage } = result;
      await this.ctx.storage.put(
        `${FILES_ROOT_SNAPSHOT_STORAGE_PREFIX}${worktree}`,
        Schema.encodeSync(FilesRootSnapshot)({
          savedAt: Date.now(),
          result: firstPage,
        }),
      );
      this.#filesRootSnapshotVersions.set(worktree, result.version);
    } catch {
      // A snapshot only lets the next cold Files open show sooner.
    }
  }

  #dispatchDaemonOperation(
    authority: DaemonAuthority,
    operation: DxdOperation,
    maximumBytes: number,
    timeoutMs: number,
    requestId = randomBase64Url(18),
    payload?: Uint8Array,
  ): Promise<Response> {
    if (
      !this.#sameDaemonAuthority(authority) ||
      this.#pendingRequests.size >= MAX_PENDING_DAEMON_REQUESTS
    )
      return Promise.resolve(daemonFailureResponse("known"));
    const frame = JSON.stringify({
      type: "request",
      generation: authority.generation,
      requestId,
      operation,
    });
    if (utf8ExceedsBytes(frame, maximumBytes))
      return Promise.resolve(new Response(null, { status: 400 }));
    return new Promise<Response>((resolve) => {
      const deadline = Date.now() + timeoutMs;
      const timeout = setTimeout(() => {
        const pending = this.#pendingRequests.get(requestId);
        this.#settlePending(
          requestId,
          daemonFailureResponse(
            pending?.dispatched === true ? "unknown" : "known",
          ),
        );
      }, timeoutMs);
      this.#pendingRequests.set(requestId, {
        authority: {
          threadId: authority.threadId,
          generation: authority.generation,
        },
        operation,
        ...(payload === undefined ? {} : { payload }),
        maximumBytes,
        resumable:
          // dxd answers a resent sandbox operation without repeating it:
          // a command attaches to its run by `execId`.
          operation.operation.startsWith("sandbox.") ||
          operation.operation === "environment.activate" ||
          operation.operation === "environment.check" ||
          operation.operation === "files.list" ||
          operation.operation === "files.read" ||
          operation.operation === "files.readSandbox",
        deadline,
        timeout,
        resolve,
        dispatched: false,
      });
      this.#resumePendingRequests();
    });
  }

  #sameDaemonAuthority(
    authority: Pick<DaemonAuthority, "threadId" | "generation">,
  ) {
    return (
      this.#authority?.threadId === authority.threadId &&
      this.#authority.generation === authority.generation
    );
  }

  #resumePendingRequests() {
    const socket = this.#currentDaemonSocket();
    if (socket === undefined) return;
    const refresh = this.#pendingChangesRefresh;
    if (refresh !== undefined && this.#isReady()) {
      this.#pendingChangesRefresh = undefined;
      try {
        socket.send(refresh);
      } catch {
        this.#pendingChangesRefresh ??= refresh;
        void this.#loseDaemonConnection(socket, true);
        return;
      }
    }
    for (const [requestId, pending] of this.#pendingRequests) {
      if (
        pending.socket !== undefined ||
        !this.#sameDaemonAuthority(pending.authority) ||
        Date.now() >= pending.deadline ||
        (pending.operation.operation !== "environment.activate" &&
          pending.operation.operation !== "environment.check" &&
          pending.operation.operation !== "files.list" &&
          pending.operation.operation !== "files.read" &&
          pending.operation.operation !== "files.readSandbox" &&
          pending.operation.operation !== "proxy.ports" &&
          pending.operation.operation !== "desktop.ensure" &&
          pending.operation.operation !== "desktop.windows" &&
          pending.operation.operation !== "desktop.open" &&
          pending.operation.operation !== "desktop.focus" &&
          pending.operation.operation !== "services.ensure" &&
          pending.operation.operation !== "services.remember" &&
          pending.operation.operation !== "services.recover" &&
          pending.operation.operation !== "services.manifests" &&
          pending.operation.operation !== "memory.snapshot" &&
          pending.operation.operation !== "memory.stop" &&
          pending.operation.operation !== "disk.snapshot" &&
          pending.operation.operation !== "disk.delete" &&
          // The agent's commands never wait for `.agents/resume`.
          !pending.operation.operation.startsWith("sandbox.") &&
          !this.#isReady())
      )
        continue;
      const json = JSON.stringify({
        type: "request",
        generation: pending.authority.generation,
        requestId,
        operation: pending.operation,
      });
      if (utf8ExceedsBytes(json, pending.maximumBytes)) {
        this.#settlePending(requestId, new Response(null, { status: 400 }));
        continue;
      }
      let frame: string | Uint8Array<ArrayBuffer>;
      try {
        frame =
          pending.payload === undefined
            ? json
            : encodeDxdSandboxWriteFrame(json, pending.payload);
      } catch {
        this.#settlePending(requestId, new Response(null, { status: 400 }));
        continue;
      }
      pending.socket = socket;
      pending.dispatched = true;
      try {
        socket.send(frame);
      } catch {
        void this.#loseDaemonConnection(socket, true);
        return;
      }
    }
  }

  async #activateEnvironment(threadId: ThreadId) {
    this.#environmentReady = false;
    this.#environmentDirty = true;
    if (this.#environmentActivation !== undefined)
      return this.#environmentActivation;
    let activation: Promise<void>;
    activation = this.#runEnvironmentActivation(threadId).finally(() => {
      if (this.#environmentActivation === activation)
        this.#environmentActivation = undefined;
    });
    this.#environmentActivation = activation;
    return activation;
  }

  async #runEnvironmentActivation(threadId: ThreadId) {
    this.#environmentReady = false;
    this.#appliedEnvironment = undefined;
    await this.ctx.storage.delete(APPLIED_ENVIRONMENT_STORAGE_KEY);
    while (true) {
      this.#environmentDirty = false;
      const applied = await this.#activateEnvironmentOnce(threadId);
      if (this.#environmentDirty) continue;
      const authority = this.#authority;
      if (
        authority?.attachmentNonce === undefined ||
        authority.threadId !== threadId ||
        this.#currentDaemonSocket() === undefined
      )
        throw new Error("environment unavailable");
      const marker: AppliedEnvironmentMarker = {
        version: 1,
        daemonGeneration: authority.generation,
        connectionNonce: authority.attachmentNonce,
        appliedGeneration: applied.generation,
        revisions: applied.revision,
      };
      await this.ctx.storage.put(APPLIED_ENVIRONMENT_STORAGE_KEY, marker);
      if (
        this.#environmentDirty ||
        this.#authority !== authority ||
        this.#currentDaemonSocket() === undefined
      ) {
        await this.ctx.storage.delete(APPLIED_ENVIRONMENT_STORAGE_KEY);
        continue;
      }
      this.#appliedEnvironment = marker;
      this.#environmentReady = true;
      this.#resumePendingRequests();
      return;
    }
  }

  /**
   * The Thread's owner and Project from this object's storage, read from D1
   * once: no UPDATE changes either, so a wake after eviction reads neither.
   * Whether the Thread is active is never kept (`nativeGitCredentialFor`).
   */
  async #sourceThread(
    db: D1Database,
    threadId: string,
  ): Promise<SourceThread | undefined> {
    const kept = await this.ctx.storage.get<{
      readonly threadId: string;
      readonly ownerUserId: string;
      readonly projectId?: string;
    }>(THREAD_OWNER_STORAGE_KEY);
    if (kept?.threadId === threadId && kept.projectId !== undefined)
      return {
        threadId,
        ownerUserId: kept.ownerUserId,
        projectId: kept.projectId,
      };
    const row = await db
      .prepare("SELECT owner_user_id, project_id FROM threads WHERE id = ?")
      .bind(threadId)
      .first<{ owner_user_id: string; project_id: string }>();
    if (row === null) return undefined;
    const thread = {
      threadId,
      ownerUserId: row.owner_user_id,
      projectId: row.project_id,
    };
    await this.ctx.storage.put(THREAD_OWNER_STORAGE_KEY, thread);
    return thread;
  }

  #readEnvironment(threadId: ThreadId): Promise<EnvironmentReads> {
    // A plugin Orb has no Thread, Project, or person's variables: each
    // service gets its own environment from its install.
    if (this.#pluginOrb)
      return pluginOrbEnvironmentReads(this.env, threadId).then(
        (reads): EnvironmentReads => ({
          snapshot: reads.snapshot as EnvironmentReads["snapshot"],
          signing: reads.signing as EnvironmentReads["signing"],
          gitHosts: this.#sourceControl.ownerlessGitHosts(),
          times: { environmentMs: 0, signingMs: 0, gitHostsMs: 0 },
        }),
      );
    const startedAt = Date.now();
    const times = { environmentMs: 0, signingMs: 0, gitHostsMs: 0 };
    const timed = <A>(name: keyof typeof times, read: Promise<A>) =>
      read.finally(() => {
        times[name] = Date.now() - startedAt;
      });
    // Independent D1 reads: a wake waits for the slowest, not their sum.
    return Effect.runPromise(decodeD1Binding(this.env.DB)).then((db) =>
      Promise.all([
        timed(
          "environmentMs",
          Effect.runPromise(resolveExecutionEnvironment(this.env, threadId)),
        ),
        timed(
          "signingMs",
          Effect.runPromise(resolveExecutionSigningPlan(this.env, threadId)),
        ),
        // Each provider's Git hosts, as they apply to the Thread's owner.
        timed(
          "gitHostsMs",
          this.#sourceControlWith(db).gitHosts(() =>
            this.#sourceThread(db, threadId).then(
              (thread) => thread?.ownerUserId,
            ),
          ),
        ),
      ]).then(([snapshot, signing, gitHosts]) => ({
        snapshot,
        signing,
        gitHosts,
        times,
      })),
    );
  }

  /** Start the repair's reads now, while the Orb wakes. */
  #prefetchEnvironmentReads(threadId: ThreadId) {
    if (this.#environmentReads?.threadId === threadId) return;
    const reads = this.#readEnvironment(threadId);
    reads.catch(() => undefined);
    this.#environmentReads = { threadId, startedAt: Date.now(), reads };
  }

  async #activateEnvironmentOnce(threadId: ThreadId) {
    const authority = this.#authority;
    if (
      authority === undefined ||
      authority.threadId !== threadId ||
      !this.#isTransportReady()
    )
      throw new Error("environment unavailable");
    const generation = this.#nextEnvironmentGeneration;
    if (!Number.isSafeInteger(generation) || generation < 1)
      throw new Error("environment unavailable");
    const nextGeneration = generation + 1;
    if (!Number.isSafeInteger(nextGeneration))
      throw new Error("environment unavailable");
    this.#nextEnvironmentGeneration = nextGeneration;
    await this.ctx.storage.put(
      ENVIRONMENT_GENERATION_STORAGE_KEY,
      nextGeneration,
    );
    const readsStartedAt = Date.now();
    // Reads a wake started are used once, and only by that wake; a failed
    // one is read again here.
    const prefetched =
      this.#environmentReads?.threadId === threadId &&
      readsStartedAt - this.#environmentReads.startedAt <
        DAEMON_ACTIVATION_DEADLINE_MS
        ? this.#environmentReads
        : undefined;
    this.#environmentReads = undefined;
    const { snapshot, signing, gitHosts, times } =
      prefetched === undefined
        ? await this.#readEnvironment(threadId)
        : await prefetched.reads.catch(() => this.#readEnvironment(threadId));
    const readsFinishedAt = Date.now();
    const legacyDefaultAuthor =
      signing.author.name === "dx" &&
      signing.author.email === "noreply@dx.local";
    const origin = new URL(this.env.DX_AUTH_URL as string).origin;
    const operation = environmentActivationOperation(
      snapshot,
      generation,
      {
        authorName: legacyDefaultAuthor ? "dxcodeagent" : signing.author.name,
        authorEmail: legacyDefaultAuthor
          ? "agent@dxcode.dev"
          : signing.author.email,
        threadUrl: `${origin}/threads/${threadId}`,
        // Preferred policy falls back to unsigned Git when no managed key is
        // available. Required signing stays fail-closed through Git's signer.
        signingEnabled:
          signing.policy === "required" || "credential" in signing,
        // A daemon before the co-author release rejects the field, so its
        // commits carry no dx co-author until it updates.
        ...(signing.dxCoAuthor && dxdAcceptsCoAuthor(authority.daemonRelease)
          ? { coAuthor: DX_CO_AUTHOR }
          : {}),
        ...dxdGitHostsField(gitHosts, authority.daemonRelease, origin),
      },
      {
        current: dxdAcceptsCurrentEnvironment(authority.daemonRelease),
        lowercaseNames: dxdAcceptsLowercaseEnvironmentNames(
          authority.daemonRelease,
        ),
      },
    );
    // Digest first: a daemon that already holds this exact environment
    // answers a 4 KiB control frame instead of receiving up to 14 MiB again.
    const digest = await environmentActivationDigest(operation);
    const checkStartedAt = Date.now();
    const checked = await this.#dispatchDaemonOperation(
      authority,
      { operation: "environment.check", generation, digest },
      DXD_MAX_REQUEST_FRAME_BYTES,
      ACTIVATION_TIMEOUT_MS,
    );
    if (!checked.ok) throw new Error("environment unavailable");
    let result = Schema.decodeUnknownSync(DxdEnvironmentActivateResult)(
      await checked.json(),
      { onExcessProperty: "error" },
    );
    const checkFinishedAt = Date.now();
    const checkKind = result.kind;
    if (result.generation !== generation || result.kind === "superseded")
      throw new Error("environment unavailable");
    if (result.kind !== "unchanged") {
      const response = await this.#dispatchDaemonOperation(
        authority,
        operation,
        DXD_MAX_ENVIRONMENT_REQUEST_FRAME_BYTES,
        ACTIVATION_TIMEOUT_MS,
      );
      if (!response.ok) throw new Error("environment unavailable");
      result = Schema.decodeUnknownSync(DxdEnvironmentActivateResult)(
        await response.json(),
        { onExcessProperty: "error" },
      );
    }
    if (
      result.generation !== generation ||
      result.kind === "unavailable" ||
      result.kind === "superseded" ||
      result.kind === "missing"
    )
      throw new Error("environment unavailable");
    threadDaemonLogger.info("Thread environment activation timing.", {
      event: "thread_environment_activation_timing",
      threadId,
      ...times,
      prefetched: prefetched !== undefined,
      prefetchAgeMs:
        prefetched === undefined
          ? undefined
          : readsStartedAt - prefetched.startedAt,
      readsMs: readsFinishedAt - readsStartedAt,
      prepareMs: checkStartedAt - readsFinishedAt,
      checkMs: checkFinishedAt - checkStartedAt,
      checkKind,
      activateMs: Date.now() - checkFinishedAt,
      kind: result.kind,
    });
    if (result.kind === "resume-timeout")
      threadDaemonLogger.warn("Thread resume hook exceeded its time bound.", {
        event: "thread_resume_timeout",
        threadId,
      });
    if (result.shell === "restart-required") {
      const heartbeat = this.#terminalHeartbeat;
      if (heartbeat !== undefined && heartbeat.state !== "absent")
        this.#terminalHeartbeat = { ...heartbeat, restartRequired: true };
      this.#otherTerminalHeartbeats = this.#otherTerminalHeartbeats.map(
        (other) =>
          other.state === "absent"
            ? other
            : { ...other, restartRequired: true },
      );
      const socket = this.#currentDaemonSocket();
      const currentAuthority = this.#authority;
      if (
        socket !== undefined &&
        currentAuthority !== undefined &&
        this.#sameDaemonAuthority(authority)
      )
        socket.serializeAttachment({
          kind: "daemon",
          generation: currentAuthority.generation,
          nonce: currentAuthority.attachmentNonce,
          terminal: this.#terminalHeartbeat,
          terminals: this.#otherTerminalHeartbeats,
        } satisfies DaemonAttachment);
      this.#terminals.environmentRestartRequired();
    }
    return { generation, revision: snapshot.revision };
  }

  async #refreshEnvironment(request: Request) {
    if (
      request.method !== "POST" ||
      request.headers.get("x-dx-environment-refresh") !== "1"
    )
      return new Response(null, { status: 404 });
    const threadId = Schema.decodeUnknownOption(ThreadId)(
      request.headers.get("x-dx-thread-id"),
    );
    if (Option.isNone(threadId)) return new Response(null, { status: 404 });
    // Reads a wake started may predate this change.
    this.#environmentReads = undefined;
    const authority = this.#authority;
    if (authority === undefined || authority.threadId !== threadId.value)
      return new Response(null, { status: 404 });
    if (!this.#isTransportReady()) {
      this.#environmentReady = false;
      this.#appliedEnvironment = undefined;
      await this.ctx.storage.delete(APPLIED_ENVIRONMENT_STORAGE_KEY);
      return new Response(null, { status: 204 });
    }
    try {
      await this.#activateEnvironment(threadId.value);
      return new Response(null, { status: 204 });
    } catch {
      return new Response(null, { status: 503 });
    }
  }

  async #drainDaemon(request: Request): Promise<Response> {
    if (
      request.method !== "POST" ||
      request.headers.get("x-dx-daemon-drain") !== "1"
    )
      return new Response(null, { status: 404 });
    const threadId = Schema.decodeUnknownOption(ThreadId)(
      request.headers.get("x-dx-thread-id"),
    );
    const reason = request.headers.get("x-dx-daemon-drain-reason");
    if (
      Option.isNone(threadId) ||
      ![
        "thread-archived",
        "workspace-paused",
        "thread-deleted",
        "workspace-lost",
      ].includes(reason ?? "")
    )
      return new Response(null, { status: 404 });
    const authority = this.#authority;
    if (authority !== undefined && authority.threadId !== threadId.value)
      return new Response(null, { status: 404 });
    this.#drainEpoch += 1;
    this.#readinessProbe?.settle("drained");
    const retry =
      reason === "thread-archived"
        ? "after-unarchive"
        : reason === "workspace-paused"
          ? "on-focus"
          : "never";
    this.#terminals.closeForLifecycle(
      reason as
        | "thread-archived"
        | "workspace-paused"
        | "thread-deleted"
        | "workspace-lost",
      retry,
      1000,
    );
    // The drain stops the Orb: its run ends at the daemon's last heartbeat.
    this.#endOrbRun(
      threadId.value,
      this.#lastHeartbeatAt ?? authority?.lastSeen ?? Date.now(),
      Date.now(),
    );
    this.#authority = undefined;
    this.#pendingChangesRefresh = undefined;
    this.#failAllPending();
    this.#proxyRelay.daemonUnavailable();
    this.#fenceDaemonSockets();
    for (const resolve of this.#readinessWaiters) resolve();
    this.#readinessWaiters.clear();
    this.#clearTerminalHeartbeats();
    this.#environmentReady = false;
    this.#appliedEnvironment = undefined;
    this.#workspaces.recordResidentTerminalHeartbeat(threadId.value, undefined);
    await Promise.all([
      this.ctx.storage.delete(AUTHORITY_STORAGE_KEY),
      this.ctx.storage.delete(APPLIED_ENVIRONMENT_STORAGE_KEY),
      this.ctx.storage.put(ORB_RUNS_STORAGE_KEY, this.#orbRuns),
    ]);
    await revokeThreadDaemonApiKey(this.env, authority?.apiKeyId);
    // And every other key of the Thread: none may outlive the drain.
    await revokeEarlierThreadDaemonApiKeys(this.env, threadId.value, "");
    // A deleted Thread never comes back, so nothing it stored is kept.
    if (reason === "thread-deleted") {
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
    }
    return new Response(null, { status: 204 });
  }

  #inPlannedHandoff() {
    return (
      this.#plannedHandoffUntil !== undefined &&
      Date.now() < this.#plannedHandoffUntil
    );
  }

  #isTransportReady(now = Date.now()) {
    const authority = this.#authority;
    return (
      authority?.attachmentNonce !== undefined &&
      authority.lastSeen !== undefined &&
      authority.release === DXD_RELEASE &&
      authority.protocolMajor === DXD_PROTOCOL_MAJOR &&
      authority.terminalVersion === DXD_TERMINAL_VERSION &&
      authority.workloadIdentityVersion === DXD_WORKLOAD_IDENTITY_VERSION &&
      now - authority.lastSeen <= DXD_HEARTBEAT_LEASE_MS &&
      this.ctx.getWebSockets().some((socket) => {
        const attachment = socket.deserializeAttachment() as
          | DaemonAttachment
          | undefined;
        return (
          attachment?.kind === "daemon" &&
          attachment.generation === authority.generation &&
          attachment.nonce === authority.attachmentNonce
        );
      })
    );
  }

  /**
   * The daemon was heard within two heartbeat intervals. A paused guest's
   * socket can stay open for the whole lease; dispatching to it would wait
   * out a request timeout, so a stale transport is probed first instead.
   */
  #isHeartbeatFresh(now = Date.now()) {
    return (
      this.#lastHeartbeatAt !== undefined &&
      now - this.#lastHeartbeatAt <= 2 * DXD_HEARTBEAT_INTERVAL_MS + 1_000
    );
  }

  /**
   * Act on an expired heartbeat lease instead of waiting for the next
   * request: a paused guest's socket stays open, and an attached Terminal
   * that is not in view relies on this object to learn the daemon is gone.
   * The check is a storage alarm, which survives hibernation and resets; an
   * in-memory timer does not. Heartbeats only move the in-memory time, so a
   * live daemon costs one alarm write per lease.
   */
  #armDaemonLease() {
    if (this.#leaseCheckAt !== undefined && this.#leaseCheckAt > Date.now())
      return;
    this.#leaseCheckAt = Date.now() + DXD_HEARTBEAT_LEASE_MS;
    void this.#scheduleAlarm().catch(() => undefined);
  }

  /** Point the single alarm at the earliest lease check or activation deadline. */
  async #scheduleAlarm(attemptCheckAt?: number) {
    const attempt =
      attemptCheckAt === undefined
        ? await this.#readDaemonActivationAttempt()
        : undefined;
    // A wake forgets the session check; sockets that still have a session
    // bring it back, so a lease or activation alarm never pushes it out.
    if (
      this.#sessionCheckAt === undefined &&
      this.ctx
        .getWebSockets()
        .some((socket) => this.#browserSessionOf(socket) !== undefined)
    )
      this.#sessionCheckAt = Date.now() + sessionSocketCheckMs(this.env);
    const next = [
      attemptCheckAt ??
        (attempt === undefined ? undefined : attempt.deadlineAt + 1_000),
      this.#leaseCheckAt,
      this.#sessionCheckAt,
    ].filter((value): value is number => value !== undefined);
    if (next.length === 0) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(Math.min(...next));
  }

  /** Returns the daemon socket to drop when the lease expired, if any. */
  async #expiredDaemonSocket(now: number) {
    const authority = this.#authority;
    if (authority?.attachmentNonce === undefined) return undefined;
    const socket = this.ctx.getWebSockets().find((candidate) => {
      const attachment = candidate.deserializeAttachment() as
        | DaemonAttachment
        | undefined;
      return (
        attachment?.kind === "daemon" &&
        attachment.generation === authority.generation &&
        attachment.nonce === authority.attachmentNonce
      );
    });
    if (socket === undefined) return undefined;
    // A fresh instance has not heard the daemon itself; the persisted time
    // lags the last heartbeat by at most one persistence interval.
    let deadline: number | undefined =
      this.#lastHeartbeatAt === undefined
        ? undefined
        : this.#lastHeartbeatAt + DXD_HEARTBEAT_LEASE_MS;
    if (deadline === undefined) {
      const stored = (await this.ctx.storage.get(AUTHORITY_STORAGE_KEY)) as
        | { readonly lastSeen?: number }
        | undefined;
      if (stored?.lastSeen !== undefined)
        deadline =
          stored.lastSeen +
          DXD_HEARTBEAT_LEASE_MS +
          HEARTBEAT_PERSIST_INTERVAL_MS;
    }
    if (deadline !== undefined && now < deadline) {
      this.#leaseCheckAt = deadline;
      return undefined;
    }
    threadDaemonLogger.info("Thread daemon heartbeat lease expired.", {
      event: "thread_daemon_lease_expired",
      threadId: authority.threadId,
      silentMs:
        this.#lastHeartbeatAt === undefined
          ? undefined
          : now - this.#lastHeartbeatAt,
      browserSessions: this.#terminals.sessionCount,
    });
    return socket;
  }

  #isReady(now = Date.now()) {
    return (
      this.#environmentReady &&
      this.#repair === undefined &&
      this.#isTransportReady(now)
    );
  }

  #currentDaemonSocket() {
    const authority = this.#authority;
    if (
      authority?.attachmentNonce === undefined ||
      authority.lastSeen === undefined ||
      Date.now() - authority.lastSeen > DXD_HEARTBEAT_LEASE_MS
    )
      return undefined;
    return this.ctx.getWebSockets().find((socket) => {
      const attachment = socket.deserializeAttachment() as
        | DaemonAttachment
        | undefined;
      return (
        attachment?.kind === "daemon" &&
        attachment.generation === authority.generation &&
        attachment.nonce === authority.attachmentNonce
      );
    });
  }

  #isCurrentWorkloadIdentityAuthority(
    expected: DaemonAuthority,
    socket: WebSocket,
  ) {
    const current = this.#authority;
    return (
      current !== undefined &&
      current.threadId === expected.threadId &&
      current.generation === expected.generation &&
      current.apiKeyId === expected.apiKeyId &&
      current.release === expected.release &&
      current.protocolMajor === expected.protocolMajor &&
      current.terminalVersion === expected.terminalVersion &&
      current.workloadIdentityVersion === expected.workloadIdentityVersion &&
      current.runtimeProvider === expected.runtimeProvider &&
      current.runtimeAssurance === expected.runtimeAssurance &&
      current.attachmentNonce === expected.attachmentNonce &&
      this.#currentDaemonSocket() === socket
    );
  }

  /**
   * Native Git credentials follow the Thread owner, not the Thread's source:
   * the provider whose host Git asks for issues one for the owner's own
   * connection (github.com receives the owner's GitHub App user token).
   * Provider access decides which repositories it reaches.
   */
  async #issueNativeGitCredential(
    threadId: string,
    request: Extract<
      DxdWorkloadIdentityRequest["request"],
      { kind: "git-credential" }
    >,
  ) {
    const db = await Effect.runPromise(decodeD1Binding(this.env.DB));
    const thread = await this.#sourceThread(db, threadId);
    if (thread === undefined) return undefined;
    // An archived or deleted Thread gets none, even with its owner kept.
    return nativeGitCredentialFor(db, this.#sourceControlWith(db), thread, {
      host: request.host.toLowerCase(),
      ...(request.path === undefined ? {} : { path: request.path }),
    });
  }

  async #issueWorkloadIdentity(
    socket: WebSocket,
    authority: DaemonAuthority,
    message: DxdWorkloadIdentityRequest,
  ) {
    if (
      message.generation !== authority.generation ||
      this.#pendingWorkloadIdentityRequests.has(message.requestId)
    )
      return;
    const current = () =>
      this.#isCurrentWorkloadIdentityAuthority(authority, socket);
    let result:
      | {
          readonly kind: "issued";
          readonly token: string;
          readonly expiresAt: number;
        }
      | { readonly kind: "signed"; readonly signature: string }
      | {
          readonly kind: "credential";
          readonly username: string;
          readonly password: string;
        }
      | { readonly kind: "unauthorized" | "unavailable" };
    if (
      this.#pendingWorkloadIdentityRequests.size >=
      MAX_PENDING_WORKLOAD_IDENTITY_REQUESTS
    ) {
      result = { kind: "unavailable" };
    } else {
      this.#pendingWorkloadIdentityRequests.add(message.requestId);
      try {
        if ("kind" in message.request && message.request.kind === "git-sign") {
          // The schema already restricts the payload to base64url.
          const payload = decodeBase64Url(message.request.payloadBase64);
          const text = new TextDecoder("utf-8", { fatal: true }).decode(
            payload,
          );
          const plan = await Effect.runPromise(
            resolveExecutionSigningPlan(this.env, authority.threadId),
          );
          const credential = "credential" in plan ? plan.credential : undefined;
          const identities = nativeGitCommitIdentities(text);
          if (
            plan.policy === "disabled" ||
            credential === undefined ||
            identities?.committer[1] !== plan.author.name ||
            identities.committer[2] !== plan.author.email ||
            identities.author[1] !== plan.author.name ||
            identities.author[2] !== plan.author.email
          ) {
            result = { kind: "unavailable" };
          } else {
            result = {
              kind: "signed",
              signature: await signGitPayload(
                credential.privateKey,
                credential.publicKey,
                payload,
              ),
            };
          }
        } else if (
          "kind" in message.request &&
          message.request.kind === "git-credential"
        ) {
          const credential = await this.#issueNativeGitCredential(
            authority.threadId,
            message.request,
          ).catch((cause: unknown) => {
            const reason = (cause as { readonly reason?: unknown } | undefined)
              ?.reason;
            threadDaemonLogger.warn("Native Git credential unavailable.", {
              event: "native_git_credential",
              threadId: authority.threadId,
              failure: (() => {
                if (typeof reason === "string") return reason;
                const provider = this.#sourceControl.describeError(cause);
                return provider !== undefined
                  ? `${provider.provider}-${provider.category}`
                  : cause instanceof Error
                    ? cause.name
                    : "unknown";
              })(),
            });
            throw cause;
          });
          result =
            credential === undefined
              ? { kind: "unavailable" }
              : { kind: "credential", ...credential };
        } else {
          const issued = await workloadIdentityBroker.issue(
            this.env,
            {
              threadId: Schema.decodeUnknownSync(ThreadId)(authority.threadId),
              runtimeProvider: authority.runtimeProvider,
              runtimeAssurance: authority.runtimeAssurance,
              isCurrent: current,
            },
            message.request,
          );
          result = { kind: "issued", ...issued };
        }
      } catch (cause) {
        result = {
          kind: workloadIdentityRefused(cause, this.#sourceControl)
            ? "unauthorized"
            : "unavailable",
        };
      } finally {
        this.#pendingWorkloadIdentityRequests.delete(message.requestId);
      }
    }
    if (!current()) {
      // The helper asks again once the daemon's next connection is current.
      threadDaemonLogger.info("Workload identity answer not sent.", {
        event: "thread_daemon_workload_identity_dropped",
        threadId: authority.threadId,
        kind: result.kind,
      });
      return;
    }
    let encoded = JSON.stringify({
      type: "workload-identity.response",
      generation: authority.generation,
      requestId: message.requestId,
      result,
    });
    if (utf8ExceedsBytes(encoded, DXD_MAX_WORKLOAD_IDENTITY_FRAME_BYTES)) {
      encoded = JSON.stringify({
        type: "workload-identity.response",
        generation: authority.generation,
        requestId: message.requestId,
        result: { kind: "unavailable" },
      });
    }
    if (!current()) return;
    try {
      socket.send(encoded);
    } catch {
      await this.#loseDaemonConnection(socket, true);
    }
  }

  /**
   * Name the release this Core pins after every registration. The daemon
   * compares its digest with the image it runs; when they differ it
   * downloads and verifies in the background and swaps at a quiet moment,
   * keeping its shell. A missing release configuration (local mode) leaves
   * the daemon as it is.
   */
  async #requestDaemonUpdate(
    socket: WebSocket,
    authority: DaemonAuthority,
    daemonRelease: string,
  ) {
    let release: { url: string; sha256: string };
    try {
      release = await loadDaemonReleaseMetadata(this.env);
    } catch {
      return;
    }
    const message = Schema.decodeUnknownOption(DxdUpdateMessage)({
      type: "update",
      generation: authority.generation,
      url: release.url,
      sha256: release.sha256,
      release: DXD_RELEASE,
    });
    if (Option.isNone(message)) return;
    if (daemonRelease !== DXD_RELEASE)
      threadDaemonLogger.info("Thread daemon update requested.", {
        event: "thread_daemon_update_requested",
        threadId: authority.threadId,
        from: daemonRelease,
        to: DXD_RELEASE,
      });
    try {
      socket.send(JSON.stringify(message.value));
    } catch {
      // The socket closes on its own; the next registration retries.
    }
  }

  /**
   * The Thread a daemon request outside its socket comes from: the key is
   * checked exactly as a daemon registration checks it, hash first and then
   * its D1 row, owner, active lifecycle, and reachable Project. Anything else
   * answers 404 (not this Thread's object) or 401 (not this Thread's key).
   */
  async #authenticateDaemonRequest(
    request: Request,
  ): Promise<ThreadId | Response> {
    const authority = this.#authority;
    const key = threadDaemonBearer(request.headers.get("authorization"));
    if (
      request.headers.get("x-dx-daemon-ingress") !== "1" ||
      authority === undefined
    )
      return new Response(null, { status: 404 });
    const threadId = Schema.decodeUnknownOption(ThreadId)(
      request.headers.get("x-dx-thread-id"),
    );
    if (Option.isNone(threadId) || threadId.value !== authority.threadId)
      return new Response(null, { status: 404 });
    if (key === undefined) return new Response(null, { status: 401 });
    if (authority.apiKeyHash === undefined) {
      const verified = await verifyThreadDaemonApiKey(
        this.env,
        threadId.value,
        request.headers.get("authorization"),
      );
      if (verified?.keyId !== authority.apiKeyId)
        return new Response(null, { status: 401 });
    } else if (
      threadDaemonApiKeyHash(key) !== authority.apiKeyHash ||
      !(await confirmThreadDaemonApiKey(
        this.env,
        threadId.value,
        authority.apiKeyId,
      ))
    )
      return new Response(null, { status: 401 });
    return threadId.value;
  }

  /**
   * Draft plugins for this Thread (`dxd plugin load`, `unload`, `list`):
   * kept in this object's storage, never in D1, so the agent learns about a
   * change between tool calls with one call here and reads nothing when
   * there is none. `plugins/drafts/daemon.ts` decides the rest.
   */
  async #serveDaemonPluginDraft(request: Request) {
    const threadId = await this.#authenticateDaemonRequest(request);
    if (threadId instanceof Response) return threadId;
    const body = await readBoundedText(request, MAX_PLUGIN_DRAFT_BODY_BYTES);
    if (body === undefined) return new Response(null, { status: 413 });
    const { handlePluginDraftRequest } = await import(
      "../plugins/drafts/daemon.js"
    );
    return handlePluginDraftRequest(this.env, {
      threadId,
      body,
      store: this.#draftStore(),
      waitUntil: (promise) => this.ctx.waitUntil(promise),
    });
  }

  #drafts: DraftStore | undefined;
  #draftStore() {
    this.#drafts ??= new DraftStore(this.ctx.storage);
    return this.#drafts;
  }

  /**
   * This Thread's draft plugins for its agent: nothing but the revision
   * when `known` is current, so asking between tool calls costs one call
   * to this object and no D1 read.
   */
  async pluginDrafts(
    threadId: string,
    known?: number,
  ): Promise<{
    readonly revision: number;
    readonly drafts?: ReadonlyArray<StoredDraft>;
  }> {
    if (Option.isNone(Schema.decodeUnknownOption(ThreadId)(threadId)))
      return { revision: 0, drafts: [] };
    const state = await this.#draftStore().read();
    return state.revision === known
      ? { revision: state.revision }
      : { revision: state.revision, drafts: state.drafts };
  }

  /** A draft view's file, by the draft's name and the file's sha256. */
  async draftViewFile(
    threadId: string,
    name: string,
    integrity: string,
  ): Promise<string | undefined> {
    if (Option.isNone(Schema.decodeUnknownOption(ThreadId)(threadId)))
      return undefined;
    return this.#draftStore().viewFile(name, integrity);
  }

  /** A draft view's state; undefined before its code first sets it. */
  async draftViewState(
    threadId: string,
    name: string,
    viewId: string,
  ): Promise<DraftViewState | undefined> {
    if (Option.isNone(Schema.decodeUnknownOption(ThreadId)(threadId)))
      return undefined;
    return this.#draftStore().viewState(name, viewId);
  }

  /** `ctx.views.set` from a draft: one write, one call at a time. */
  async setDraftViewState(
    threadId: string,
    name: string,
    viewId: string,
    path: string,
    value: unknown,
  ): Promise<SetDraftViewStateResult> {
    if (Option.isNone(Schema.decodeUnknownOption(ThreadId)(threadId)))
      return { ok: false, code: "unknown-view", message: "No such Thread." };
    return this.#draftStore().setViewState(name, viewId, path, value);
  }

  /** Unloads a draft, as when the plugin it drafted is kept. */
  async unloadPluginDraft(threadId: string, name: string): Promise<boolean> {
    if (Option.isNone(Schema.decodeUnknownOption(ThreadId)(threadId)))
      return false;
    return this.#draftStore().remove(name);
  }

  /**
   * Thread storage for `dxd files put` and `dxd files get`. Only a request
   * carrying this Thread's own key reaches it, so a Thread writes only its
   * own storage; `thread-storage/daemon.ts` decides the rest.
   */
  async #serveDaemonStorage(request: Request) {
    const threadId = await this.#authenticateDaemonRequest(request);
    if (threadId instanceof Response) return threadId;
    return serveDaemonStorage(this.env, {
      threadId,
      method: request.method,
      path: request.headers.get("x-dx-storage-path") ?? "/invalid",
      body: request.method === "POST" ? await request.text() : undefined,
    });
  }

  /**
   * Describe a message attachment for `dxd files get` in the guest. The key
   * is checked exactly as a daemon registration checks it, hash first and
   * then its D1 row, owner, active lifecycle, and reachable Project; the
   * download then reads as the Thread's owner. The answer is a presigned R2
   * URL the guest fetches directly, so no bytes pass through Core; only
   * local development streams them here.
   */
  async #serveDaemonAttachment(request: Request) {
    const threadId = await this.#authenticateDaemonRequest(request);
    if (threadId instanceof Response) return threadId;
    const attachmentId = request.headers.get("x-dx-attachment-id") ?? undefined;
    const transfer = attachmentTransfer(this.env);
    const db = this.env.DB;
    if (
      !isAttachmentId(attachmentId) ||
      transfer === undefined ||
      db === undefined ||
      this.env.DX_STORAGE === undefined
    )
      return new Response(null, { status: 404 });
    // The daemon key acts as the Thread's owner: it reads any attachment
    // the owner could open, not only files sent in this Thread.
    const owner = await db
      .prepare("SELECT owner_user_id FROM threads WHERE id = ?")
      .bind(threadId)
      .first<{ readonly owner_user_id: string }>();
    const row = await findAttachment(db, attachmentId);
    if (
      owner === null ||
      row === null ||
      !(await canReadAttachment(db, row, userPrincipal(owner.owner_user_id)))
    )
      return new Response(null, { status: 404 });
    const url = await transfer.readUrl(
      row.object_key,
      attachmentResponseType(row, true),
    );
    return Response.json(
      { url, name: row.filename, size: row.size },
      { headers: { "cache-control": "no-store" } },
    );
  }

  /**
   * Admit a daemon by the hash of the Thread's one key. An authority from
   * before hashes were kept proves the key once through D1 and learns its
   * hash. D1 then confirms the key row, owner and active lifecycle behind the
   * admission; a failed confirmation closes the socket and forgets the hash.
   */
  async #acceptDaemon(request: Request) {
    const authority = this.#authority;
    const key = threadDaemonBearer(request.headers.get("authorization"));
    if (
      request.headers.get("x-dx-daemon-ingress") !== "1" ||
      request.headers.get("upgrade")?.toLowerCase() !== "websocket" ||
      authority === undefined
    )
      return new Response(null, { status: 404 });
    const threadId = Schema.decodeUnknownOption(ThreadId)(
      request.headers.get("x-dx-thread-id"),
    );
    if (Option.isNone(threadId) || threadId.value !== authority.threadId)
      return new Response(null, { status: 404 });
    if (key === undefined) return new Response(null, { status: 404 });
    const hash = threadDaemonApiKeyHash(key);
    let learned = false;
    if (authority.apiKeyHash === undefined) {
      const verified = await verifyThreadDaemonApiKey(
        this.env,
        threadId.value,
        request.headers.get("authorization"),
      );
      if (verified?.keyId !== authority.apiKeyId)
        return this.#rejectDaemonKey(threadId.value, hash);
      learned = true;
    } else if (hash !== authority.apiKeyHash)
      return this.#rejectDaemonKey(threadId.value, hash);
    // The authority may have been replaced while this request waited.
    const current = this.#authority;
    if (
      current?.threadId !== authority.threadId ||
      current.apiKeyId !== authority.apiKeyId
    )
      return new Response(null, { status: 401 });
    if (learned && current.apiKeyHash === undefined) {
      this.#authority = { ...current, apiKeyHash: hash };
      await this.ctx.storage.put(AUTHORITY_STORAGE_KEY, this.#authority);
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.serializeAttachment({
      kind: "daemon",
      ...(learned ? {} : { confirming: true }),
    } satisfies DaemonAttachment);
    this.ctx.acceptWebSocket(server);
    if (!learned) {
      // The upgrade does not wait for D1, but no daemon message is handled
      // until D1 confirms the key: a revoked key fails closed.
      const confirmation = this.#confirmDaemonKey(
        server,
        threadId.value,
        authority.apiKeyId,
      );
      this.#daemonConfirmations.set(server, confirmation);
      this.ctx.waitUntil(confirmation);
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * The provider the Thread was created on, never a deployment default. It
   * never changes, so the Thread's authority names it; an authority stored
   * by a release before it did is read from the Thread's pin.
   */
  async #runtimeProvider(
    threadId: ThreadId,
    known: DaemonAuthority | undefined,
    resolved: () => void,
  ): Promise<OrbProviderId> {
    const stored: OrbProviderId | undefined = known?.runtimeProvider;
    if (stored !== undefined) return stored;
    try {
      return await this.#workspaces.pinnedProvider(threadId);
    } finally {
      resolved();
    }
  }

  /**
   * Mints the Thread's daemon key and makes it the authority's only valid
   * key: stored here, then every earlier key revoked. `known` is the
   * Thread's current authority (a re-key); without one, the new authority
   * starts a new generation on the Thread's pinned provider, read beside
   * the mint. A drain or deadline meanwhile revokes the new key.
   */
  async #prepareDaemonKey(
    threadId: ThreadId,
    known: DaemonAuthority | undefined,
    epoch: number,
    signal: AbortSignal,
    progress: { readonly providerResolved: () => void },
  ): Promise<{ id: string; key: Redacted.Redacted<string> }> {
    const cancelled = () => signal.aborted || epoch !== this.#drainEpoch;
    // The provider the Thread was created on, never a deployment default.
    const [provider, minted] = await Promise.allSettled([
      this.#runtimeProvider(threadId, known, progress.providerResolved),
      mintThreadDaemonApiKey(this.env, threadId),
    ]);
    if (minted.status === "rejected") throw minted.reason;
    const credential = minted.value;
    if (provider.status === "rejected" || cancelled()) {
      await revokeThreadDaemonApiKey(this.env, credential.id);
      if (provider.status === "rejected") throw provider.reason;
      throw new Error("activation deadline exceeded");
    }
    const apiKeyHash = threadDaemonApiKeyHash(Redacted.value(credential.key));
    // Read again: the authority may have changed while the key was minted.
    const current = this.#authority;
    await this.#rememberDaemonKey(apiKeyHash, current?.apiKeyHash);
    if (known !== undefined && current?.threadId === threadId) {
      // One generation per Thread for its whole life. Only Core's own
      // expected versions are refreshed here.
      this.#authority = {
        ...current,
        apiKeyId: credential.id,
        apiKeyHash,
        release: DXD_RELEASE,
        protocolMajor: DXD_PROTOCOL_MAJOR,
        terminalVersion: DXD_TERMINAL_VERSION,
        workloadIdentityVersion: DXD_WORKLOAD_IDENTITY_VERSION,
        runtimeProvider: provider.value,
      };
      await this.ctx.storage.put(AUTHORITY_STORAGE_KEY, this.#authority);
      threadDaemonLogger.warn("Thread daemon key replaced.", {
        event: "thread_daemon_rekey",
        threadId,
      });
    } else {
      this.#authority = {
        threadId,
        generation: Schema.decodeUnknownSync(DaemonGenerationSchema)(
          randomBase64Url(24),
        ),
        apiKeyId: credential.id,
        apiKeyHash,
        release: DXD_RELEASE,
        protocolMajor: DXD_PROTOCOL_MAJOR,
        terminalVersion: DXD_TERMINAL_VERSION,
        workloadIdentityVersion: DXD_WORKLOAD_IDENTITY_VERSION,
        runtimeProvider: provider.value,
        runtimeAssurance: "dx_dxd_channel_v1",
      };
      await this.ctx.storage.put(AUTHORITY_STORAGE_KEY, this.#authority);
      this.#failAllPending();
      // The superseded socket's close no longer matches this authority,
      // so its proxy streams end here.
      this.#proxyRelay.daemonUnavailable();
      this.#fenceDaemonSockets();
    }
    // Only the newest key is ever valid.
    await revokeEarlierThreadDaemonApiKeys(this.env, threadId, credential.id);
    if (cancelled()) throw new Error("activation deadline exceeded");
    return credential;
  }

  /**
   * The Orb's dxd presented a key this authority does not hold: a stale
   * config, such as one restored from a snapshot taken before the key was
   * replaced (#1584). Without a connected daemon, the next activation
   * delivers a new key; a connected one keeps its key.
   */
  /**
   * At most one re-key per DAEMON_REKEY_INTERVAL_MS, across object restarts,
   * so a daemon that keeps presenting a wrong key can't mint keys without
   * bound; until then activations only nudge.
   */
  async #rekeyAllowed(threadId: ThreadId) {
    const now = Date.now();
    const last = await this.ctx.storage.get<number>(REKEYED_AT_STORAGE_KEY);
    if (last !== undefined && now - last < DAEMON_REKEY_INTERVAL_MS) {
      threadDaemonLogger.warn("Thread daemon re-key deferred.", {
        event: "thread_daemon_rekey_deferred",
        threadId,
        retryInMs: DAEMON_REKEY_INTERVAL_MS - (now - last),
      });
      return false;
    }
    await this.ctx.storage.put(REKEYED_AT_STORAGE_KEY, now);
    return true;
  }

  #rejectDaemonKey(threadId: ThreadId, hash: string) {
    // Only a key this object minted for the Thread is stale; anything else
    // is a guess, which must not cost the Thread a re-key (#2671).
    const stale = this.#mintedKeyHashes?.includes(hash) ?? true;
    if (stale && !this.#isTransportReady() && !this.#rekey) {
      this.#rekey = true;
      threadDaemonLogger.warn("Thread daemon presented a stale key.", {
        event: "thread_daemon_key_rejected",
        threadId,
      });
    }
    // The same answer as for a Thread without a daemon: a wrong key learns
    // nothing about the Thread (#2671).
    return new Response(null, { status: 404 });
  }

  /**
   * Remembers a key minted for the Thread, so the daemon may present it
   * later as a stale key. `previous`, the authority's key before it, seeds
   * the list stored by a release before it was kept.
   */
  async #rememberDaemonKey(hash: string, previous: string | undefined) {
    const known =
      this.#mintedKeyHashes ?? (previous === undefined ? [] : [previous]);
    this.#mintedKeyHashes = [
      ...known.filter((each) => each !== hash),
      hash,
    ].slice(-MINTED_KEY_HASHES_LIMIT);
    await this.ctx.storage.put(
      MINTED_KEY_HASHES_STORAGE_KEY,
      this.#mintedKeyHashes,
    );
  }

  async #confirmDaemonKey(
    socket: WebSocket,
    threadId: ThreadId,
    keyId: string,
  ): Promise<boolean> {
    let confirmed: boolean;
    try {
      confirmed = await confirmThreadDaemonApiKey(this.env, threadId, keyId);
    } catch {
      confirmed = false;
    }
    if (confirmed) {
      socket.serializeAttachment({ kind: "daemon" } satisfies DaemonAttachment);
      this.#daemonConfirmations.delete(socket);
      return true;
    }
    threadDaemonLogger.warn("Thread daemon key confirmation failed.", {
      event: "thread_daemon_key_unconfirmed",
      threadId,
    });
    const current = this.#authority;
    if (current?.apiKeyId === keyId && current.apiKeyHash !== undefined) {
      // The next registration proves the key through D1 again.
      const { apiKeyHash: _, ...withoutHash } = current;
      this.#authority = withoutHash;
      await this.ctx.storage.put(AUTHORITY_STORAGE_KEY, withoutHash);
    }
    if (this.#currentDaemonSocket() === socket)
      await this.#loseDaemonConnection(socket, true);
    else
      try {
        socket.close(1008, "Daemon key rejected.");
      } catch {
        // Already closed.
      }
    this.#daemonConfirmations.delete(socket);
    return false;
  }

  async #queueChangesRefresh(request: Request) {
    if (
      request.method !== "POST" ||
      request.headers.get("x-dx-changes-refresh") !== "1" ||
      request.headers.get("x-dx-thread-id") !== this.#authority?.threadId
    )
      return new Response(null, { status: 503 });
    const body = await request.text();
    if (utf8ExceedsBytes(body, DXD_MAX_CONTROL_FRAME_BYTES))
      return new Response(null, { status: 400 });
    let decoded: unknown;
    try {
      decoded = JSON.parse(body);
    } catch {
      return new Response(null, { status: 400 });
    }
    const refresh = Schema.decodeUnknownOption(DxdChangesRefreshMessage)(
      decoded,
      { onExcessProperty: "error" },
    );
    if (Option.isNone(refresh)) return new Response(null, { status: 400 });
    const frame = JSON.stringify(refresh.value);
    const socket = this.#currentDaemonSocket();
    if (socket === undefined || !this.#isReady())
      // The daemon is connecting or repairing: send it once it is ready.
      this.#pendingChangesRefresh = frame;
    else socket.send(frame);
    return new Response(null, { status: 202 });
  }

  async webSocketMessage(
    socket: WebSocket,
    frame: string | ArrayBuffer,
  ): Promise<void> {
    const admission = socket.deserializeAttachment() as
      | SocketAttachment
      | undefined;
    if (admission?.kind === "daemon" && admission.confirming === true) {
      // Hold the daemon's messages until D1 confirms its key. A confirmation
      // lost to an object restart cannot be awaited: fail closed.
      const confirmation = this.#daemonConfirmations.get(socket);
      if (confirmation === undefined) {
        try {
          socket.close(1008, "Daemon key unconfirmed.");
        } catch {
          // Already closed.
        }
        return;
      }
      if (await confirmation) return this.webSocketMessage(socket, frame);
      return;
    }
    const frameBytes =
      typeof frame === "string" ? utf8ByteLength(frame) : frame.byteLength;
    const authority = this.#authority;
    const attachment = socket.deserializeAttachment() as
      | SocketAttachment
      | undefined;
    if (attachment?.kind === "changes-browser") {
      // This channel grants observation only, never terminal or daemon commands.
      socket.close(1008, "Read-only channel");
      return;
    }
    if (attachment?.kind === "resident-browser") {
      await this.#terminals.receiveBrowser(socket, frame);
      return;
    }
    if (attachment?.kind === "proxy-browser") {
      this.#proxyRelay.receiveBrowser(socket, attachment, frame);
      return;
    }
    const currentIdentity =
      authority !== undefined &&
      attachment?.kind === "daemon" &&
      attachment?.generation === authority.generation &&
      attachment.nonce === authority.attachmentNonce;
    const current =
      currentIdentity &&
      authority.lastSeen !== undefined &&
      Date.now() - authority.lastSeen <= DXD_HEARTBEAT_LEASE_MS;
    if (typeof frame !== "string") {
      if (currentIdentity && !current) {
        await this.#loseDaemonConnection(socket, true);
        return;
      }
      if (!current) return;
      if (isDxdProxyFrame(new Uint8Array(frame, 0, Math.min(12, frameBytes)))) {
        try {
          this.#proxyRelay.receiveDaemonFrame(socket, frame);
        } catch {
          socket.close(1008, "Invalid daemon message.");
        }
        return;
      }
      if (
        isDxdSandboxChunkFrame(
          new Uint8Array(frame, 0, Math.min(8, frameBytes)),
        )
      ) {
        // The daemon holds its next chunk frames until this one is counted.
        if (authority.chunkAcks === true)
          socket.send(JSON.stringify({ type: "chunk-ack" }));
        this.#settleSandboxChunk(socket, authority, frame);
        return;
      }
      if (frameBytes > DXD_TERMINAL_MAX_FRAME_BYTES) {
        socket.close(1009, "");
        return;
      }
      try {
        this.#terminals.receiveBinary(frame);
      } catch {
        socket.close(1008, "");
      }
      return;
    }
    if (frameBytes > DXD_MAX_CLIENT_FRAME_BYTES) {
      socket.close(1008, "Invalid daemon message.");
      return;
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(frame);
    } catch {
      socket.close(1008, "Invalid daemon message.");
      return;
    }
    const messageType =
      typeof decoded === "object" && decoded !== null && "type" in decoded
        ? decoded.type
        : undefined;
    if (typeof messageType === "string" && messageType.startsWith("proxy.")) {
      const proxyMessage =
        frameBytes > DXD_PROXY_MAX_HEAD_FRAME_BYTES
          ? Option.none()
          : Schema.decodeUnknownOption(DxdProxyClientMessage)(decoded, {
              onExcessProperty: "error",
            });
      if (Option.isNone(proxyMessage)) {
        // A message for one stream that Core cannot use fails that stream;
        // only one that names no stream ends the daemon connection.
        const streamId =
          typeof decoded === "object" &&
          decoded !== null &&
          "streamId" in decoded
            ? decoded.streamId
            : undefined;
        if (
          typeof streamId !== "number" ||
          !Number.isInteger(streamId) ||
          streamId < 1 ||
          streamId > DXD_PROXY_MAX_STREAM_ID
        ) {
          socket.close(1008, "Invalid daemon message.");
          return;
        }
        if (current) this.#proxyRelay.rejectDaemonMessage(socket, streamId);
        return;
      }
      if (currentIdentity && !current) {
        await this.#loseDaemonConnection(socket, true);
        return;
      }
      if (current)
        this.#proxyRelay.receiveDaemonMessage(socket, proxyMessage.value);
      return;
    }
    // ─── The Orb host’s capability relay ───
    if (messageType === "plugin.capability") {
      const capability =
        frameBytes > DXD_MAX_PLUGIN_CAPABILITY_FRAME_BYTES
          ? Option.none()
          : Schema.decodeUnknownOption(DxdPluginCapabilityMessage)(decoded, {
              onExcessProperty: "error",
            });
      if (Option.isNone(capability)) {
        // A plugin process wrote something dx cannot read: refuse that one
        // call, never the daemon connection Terminal and Files share.
        const loose = decoded as {
          generation?: unknown;
          requestId?: unknown;
          callId?: unknown;
        };
        if (
          frameBytes <= DXD_MAX_PLUGIN_CAPABILITY_FRAME_BYTES &&
          typeof loose.generation === "string" &&
          typeof loose.requestId === "string" &&
          Number.isInteger(loose.callId)
        ) {
          try {
            socket.send(
              JSON.stringify({
                type: "plugin.capability-result",
                generation: loose.generation,
                requestId: loose.requestId,
                callId: loose.callId,
                ok: false,
                error: "dx could not read that capability request.",
              }),
            );
          } catch {
            // The daemon is gone.
          }
          return;
        }
        socket.close(1008, "Invalid daemon message.");
        return;
      }
      if (!current) return;
      // Answered as it settles: a slow capability holds no other frame.
      void this.#orbCapabilities.receive(socket, capability.value);
      return;
    }
    // ─── A plugin service's request to dx (plugins/services/requests.ts) ───
    if (messageType === "service.request") {
      const request =
        frameBytes > DXD_MAX_SERVICE_FRAME_BYTES
          ? Option.none()
          : Schema.decodeUnknownOption(DxdServiceRequestMessage)(decoded);
      if (Option.isNone(request)) {
        socket.close(1008, "Invalid daemon message.");
        return;
      }
      if (!current || !this.#pluginOrb) return;
      const authority = this.#authority;
      if (authority === undefined) return;
      const answer = (status: number, body: unknown) => {
        try {
          socket.send(
            JSON.stringify({
              type: "service.response",
              generation: request.value.generation,
              requestId: request.value.requestId,
              status,
              body,
            }),
          );
        } catch {
          // The daemon is gone.
        }
      };
      // Answered as it settles; a request keeps the Orb awake meanwhile.
      void this.#workspaces
        .recordResidentTerminalInput(authority.threadId as ThreadId)
        .catch(() => undefined);
      void handleServiceRequest(this.env, {
        orbId: authority.threadId,
        installId: request.value.installId,
        method: request.value.method,
        path: request.value.path,
        body: request.value.body,
      })
        .then(({ status, body }) => answer(status, body))
        .catch(() =>
          answer(500, {
            error: { code: "failed", message: "dx could not answer." },
          }),
        );
      return;
    }
    if (
      ((messageType === "register" ||
        messageType === "heartbeat" ||
        messageType === "readiness-pong") &&
        frameBytes > DXD_MAX_CONTROL_FRAME_BYTES) ||
      (typeof messageType === "string" &&
        messageType.startsWith("terminal.") &&
        frameBytes > DXD_MAX_CONTROL_FRAME_BYTES) ||
      (messageType === "changes-candidate" &&
        frameBytes > DXD_MAX_CHANGES_CANDIDATE_BYTES) ||
      (messageType === "workload-identity.request" &&
        frameBytes > DXD_MAX_CONTROL_FRAME_BYTES) ||
      (messageType === "response" && frameBytes > DXD_MAX_RESPONSE_FRAME_BYTES)
    ) {
      socket.close(1008, "Invalid daemon message.");
      return;
    }
    const control = Schema.decodeUnknownOption(DxdClientControlMessage)(
      decoded,
      {
        onExcessProperty: "error",
      },
    );
    const response = Schema.decodeUnknownOption(DxdResponseEnvelope)(decoded, {
      onExcessProperty: "error",
    });
    const candidate = Schema.decodeUnknownOption(DxdChangesCandidateMessage)(
      messageType === "changes-candidate"
        ? repairCandidatePatches(decoded)
        : decoded,
      { onExcessProperty: "error" },
    );
    const workloadIdentityRequest = Schema.decodeUnknownOption(
      DxdWorkloadIdentityRequestMessage,
    )(decoded, { onExcessProperty: "error" });
    if (messageType === "changes-candidate" && Option.isNone(candidate)) {
      // A candidate Core cannot read stays unpublished, and Changes keeps its
      // last capture; dropping the connection would only bring the same
      // candidate back on every reconnect, and take Terminal, Files, and Git
      // credentials down with it.
      threadDaemonLogger.warn("Thread Changes candidate rejected.", {
        event: "thread_changes_candidate_rejected",
        threadId: authority?.threadId,
        frameBytes,
      });
      return;
    }
    if (
      Option.isNone(control) &&
      Option.isNone(response) &&
      Option.isNone(candidate) &&
      Option.isNone(workloadIdentityRequest)
    ) {
      socket.close(1008, "Invalid daemon message.");
      return;
    }
    if (Option.isSome(control) && control.value.type === "register") {
      // The daemon carries no generation: this object assigns one per
      // authority and the daemon echoes it. An older release is admitted when
      // its protocol matches and is then asked to update itself in place.
      if (
        authority === undefined ||
        control.value.protocolMajor !== authority.protocolMajor ||
        control.value.capabilities.terminal.version !==
          authority.terminalVersion ||
        control.value.capabilities.workloadIdentity.version !==
          authority.workloadIdentityVersion
      ) {
        socket.close(1008, "Daemon registration rejected.");
        return;
      }
      const nonce = randomBase64Url(18);
      // A run left open by a daemon that vanished without a close (an
      // eviction, a lost socket) ended at its last heartbeat, not now.
      const priorHeartbeat = this.#lastHeartbeatAt ?? authority.lastSeen;
      const next: DaemonAuthority = {
        ...authority,
        attachmentNonce: nonce,
        lastSeen: Date.now(),
        daemonRelease: control.value.release,
        chunkAcks: control.value.capabilities.files !== undefined,
        proxy: control.value.capabilities.proxy !== undefined,
        memory: control.value.capabilities.memory !== undefined,
        disk: control.value.capabilities.disk !== undefined,
        storage: control.value.capabilities.storage !== undefined,
        mcp: control.value.capabilities.mcp !== undefined,
        terminalSessions:
          control.value.capabilities.terminalSessions !== undefined,
        desktop: control.value.capabilities.desktop !== undefined,
        pluginHost: control.value.capabilities.pluginHost !== undefined,
        pluginDrafts: control.value.capabilities.pluginDrafts !== undefined,
        serviceHost:
          (control.value.capabilities as { serviceHost?: unknown })
            .serviceHost !== undefined,
        sandbox: control.value.capabilities.sandbox !== undefined,
        portalRecovery: control.value.capabilities.portalRecovery !== undefined,
      };
      this.#orbMemory.reset();
      this.#orbDisk.reset();
      this.#orbDiskUsage = undefined;
      this.#authority = next;
      this.#lastPersistedHeartbeatAt = next.lastSeen;
      this.#lastHeartbeatAt = next.lastSeen;
      this.#armDaemonLease();
      this.#clearTerminalHeartbeats();
      this.#environmentReady = false;
      this.#appliedEnvironment = undefined;
      this.#terminalResetRequired = true;
      this.#terminals.daemonConnectionReset(this.#inPlannedHandoff());
      this.#proxyRelay.daemonUnavailable(nonce);
      this.#plannedHandoffUntil = undefined;
      this.#fenceDaemonSockets(socket);
      const registeredAt = Date.now();
      if (
        this.#orbRuns.since !== undefined &&
        (priorHeartbeat === undefined ||
          registeredAt - priorHeartbeat > DXD_HEARTBEAT_LEASE_MS)
      )
        this.#endOrbRun(
          authority.threadId,
          priorHeartbeat ?? this.#orbRuns.since,
          registeredAt,
        );
      this.#orbRuns = orbRunStarted(this.#orbRuns, registeredAt);
      this.#syncOrbRunning(authority.threadId);
      threadDaemonLogger.info("Thread daemon registered.", {
        event: "thread_daemon_registered",
        threadId: authority.threadId,
        release: control.value.release,
        ...(priorHeartbeat === undefined
          ? {}
          : { silentMs: registeredAt - priorHeartbeat }),
      });
      await Promise.all([
        this.ctx.storage.put(AUTHORITY_STORAGE_KEY, next),
        this.ctx.storage.delete(APPLIED_ENVIRONMENT_STORAGE_KEY),
        this.ctx.storage.put(ORB_RUNS_STORAGE_KEY, this.#orbRuns),
      ]);
      socket.serializeAttachment({
        kind: "daemon",
        generation: next.generation,
        nonce,
      } satisfies DaemonAttachment);
      socket.send(
        JSON.stringify({
          type: "registered",
          generation: next.generation,
          heartbeatIntervalMs: DXD_HEARTBEAT_INTERVAL_MS,
          heartbeatLeaseMs: DXD_HEARTBEAT_LEASE_MS,
        }),
      );
      await this.#requestDaemonUpdate(socket, next, control.value.release);
      this.#resumePendingRequests();
      this.#startRepair(Schema.decodeUnknownSync(ThreadId)(authority.threadId));
      this.#readinessProbe?.settle("changed");
      this.#connectionRecoveryWake?.("registered");
      for (const resolve of this.#readinessWaiters) resolve();
      return;
    }
    if (currentIdentity && !current) {
      await this.#loseDaemonConnection(socket, true);
      return;
    }
    if (!current || authority === undefined) return;
    if (Option.isSome(control) && control.value.type === "changes-dirty") {
      this.#observeChanges(
        socket,
        Schema.decodeUnknownSync(ThreadId)(authority.threadId),
      );
      return;
    }
    if (Option.isSome(control) && control.value.type === "update-status") {
      // The daemon hands its PTY and replay to the new image and registers
      // again within a second: a planned swap, not a loss.
      if (control.value.status === "applying")
        this.#plannedHandoffUntil = Date.now() + PLANNED_HANDOFF_MS;
      threadDaemonLogger[control.value.status === "failed" ? "warn" : "info"](
        "Thread daemon update status.",
        {
          event: "thread_daemon_update_status",
          threadId: authority.threadId,
          release: control.value.release,
          status: control.value.status,
        },
      );
      return;
    }
    if (Option.isSome(control) && control.value.type === "readiness-pong") {
      const probe = this.#readinessProbe;
      if (
        probe !== undefined &&
        probe.socket === socket &&
        probe.generation === authority.generation &&
        probe.nonce === authority.attachmentNonce &&
        control.value.generation === probe.generation &&
        control.value.requestId === probe.requestId &&
        Date.now() < probe.deadline
      ) {
        this.#authority = { ...authority, lastSeen: Date.now() };
        this.#lastHeartbeatAt = this.#authority.lastSeen;
        probe.settle("ready");
      }
      return;
    }
    if (Option.isSome(workloadIdentityRequest)) {
      await this.#issueWorkloadIdentity(
        socket,
        authority,
        workloadIdentityRequest.value,
      );
      return;
    }
    if (Option.isSome(response)) {
      const pending = this.#pendingRequests.get(response.value.requestId);
      if (
        pending?.socket !== socket ||
        response.value.generation !== authority.generation
      )
        return;
      this.#settlePending(
        response.value.requestId,
        Response.json(response.value.result),
      );
      return;
    }
    if (Option.isSome(candidate)) {
      if (this.env.DB === undefined || this.env.DX_STORAGE === undefined) {
        threadDaemonLogger.warn(
          "Thread Changes candidate bindings are unavailable.",
          {
            event: "thread_changes_candidate_bindings_unavailable",
            threadId: authority.threadId,
          },
        );
      } else {
        this.ctx.waitUntil(
          this.#publishChanges(
            socket,
            Schema.decodeUnknownSync(ThreadId)(authority.threadId),
            candidate.value,
          ).catch((cause) => {
            threadDaemonLogger.warn(
              "Thread Changes candidate publication failed.",
              {
                event: "thread_changes_candidate_publication_failed",
                threadId: authority.threadId,
                cause,
              },
            );
          }),
        );
      }
      return;
    }
    if (Option.isNone(control)) return;
    if (isTerminalControl(control.value)) {
      if (control.value.type === "terminal.resident-state") {
        this.#publishTerminalHeartbeat({
          terminalVersion: DXD_TERMINAL_VERSION,
          terminal: control.value.terminal,
          state: control.value.state,
          residentGeneration: control.value.residentGeneration,
          foregroundCommand: control.value.foregroundCommand,
          restartRequired: control.value.restartRequired,
        });
        this.#workspaces.recordResidentTerminalHeartbeat(
          Schema.decodeUnknownSync(ThreadId)(authority.threadId),
          this.#terminalForegroundCommand(),
        );
        socket.serializeAttachment({
          kind: "daemon",
          generation: authority.generation,
          nonce: authority.attachmentNonce,
          terminal: this.#terminalHeartbeat,
          terminals: this.#otherTerminalHeartbeats,
        } satisfies DaemonAttachment);
      }
      this.#terminals.receiveControl(control.value);
      return;
    }
    if (
      control.value.type !== "heartbeat" ||
      control.value.generation !== authority.generation
    )
      return;
    let closing: ReadonlyArray<ThreadTerminalId> = [];
    if (this.#terminalResetRequired) {
      // Closed while no daemon listened: end those first, so a closed
      // Terminal is never reattached.
      closing = this.#pendingTerminalCloses;
      this.#sendPendingTerminalCloses();
      for (const terminal of [
        control.value.terminal,
        ...(control.value.terminals ?? []),
      ])
        if (terminal.state !== "absent" && !closing.includes(terminal.terminal))
          this.#sendTerminalControl({
            terminalVersion: DXD_TERMINAL_VERSION,
            type: "terminal.reset-attachments",
            terminal: terminal.terminal,
            residentGeneration: terminal.residentGeneration,
          });
      this.#terminalResetRequired = false;
      this.#terminals.attachmentsReset();
    }
    this.#publishTerminalHeartbeat(
      control.value.terminal,
      (control.value.terminals ?? []).filter(
        (terminal) => !closing.includes(terminal.terminal),
      ),
    );
    this.#terminals.daemonHeartbeat();
    this.#workspaces.recordResidentTerminalHeartbeat(
      Schema.decodeUnknownSync(ThreadId)(authority.threadId),
      this.#terminalForegroundCommand(),
    );
    const now = Date.now();
    const next = { ...authority, lastSeen: now };
    this.#authority = next;
    this.#lastHeartbeatAt = now;
    this.#armDaemonLease();
    this.#orbMemory.observe(
      Schema.decodeUnknownSync(ThreadId)(authority.threadId),
      control.value.memory,
      now,
    );
    this.#orbDiskUsage = control.value.disk;
    this.#orbDisk.observe(
      Schema.decodeUnknownSync(ThreadId)(authority.threadId),
      control.value.disk,
      now,
    );
    try {
      this.#orbMetrics().observe(now, control.value);
    } catch (error) {
      threadDaemonLogger.warn("Orb metrics sample could not be kept.", {
        event: "orb_metrics_sample_failed",
        threadId: authority.threadId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    socket.serializeAttachment({
      kind: "daemon",
      generation: authority.generation,
      nonce: authority.attachmentNonce,
      terminal: control.value.terminal,
      terminals: this.#otherTerminalHeartbeats,
    } satisfies DaemonAttachment);
    if (
      this.#lastPersistedHeartbeatAt === undefined ||
      now - this.#lastPersistedHeartbeatAt >= HEARTBEAT_PERSIST_INTERVAL_MS
    ) {
      await this.ctx.storage.put(AUTHORITY_STORAGE_KEY, next);
      this.#lastPersistedHeartbeatAt = now;
    }
    socket.send(
      JSON.stringify({
        type: "heartbeat-ack",
        generation: authority.generation,
      }),
    );
  }

  async webSocketClose(socket: WebSocket, code = 1005, reason = "") {
    const attachment = socket.deserializeAttachment() as
      | SocketAttachment
      | undefined;
    if (attachment?.kind === "proxy-browser") {
      this.#proxyRelay.browserClosed(attachment, code, reason);
      return;
    }
    await this.#clearCurrentAttachment(socket);
  }

  async webSocketError(socket: WebSocket) {
    const attachment = socket.deserializeAttachment() as
      | SocketAttachment
      | undefined;
    if (attachment?.kind === "proxy-browser") {
      this.#proxyRelay.browserClosed(attachment, 1001, "");
      return;
    }
    await this.#clearCurrentAttachment(socket);
  }

  async #clearCurrentAttachment(socket: WebSocket) {
    const attachment = socket.deserializeAttachment() as
      | SocketAttachment
      | undefined;
    if (attachment?.kind === "resident-browser") {
      this.#terminals.disconnect(socket);
      return;
    }
    if (attachment?.kind === "daemon")
      await this.#loseDaemonConnection(socket, false);
  }

  async #expireCurrentDaemonConnection() {
    const authority = this.#authority;
    if (authority?.attachmentNonce === undefined) return;
    const socket = this.ctx.getWebSockets().find((candidate) => {
      const attachment = candidate.deserializeAttachment() as
        | DaemonAttachment
        | undefined;
      return (
        attachment?.kind === "daemon" &&
        attachment.generation === authority.generation &&
        attachment.nonce === authority.attachmentNonce
      );
    });
    if (socket !== undefined) await this.#loseDaemonConnection(socket, true);
  }

  async #loseDaemonConnection(socket: WebSocket, close: boolean) {
    const attachment = socket.deserializeAttachment() as
      | DaemonAttachment
      | undefined;
    const authority = this.#authority;
    if (
      attachment?.kind !== "daemon" ||
      authority === undefined ||
      attachment.generation !== authority.generation ||
      attachment.nonce !== authority.attachmentNonce
    )
      return;
    const disconnected: DaemonAuthority = {
      threadId: authority.threadId,
      generation: authority.generation,
      apiKeyId: authority.apiKeyId,
      ...(authority.apiKeyHash === undefined
        ? {}
        : { apiKeyHash: authority.apiKeyHash }),
      release: authority.release,
      protocolMajor: authority.protocolMajor,
      terminalVersion: authority.terminalVersion,
      workloadIdentityVersion: authority.workloadIdentityVersion,
      runtimeProvider: authority.runtimeProvider,
      runtimeAssurance: authority.runtimeAssurance,
    };
    this.#authority = disconnected;
    // The run ends at the daemon's last heartbeat, not when the loss is seen.
    const ranUntil = this.#lastHeartbeatAt ?? authority.lastSeen ?? Date.now();
    this.#endOrbRun(authority.threadId, ranUntil, Date.now());
    // Storage output gates hold the reply until this write lands.
    void this.ctx.storage.put(ORB_RUNS_STORAGE_KEY, this.#orbRuns);
    this.#orbMemory.reset();
    this.#orbDisk.reset();
    this.#orbDiskUsage = undefined;
    this.#clearTerminalHeartbeats();
    this.#environmentReady = false;
    this.#appliedEnvironment = undefined;
    this.#disconnectPendingForSocket(socket, true);
    this.#proxyRelay.daemonUnavailable();
    const notifiedBrowsers = this.#terminals.daemonUnavailable(
      this.#inPlannedHandoff(),
    );
    threadDaemonLogger.info("Thread daemon connection lost.", {
      event: "thread_daemon_connection_lost",
      threadId: authority.threadId,
      close,
      notifiedBrowsers,
    });
    const threadId = Schema.decodeUnknownSync(ThreadId)(authority.threadId);
    this.#workspaces.recordResidentTerminalHeartbeat(threadId, undefined);
    if (close)
      try {
        socket.close(1012, "");
      } catch {
        // The failed transport may already be closed.
      }
    if (this.#authority !== disconnected) return;
    await Promise.all([
      this.ctx.storage.put(AUTHORITY_STORAGE_KEY, disconnected),
      this.ctx.storage.delete(APPLIED_ENVIRONMENT_STORAGE_KEY),
    ]);
    if (this.#authority === disconnected) {
      this.#startConnectionRecovery();
      this.#readinessProbe?.settle("changed");
    }
  }

  #startConnectionRecovery() {
    if (this.#connectionRecovery !== undefined) return;
    let recovery: Promise<void>;
    recovery = new Promise<"registered" | "activated" | "timeout">(
      (resolve) => {
        const timeout = setTimeout(
          () => resolve("timeout"),
          ACTIVATION_TIMEOUT_MS,
        );
        this.#connectionRecoveryWake = (reason) => {
          clearTimeout(timeout);
          resolve(reason);
        };
      },
    )
      .then(async (reason) => {
        if (reason === "timeout") this.#terminals.workspacePaused();
      })
      .finally(() => {
        if (this.#connectionRecovery === recovery)
          this.#connectionRecovery = undefined;
        this.#connectionRecoveryWake = undefined;
      });
    this.#connectionRecovery = recovery;
  }

  #fenceDaemonSockets(except?: WebSocket) {
    for (const socket of this.ctx.getWebSockets()) {
      if (socket === except) continue;
      const attachment = socket.deserializeAttachment() as
        | DaemonAttachment
        | undefined;
      if (attachment?.kind === "daemon") {
        this.#disconnectPendingForSocket(
          socket,
          attachment.generation !== undefined &&
            attachment.generation === this.#authority?.generation,
        );
        socket.close(1008, "Daemon connection superseded.");
      }
    }
  }

  /**
   * Hand a sandbox chunk to its waiting read as the response body. dxd sends
   * a chunk as one or more `DXF1` frames with consecutive offsets so other
   * traffic interleaves; a single-frame chunk is passed through uncopied.
   */
  #settleSandboxChunk(
    socket: WebSocket,
    authority: DaemonAuthority,
    frame: ArrayBuffer,
  ) {
    let decoded: ReturnType<typeof decodeDxdSandboxChunkFrame>;
    try {
      decoded = decodeDxdSandboxChunkFrame(frame);
    } catch {
      socket.close(1008, "Invalid daemon message.");
      return;
    }
    const { header, bytes } = decoded;
    const pending = this.#pendingRequests.get(header.requestId);
    if (
      pending?.socket !== socket ||
      header.generation !== authority.generation ||
      !dxdOperationAnswersChunks(pending.operation)
    )
      return;
    const requested = pending.operation as {
      readonly offset: number;
      readonly length: number;
    };
    const assembly = pending.sandboxChunk;
    const received = (assembly?.received ?? 0) + bytes.byteLength;
    const total = Math.min(
      requested.length,
      header.sizeBytes - requested.offset,
    );
    if (
      header.offset !== requested.offset + (assembly?.received ?? 0) ||
      received > total ||
      (bytes.byteLength === 0 && total !== 0) ||
      (assembly !== undefined &&
        (header.version !== assembly.version ||
          header.sizeBytes !== assembly.sizeBytes))
    ) {
      this.#settlePending(header.requestId, daemonFailureResponse("unknown"));
      return;
    }
    let body = bytes as Uint8Array<ArrayBuffer>;
    if (assembly !== undefined || received < total) {
      const next = assembly ?? {
        version: header.version,
        sizeBytes: header.sizeBytes,
        bytes: new Uint8Array(total),
        received: 0,
      };
      next.bytes.set(bytes, next.received);
      next.received = received;
      pending.sandboxChunk = next;
      if (received < total) return;
      body = next.bytes;
    }
    this.#settlePending(
      header.requestId,
      new Response(body, {
        headers: {
          "content-type": "application/octet-stream",
          [DXD_SANDBOX_CHUNK_HEADER]: JSON.stringify({
            version: header.version,
            sizeBytes: header.sizeBytes,
            offset: requested.offset,
          }),
        },
      }),
    );
  }

  #settlePending(requestId: string, response: Response) {
    const pending = this.#pendingRequests.get(requestId);
    if (pending === undefined) return;
    this.#pendingRequests.delete(requestId);
    clearTimeout(pending.timeout);
    pending.resolve(response);
  }

  #disconnectPendingForSocket(socket: WebSocket, sameAuthority: boolean) {
    for (const [requestId, pending] of this.#pendingRequests) {
      if (pending.socket !== socket) continue;
      if (
        sameAuthority &&
        pending.resumable &&
        this.#sameDaemonAuthority(pending.authority) &&
        Date.now() < pending.deadline
      ) {
        pending.socket = undefined;
        pending.sandboxChunk = undefined;
        continue;
      }
      this.#settlePending(requestId, daemonFailureResponse("unknown"));
    }
  }

  #failAllPending() {
    for (const [requestId, pending] of this.#pendingRequests)
      this.#settlePending(
        requestId,
        daemonFailureResponse(pending.dispatched ? "unknown" : "known"),
      );
  }

  /**
   * Activate the environment of a newly registered transport. Files save and
   * Terminal wait for it. The reconnect Changes repair is not part of it: the
   * daemon reports `changes-dirty` on every registration, and the resident
   * observer marks the projection dirty and answers with a `changes-refresh`
   * over this same channel, so a wake runs no guest command for Changes.
   */
  #startRepair(threadId: ThreadId) {
    const startedAt = Date.now();
    let repair: Promise<void>;
    repair = (
      this.#environmentActivation ?? this.#activateEnvironment(threadId)
    )
      .then(() => {
        threadDaemonLogger.info("Thread daemon repair timing.", {
          event: "thread_daemon_repair_timing",
          threadId,
          environmentMs: Date.now() - startedAt,
        });
      })
      .catch((cause) => {
        this.#environmentReady = false;
        this.#terminals.close("environment-unavailable", "manual", 1012);
        throw cause;
      })
      .finally(() => {
        if (this.#repair === repair) this.#repair = undefined;
        if (this.#isReady()) this.#resumePendingRequests();
      });
    this.#repair = repair;
    void repair.catch(() => undefined);
  }
}

/**
 * Whether Core refused a workload identity request because the owner's
 * access itself is missing or revoked (#2049). The helper tells the person
 * to reconnect only then; any other failure says to try again.
 */
const workloadIdentityRefused = (
  cause: unknown,
  sourceControl: Pick<SourceControlShape, "describeError">,
) =>
  cause instanceof WorkloadIdentityUnauthorized ||
  // The owner's provider connection is gone or needs a reconnect.
  (cause instanceof SourceControlAccessDenied &&
    cause.action === "reconnect") ||
  sourceControl.describeError(cause)?.reconnect === true;
