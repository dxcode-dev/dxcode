import {
  DesktopAppSchema,
  DesktopWindowIdSchema,
  DesktopWindowSchema,
  IssueWorkloadIdentityRequestSchema,
  IssueWorkloadIdentityResultSchema,
  MAX_THREAD_STORAGE_FILE_BYTES,
  OrbFolderPathSchema,
  OrbFolderSchema,
  OrbProcessIdSchema,
  OrbProcessSchema,
  THREAD_FILES_MAX_EDITABLE_BYTES,
  THREAD_FILES_MAX_TREE_PAGE_SIZE,
  THREAD_FILES_MAX_UPLOAD_BYTES,
  THREAD_FILES_UPLOAD_CHUNK_BYTES,
  THREAD_SANDBOX_FILE_MAX_CHUNK_BYTES,
  THREAD_TERMINAL_SESSION_LIMIT,
  ThreadFilesPath,
  ThreadFilesWorktreeId,
  ThreadFileVersion,
  ThreadSandboxFilePath,
  ThreadStorageFileIdSchema,
  type ThreadTerminalDimensions,
  ThreadTerminalDimensionsSchema,
  type ThreadTerminalId,
  ThreadTerminalIdSchema,
} from "@dx/api";
import {
  EnvironmentVariableName,
  isReservedEnvironmentVariableName,
} from "@dx/domain";
import { Schema } from "effect";
import { decodeBase64Url, encodeBase64Url } from "../../encoding/base64.js";
import { utf8ExceedsBytes } from "../../encoding/utf8.js";
import {
  ThreadChangesCandidateContentSchema,
  ThreadChangesFingerprint,
} from "../../thread-changes/candidate.js";

export const DXD_PROTOCOL_MAJOR = 2;
export const DXD_RELEASE = "0.16.0";
export const DXD_TERMINAL_VERSION = 1;
export const DXD_WORKLOAD_IDENTITY_VERSION = 1;
export const DXD_HEARTBEAT_INTERVAL_MS = 2_000;
export const DXD_HEARTBEAT_LEASE_MS = 15_000;
export const DXD_CHANGES_QUIET_MS = 250;
export const DXD_MAX_CLIENT_FRAME_BYTES = 32 * 1_024 * 1_024;
export const DXD_MAX_CHANGES_CANDIDATE_BYTES = 8 * 1_024 * 1_024;
export const DXD_MAX_CONTROL_FRAME_BYTES = 4_096;
export const DXD_MAX_WORKLOAD_IDENTITY_FRAME_BYTES = 80 * 1_024;
export const DXD_MAX_REQUEST_FRAME_BYTES = 2 * 1_024 * 1_024;
export const DXD_MAX_ENVIRONMENT_REQUEST_FRAME_BYTES = 14 * 1_024 * 1_024;
export const DXD_MAX_RESPONSE_FRAME_BYTES = 4 * 1_024 * 1_024;
export const DXD_ENVIRONMENT_MAX_ENTRIES = 300;
export const DXD_ENVIRONMENT_MAX_VALUE_BYTES = 32_768;
export const DXD_ENVIRONMENT_MAX_TOTAL_VALUE_BYTES = 9_830_400;
export const DXD_TERMINAL_FRAME_HEADER_BYTES = 50;
export const DXD_TERMINAL_MAX_FRAME_BYTES = 65_536;
export const DXD_TERMINAL_MAX_PAYLOAD_BYTES = 65_486;
export const DXD_TERMINAL_SEND_BUFFER_BYTES = 2 * 1_024 * 1_024;

export const DaemonGeneration = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(64),
  Schema.isPattern(/^[A-Za-z0-9_-]+$/),
);
export type DaemonGeneration = typeof DaemonGeneration.Type;

// Callers re-encode and compare, so the lenient native decoder is exact.
const generationToBytes = (value: string): Uint8Array => decodeBase64Url(value);

const canonicalNonZeroGeneration = (value: string) => {
  try {
    const bytes = generationToBytes(value);
    return (
      bytes.byteLength === 16 &&
      encodeBase64Url(bytes) === value &&
      bytes.some((byte) => byte !== 0)
    );
  } catch {
    return false;
  }
};

export const TerminalGeneration = Schema.String.check(
  Schema.isMinLength(22),
  Schema.isMaxLength(22),
  Schema.isPattern(/^[A-Za-z0-9_-]{22}$/),
  Schema.makeFilter(canonicalNonZeroGeneration),
).pipe(Schema.brand("@dx/TerminalGeneration"));
export type TerminalGeneration = typeof TerminalGeneration.Type;

const MAX_U64 = 18_446_744_073_709_551_615n;
export const DxdU64 = Schema.String.check(
  Schema.isPattern(/^(0|[1-9][0-9]{0,19})$/),
  Schema.makeFilter((value) => BigInt(value) <= MAX_U64),
).pipe(Schema.brand("@dx/DxdU64"));
export type DxdU64 = typeof DxdU64.Type;

export const DxdTerminalCapability = Schema.Struct({
  terminal: Schema.Struct({ version: Schema.Literal(DXD_TERMINAL_VERSION) }),
  workloadIdentity: Schema.Struct({
    version: Schema.Literal(DXD_WORKLOAD_IDENTITY_VERSION),
  }),
  /**
   * Version 1: dxd sends a sandbox chunk as several `DXF1` frames and keeps
   * only a few unacknowledged, so Core answers each frame with `chunk-ack`.
   */
  files: Schema.optional(Schema.Struct({ version: Schema.Literal(1) })),
  /**
   * Version 1: Core may open `proxy.open` streams to guest loopback ports
   * and send the `proxy.ports` and `desktop.ensure` operations.
   */
  proxy: Schema.optional(Schema.Struct({ version: Schema.Literal(1) })),
  /**
   * Version 1: heartbeats carry `memory`, and Core may send the
   * `memory.snapshot` and `memory.stop` operations.
   */
  memory: Schema.optional(Schema.Struct({ version: Schema.Literal(1) })),
  /**
   * Version 1: heartbeats carry `disk`, and Core may send the
   * `disk.snapshot` and `disk.delete` operations.
   */
  disk: Schema.optional(Schema.Struct({ version: Schema.Literal(1) })),
  /**
   * Version 1: Core may send the `storage.export` and `storage.import`
   * operations, which move files between the guest and Thread storage.
   */
  storage: Schema.optional(Schema.Struct({ version: Schema.Literal(1) })),
  /**
   * Version 1: Core may name Terminals besides `default` and send
   * `terminal.close`; heartbeats list them as `terminals`. Without it a
   * daemon knows only `default` and drops its connection on another name.
   */
  terminalSessions: Schema.optional(
    Schema.Struct({ version: Schema.Literal(1) }),
  ),
  /**
   * Version 1: Core may send `mcp.request`, which runs a plugin's local
   * (stdio) MCP server in the guest and relays one request to it.
   */
  mcp: Schema.optional(Schema.Struct({ version: Schema.Literal(1) })),
  /**
   * Version 1: Core may send `desktop.windows`, `desktop.open`, and
   * `desktop.focus`. Without it a daemon drops its connection on them.
   */
  desktop: Schema.optional(Schema.Struct({ version: Schema.Literal(1) })),
  /**
   * Version 1: Core may send `plugin.invoke`, `plugin.status`, and
   * `plugin.stop` (the Orb plugin host), and the daemon relays the
   * process’s capability calls as `plugin.capability`.
   */
  pluginHost: Schema.optional(Schema.Struct({ version: Schema.Literal(1) })),
  /**
   * Version 1: `plugin.invoke` may name a `folder` in place of a `package`,
   * for a draft plugin (`dxd plugin load`) that runs from that folder.
   */
  pluginDrafts: Schema.optional(Schema.Struct({ version: Schema.Literal(1) })),
  /**
   * Version 1: Core may send `service.ensure`, `service.call`,
   * `service.stop`, `service.status`, and `service.logs` (plugin
   * services), and answers the daemon's `service.request` with
   * `service.response`.
   */
  serviceHost: Schema.optional(Schema.Struct({ version: Schema.Literal(1) })),
  /**
   * Version 1: Core may send the `sandbox.*` operations (the agent's
   * commands and file access, the dxd workspace route) and `DXW1` frames
   * carrying write bytes.
   */
  sandbox: Schema.optional(Schema.Struct({ version: Schema.Literal(1) })),
  /**
   * Version 1: Core may send `services.remember` and `services.recover`,
   * which keep an undeclared server a Portal served and run it again.
   */
  portalRecovery: Schema.optional(
    Schema.Struct({ version: Schema.Literal(1) }),
  ),
});

export const DxdTerminalHeartbeat = Schema.Union([
  Schema.Struct({
    terminalVersion: Schema.Literal(DXD_TERMINAL_VERSION),
    terminal: ThreadTerminalIdSchema,
    state: Schema.Literal("absent"),
  }),
  Schema.Struct({
    terminalVersion: Schema.Literal(DXD_TERMINAL_VERSION),
    terminal: ThreadTerminalIdSchema,
    state: Schema.Literals(["starting", "ready", "exited", "failed"]),
    residentGeneration: TerminalGeneration,
    foregroundCommand: Schema.Boolean,
    restartRequired: Schema.Boolean,
  }),
]);
export type DxdTerminalHeartbeat = typeof DxdTerminalHeartbeat.Type;

export const DxdChangesRefreshToken = Schema.String.check(
  Schema.isMinLength(16),
  Schema.isMaxLength(64),
  Schema.isPattern(/^[A-Za-z0-9_-]+$/),
);
export type DxdChangesRefreshToken = typeof DxdChangesRefreshToken.Type;

export const DxdChangesRefreshMessage = Schema.Struct({
  type: Schema.Literal("changes-refresh"),
  token: DxdChangesRefreshToken,
  source: Schema.Struct({
    baseline: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/)),
    defaultBranch: Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(256),
    ),
  }),
  expectedFingerprint: Schema.optional(ThreadChangesFingerprint),
});
export type DxdChangesRefresh = typeof DxdChangesRefreshMessage.Type;

export const DxdChangesCandidateOutcome = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("unchanged"),
    fingerprint: ThreadChangesFingerprint,
  }),
  Schema.Struct({
    kind: Schema.Literal("complete"),
    capture: ThreadChangesCandidateContentSchema,
  }),
  Schema.Struct({ kind: Schema.Literal("raced") }),
  Schema.Struct({
    kind: Schema.Literal("unavailable"),
    reason: Schema.Literals([
      "source-unavailable",
      "capture-failed",
      "timeout",
      "candidate-too-large",
    ]),
  }),
]);
export type DxdChangesCandidate = typeof DxdChangesCandidateOutcome.Type;

export const DxdChangesCandidateMessage = Schema.Struct({
  type: Schema.Literal("changes-candidate"),
  token: DxdChangesRefreshToken,
  outcome: DxdChangesCandidateOutcome,
});
export type DxdChangesCandidateEvent = typeof DxdChangesCandidateMessage.Type;

export const DxdChangesDirtyMessage = Schema.Struct({
  type: Schema.Literal("changes-dirty"),
});

/**
 * The first release whose `environment.activate` accepts every name Core's
 * `isReservedEnvironmentVariableName` allows, and empty values. Core sends an
 * earlier daemon only what it accepts. Gated on the reported release rather
 * than a new `register` key, so a Core rollback still admits newer daemons.
 */
export const DXD_CURRENT_ENVIRONMENT_RELEASE = "0.11.0";

/**
 * The first release whose `environment.activate` accepts `git.coAuthor`.
 * An earlier daemon rejects unknown fields, so it gets none.
 */
export const DXD_CO_AUTHOR_RELEASE = "0.14.0";

const releaseParts = (release: string) => {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(release);
  return match === null ? undefined : match.slice(1).map(Number);
};

const releaseAtLeast = (release: string | undefined, floorRelease: string) => {
  const parts = release === undefined ? undefined : releaseParts(release);
  const minimum = releaseParts(floorRelease) ?? [];
  if (parts === undefined) return false;
  for (const [index, part] of parts.entries()) {
    const floor = minimum[index] ?? 0;
    if (part !== floor) return part > floor;
  }
  return true;
};

