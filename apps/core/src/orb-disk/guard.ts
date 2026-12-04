// A full Orb disk must never stop a Thread for good. Every activation and
// every Claude Code launch runs this guard first, before anything dx writes:
//
// - The first activation with room to spare writes a 256 MB dx-owned reserve
//   file. A disk that later fills up completely gets that space back.
// - A disk with less than 64 MB free loses the reserve, dx's own leftovers
//   (settled Claude Code runs, interrupted installs), and the caches below,
//   so setup and the agent can start and the agent can free space itself.
//   The next activation with room writes the reserve again.
// - Free space is the smaller of what `df` reports and, on btrfs (Cloudflare
//   Orbs), the room left for metadata: small files such as a pnpm store and
//   node_modules live in metadata, and once it runs out every write fails,
//   even `rm`, while `df` still reports gigabytes free. Freeing space then
//   takes a restart, so the guard frees caches while it still can.
//
// What dx clears is only what any package manager rebuilds on demand, plus
// temporary files: never the user's checkout or anything else under home.
//
// Last, it creates and removes a directory in dx's state directory, where
// the agent's runs write, and prints `dx-disk-write <error>` when that
// fails. A disk that returns I/O errors or turned read-only still answers
// reads and `df`, so this is how activation finds it and restarts the Orb
// (#1843, read-only.ts) before anything else writes.
//
// The guard prints one `dx-disk <total KiB> <available KiB> <full>` line to
// stderr; `full` says it had to free space. Core reads it to tell the agent
// (see note.ts). When a write still fails, Core runs the cleanup once more
// on its own (workspaceDiskCleanup) and retries, and a disk that is still
// full starts the turn in recovery mode (see recovery.ts).

import { diskShellFunctions } from "../execution/disk-cleanup-script.js";
import { markRunFailure } from "../runtime/run-failure.js";
import { isDiskFailingText } from "./read-only.js";

export const WORKSPACE_DISK_RESERVE_PATH =
  "/home/user/.local/state/dx-disk-reserve";

const KIB = 1_024;
const MIB = 1_024 * KIB;
const GIB = 1_024 * MIB;

/** The reserve's size. */
export const WORKSPACE_DISK_RESERVE_BYTES = 256 * MIB;
/** Below this much free space the guard frees the reserve and leftovers. */
const RELEASE_BELOW_BYTES = 64 * MIB;
/** The reserve is written again only with this much free beside it. */
const RESERVE_ABOVE_BYTES = WORKSPACE_DISK_RESERVE_BYTES + GIB;
/** Less free space than this after the guard cannot start a turn. */
const START_BYTES = 16 * MIB;
/** The user's checkout (SOURCE_WORKSPACE_CWD); never touched here. */
const SOURCE_CHECKOUT_PATH = "/home/user/workspace/repo";

/** The guard's reading of the workspace filesystem (the one holding home). */
export interface WorkspaceDiskReading {
  readonly totalBytes: number;
  readonly availableBytes: number;
  /** The disk was (nearly) full and the guard freed dx's space. */
  readonly full: boolean;
  /**
   * Set by Core after a write failed for lack of space: `cleaned` when its
   * cleanup made room and the retry worked, `recovery` when the disk stayed
   * full and the turn started without preparing the checkout.
   */
  readonly after?: "cleaned" | "recovery";
}

/**
 * The disk script's shell functions (disk-cleanup-script.ts), built on first
 * use rather than at load: orb-disk/ is loaded while execution/ is, so it
 * reads nothing from execution/ until a guard script is asked for.
 */
let builtDiskFunctions: string | undefined;
const diskFunctions = () => {
  builtDiskFunctions ??= diskShellFunctions("/home/user", START_BYTES / KIB);
  return builtDiskFunctions;
};

const STATE_DIRECTORY = "/home/user/.local/state";

/** Creates and removes a directory where dx writes; reports a failure. */
const writeCheck = `dx_disk_write="$( { mkdir -p ${STATE_DIRECTORY} && mkdir ${STATE_DIRECTORY}/dx-write-check.$$ && rmdir ${STATE_DIRECTORY}/dx-write-check.$$; } 2>&1 >/dev/null | head -n 1 )" || true
if [ -n "$dx_disk_write" ]; then printf 'dx-disk-write %s\\n' "$dx_disk_write" >&2; fi
`;

const reading = (full: string) =>
  `df -Pk /home/user 2>/dev/null | awk -v full="${full}" -v avail="$(dx_disk_kib)" 'NR==2 {print "dx-disk", $2, avail, full}' >&2
`;

/**
 * POSIX shell for the start of a guest command. It never fails the command,
 * even under `set -e`, and leaves `dx_disk_full` set to 1 when it freed space;
 * `reserve` is false for the local runtime, whose home is a developer's disk.
 */
