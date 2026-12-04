import { PLUGIN_LIMITS } from "@dxcode/plugin-api/limits";

/**
 * The rules of an install's timers, as pure functions over their rows
 * (wiki/plugin-objects-design.md, "Timers"). A timer never vanishes: it
 * fires and is deleted, is cancelled, is deleted with its install, or stays
 * as `failed`. Its Durable Object (timers.ts) stores the rows and holds the
 * one alarm; these decide what the alarm does, so a unit test proves them.
 */

const LIMITS = PLUGIN_LIMITS["timers.set"];
const MINUTE_MS = 60_000;
const SECOND_MS = 1_000;

export interface TimerRow {
  readonly timer: string;
  readonly dueAt: number;
  readonly dataJson: string;
  readonly state: "pending" | "failed";
  /** Tries started so far. */
  readonly attempts: number;
  /** When the first try started; null before any. */
  readonly firstAttemptAt: number | null;
  /** When the alarm next tries it: `dueAt`, then later after each try. */
  readonly nextTryAt: number;
  readonly lastError: string | null;
  readonly failedAt: number | null;
}

/** How long after try `attempts` (from 1) the next waits: 1, 2, 4, 8, 15 minutes. */
export const backoffMs = (attempts: number) =>
  Math.min(
    MINUTE_MS * 2 ** Math.max(0, attempts - 1),
    LIMITS.maxBackoffMinutes * MINUTE_MS,
  );

/** A try this long after its due time or later is late. */
export const isLate = (dueAt: number, now: number) =>
  now - dueAt >= LIMITS.lateSeconds * SECOND_MS;

/** The pending timers the alarm runs now, earliest first, at most `perAlarm`. */
export const dueTimers = (rows: ReadonlyArray<TimerRow>, now: number) =>
  rows
    .filter((row) => row.state === "pending" && row.nextTryAt <= now)
    .sort((a, b) => a.nextTryAt - b.nextTryAt)
    .slice(0, LIMITS.perAlarm);

/**
 * A due timer as it is claimed, before its handler runs: one more try, and
 * its next try set already, so a crash mid-run is retried after it.
 */
export const claimed = (row: TimerRow, now: number): TimerRow => ({
  ...row,
  attempts: row.attempts + 1,
  firstAttemptAt: row.firstAttemptAt ?? now,
  nextTryAt: now + backoffMs(row.attempts + 1),
});

/**
 * A try that threw or timed out: tried again at its next try, or, once
 * `giveUpMinutes` passed since its first try, kept as `failed`. Counting
 * from the first try, not from `dueAt`, lets a timer that was due while its
 * install was off still be tried.
 */
export const afterFailure = (
  row: TimerRow,
  now: number,
  error: string,
  giveUpMinutes: number,
): TimerRow =>
  now - (row.firstAttemptAt ?? now) >= giveUpMinutes * MINUTE_MS
    ? { ...row, state: "failed", lastError: error, failedAt: now }
    : {
        ...row,
        lastError: error,
        // The backoff counts from when the try ended too, so a try that
        // timed out after minutes waits before the next.
        nextTryAt: Math.max(row.nextTryAt, now + backoffMs(row.attempts)),
      };

/**
 * When the alarm should next fire, or undefined for none. While the install
 * runs: the earliest pending try. While it is off or waiting: the earliest
 * try still in the future, but no later than one `parkedCheckMinutes` from
 * now, when it looks at the install again; overdue ones wait.
 */
export const nextAlarmAt = (
  rows: ReadonlyArray<TimerRow>,
  now: number,
  installRuns: boolean,
): number | undefined => {
  const pending = rows.filter((row) => row.state === "pending");
  if (pending.length === 0) return undefined;
  if (installRuns) return Math.min(...pending.map((row) => row.nextTryAt));
  const future = pending.map((row) => row.nextTryAt).filter((at) => at > now);
  const recheck = now + LIMITS.parkedCheckMinutes * MINUTE_MS;
  return Math.min(recheck, ...future);
};

/** What `timers.set` may do, given the timers the install holds. */
export const setAdmission = (
  rows: ReadonlyArray<Pick<TimerRow, "timer" | "state">>,
  timer: string,
  guards: { readonly perInstall: number; readonly failedKept: number },
): "ok" | "perInstall" | "failedKept" => {
  const existing = rows.find((row) => row.timer === timer);
  const pending = rows.filter((row) => row.state === "pending").length;
  const failed = rows.filter((row) => row.state === "failed").length;
  // A full failed list refuses new timers until the plugin cancels some;
  // dx never drops a failed timer to make room.
  if (failed >= guards.failedKept && existing === undefined)
    return "failedKept";
  if (pending >= guards.perInstall && existing?.state !== "pending")
    return "perInstall";
  return "ok";
};

/**
 * What the minute sweep does to an install's Durable Object that holds no
 * listener now: `destroy` empties it, only for a removed install (or a row
 * from before listeners, kept per Thread); `close` closes its listeners and
 * keeps its timers, for an install that is off, waiting, or not listening.
 */
export const sweepAction = (object: {
  readonly installRemoved: boolean;
  readonly perThread: boolean;
}): "destroy" | "close" =>
  object.installRemoved || object.perThread ? "destroy" : "close";