/** Whether a daemon on `release` accepts Core's current environment rule. */
export const dxdAcceptsCurrentEnvironment = (release: string | undefined) =>
  releaseAtLeast(release, DXD_CURRENT_ENVIRONMENT_RELEASE);

/**
 * The first release whose `environment.activate` accepts lowercase names
 * such as `my_token`. An earlier daemon rejects the whole activation on one,
 * so it gets only the uppercase names.
 */
export const DXD_LOWERCASE_ENVIRONMENT_RELEASE = "0.15.0";

/** Whether a daemon on `release` accepts lowercase environment names. */
export const dxdAcceptsLowercaseEnvironmentNames = (
  release: string | undefined,
) => releaseAtLeast(release, DXD_LOWERCASE_ENVIRONMENT_RELEASE);

/**
 * The first release whose `environment.activate` accepts `git.hosts` and
 * writes Git configuration from it. An earlier daemon rejects unknown fields
 * and knows only github.com and `git.bitbucketGateway`, so it gets those.
 */
export const DXD_GIT_HOSTS_RELEASE = "0.16.0";

/** Whether a daemon on `release` accepts `git.hosts`. */
export const dxdAcceptsGitHosts = (release: string | undefined) =>
  releaseAtLeast(release, DXD_GIT_HOSTS_RELEASE);

/** Whether a daemon on `release` accepts `git.coAuthor`. */
export const dxdAcceptsCoAuthor = (release: string | undefined) =>
  releaseAtLeast(release, DXD_CO_AUTHOR_RELEASE);

/** A release the daemon reports; Core compares it with `DXD_RELEASE`. */
export const DxdReleaseVersion = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(32),
  Schema.isPattern(/^[A-Za-z0-9.-]+$/),
);
export type DxdReleaseVersion = typeof DxdReleaseVersion.Type;

/**
 * Registration carries no generation: the Durable Object assigns one in
 * `registered`. A daemon on an older release is accepted when its protocol
 * matches and is then told to update itself.
 */
export const DxdRegisterMessage = Schema.Struct({
  type: Schema.Literal("register"),
  protocolMajor: Schema.Literal(DXD_PROTOCOL_MAJOR),
  release: DxdReleaseVersion,
  capabilities: DxdTerminalCapability,
});

export const DxdUpdateStatusMessage = Schema.Struct({
  type: Schema.Literal("update-status"),
  generation: DaemonGeneration,
  release: DxdReleaseVersion,
  status: Schema.Literals(["applying", "failed"]),
});

export const DxdUpdateMessage = Schema.Struct({
  type: Schema.Literal("update"),
  generation: DaemonGeneration,
  url: Schema.String.check(
    Schema.isMinLength(9),
    Schema.isMaxLength(2_048),
    Schema.isPattern(/^https:\/\//),
  ),
  sha256: Schema.String.check(
    Schema.isMinLength(64),
    Schema.isMaxLength(64),
    Schema.isPattern(/^[0-9a-f]{64}$/),
  ),
  release: DxdReleaseVersion,
});
export type DxdUpdateMessage = typeof DxdUpdateMessage.Type;

const DxdBytes = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
);

/** The guest's memory in use, measured by dxd on every provider. */
export const DxdMemoryUsage = Schema.Struct({
  usedBytes: DxdBytes,
  totalBytes: DxdBytes,
});
export type DxdMemoryUsage = typeof DxdMemoryUsage.Type;

/**
 * The workspace filesystem, measured by dxd on every provider. In use is
 * what the workspace user can no longer write.
 */
export const DxdDiskUsage = Schema.Struct({
  usedBytes: DxdBytes,
  totalBytes: DxdBytes,
});
export type DxdDiskUsage = typeof DxdDiskUsage.Type;

/**
 * How busy the Orb's CPUs were since dxd's previous heartbeat, as a share
 * of all the CPU time the Orb may use. Absent on a session's first.
 */
export const DxdCpuUsage = Schema.Struct({
  busyPercent: Schema.Number.check(
    Schema.isBetween({ minimum: 0, maximum: 100 }),
  ),
});
export type DxdCpuUsage = typeof DxdCpuUsage.Type;

export const DxdHeartbeatMessage = Schema.Struct({
  type: Schema.Literal("heartbeat"),
  generation: DaemonGeneration,
  terminal: DxdTerminalHeartbeat,
  /** Every Terminal besides `default`; absent when there is none. */
  terminals: Schema.optional(
    Schema.Array(DxdTerminalHeartbeat).check(
      Schema.isMaxLength(THREAD_TERMINAL_SESSION_LIMIT),
    ),
  ),
  memory: Schema.optional(DxdMemoryUsage),
  disk: Schema.optional(DxdDiskUsage),
  cpu: Schema.optional(DxdCpuUsage),
});

const TerminalControlBase = {
  terminalVersion: Schema.Literal(DXD_TERMINAL_VERSION),
  terminal: ThreadTerminalIdSchema,
} as const;

export const DxdCoreTerminalControl = Schema.Union([
  Schema.Struct({
    ...TerminalControlBase,
    type: Schema.Literal("terminal.open"),
    mode: Schema.Literal("open-if-absent"),
    dimensions: ThreadTerminalDimensionsSchema,
  }),
  Schema.Struct({
    ...TerminalControlBase,
    type: Schema.Literal("terminal.open"),
    mode: Schema.Literal("restart-exited"),
    expectedResidentGeneration: TerminalGeneration,
    dimensions: ThreadTerminalDimensionsSchema,
  }),
  Schema.Struct({
    ...TerminalControlBase,
    type: Schema.Literal("terminal.restart"),
    expectedResidentGeneration: TerminalGeneration,
    dimensions: ThreadTerminalDimensionsSchema,
  }),
  Schema.Struct({
    ...TerminalControlBase,
    type: Schema.Literal("terminal.reset-attachments"),
    residentGeneration: TerminalGeneration,
  }),
  Schema.Struct({
    ...TerminalControlBase,
    type: Schema.Literal("terminal.attach"),
    residentGeneration: TerminalGeneration,
    attachmentGeneration: TerminalGeneration,
    resizeOrdinal: DxdU64,
    dimensions: ThreadTerminalDimensionsSchema,
  }),
  Schema.Struct({
    ...TerminalControlBase,
    type: Schema.Literal("terminal.resize"),
    residentGeneration: TerminalGeneration,
    attachmentGeneration: TerminalGeneration,
    resizeOrdinal: DxdU64,
    dimensions: ThreadTerminalDimensionsSchema,
  }),
  /** End a Terminal besides `default`, with its tmux session and shells. */
  Schema.Struct({
    ...TerminalControlBase,
    type: Schema.Literal("terminal.close"),
  }),
  Schema.Struct({
    ...TerminalControlBase,
    type: Schema.Literal("terminal.detach"),
    residentGeneration: TerminalGeneration,
    attachmentGeneration: TerminalGeneration,
    reason: Schema.Literals([
      "browser-detached",
      "slow-consumer",
      "rebind",
      "lifecycle",
    ]),
  }),
]);
export type DxdCoreTerminalControl = typeof DxdCoreTerminalControl.Type;

const DxdResidentState = Schema.Struct({
  ...TerminalControlBase,
  type: Schema.Literal("terminal.resident-state"),
  residentGeneration: TerminalGeneration,
  state: Schema.Literals(["starting", "ready", "exited", "failed"]),
  dimensions: ThreadTerminalDimensionsSchema,
  nextOutputSequence: DxdU64,
  foregroundCommand: Schema.Boolean,
  restartRequired: Schema.Boolean,
});

const DxdReplayStart = Schema.Struct({
  terminalVersion: Schema.Literal(DXD_TERMINAL_VERSION),
  type: Schema.Literal("terminal.replay-start"),
  residentGeneration: TerminalGeneration,
  attachmentGeneration: TerminalGeneration,
  firstOutputSequence: DxdU64,
  throughOutputSequence: DxdU64,
  replayBytes: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: DXD_TERMINAL_MAX_FRAME_BYTES }),
  ),
  truncated: Schema.Boolean,
});

const DxdAttachmentReady = Schema.Struct({
  terminalVersion: Schema.Literal(DXD_TERMINAL_VERSION),
  type: Schema.Literal("terminal.attachment-ready"),
  residentGeneration: TerminalGeneration,
  attachmentGeneration: TerminalGeneration,
  throughOutputSequence: DxdU64,
  dimensionsRevision: DxdU64,
  dimensions: ThreadTerminalDimensionsSchema,
});

const DxdDimensions = Schema.Struct({
  terminalVersion: Schema.Literal(DXD_TERMINAL_VERSION),
  type: Schema.Literal("terminal.dimensions"),
  residentGeneration: TerminalGeneration,
  resizeOrdinal: DxdU64,
  dimensionsRevision: DxdU64,
  dimensions: ThreadTerminalDimensionsSchema,
});

const DxdDetached = Schema.Struct({
  terminalVersion: Schema.Literal(DXD_TERMINAL_VERSION),
  type: Schema.Literal("terminal.detached"),
  residentGeneration: TerminalGeneration,
  attachmentGeneration: TerminalGeneration,
});

const DxdTerminalError = Schema.Struct({
  terminalVersion: Schema.Literal(DXD_TERMINAL_VERSION),
  type: Schema.Literal("terminal.error"),
  residentGeneration: TerminalGeneration,
  attachmentGeneration: Schema.optional(TerminalGeneration),
  code: Schema.Literals([
    "invalid-attachment",
    "attachment-limit",
    "input-overflow",
    "terminal-exited",
    "terminal-overflow",
    "terminal-unavailable",
  ]),
});

/** dxd did not open a new Terminal: the Thread already runs eight. */
const DxdRefused = Schema.Struct({
  ...TerminalControlBase,
  type: Schema.Literal("terminal.refused"),
  code: Schema.Literal("session-limit"),
});

export const DxdClientTerminalControl = Schema.Union([
  DxdRefused,
  DxdResidentState,
  DxdReplayStart,
  DxdAttachmentReady,
  DxdDimensions,
  DxdDetached,
  DxdTerminalError,
]);
export type DxdClientTerminalControl =
  | {
      readonly terminalVersion: 1;
      readonly type: "terminal.refused";
      readonly terminal: ThreadTerminalId;
      readonly code: "session-limit";
    }
  | {
      readonly terminalVersion: 1;
      readonly type: "terminal.resident-state";
      readonly terminal: ThreadTerminalId;
      readonly residentGeneration: TerminalGeneration;
      readonly state: "starting" | "ready" | "exited" | "failed";
      readonly dimensions: ThreadTerminalDimensions;
      readonly nextOutputSequence: DxdU64;
      readonly foregroundCommand: boolean;
      readonly restartRequired: boolean;
    }
  | {
      readonly terminalVersion: 1;
      readonly type: "terminal.replay-start";
      readonly residentGeneration: TerminalGeneration;
      readonly attachmentGeneration: TerminalGeneration;
      readonly firstOutputSequence: DxdU64;
      readonly throughOutputSequence: DxdU64;
      readonly replayBytes: number;
      readonly truncated: boolean;
    }
  | {
      readonly terminalVersion: 1;
      readonly type: "terminal.attachment-ready";
      readonly residentGeneration: TerminalGeneration;
      readonly attachmentGeneration: TerminalGeneration;
      readonly throughOutputSequence: DxdU64;
      readonly dimensionsRevision: DxdU64;
      readonly dimensions: ThreadTerminalDimensions;
    }
  | {
      readonly terminalVersion: 1;
      readonly type: "terminal.dimensions";
      readonly residentGeneration: TerminalGeneration;
      readonly resizeOrdinal: DxdU64;
      readonly dimensionsRevision: DxdU64;
      readonly dimensions: ThreadTerminalDimensions;
    }
  | {
      readonly terminalVersion: 1;
      readonly type: "terminal.detached";
      readonly residentGeneration: TerminalGeneration;
      readonly attachmentGeneration: TerminalGeneration;
    }
  | {
      readonly terminalVersion: 1;
      readonly type: "terminal.error";
      readonly residentGeneration: TerminalGeneration;
      readonly attachmentGeneration?: TerminalGeneration;
      readonly code:
        | "invalid-attachment"
        | "attachment-limit"
        | "input-overflow"
        | "terminal-exited"
        | "terminal-overflow"
        | "terminal-unavailable";
    };