export const workspaceDiskGuard = (reserve: boolean) =>
  `${diskFunctions()}dx_disk_full=0
dx_disk_free="$(dx_disk_kib)"
if [ -n "$dx_disk_free" ] && [ "$dx_disk_free" -lt ${RELEASE_BELOW_BYTES / KIB} ]; then
  dx_disk_full=1
  dx_disk_clean
${
  reserve
    ? `elif [ -n "$dx_disk_free" ] && [ "$dx_disk_free" -gt ${RESERVE_ABOVE_BYTES / KIB} ] && [ ! -e ${WORKSPACE_DISK_RESERVE_PATH} ]; then
  mkdir -p /home/user/.local/state 2>/dev/null || true
  if { fallocate -l ${WORKSPACE_DISK_RESERVE_BYTES} ${WORKSPACE_DISK_RESERVE_PATH}.tmp 2>/dev/null || head -c ${WORKSPACE_DISK_RESERVE_BYTES} /dev/zero > ${WORKSPACE_DISK_RESERVE_PATH}.tmp 2>/dev/null; }; then
    chmod 600 ${WORKSPACE_DISK_RESERVE_PATH}.tmp 2>/dev/null || true
    mv -f ${WORKSPACE_DISK_RESERVE_PATH}.tmp ${WORKSPACE_DISK_RESERVE_PATH} 2>/dev/null || true
  fi
  rm -f ${WORKSPACE_DISK_RESERVE_PATH}.tmp
`
    : ""
}fi
${writeCheck}${reading("$dx_disk_full")}`;

/**
 * Core's cleanup after a write failed for lack of space, whatever the guard
 * read before: everything the guard frees, then its reading (always `full`).
 * The second line says whether the user's checkout exists, so a recovery
 * mode turn starts there.
 */
export const workspaceDiskCleanup = () =>
  `${diskFunctions()}dx_disk_clean
${reading("1")}if [ -d ${SOURCE_CHECKOUT_PATH}/.git ]; then echo dx-checkout >&2; fi
`;

/** The cleanup's stderr says the user's checkout is there. */
export const cleanupFoundCheckout = (stderr: string) =>
  /^dx-checkout$/m.test(stderr);

/** The guard's line in a command's stderr, if it ran. */
export const parseWorkspaceDiskReading = (
  stderr: string,
): WorkspaceDiskReading | undefined => {
  const match = /^dx-disk (\d+) (\d+) ([01])$/m.exec(stderr);
  if (match === null) return undefined;
  const totalBytes = Number(match[1]) * KIB;
  const availableBytes = Number(match[2]) * KIB;
  if (!Number.isSafeInteger(totalBytes) || totalBytes <= 0) return undefined;
  return {
    totalBytes,
    availableBytes: Math.min(availableBytes, totalBytes),
    full: match[3] === "1",
  };
};

/**
 * The guard's write check failed because the disk is failing (I/O errors,
 * read-only): that error, else undefined. A full disk's failure is left to
 * the reading.
 */
export const workspaceDiskWriteFailure = (stderr: string) => {
  const error = /^dx-disk-write (.*)$/m.exec(stderr)?.[1];
  return error !== undefined && isDiskFailingText(error) ? error : undefined;
};

/** The guard's lines removed, for logs and failure text. */
export const withoutWorkspaceDiskReading = (stderr: string) =>
  stderr
    .replace(/^dx-disk \d+ \d+ [01]\n?/m, "")
    .replace(/^dx-disk-write .*\n?/m, "");

/** Even after the guard freed what it could, a turn cannot start. */
export const workspaceDiskBlocksStart = (reading: WorkspaceDiskReading) =>
  reading.availableBytes < START_BYTES;

/** `20 GB`: the size people know their Orb by. */
export const formatDiskBytes = (bytes: number) =>
  bytes >= GIB
    ? `${Number((bytes / GIB).toFixed(bytes >= 10 * GIB ? 0 : 1))} GB`
    : `${Math.max(1, Math.round(bytes / MIB))} MB`;

/** A write in the workspace failed because its filesystem is full. */
export const isDiskFullText = (text: string) =>
  /No space left on device|ENOSPC|Disk quota exceeded|EDQUOT/i.test(text);

/**
 * WORKSPACE_DISK_FULL: not retried, since a retry frees nothing. The Thread
 * stays usable: deleting files (from the Terminal, the disk notice, or the
 * agent once it starts) lets the next message run.
 */
export const workspaceDiskFullFailure = (totalBytes?: number) =>
  markRunFailure({
    class: "internal",
    code: "WORKSPACE_DISK_FULL",
    message: `Workspace disk is full${
      totalBytes === undefined ? "" : ` (${formatDiskBytes(totalBytes)} limit)`
    }. Delete files you don't need, then retry.`,
    retryable: false,
  });