export type DxdTerminalFrameKind = 1 | 2 | 3;
export interface DxdTerminalFrame {
  readonly kind: DxdTerminalFrameKind;
  readonly residentGeneration: TerminalGeneration;
  readonly attachmentGeneration?: TerminalGeneration;
  readonly sequence: DxdU64;
  readonly payload: Uint8Array;
}

export const encodeDxdTerminalFrame = (frame: DxdTerminalFrame): Uint8Array => {
  if (
    frame.payload.byteLength < 1 ||
    frame.payload.byteLength > DXD_TERMINAL_MAX_PAYLOAD_BYTES ||
    BigInt(frame.sequence) < 1n ||
    (frame.kind === 3) !== (frame.attachmentGeneration === undefined)
  )
    throw new Error("Invalid DXT1 frame.");
  const resident = generationToBytes(frame.residentGeneration);
  const attachment =
    frame.attachmentGeneration === undefined
      ? new Uint8Array(16)
      : generationToBytes(frame.attachmentGeneration);
  const encoded = new Uint8Array(
    DXD_TERMINAL_FRAME_HEADER_BYTES + frame.payload.byteLength,
  );
  encoded.set([0x44, 0x58, 0x54, 0x31], 0);
  encoded[4] = frame.kind;
  encoded[5] = 0;
  encoded.set(resident, 6);
  encoded.set(attachment, 22);
  const view = new DataView(encoded.buffer);
  view.setBigUint64(38, BigInt(frame.sequence));
  view.setUint32(46, frame.payload.byteLength);
  encoded.set(frame.payload, DXD_TERMINAL_FRAME_HEADER_BYTES);
  return encoded;
};

export const decodeDxdTerminalFrame = (
  source: ArrayBuffer | ArrayBufferView,
): DxdTerminalFrame => {
  const bytes =
    source instanceof ArrayBuffer
      ? new Uint8Array(source)
      : new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
  if (
    bytes.byteLength <= DXD_TERMINAL_FRAME_HEADER_BYTES ||
    bytes.byteLength > DXD_TERMINAL_MAX_FRAME_BYTES ||
    bytes[0] !== 0x44 ||
    bytes[1] !== 0x58 ||
    bytes[2] !== 0x54 ||
    bytes[3] !== 0x31 ||
    (bytes[4] !== 1 && bytes[4] !== 2 && bytes[4] !== 3) ||
    bytes[5] !== 0
  )
    throw new Error("Invalid DXT1 frame.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(46) !== bytes.byteLength - DXD_TERMINAL_FRAME_HEADER_BYTES)
    throw new Error("Invalid DXT1 frame.");
  const residentGeneration = Schema.decodeUnknownSync(TerminalGeneration)(
    encodeBase64Url(bytes.subarray(6, 22)),
  );
  const attachmentBytes = bytes.subarray(22, 38);
  const zeroAttachment = attachmentBytes.every((byte) => byte === 0);
  if ((bytes[4] === 3) !== zeroAttachment)
    throw new Error("Invalid DXT1 frame.");
  const attachmentGeneration = zeroAttachment
    ? undefined
    : Schema.decodeUnknownSync(TerminalGeneration)(
        encodeBase64Url(attachmentBytes),
      );
  const sequence = Schema.decodeUnknownSync(DxdU64)(
    view.getBigUint64(38).toString(),
  );
  if (BigInt(sequence) < 1n) throw new Error("Invalid DXT1 frame.");
  return {
    kind: bytes[4] as DxdTerminalFrameKind,
    residentGeneration,
    ...(attachmentGeneration === undefined ? {} : { attachmentGeneration }),
    sequence,
    payload: bytes.slice(DXD_TERMINAL_FRAME_HEADER_BYTES),
  };
};

export const DxdRequestId = Schema.String.check(
  Schema.isMinLength(16),
  Schema.isMaxLength(64),
  Schema.isPattern(/^[A-Za-z0-9_-]+$/),
);
export type DxdRequestId = typeof DxdRequestId.Type;

const DxdListCursor = Schema.Struct({
  version: ThreadFileVersion,
  index: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000 })),
});

export const DxdFilesListOperation = Schema.Struct({
  operation: Schema.Literal("files.list"),
  worktree: Schema.optional(ThreadFilesWorktreeId),
  path: Schema.NullOr(ThreadFilesPath),
  cursor: Schema.optional(DxdListCursor),
});
export type DxdFilesListOperation = typeof DxdFilesListOperation.Type;

export const DxdFilesReadOperation = Schema.Struct({
  operation: Schema.Literal("files.read"),
  worktree: Schema.optional(ThreadFilesWorktreeId),
  path: ThreadFilesPath,
});
export type DxdFilesReadOperation = typeof DxdFilesReadOperation.Type;

export const DxdFilesSaveOperation = Schema.Struct({
  operation: Schema.Literal("files.save"),
  worktree: Schema.optional(ThreadFilesWorktreeId),
  path: ThreadFilesPath,
  expectedVersion: ThreadFileVersion,
  content: Schema.String.check(
    Schema.makeFilter(
      (value) =>
        !value.includes("\0") &&
        !utf8ExceedsBytes(value, THREAD_FILES_MAX_EDITABLE_BYTES),
    ),
  ),
  refresh: Schema.optional(DxdChangesRefreshMessage),
});
export type DxdFilesSaveOperation = typeof DxdFilesSaveOperation.Type;

export const DxdFilesCreateOperation = Schema.Struct({
  operation: Schema.Literal("files.create"),
  worktree: Schema.optional(ThreadFilesWorktreeId),
  path: ThreadFilesPath,
  kind: Schema.Literals(["file", "directory"]),
  refresh: Schema.optional(DxdChangesRefreshMessage),
});
export type DxdFilesCreateOperation = typeof DxdFilesCreateOperation.Type;

/** Standard base64 of at most one upload chunk. */
const DxdUploadChunk = Schema.String.check(
  Schema.isMaxLength(Math.ceil(THREAD_FILES_UPLOAD_CHUNK_BYTES / 3) * 4),
  Schema.isPattern(/^[A-Za-z0-9+/]*={0,2}$/),
);

/** One chunk of an upload, in order; only the last carries the refresh. */
export const DxdFilesUploadOperation = Schema.Struct({
  operation: Schema.Literal("files.upload"),
  worktree: Schema.optional(ThreadFilesWorktreeId),
  path: ThreadFilesPath,
  upload: Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/)),
  offset: Schema.Int.check(
    Schema.isBetween({ minimum: 0, maximum: THREAD_FILES_MAX_UPLOAD_BYTES }),
  ),
  content: DxdUploadChunk,
  last: Schema.Boolean,
  refresh: Schema.optional(DxdChangesRefreshMessage),
});
export type DxdFilesUploadOperation = typeof DxdFilesUploadOperation.Type;

export const DxdFilesMoveOperation = Schema.Struct({
  operation: Schema.Literals(["files.move", "files.copy"]),
  worktree: Schema.optional(ThreadFilesWorktreeId),
  from: ThreadFilesPath,
  to: ThreadFilesPath,
  refresh: Schema.optional(DxdChangesRefreshMessage),
});
export type DxdFilesMoveOperation = typeof DxdFilesMoveOperation.Type;

export const DxdFilesDeleteOperation = Schema.Struct({
  operation: Schema.Literal("files.delete"),
  worktree: Schema.optional(ThreadFilesWorktreeId),
  path: ThreadFilesPath,
  refresh: Schema.optional(DxdChangesRefreshMessage),
});
export type DxdFilesDeleteOperation = typeof DxdFilesDeleteOperation.Type;

/** A Files tree write: create, upload chunk, move, copy, or delete. */
export type DxdFilesWriteOperation =
  | DxdFilesCreateOperation
  | DxdFilesUploadOperation
  | DxdFilesMoveOperation
  | DxdFilesDeleteOperation;

/** Read-only byte range of any regular file in the guest. */
export const DxdFilesReadSandboxOperation = Schema.Struct({
  operation: Schema.Literal("files.readSandbox"),
  path: ThreadSandboxFilePath,
  offset: Schema.Int.check(
    Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  ),
  length: Schema.Int.check(
    Schema.isBetween({
      minimum: 1,
      maximum: THREAD_SANDBOX_FILE_MAX_CHUNK_BYTES,
    }),
  ),
  expectedVersion: Schema.optional(ThreadFileVersion),
});
export type DxdFilesReadSandboxOperation =
  typeof DxdFilesReadSandboxOperation.Type;

export const DxdFilesOperation = Schema.Union([
  DxdFilesListOperation,
  DxdFilesReadOperation,
  DxdFilesSaveOperation,
  DxdFilesCreateOperation,
  DxdFilesUploadOperation,
  DxdFilesMoveOperation,
  DxdFilesDeleteOperation,
  DxdFilesReadSandboxOperation,
]);
export type DxdFilesOperation = typeof DxdFilesOperation.Type;

const canonicalEnvironmentValue = (value: string) => {
  try {
    // Native decode; the re-encode comparison below rejects non-canonical input.
    const bytes = decodeBase64Url(value);
    const plaintext = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return bytes.byteLength <= DXD_ENVIRONMENT_MAX_VALUE_BYTES &&
      !plaintext.includes("\0") &&
      encodeBase64Url(bytes) === value
      ? bytes.byteLength
      : undefined;
  } catch {
    return undefined;
  }
};

/** An empty string is an empty env var value (`DXD_CURRENT_ENVIRONMENT_RELEASE`). */
const CanonicalBase64Url = Schema.String.check(
  Schema.isMaxLength(43_691),
  Schema.isPattern(/^[A-Za-z0-9_-]*$/),
  Schema.makeFilter((value) => canonicalEnvironmentValue(value) !== undefined),
);

export const DxdEnvironmentEntry = Schema.Struct({
  name: EnvironmentVariableName.check(
    Schema.makeFilter((name) => !isReservedEnvironmentVariableName(name)),
  ),
  valueBase64Url: CanonicalBase64Url,
});
export type DxdEnvironmentEntry = typeof DxdEnvironmentEntry.Type;

const DxdGitConfigValue = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(256),
  Schema.isPattern(/^[^\r\n\0]+$/),
);

const DxdThreadUrl = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(512),
  Schema.isPattern(
    /^(?:https:\/\/[A-Za-z0-9.-]+(?::[0-9]{1,5})?|http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?)\/threads\/thr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  ),
);

/**
 * `Name <email>` for a `Co-authored-by` trailer. Must match
 * `valid_co_author` in `apps/dxd/src/environment.rs`.
 */
const DxdCoAuthor = Schema.String.check(
  Schema.isMaxLength(256),
  Schema.isPattern(
    /^[A-Za-z0-9._-][A-Za-z0-9 ._-]* <[A-Za-z0-9._+-]+@[A-Za-z0-9._+-]+>$/,
  ),
);

/** dx's commit identity as a co-author of the person's commits. */
export const DX_CO_AUTHOR = "dxcodeagent <agent@dxcode.dev>";

/** At most this many Git hosts in one activation. */
export const DXD_GIT_HOSTS_MAX = 16;

/**
 * One Git host the daemon writes configuration for, from a source-control
 * provider's `gitHosts`. Must match `GitHost` and `valid_git_host` in
 * `apps/dxd/src/environment.rs`.
 * Example: `{ host: "github.com", sshToHttps: true,
 * runnerCredentialFallback: true }` writes, in an Orb, `[url
 * "https://github.com/"] insteadOf = git@github.com:`, and on a runner,
 * `[credential "https://github.com"] helper = <dx's helper>`.
 */
export const DxdGitHost = Schema.Struct({
  host: Schema.String.check(
    Schema.isMaxLength(253),
    Schema.isPattern(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/),
  ),
  sshToHttps: Schema.Boolean,
  runnerCredentialFallback: Schema.Boolean,
});
export type DxdGitHost = typeof DxdGitHost.Type;

const DxdBitbucketGateway = Schema.Struct({
  origin: Schema.String.check(
    Schema.isMinLength(9),
    Schema.isMaxLength(255),
    Schema.isPattern(/^https:\/\/[A-Za-z0-9.-]+(?::[0-9]{1,5})?$/),
  ),
});

/**
 * The Git hosts field of an activation for a daemon on `release`. A daemon
 * from `DXD_GIT_HOSTS_RELEASE` gets `hosts` as given. An earlier one always
 * rewrites github.com and knows Bitbucket only as `bitbucketGateway`, whose
 * origin it checks and otherwise ignores; it gets that field, exactly as
 * before, when bitbucket.org is rewritten and Core's origin is HTTPS.
 */
export const dxdGitHostsField = (
  hosts: ReadonlyArray<DxdGitHost>,
  release: string | undefined,
  coreOrigin: string,
):
  | { readonly hosts: ReadonlyArray<DxdGitHost> }
  | { readonly bitbucketGateway?: typeof DxdBitbucketGateway.Type } => {
  if (dxdAcceptsGitHosts(release)) return { hosts };
  return hosts.some(
    (host) => host.host === "bitbucket.org" && host.sshToHttps,
  ) && coreOrigin.startsWith("https://")
    ? { bitbucketGateway: { origin: coreOrigin } }
    : {};
};

export const DxdEnvironmentActivateOperation = Schema.Struct({
  operation: Schema.Literal("environment.activate"),
  generation: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  ),
  entries: Schema.Array(DxdEnvironmentEntry).check(
    Schema.isMaxLength(DXD_ENVIRONMENT_MAX_ENTRIES),
  ),
  git: Schema.Struct({
    authorName: DxdGitConfigValue,
    authorEmail: DxdGitConfigValue,
    threadUrl: DxdThreadUrl,
    signingEnabled: Schema.Boolean,
    coAuthor: Schema.optional(DxdCoAuthor),
    /** For a daemon before `DXD_GIT_HOSTS_RELEASE`; never with `hosts`. */
    bitbucketGateway: Schema.optional(DxdBitbucketGateway),
    hosts: Schema.optional(
      Schema.Array(DxdGitHost).check(Schema.isMaxLength(DXD_GIT_HOSTS_MAX)),
    ),
  }),
}).check(
  Schema.makeFilter((operation) => {
    const hosts = operation.git.hosts;
    if (
      hosts !== undefined &&
      (operation.git.bitbucketGateway !== undefined ||
        new Set(hosts.map((host) => host.host)).size !== hosts.length)
    )
      return false;
    let previous: string | undefined;
    let total = 0;
    for (const entry of operation.entries) {
      if (previous !== undefined && previous >= entry.name) return false;
      const bytes = canonicalEnvironmentValue(entry.valueBase64Url);
      if (bytes === undefined) return false;
      total += bytes;
      if (total > DXD_ENVIRONMENT_MAX_TOTAL_VALUE_BYTES) return false;
      previous = entry.name;
    }
    return true;
  }),
);
export type DxdEnvironmentActivateOperation =
  typeof DxdEnvironmentActivateOperation.Type;

/**
 * Digest-first activation: Core asks whether the daemon already applied this
 * exact environment (entries and Git configuration) before sending it.
 */
export const DxdEnvironmentCheckOperation = Schema.Struct({
  operation: Schema.Literal("environment.check"),
  generation: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  ),
  digest: Schema.String.check(
    Schema.isMinLength(64),
    Schema.isMaxLength(64),
    Schema.isPattern(/^[0-9a-f]{64}$/),
  ),
});
export type DxdEnvironmentCheckOperation =
  typeof DxdEnvironmentCheckOperation.Type;

/** Must match `activation_digest` in `apps/dxd/src/environment.rs`. */
export const environmentActivationDigest = async (
  operation: Omit<DxdEnvironmentActivateOperation, "operation" | "generation">,
): Promise<string> => {
  let text = "dxd-environment-digest-v1\n";
  for (const entry of operation.entries)
    text += `${entry.name}=${entry.valueBase64Url}\n`;
  text += `git.authorName=${operation.git.authorName}\n`;
  text += `git.authorEmail=${operation.git.authorEmail}\n`;
  text += `git.threadUrl=${operation.git.threadUrl}\n`;
  text += `git.signingEnabled=${operation.git.signingEnabled ? "true" : "false"}\n`;
  text += "git.bitbucketGateway=";
  if (operation.git.bitbucketGateway !== undefined)
    text += operation.git.bitbucketGateway.origin;
  text += "\n";
  // Absent when unset, so the digest matches an earlier daemon's.
  if (operation.git.coAuthor !== undefined)
    text += `git.coAuthor=${operation.git.coAuthor}\n`;
  // Absent when unset, as `git.coAuthor`. The count keeps an empty list apart
  // from no list, which a daemon reads as the hosts an earlier Core implied.
  if (operation.git.hosts !== undefined) {
    text += `git.hosts=${operation.git.hosts.length}\n`;
    for (const host of operation.git.hosts)
      text += `git.host=${host.host} sshToHttps=${host.sshToHttps ? "true" : "false"} runnerCredentialFallback=${host.runnerCredentialFallback ? "true" : "false"}\n`;
  }
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return [...new Uint8Array(digest)]
    .map((value) => value.toString(16).padStart(2, "0"))
    .join("");
};

export const DxdEnvironmentActivateResult = Schema.Struct({
  kind: Schema.Literals([
    "applied",
    "unchanged",
    "superseded",
    "unavailable",
    "missing",
    "resume-timeout",
  ]),
  generation: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  ),
  shell: Schema.Literals(["no-shell", "current", "restart-required"]),
});
export type DxdEnvironmentActivateResult =
  typeof DxdEnvironmentActivateResult.Type;

/** The guest's TCP listeners owned by the workspace user. */
export const DxdProxyPortsOperation = Schema.Struct({
  operation: Schema.Literal("proxy.ports"),
});

/** Start the image's desktop, or confirm it runs. */
export const DxdDesktopEnsureOperation = Schema.Struct({
  operation: Schema.Literal("desktop.ensure"),
});

/** The Desktop's windows, for the viewer's app row. */
export const DxdDesktopWindowsOperation = Schema.Struct({
  operation: Schema.Literal("desktop.windows"),
});

/** Bring the app's most recent window to the front, or start the app. */
export const DxdDesktopOpenOperation = Schema.Struct({
  operation: Schema.Literal("desktop.open"),
  app: DesktopAppSchema,
});

/** Bring one window to the front, restoring it when minimized. */
export const DxdDesktopFocusOperation = Schema.Struct({
  operation: Schema.Literal("desktop.focus"),
  window: DesktopWindowIdSchema,
});

/** Start declared services that are not serving; see `thread-services`. */
export const DxdServicesEnsureOperation = Schema.Struct({
  operation: Schema.Literal("services.ensure"),
  services: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      command: Schema.String,
      cwd: Schema.optional(Schema.String),
      port: Schema.Int,
      env: Schema.Record(Schema.String, Schema.String),
      /** Under `~/workspace/repos`; needs the `portalRecovery` capability. */
      checkout: Schema.optional(Schema.String),
    }),
  ),
});

const DxdGuestPort = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 65_535 }),
);

/**
 * Record the process listening on `port`, an undeclared server a Portal
 * served, so `services.recover` can run it again.
 */
export const DxdServicesRememberOperation = Schema.Struct({
  operation: Schema.Literal("services.remember"),
  port: DxdGuestPort,
});

/**
 * The `.dx/services.yaml` of the primary checkout and of each repository
 * checkout under `~/workspace/repos`.
 */
export const DxdServicesManifestsOperation = Schema.Struct({
  operation: Schema.Literal("services.manifests"),
});

/** Run the process remembered for `port` again unless something listens. */
export const DxdServicesRecoverOperation = Schema.Struct({
  operation: Schema.Literal("services.recover"),
  port: DxdGuestPort,
});

/** The guest's memory and its largest processes; see `orb-memory`. */
export const DxdMemorySnapshotOperation = Schema.Struct({
  operation: Schema.Literal("memory.snapshot"),
});

/** Stop one listed process: `SIGTERM`, then `SIGKILL` after five seconds. */
export const DxdMemoryStopOperation = Schema.Struct({
  operation: Schema.Literal("memory.stop"),
  process: OrbProcessIdSchema,
});

/** The largest folders in the checkout and home; see `orb-disk`. */
export const DxdDiskSnapshotOperation = Schema.Struct({
  operation: Schema.Literal("disk.snapshot"),
});

/** Delete one listed rebuildable folder, relative to the home. */
export const DxdDiskDeleteOperation = Schema.Struct({
  operation: Schema.Literal("disk.delete"),
  path: OrbFolderPathSchema,
});

/** The most files one `storage.export` or `storage.import` moves. */
export const DXD_STORAGE_TRANSFER_MAX_FILES = 200;

/** A guest path: absolute, or relative to the workspace root. */
const DxdTransferPath = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(4_096),
  Schema.makeFilter((value) => !value.includes("\0")),
);

/**
 * A file's permission bits (`mode & 0o777`), carried from the file a
 * transfer reads to the file it writes. Daemons built before it omit it.
 */
const DxdTransferMode = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 0o777 }),
);

/**
 * Store guest files in this Thread's storage as temporary files: dxd uploads
 * each straight to R2 through the same routes as `dxd files put`. An empty
 * file is reported, not stored; a file over `maxBytes` is skipped. dxd stops
 * starting files, and skips the rest as `timeout`, before Core stops waiting.
 */
export const DxdStorageExportOperation = Schema.Struct({
  operation: Schema.Literal("storage.export"),
  files: Schema.Array(Schema.Struct({ path: DxdTransferPath })).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(DXD_STORAGE_TRANSFER_MAX_FILES),
  ),
  maxBytes: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: MAX_THREAD_STORAGE_FILE_BYTES }),
  ),
});
export type DxdStorageExportOperation = typeof DxdStorageExportOperation.Type;

/**
 * Write stored files into the guest: dxd downloads each straight from R2
 * through the same route as `dxd files get`, which reads as this Thread's
 * owner. `empty` creates an empty file. An existing file is kept unless
 * `overwrite`, without a window in which another writer's file is replaced;
 * a missing parent directory is created only with `createParents`. The file
 * gets `mode` when given, else an overwritten file's mode. A file not in
 * place before Core stops waiting is skipped as `timeout`, never written.
 */
export const DxdStorageImportOperation = Schema.Struct({
  operation: Schema.Literal("storage.import"),
  files: Schema.Array(
    Schema.Struct({
      path: DxdTransferPath,
      source: Schema.Union([
        Schema.Struct({
          kind: Schema.Literal("stored"),
          id: ThreadStorageFileIdSchema,
          mode: Schema.optional(DxdTransferMode),
        }),
        Schema.Struct({
          kind: Schema.Literal("empty"),
          mode: Schema.optional(DxdTransferMode),
        }),
      ]),
    }),
  ).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(DXD_STORAGE_TRANSFER_MAX_FILES),
  ),
  overwrite: Schema.Boolean,
  createParents: Schema.Boolean,
});
export type DxdStorageImportOperation = typeof DxdStorageImportOperation.Type;

export const DxdStorageOperation = Schema.Union([
  DxdStorageExportOperation,
  DxdStorageImportOperation,
]);
export type DxdStorageOperation = typeof DxdStorageOperation.Type;

/** The longest dxd waits for a local MCP server's answer to one call. */
export const DXD_MCP_MAX_CALL_TIMEOUT_MS = 120_000;
/** A first start may install the server before it answers `initialize`. */
export const DXD_MCP_START_TIMEOUT_MS = 120_000;

const Hex64 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));

/**
 * One request to a plugin's local MCP server: the server as the person
 * reviewed it, where dxd downloads the plugin's files, and the MCP request.
 * `key` digests everything about the server, so a change starts a new
 * process. dxd relays only `tools/list` and `tools/call`.
 */
export const DxdMcpRequestOperation = Schema.Struct({
  operation: Schema.Literal("mcp.request"),
  server: Schema.Struct({
    key: Hex64,
    name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
    pluginId: Schema.String.check(
      Schema.isPattern(/^plg_[A-Za-z0-9_-]{1,64}$/),
    ),
    command: Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(256),
    ),
    args: Schema.Array(Schema.String.check(Schema.isMaxLength(4_096))).check(
      Schema.isMaxLength(64),
    ),
    env: Schema.Array(
      Schema.Struct({
        name: Schema.String.check(
          Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/),
        ),
        value: Schema.String.check(Schema.isMaxLength(4_096)),
      }),
    ).check(Schema.isMaxLength(32)),
    cwd: Schema.optional(Schema.String.check(Schema.isMaxLength(512))),
    package: Schema.Struct({
      url: Schema.String.check(
        Schema.isMinLength(1),
        Schema.isMaxLength(8_192),
      ),
      sha256: Hex64,
      size: DxdBytes,
    }),
  }),
  method: Schema.Literals(["tools/list", "tools/call"]),
  params: Schema.Unknown,
  timeoutMs: Schema.Int.check(
    Schema.isBetween({ minimum: 1_000, maximum: DXD_MCP_MAX_CALL_TIMEOUT_MS }),
  ),
});
export type DxdMcpRequestOperation = typeof DxdMcpRequestOperation.Type;

export const DxdMcpResult = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("result"), result: Schema.Unknown }),
  Schema.Struct({
    kind: Schema.Literal("error"),
    code: Schema.Int,
    message: Schema.String.check(Schema.isMaxLength(4_096)),
    data: Schema.optional(Schema.Unknown),
  }),
  Schema.Struct({
    kind: Schema.Literal("unavailable"),
    reason: Schema.Literals([
      "invalid",
      "package",
      "start-failed",
      "timeout",
      "exited",
      "busy",
      "too-large",
    ]),
    message: Schema.String.check(Schema.isMaxLength(4_096)),
  }),
]);
export type DxdMcpResult = typeof DxdMcpResult.Type;

// ─── The agent's workspace route ───
/**
 * Raw bytes per `sandbox.read` or `sandbox.output` request, answered as
 * `DXF1` chunks; the same bound as a Files sandbox read.
 */
export const DXD_SANDBOX_MAX_READ_BYTES = THREAD_SANDBOX_FILE_MAX_CHUNK_BYTES;
/** Raw bytes one `DXW1` frame carries (`sandbox.write`, `sandbox.stage`). */
export const DXD_SANDBOX_MAX_WRITE_BYTES = 1024 * 1024;
const DXD_SANDBOX_MAX_WRITE_JSON_BYTES = 64 * 1024;
export const DXD_SANDBOX_MAX_TIMEOUT_MS = 86_400_000;
/** `DXW1` magic: one sandbox write request and its raw bytes. */
export const DXD_SANDBOX_WRITE_MAGIC = [0x44, 0x58, 0x57, 0x31] as const;

const SandboxPath = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(4_096),
  Schema.isPattern(/^\/[^\0]*$/),
);
export const DxdSandboxExecId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_-]{16,64}$/),
);
const SandboxOffset = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
);
const SandboxReadLength = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: DXD_SANDBOX_MAX_READ_BYTES }),
);

/**
 * One agent command. dxd keeps its state by `execId`, so a resend after a
 * reconnect or a daemon restart attaches to the same run instead of running
 * it again. `staged` names a spec sent first as `sandbox.stage` chunks, for
 * a command whose frame would pass the request bound.
 */
export const DxdSandboxExecOperation = Schema.Struct({
  operation: Schema.Literal("sandbox.exec"),
  execId: DxdSandboxExecId,
  command: Schema.optional(Schema.String),
  cwd: Schema.optional(SandboxPath),
  env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  timeoutMs: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: DXD_SANDBOX_MAX_TIMEOUT_MS }),
  ),
  staged: Schema.optional(Schema.Literal(true)),
});
export type DxdSandboxExecOperation = typeof DxdSandboxExecOperation.Type;

/** One chunk of a staged exec spec (`{command, cwd?, env?}` as JSON). */
export const DxdSandboxStageOperation = Schema.Struct({
  operation: Schema.Literal("sandbox.stage"),
  execId: DxdSandboxExecId,
  offset: SandboxOffset,
  last: Schema.Boolean,
});
export type DxdSandboxStageOperation = typeof DxdSandboxStageOperation.Type;

/** The agent's Stop: end a running command's process group. */
export const DxdSandboxCancelOperation = Schema.Struct({
  operation: Schema.Literal("sandbox.cancel"),
  execId: DxdSandboxExecId,
});
export type DxdSandboxCancelOperation = typeof DxdSandboxCancelOperation.Type;

/** A range of a finished command's output too large to answer inline. */
export const DxdSandboxOutputOperation = Schema.Struct({
  operation: Schema.Literal("sandbox.output"),
  execId: DxdSandboxExecId,
  stream: Schema.Literals(["stdout", "stderr"]),
  offset: SandboxOffset,
  length: SandboxReadLength,
});
export type DxdSandboxOutputOperation = typeof DxdSandboxOutputOperation.Type;

/** A byte range of any file the workspace user can read; follows links. */
export const DxdSandboxReadOperation = Schema.Struct({
  operation: Schema.Literal("sandbox.read"),
  path: SandboxPath,
  offset: SandboxOffset,
  length: SandboxReadLength,
});
export type DxdSandboxReadOperation = typeof DxdSandboxReadOperation.Type;

/**
 * One chunk of a file write, staged beside the target; the last renames it
 * into place.
 */
export const DxdSandboxWriteOperation = Schema.Struct({
  operation: Schema.Literal("sandbox.write"),
  path: SandboxPath,
  upload: Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/)),
  offset: SandboxOffset,
  sizeBytes: SandboxOffset,
  last: Schema.Boolean,
});
export type DxdSandboxWriteOperation = typeof DxdSandboxWriteOperation.Type;

export const DxdSandboxPathOperation = Schema.Struct({
  operation: Schema.Literals([
    "sandbox.stat",
    "sandbox.readdir",
    "sandbox.mkdir",
  ]),
  path: SandboxPath,
});
export type DxdSandboxPathOperation = typeof DxdSandboxPathOperation.Type;

export const DxdSandboxRmOperation = Schema.Struct({
  operation: Schema.Literal("sandbox.rm"),
  path: SandboxPath,
  recursive: Schema.Boolean,
  force: Schema.Boolean,
});
export type DxdSandboxRmOperation = typeof DxdSandboxRmOperation.Type;

export const DxdSandboxOperation = Schema.Union([
  DxdSandboxExecOperation,
  DxdSandboxStageOperation,
  DxdSandboxCancelOperation,
  DxdSandboxOutputOperation,
  DxdSandboxReadOperation,
  DxdSandboxWriteOperation,
  DxdSandboxPathOperation,
  DxdSandboxRmOperation,
]);
export type DxdSandboxOperation = typeof DxdSandboxOperation.Type;

/** Operations whose bytes cross in a `DXW1` frame. */
export const dxdSandboxTakesPayload = (operation: DxdOperation) =>
  operation.operation === "sandbox.write" ||
  operation.operation === "sandbox.stage";

/** Operations answered with `DXF1` chunk frames rather than JSON. */
export const dxdOperationAnswersChunks = (operation: DxdOperation) =>
  operation.operation === "files.readSandbox" ||
  operation.operation === "sandbox.read" ||
  operation.operation === "sandbox.output";

const SandboxBytes = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
);

export const DxdSandboxResult = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("exec"),
    exitCode: Schema.Int,
    timedOut: Schema.Boolean,
    /** `null` when too large to answer inline: read it with `sandbox.output`. */
    stdout: Schema.NullOr(Schema.String),
    stderr: Schema.NullOr(Schema.String),
    stdoutBytes: SandboxBytes,
    stderrBytes: SandboxBytes,
  }),
  Schema.Struct({ kind: Schema.Literals(["staged", "written", "done"]) }),
  Schema.Struct({
    kind: Schema.Literal("stat"),
    isFile: Schema.Boolean,
    isDirectory: Schema.Boolean,
    isSymbolicLink: Schema.Boolean,
    sizeBytes: SandboxBytes,
  }),
  Schema.Struct({ kind: Schema.Literal("missing") }),
  Schema.Struct({
    kind: Schema.Literal("entries"),
    names: Schema.Array(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("failure"),
    code: Schema.Literals([
      "invalid",
      "not-found",
      "not-directory",
      "is-directory",
      "exists",
      "not-empty",
      "permission-denied",
      "too-large",
      "busy",
      "upload-missing",
      "not-started",
      "lost",
      "io",
    ]),
    message: Schema.String.check(Schema.isMaxLength(4_096)),
  }),
]);
export type DxdSandboxResult = typeof DxdSandboxResult.Type;

/**
 * `DXW1 | u32 BE JSON length | JSON request frame | raw bytes`: one
 * `sandbox.write` or `sandbox.stage` request with its bytes, so file content
 * never crosses as base64 inside JSON.
 */
export const encodeDxdSandboxWriteFrame = (
  requestFrame: string,
  payload: Uint8Array,
): Uint8Array<ArrayBuffer> => {
  const json = new TextEncoder().encode(requestFrame);
  if (
    json.byteLength < 2 ||
    json.byteLength > DXD_SANDBOX_MAX_WRITE_JSON_BYTES ||
    payload.byteLength > DXD_SANDBOX_MAX_WRITE_BYTES
  )
    throw new Error("Invalid DXW1 frame.");
  const frame = new Uint8Array(8 + json.byteLength + payload.byteLength);
  frame.set(DXD_SANDBOX_WRITE_MAGIC);
  new DataView(frame.buffer).setUint32(4, json.byteLength);
  frame.set(json, 8);
  frame.set(payload, 8 + json.byteLength);
  return frame;
};

// ─── The Orb host ───
/** A call may run this long once its process is ready. */
export const DXD_PLUGIN_MAX_CALL_TIMEOUT_MS = 300_000;
/** Installing binaries and starting the process may take this long. */
export const DXD_PLUGIN_START_TIMEOUT_MS = 300_000;
/** Capability frames each way. */
export const DXD_MAX_PLUGIN_CAPABILITY_FRAME_BYTES = 1024 * 1024;

const PluginInstallId = Schema.String.check(
  Schema.isPattern(/^plg_[A-Za-z0-9_-]{1,64}$/),
);

/**
 * One call into an install’s Orb process, which dxd starts (installing its
 * binaries first) when `key` has none running. `runtime.files` is sent only
 * after dxd answers `unavailable`/`runtime`.
 */
export const DxdPluginInvokeOperation = Schema.Struct({
  operation: Schema.Literal("plugin.invoke"),
  process: Schema.Struct({
    key: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{8,128}$/)),
    installId: PluginInstallId,
    name: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9._-]{1,128}$/)),
    integrity: Schema.String.check(Schema.isMaxLength(256)),
    /** The reviewed package dxd downloads, for an install. */
    package: Schema.optional(
      Schema.Struct({
        url: Schema.String.check(
          Schema.isMinLength(1),
          Schema.isMaxLength(8_192),
        ),
        sha256: Hex64,
        size: DxdBytes,
      }),
    ),
    /**
     * A draft's folder in the Orb (`dxd plugin load`), in place of a
     * package; needs the daemon's `pluginDrafts` capability.
     */
    folder: Schema.optional(
      Schema.String.check(
        Schema.isMinLength(2),
        Schema.isMaxLength(4_096),
        Schema.isPattern(/^\//),
      ),
    ),
    entry: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
    runtime: Schema.Struct({
      sha256: Hex64,
      files: Schema.optional(
        Schema.Array(
          Schema.Struct({
            path: Schema.String.check(
              Schema.isMinLength(1),
              Schema.isMaxLength(128),
            ),
            content: Schema.String,
          }),
        ).check(Schema.isMaxLength(8)),
      ),
    }),
    binaries: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        apt: Schema.optional(Schema.String),
        url: Schema.optional(Schema.String),
        sha256: Schema.optional(Schema.String),
        path: Schema.optional(Schema.String),
      }),
    ).check(Schema.isMaxLength(16)),
    ports: Schema.Array(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })),
    ).check(Schema.isMaxLength(8)),
  }),
  call: Schema.Struct({
    method: Schema.Literals([
      "describe",
      "dispatch",
      "callTool",
      "runCommand",
      "hostCall",
    ]),
    args: Schema.Array(Schema.Unknown),
    info: Schema.Unknown,
  }),
  timeoutMs: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: DXD_PLUGIN_MAX_CALL_TIMEOUT_MS }),
  ),
});
export type DxdPluginInvokeOperation = typeof DxdPluginInvokeOperation.Type;

export const DxdPluginStatusOperation = Schema.Struct({
  operation: Schema.Literal("plugin.status"),
  key: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{8,128}$/)),
});

export const DxdPluginStopOperation = Schema.Struct({
  operation: Schema.Literal("plugin.stop"),
  key: Schema.optional(
    Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{8,128}$/)),
  ),
  installId: Schema.optional(PluginInstallId),
  reason: Schema.Literals(["archived", "uninstalled", "idle", "limit"]),
});

export const DxdPluginResult = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("result"), value: Schema.Unknown }),
  Schema.Struct({
    kind: Schema.Literal("error"),
    message: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("unavailable"),
    reason: Schema.Literals([
      "runtime",
      "package",
      "binaries",
      "start",
      "timeout",
      "busy",
      "too-large",
      "exited",
      "invalid",
    ]),
    message: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("status"),
    state: Schema.Literals(["cold", "starting", "running", "stopped"]),
    since: Schema.Number,
  }),
  Schema.Struct({ kind: Schema.Literal("stopped"), count: Schema.Int }),
]);
export type DxdPluginResult = typeof DxdPluginResult.Type;

/** dxd asks for one capability on behalf of the call `requestId`. */
export const DxdPluginCapabilityMessage = Schema.Struct({
  type: Schema.Literal("plugin.capability"),
  generation: DaemonGeneration,
  requestId: DxdRequestId,
  callId: Schema.Int.check(
    Schema.isBetween({ minimum: 0, maximum: 2 ** 32 - 1 }),
  ),
  method: Schema.String.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9]{0,63}$/)),
  args: Schema.Array(Schema.Unknown),
});
export type DxdPluginCapabilityMessage = typeof DxdPluginCapabilityMessage.Type;

// ─── Plugin services ───
/** Services one daemon supervises at once. */
export const DXD_SERVICE_MAX_SERVICES = 16;
/** A `service.call` waits this long at most, for the start and the reply. */
export const DXD_SERVICE_MAX_CALL_TIMEOUT_MS = 300_000;
/** `service.request` and `service.response` frames each way. */
export const DXD_MAX_SERVICE_FRAME_BYTES = 1024 * 1024 + 16 * 1024;
/** `service.logs` returns at most this many lines. */
export const DXD_SERVICE_MAX_LOG_LINES = 1_000;

const ServiceInstallId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_-]{1,128}$/),
);
const ServiceCommand = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(4_096),
);
const ServiceHttpMethod = Schema.Literals([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
]);

/**
 * Start an install's service unless the same `key` already runs (a
 * different key replaces it). `source.folder` is a draft's absolute folder
 * under the daemon's home. `env` may hold secrets; it may not set `PORT`,
 * `DX_API`, `DX_TOKEN`, `DX_PLUGIN_NAME`, `DX_INSTALL_ID`, or
 * `DX_SERVICE_RUN`.
 */
export const DxdServiceEnsureOperation = Schema.Struct({
  operation: Schema.Literal("service.ensure"),
  spec: Schema.Struct({
    installId: ServiceInstallId,
    key: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{8,128}$/)),
    name: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9._-]{1,128}$/)),
    source: Schema.Union([
      Schema.Struct({
        package: Schema.Struct({
          url: Schema.String.check(
            Schema.isMinLength(1),
            Schema.isMaxLength(2_048),
          ),
          sha256: Hex64,
          size: DxdBytes,
        }),
      }),
      Schema.Struct({
        folder: Schema.String.check(
          Schema.isPattern(/^\//),
          Schema.isMaxLength(1_024),
        ),
      }),
    ]),
    run: ServiceCommand,
    setup: Schema.optional(ServiceCommand),
    env: Schema.Record(
      Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/)),
      Schema.String.check(Schema.isMaxLength(32 * 1024)),
    ),
    listeners: Schema.Array(
      Schema.Struct({
        name: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/)),
        run: ServiceCommand,
      }),
    ).check(Schema.isMaxLength(8)),
  }),
});
export type DxdServiceEnsureOperation = typeof DxdServiceEnsureOperation.Type;

/** One HTTP request to the service on its `PORT`, once it accepts connections. */
export const DxdServiceCallOperation = Schema.Struct({
  operation: Schema.Literal("service.call"),
  installId: ServiceInstallId,
  method: ServiceHttpMethod,
  path: Schema.String.check(
    Schema.isPattern(/^\/(?!\/)[\x21-\x5b\x5d-\x7e]*$/),
    Schema.isMaxLength(2_048),
  ),
  body: Schema.optional(Schema.Unknown),
  timeoutMs: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: DXD_SERVICE_MAX_CALL_TIMEOUT_MS }),
  ),
});
export type DxdServiceCallOperation = typeof DxdServiceCallOperation.Type;

/** Stop one install's service, or every one without `installId`. */
export const DxdServiceStopOperation = Schema.Struct({
  operation: Schema.Literal("service.stop"),
  installId: Schema.optional(ServiceInstallId),
  /** `uninstalled` also deletes the install's copied files. */
  reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
});

export const DxdServiceStatusOperation = Schema.Struct({
  operation: Schema.Literal("service.status"),
});

export const DxdServiceLogsOperation = Schema.Struct({
  operation: Schema.Literal("service.logs"),
  installId: ServiceInstallId,
  tail: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: DXD_SERVICE_MAX_LOG_LINES }),
  ),
});

const DxdServiceEntry = Schema.Struct({
  installId: ServiceInstallId,
  key: Schema.String,
  name: Schema.String,
  state: Schema.Literals([
    "setup",
    "starting",
    "running",
    "backoff",
    "failed",
    "stopped",
  ]),
  /** Absent until the first run picks one. */
  port: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })),
  ),
  /** Milliseconds since the epoch when `state` began. */
  since: Schema.Number,
  restarts: Schema.Int,
  lastExit: Schema.optional(
    Schema.Struct({
      code: Schema.optional(Schema.Int),
      signal: Schema.optional(Schema.Int),
      at: Schema.Number,
    }),
  ),
  /** Why it failed: setup's last lines, or the package error. */
  message: Schema.optional(Schema.String.check(Schema.isMaxLength(4_096))),
});
export type DxdServiceEntry = typeof DxdServiceEntry.Type;

export const DxdServiceResult = Schema.Union([
  /** `service.ensure`: the install's service now. */
  Schema.Struct({ kind: Schema.Literal("status"), ...DxdServiceEntry.fields }),
  /** `service.call`: `body` is the reply's JSON, else its text. */
  Schema.Struct({
    kind: Schema.Literal("response"),
    status: Schema.Int,
    body: Schema.Unknown,
  }),
  Schema.Struct({
    kind: Schema.Literal("unavailable"),
    reason: Schema.Literals([
      "invalid",
      "limit",
      "not-running",
      "failed",
      "timeout",
      "unreachable",
      "too-large",
      "busy",
    ]),
    message: Schema.String,
  }),
  Schema.Struct({ kind: Schema.Literal("stopped"), count: Schema.Int }),
  Schema.Struct({
    kind: Schema.Literal("services"),
    services: Schema.Array(DxdServiceEntry),
  }),
  Schema.Struct({ kind: Schema.Literal("logs"), text: Schema.String }),
]);
export type DxdServiceResult = typeof DxdServiceResult.Type;

/**
 * A service's `DX_API` request (body ≤ 1 MiB JSON, `null` when empty);
 * `installId` comes from the run's `DX_TOKEN`, never from the service.
 * dxd does not read `path`, which keeps its query string. Core answers
 * with `service.response` within 60 s, or dxd replies 504.
 */
export const DxdServiceRequestMessage = Schema.Struct({
  type: Schema.Literal("service.request"),
  generation: DaemonGeneration,
  requestId: DxdRequestId,
  installId: ServiceInstallId,
  method: ServiceHttpMethod,
  path: Schema.String.check(Schema.isMaxLength(2_048)),
  body: Schema.Unknown,
});
export type DxdServiceRequestMessage = typeof DxdServiceRequestMessage.Type;

/** Core's answer, written to the service as `status` with `body` as JSON. */
export const DxdServiceResponseMessage = Schema.Struct({
  type: Schema.Literal("service.response"),
  generation: DaemonGeneration,
  requestId: DxdRequestId,
  status: Schema.Int.check(Schema.isBetween({ minimum: 200, maximum: 599 })),
  body: Schema.Unknown,
});
export type DxdServiceResponseMessage = typeof DxdServiceResponseMessage.Type;

export const DxdOperation = Schema.Union([
  DxdFilesOperation,
  DxdEnvironmentActivateOperation,
  DxdEnvironmentCheckOperation,
  DxdProxyPortsOperation,
  DxdDesktopEnsureOperation,
  DxdDesktopWindowsOperation,
  DxdDesktopOpenOperation,
  DxdDesktopFocusOperation,
  DxdServicesEnsureOperation,
  DxdServicesRememberOperation,
  DxdServicesRecoverOperation,
  DxdServicesManifestsOperation,
  DxdMemorySnapshotOperation,
  DxdMemoryStopOperation,
  DxdDiskSnapshotOperation,
  DxdDiskDeleteOperation,
  DxdStorageExportOperation,
  DxdStorageImportOperation,
  DxdMcpRequestOperation,
  DxdPluginInvokeOperation,
  DxdPluginStatusOperation,
  DxdPluginStopOperation,
  DxdServiceEnsureOperation,
  DxdServiceCallOperation,
  DxdServiceStopOperation,
  DxdServiceStatusOperation,
  DxdServiceLogsOperation,
  DxdSandboxOperation,
]);
export type DxdOperation = typeof DxdOperation.Type;

const DxdTreeEntry = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  kind: Schema.Literals(["file", "directory", "symlink"]),
  sizeBytes: Schema.optional(
    Schema.Int.check(
      Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
    ),
  ),
});

const DxdFailureResult = Schema.Struct({
  kind: Schema.Literals(["invalid", "missing", "conflict", "unavailable"]),
});

export const DxdTreeResult = Schema.Struct({
  kind: Schema.Literal("tree"),
  version: ThreadFileVersion,
  entries: Schema.Array(DxdTreeEntry).check(
    Schema.isMaxLength(THREAD_FILES_MAX_TREE_PAGE_SIZE),
  ),
  nextIndex: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000 })),
  ),
});

const DxdEditableResult = Schema.Struct({
  kind: Schema.Literal("editable"),
  version: ThreadFileVersion,
  content: Schema.String.check(
    Schema.makeFilter(
      (value) =>
        !value.includes("\0") &&
        !utf8ExceedsBytes(value, THREAD_FILES_MAX_EDITABLE_BYTES),
    ),
  ),
  sizeBytes: Schema.Int.check(
    Schema.isBetween({ minimum: 0, maximum: THREAD_FILES_MAX_EDITABLE_BYTES }),
  ),
});

const DxdSavedResult = Schema.Struct({
  kind: Schema.Literal("saved"),
  version: ThreadFileVersion,
});

const DxdReadonlyResult = Schema.Struct({
  kind: Schema.Literal("readonly"),
  reason: Schema.Literals(["binary", "encoding", "too-large"]),
  content: Schema.Literal(""),
  sizeBytes: Schema.Int.check(
    Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  ),
});

export const DxdFilesListResult = Schema.Union([
  DxdTreeResult,
  DxdFailureResult,
]);
export type DxdFilesListResult = typeof DxdFilesListResult.Type;

export const DxdFilesReadResult = Schema.Union([
  DxdEditableResult,
  DxdReadonlyResult,
  DxdFailureResult,
]);
export type DxdFilesReadResult = typeof DxdFilesReadResult.Type;

export const DxdFilesSaveResult = Schema.Union([
  DxdSavedResult,
  DxdFailureResult,
]);
export type DxdFilesSaveResult = typeof DxdFilesSaveResult.Type;

export const DxdFilesWriteResult = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("changed") }),
  DxdFailureResult,
]);
export type DxdFilesWriteResult = typeof DxdFilesWriteResult.Type;

const NonNegativeSafeInt = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
);

/** JSON header of a binary `DXF1` sandbox chunk frame. */
export const DxdSandboxChunkHeader = Schema.Struct({
  generation: DaemonGeneration,
  requestId: DxdRequestId,
  version: ThreadFileVersion,
  sizeBytes: NonNegativeSafeInt,
  offset: NonNegativeSafeInt,
});
export type DxdSandboxChunkHeader = typeof DxdSandboxChunkHeader.Type;

/**
 * A successful sandbox read never crosses the socket as JSON: dxd sends its
 * raw bytes as one or more binary `DXF1` frames with consecutive offsets, and
 * the Durable Object joins them. Only failures arrive as JSON results.
 */
export type DxdFilesReadSandboxResult =
  | (Omit<DxdSandboxChunkHeader, "generation" | "requestId"> & {
      readonly kind: "sandbox-chunk";
      readonly bytes: Uint8Array;
    })
  | typeof DxdFailureResult.Type;

export const DxdFilesReadSandboxFailure = DxdFailureResult;

/** Internal header carrying chunk metadata from the Durable Object. */
export const DXD_SANDBOX_CHUNK_HEADER = "x-dx-sandbox-chunk";

/** `DXF1` magic that distinguishes sandbox chunks from `DXT1` terminal frames. */
export const DXD_SANDBOX_CHUNK_MAGIC = [0x44, 0x58, 0x46, 0x31] as const;
const DXD_SANDBOX_CHUNK_MAX_HEADER_BYTES = 4_096;
export const DXD_SANDBOX_CHUNK_MAX_FRAME_BYTES =
  8 + DXD_SANDBOX_CHUNK_MAX_HEADER_BYTES + THREAD_SANDBOX_FILE_MAX_CHUNK_BYTES;

export const isDxdSandboxChunkFrame = (bytes: Uint8Array) =>
  bytes.byteLength >= 8 &&
  DXD_SANDBOX_CHUNK_MAGIC.every((byte, index) => bytes[index] === byte);

/**
 * Decode `DXF1 | u32 BE header length | JSON header | raw bytes`. The payload
 * is a view into the frame, so the bytes are never copied or re-encoded.
 */
export const decodeDxdSandboxChunkFrame = (
  source: ArrayBuffer | ArrayBufferView,
): { readonly header: DxdSandboxChunkHeader; readonly bytes: Uint8Array } => {
  const bytes =
    source instanceof ArrayBuffer
      ? new Uint8Array(source)
      : new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
  if (
    !isDxdSandboxChunkFrame(bytes) ||
    bytes.byteLength > DXD_SANDBOX_CHUNK_MAX_FRAME_BYTES
  )
    throw new Error("Invalid DXF1 frame.");
  const headerLength = new DataView(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength,
  ).getUint32(4);
  if (
    headerLength < 2 ||
    headerLength > DXD_SANDBOX_CHUNK_MAX_HEADER_BYTES ||
    8 + headerLength > bytes.byteLength
  )
    throw new Error("Invalid DXF1 frame.");
  const header = Schema.decodeUnknownSync(DxdSandboxChunkHeader)(
    JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(
        bytes.subarray(8, 8 + headerLength),
      ),
    ),
    { onExcessProperty: "error" },
  );
  const payload = bytes.subarray(8 + headerLength);
  if (
    payload.byteLength > THREAD_SANDBOX_FILE_MAX_CHUNK_BYTES ||
    header.offset + payload.byteLength > header.sizeBytes
  )
    throw new Error("Invalid DXF1 frame.");
  return { header, bytes: payload };
};

export const DxdProxyPortsResult = Schema.Struct({
  kind: Schema.Literal("ports"),
  ports: Schema.Array(
    Schema.Struct({
      port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })),
      address: Schema.String.check(Schema.isMaxLength(64)),
    }),
  ).check(Schema.isMaxLength(64)),
});
export type DxdProxyPortsResult = typeof DxdProxyPortsResult.Type;

export const DxdMemorySnapshotResult = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("snapshot"),
    usedBytes: DxdBytes,
    totalBytes: DxdBytes,
    processes: Schema.Array(OrbProcessSchema).check(Schema.isMaxLength(16)),
  }),
  Schema.Struct({
    kind: Schema.Literal("unavailable"),
    reason: Schema.Literal("unreadable"),
  }),
]);
export type DxdMemorySnapshotResult = typeof DxdMemorySnapshotResult.Type;

export const DxdMemoryStopResult = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("stop"),
    state: Schema.Literals(["stopping", "stopped"]),
  }),
  Schema.Struct({
    kind: Schema.Literal("unavailable"),
    reason: Schema.Literals(["invalid", "not-found", "protected"]),
  }),
]);
export type DxdMemoryStopResult = typeof DxdMemoryStopResult.Type;

export const DxdDiskSnapshotResult = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("snapshot"),
    usedBytes: DxdBytes,
    totalBytes: DxdBytes,
    folders: Schema.Array(OrbFolderSchema).check(Schema.isMaxLength(16)),
    partial: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("unavailable"),
    reason: Schema.Literal("unreadable"),
  }),
]);
export type DxdDiskSnapshotResult = typeof DxdDiskSnapshotResult.Type;

export const DxdDiskDeleteResult = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("deleted") }),
  Schema.Struct({
    kind: Schema.Literal("refused"),
    reason: Schema.Literals(["invalid", "missing", "protected"]),
  }),
  Schema.Struct({
    kind: Schema.Literal("unavailable"),
    reason: Schema.Literal("failed"),
  }),
]);
export type DxdDiskDeleteResult = typeof DxdDiskDeleteResult.Type;

const DxdTransferMessage = Schema.String.check(Schema.isMaxLength(512));

/** One result per requested file, in request order. */
export const DxdStorageExportResult = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("exported"),
    files: Schema.Array(
      Schema.Union([
        Schema.Struct({
          kind: Schema.Literal("stored"),
          id: ThreadStorageFileIdSchema,
          size: DxdBytes,
          mode: Schema.optional(DxdTransferMode),
        }),
        Schema.Struct({
          kind: Schema.Literal("empty"),
          mode: Schema.optional(DxdTransferMode),
        }),
        Schema.Struct({
          kind: Schema.Literal("skipped"),
          reason: Schema.Literals([
            "missing",
            "not-file",
            "too-large",
            "unreadable",
            "failed",
            "timeout",
          ]),
          message: Schema.optional(DxdTransferMessage),
        }),
      ]),
    ).check(Schema.isMaxLength(DXD_STORAGE_TRANSFER_MAX_FILES)),
  }),
  Schema.Struct({
    kind: Schema.Literal("unavailable"),
    reason: Schema.Literals(["invalid", "failed"]),
  }),
]);
export type DxdStorageExportResult = typeof DxdStorageExportResult.Type;

/** One result per requested file, in request order. */
export const DxdStorageImportResult = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("imported"),
    files: Schema.Array(
      Schema.Union([
        Schema.Struct({
          kind: Schema.Literal("written"),
          path: Schema.String.check(Schema.isMaxLength(4_096)),
          size: DxdBytes,
        }),
        Schema.Struct({
          kind: Schema.Literal("skipped"),
          reason: Schema.Literals([
            "exists",
            "no-parent",
            "invalid",
            "failed",
            "timeout",
          ]),
          message: Schema.optional(DxdTransferMessage),
        }),
      ]),
    ).check(Schema.isMaxLength(DXD_STORAGE_TRANSFER_MAX_FILES)),
  }),
  Schema.Struct({
    kind: Schema.Literal("unavailable"),
    reason: Schema.Literals(["invalid", "failed"]),
  }),
]);
export type DxdStorageImportResult = typeof DxdStorageImportResult.Type;

export const DxdDesktopEnsureResult = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("ready") }),
  Schema.Struct({
    kind: Schema.Literal("unavailable"),
    reason: Schema.Literals(["unsupported", "failed"]),
  }),
]);
export type DxdDesktopEnsureResult = typeof DxdDesktopEnsureResult.Type;

/** The windows after a `desktop.*` window operation. */
export const DxdDesktopWindowsResult = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("windows"),
    windows: Schema.Array(DesktopWindowSchema).check(Schema.isMaxLength(24)),
  }),
  Schema.Struct({
    kind: Schema.Literal("unavailable"),
    reason: Schema.Literals(["unsupported", "failed"]),
  }),
]);
export type DxdDesktopWindowsResult = typeof DxdDesktopWindowsResult.Type;

/** An invalid service is `failed`; too many services is `unavailable`. */
export const DxdServicesEnsureResult = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("services"),
    services: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        state: Schema.Literals(["running", "starting", "started", "failed"]),
      }),
    ),
  }),
  Schema.Struct({
    kind: Schema.Literal("unavailable"),
    // `unknown`: `services.recover` remembers nothing for the port.
    reason: Schema.Literals(["invalid", "unknown"]),
  }),
]);

export const DxdServicesManifestsResult = Schema.Struct({
  kind: Schema.Literal("manifests"),
  manifests: Schema.Array(
    Schema.Struct({
      checkout: Schema.optional(
        Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
      ),
      content: Schema.String.check(Schema.isMaxLength(64 * 1024)),
    }),
  ).check(Schema.isMaxLength(16)),
});

export const DxdServicesRememberResult = Schema.Struct({
  kind: Schema.Literal("remembered"),
  remembered: Schema.Boolean,
});

/**
 * `DXP1` proxy frames: `DXP1 | u32 BE stream | u8 kind | 3 zero bytes |
 * payload`. Kind 0 is bytes (an HTTP body chunk or a binary WebSocket
 * message); kind 1 is a text WebSocket message.
 */
export const DXD_PROXY_FRAME_MAGIC = [0x44, 0x58, 0x50, 0x31] as const;
export const DXD_PROXY_FRAME_HEADER_BYTES = 12;
export const DXD_PROXY_KIND_BYTES = 0;
export const DXD_PROXY_KIND_TEXT = 1;
/** Unacknowledged data frames per stream in each direction. */
export const DXD_PROXY_STREAM_WINDOW = 16;
export const DXD_PROXY_MAX_BODY_CHUNK_BYTES = 256 * 1024;
export const DXD_PROXY_MAX_WEBSOCKET_MESSAGE_BYTES = 4 * 1024 * 1024;
export const DXD_PROXY_MAX_FRAME_BYTES =
  DXD_PROXY_FRAME_HEADER_BYTES + DXD_PROXY_MAX_WEBSOCKET_MESSAGE_BYTES;
/** Bound on a `proxy.response` or `proxy.open` message with its headers. */
export const DXD_PROXY_MAX_HEAD_FRAME_BYTES = 96 * 1024;
export const DXD_PROXY_MAX_STREAM_ID = 0xffff_ffff;
// Request and response head bounds, in UTF-8 bytes. dxd's `proxy.rs` carries
// the same values; Core refuses a request that breaks one before sending it,
// and dxd fails only that stream when one still does.
export const DXD_PROXY_MAX_METHOD_BYTES = 16;
export const DXD_PROXY_MAX_TARGET_BYTES = 8 * 1024;
export const DXD_PROXY_MAX_HEADERS = 128;
export const DXD_PROXY_MAX_HEADER_NAME_BYTES = 256;
export const DXD_PROXY_MAX_HEADER_VALUE_BYTES = 16 * 1024;
/** Every header's name and value plus 4 bytes for `: ` and CRLF. */
export const DXD_PROXY_MAX_HEADER_BYTES = 64 * 1024;
export const DXD_PROXY_MAX_PROTOCOLS = 16;

/** An RFC 9110 token: methods, header names, and subprotocols. */
const PROXY_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
/**
 * HTAB, visible ASCII, space, and any non-ASCII character. A lone surrogate
 * has no UTF-8 form, so dxd could not decode it.
 */
const PROXY_HEADER_VALUE = /^[\t\x20-\x7e\u0080-\ud7ff\ue000-\u{10ffff}]*$/u;
const PROXY_TARGET = /^\/[\x21-\x7e]*$/;

const utf8Bytes = (value: string) => new TextEncoder().encode(value).byteLength;

/**
 * Why dxd would refuse this `proxy.open`, or `undefined` when it accepts it:
 * `invalid` for the method, target, or subprotocols, `headers` when the
 * headers break a bound. Mirrors `ProxyOpen::valid` in dxd's `proxy.rs`.
 */
export const dxdProxyOpenProblem = (open: {
  readonly mode: "http" | "websocket";
  readonly method: string;
  readonly target: string;
  readonly headers: ReadonlyArray<readonly [string, string]>;
  readonly protocols: readonly string[];
  readonly body: boolean;
}): "invalid" | "headers" | undefined => {
  if (
    !PROXY_TOKEN.test(open.method) ||
    open.method.length > DXD_PROXY_MAX_METHOD_BYTES ||
    (open.mode === "websocket" && (open.method !== "GET" || open.body)) ||
    !PROXY_TARGET.test(open.target) ||
    open.target.length > DXD_PROXY_MAX_TARGET_BYTES ||
    open.protocols.length > DXD_PROXY_MAX_PROTOCOLS ||
    !open.protocols.every(
      (protocol) =>
        PROXY_TOKEN.test(protocol) &&
        protocol.length <= DXD_PROXY_MAX_HEADER_NAME_BYTES,
    )
  )
    return "invalid";
  if (open.headers.length > DXD_PROXY_MAX_HEADERS) return "headers";
  let total = 0;
  for (const [name, value] of open.headers) {
    const valueBytes = utf8Bytes(value);
    if (
      !PROXY_TOKEN.test(name) ||
      name.length > DXD_PROXY_MAX_HEADER_NAME_BYTES ||
      valueBytes > DXD_PROXY_MAX_HEADER_VALUE_BYTES ||
      !PROXY_HEADER_VALUE.test(value)
    )
      return "headers";
    total += name.length + valueBytes + 4;
  }
  return total > DXD_PROXY_MAX_HEADER_BYTES ? "headers" : undefined;
};

export const isDxdProxyFrame = (bytes: Uint8Array) =>
  bytes.byteLength >= DXD_PROXY_FRAME_HEADER_BYTES &&
  DXD_PROXY_FRAME_MAGIC.every((byte, index) => bytes[index] === byte);

export const encodeDxdProxyFrame = (
  streamId: number,
  kind: typeof DXD_PROXY_KIND_BYTES | typeof DXD_PROXY_KIND_TEXT,
  payload: Uint8Array,
): Uint8Array<ArrayBuffer> => {
  const frame = new Uint8Array(
    DXD_PROXY_FRAME_HEADER_BYTES + payload.byteLength,
  );
  frame.set(DXD_PROXY_FRAME_MAGIC, 0);
  new DataView(frame.buffer).setUint32(4, streamId);
  frame[8] = kind;
  frame.set(payload, DXD_PROXY_FRAME_HEADER_BYTES);
  return frame;
};

/** The payload is a view into the frame; it is never copied. */
export const decodeDxdProxyFrame = (
  source: ArrayBuffer | ArrayBufferView,
): {
  readonly streamId: number;
  readonly kind: typeof DXD_PROXY_KIND_BYTES | typeof DXD_PROXY_KIND_TEXT;
  readonly payload: Uint8Array;
} => {
  const bytes =
    source instanceof ArrayBuffer
      ? new Uint8Array(source)
      : new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
  if (
    !isDxdProxyFrame(bytes) ||
    bytes.byteLength > DXD_PROXY_MAX_FRAME_BYTES ||
    bytes[9] !== 0 ||
    bytes[10] !== 0 ||
    bytes[11] !== 0
  )
    throw new Error("Invalid DXP1 frame.");
  const streamId = new DataView(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength,
  ).getUint32(4);
  const kind = bytes[8];
  if (
    streamId === 0 ||
    (kind !== DXD_PROXY_KIND_BYTES && kind !== DXD_PROXY_KIND_TEXT)
  )
    throw new Error("Invalid DXP1 frame.");
  return {
    streamId,
    kind,
    payload: bytes.subarray(DXD_PROXY_FRAME_HEADER_BYTES),
  };
};

const DxdProxyStreamId = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: DXD_PROXY_MAX_STREAM_ID }),
);

const DxdProxyHeaderList = Schema.Array(
  Schema.Tuple([
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
    Schema.String.check(Schema.isMaxLength(16 * 1024)),
  ]),
).check(Schema.isMaxLength(128));

/** Stream messages dxd sends, in order with the stream's `DXP1` frames. */
export const DxdProxyClientMessage = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("proxy.response"),
    streamId: DxdProxyStreamId,
    status: Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 999 })),
    headers: DxdProxyHeaderList,
  }),
  Schema.Struct({
    type: Schema.Literal("proxy.accepted"),
    streamId: DxdProxyStreamId,
    protocol: Schema.NullOr(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("proxy.end"),
    streamId: DxdProxyStreamId,
  }),
  Schema.Struct({
    type: Schema.Literal("proxy.closed"),
    streamId: DxdProxyStreamId,
    code: Schema.Int.check(Schema.isBetween({ minimum: 1000, maximum: 4999 })),
    reason: Schema.String.check(Schema.isMaxLength(123)),
  }),
  Schema.Struct({
    type: Schema.Literal("proxy.error"),
    streamId: DxdProxyStreamId,
    reason: Schema.Literals([
      "upstream-unreachable",
      "upstream-timeout",
      "upstream-reset",
      "upstream-rejected",
      "invalid-request",
      "invalid-response",
      "too-many-streams",
      "closed",
    ]),
  }),
  Schema.Struct({
    type: Schema.Literal("proxy.ack"),
    streamId: DxdProxyStreamId,
  }),
]);
export type DxdProxyClientMessage = typeof DxdProxyClientMessage.Type;

export const DxdFilesResult = Schema.Union([
  DxdTreeResult,
  DxdEditableResult,
  DxdReadonlyResult,
  DxdSavedResult,
  DxdFailureResult,
]);

export const DxdResponseEnvelope = Schema.Struct({
  type: Schema.Literal("response"),
  generation: DaemonGeneration,
  requestId: DxdRequestId,
  result: Schema.Unknown,
});

export const DxdResponseMessage = Schema.Struct({
  type: Schema.Literal("response"),
  generation: DaemonGeneration,
  requestId: DxdRequestId,
  result: DxdFilesResult,
});

export const DxdWorkloadIdentityRequestMessage = Schema.Struct({
  type: Schema.Literal("workload-identity.request"),
  generation: DaemonGeneration,
  requestId: DxdRequestId,
  request: Schema.Union([
    IssueWorkloadIdentityRequestSchema,
    Schema.Struct({
      kind: Schema.Literal("git-sign"),
      payloadBase64: Schema.String.check(
        Schema.isMinLength(1),
        Schema.isMaxLength(65_536),
        Schema.isPattern(/^[A-Za-z0-9_-]+$/),
      ),
    }),
    Schema.Struct({
      kind: Schema.Literal("git-credential"),
      protocol: Schema.Literal("https"),
      host: Schema.String.check(
        Schema.isMinLength(1),
        Schema.isMaxLength(255),
        Schema.isPattern(/^[A-Za-z0-9.-]+(?::[0-9]{1,5})?$/),
      ),
      path: Schema.optional(
        Schema.String.check(
          Schema.isMinLength(1),
          Schema.isMaxLength(512),
          Schema.isPattern(/^[A-Za-z0-9._/-]+$/),
        ),
      ),
    }),
  ]),
});
export type DxdWorkloadIdentityRequest =
  typeof DxdWorkloadIdentityRequestMessage.Type;

export const DxdWorkloadIdentityResponseMessage = Schema.Struct({
  type: Schema.Literal("workload-identity.response"),
  generation: DaemonGeneration,
  requestId: DxdRequestId,
  result: Schema.Union([
    IssueWorkloadIdentityResultSchema,
    Schema.Struct({ kind: Schema.Literal("signed"), signature: Schema.String }),
    Schema.Struct({
      kind: Schema.Literal("credential"),
      username: Schema.String,
      password: Schema.String,
    }),
  ]),
});
export type DxdWorkloadIdentityResponse =
  typeof DxdWorkloadIdentityResponseMessage.Type;

export const DxdClientControlMessage = Schema.Union([
  DxdRegisterMessage,
  DxdHeartbeatMessage,
  DxdChangesDirtyMessage,
  DxdUpdateStatusMessage,
  Schema.Struct({
    type: Schema.Literal("readiness-pong"),
    generation: DaemonGeneration,
    requestId: DxdRequestId,
  }),
  DxdClientTerminalControl,
]);

export const DxdClientMessage = Schema.Union([
  DxdClientControlMessage,
  DxdChangesCandidateMessage,
  DxdResponseMessage,
  DxdWorkloadIdentityRequestMessage,
]);

export const DxdRegisteredMessage = Schema.Struct({
  type: Schema.Literal("registered"),
  generation: DaemonGeneration,
  heartbeatIntervalMs: Schema.Literal(DXD_HEARTBEAT_INTERVAL_MS),
  heartbeatLeaseMs: Schema.Literal(DXD_HEARTBEAT_LEASE_MS),
});

export const DxdHeartbeatAcknowledgedMessage = Schema.Struct({
  type: Schema.Literal("heartbeat-ack"),
  generation: DaemonGeneration,
});

/** Core received one `DXF1` frame from a daemon with `files` version 1. */
export const DxdChunkAcknowledgedMessage = Schema.Struct({
  type: Schema.Literal("chunk-ack"),
});

export const DxdRequestMessage = Schema.Struct({
  type: Schema.Literal("request"),
  generation: DaemonGeneration,
  requestId: DxdRequestId,
  operation: DxdOperation,
});

export const DxdServerMessage = Schema.Union([
  DxdRegisteredMessage,
  DxdHeartbeatAcknowledgedMessage,
  DxdChunkAcknowledgedMessage,
  Schema.Struct({
    type: Schema.Literal("readiness-ping"),
    generation: DaemonGeneration,
    requestId: DxdRequestId,
  }),
  DxdChangesRefreshMessage,
  DxdRequestMessage,
  DxdWorkloadIdentityResponseMessage,
  DxdUpdateMessage,
  DxdCoreTerminalControl,
]);

/**
 * The static daemon configuration installed in the guest once. It carries no
 * generation, release, or protocol: those are negotiated on `register`, so
 * Core never rewrites the file or restarts the daemon.
 */
export interface DxdRuntimeConfiguration {
  readonly version: 2;
  readonly endpoint: string;
  readonly threadId: string;
  readonly apiKey: string;
  readonly workspaceRoot: string;
}
