import { PLUGIN_LIMITS } from "@dxcode/plugin-api/limits";
import { describe, expect, it } from "vitest";
import {
  afterFailure,
  backoffMs,
  claimed,
  dueTimers,
  isLate,
  nextAlarmAt,
  setAdmission,
  sweepAction,
  type TimerRow,
} from "./rules.js";

// The Release gate's check of the timer rules (wiki/plugin-objects-design.md,
// "Timers"). Ways they could fail, written before these cases: a failing
// timer dropped instead of kept; give-up counted from dueAt, so a timer due
// while the install was off is failed without a try; a full list deleting a
// failed timer to make room; the alarm left unset while timers wait, or set
// in a loop for overdue timers of an install that does not run; a claimed
// timer whose next try is not set before it runs; turning an install off
// emptying its object.

const MINUTE = 60_000;
const now = 1_800_000_000_000;

const row = (overrides: Partial<TimerRow> = {}): TimerRow => ({
  timer: "escalate",
  dueAt: now,
  dataJson: "{}",
  state: "pending",
  attempts: 0,
  firstAttemptAt: null,
  nextTryAt: now,
  lastError: null,
  failedAt: null,
  ...overrides,
});

describe("timer rules", () => {
  it("backs off 1, 2, 4, 8, then the ceiling in minutes", () => {
    expect([1, 2, 3, 4, 5, 9].map((n) => backoffMs(n) / MINUTE)).toEqual([
      1,
      2,
      4,
      8,
      PLUGIN_LIMITS["timers.set"].maxBackoffMinutes,
      PLUGIN_LIMITS["timers.set"].maxBackoffMinutes,
    ]);
  });

  it("claims a due timer with its next try set before it runs", () => {
    const first = claimed(row(), now);
    expect(first.attempts).toBe(1);
    expect(first.firstAttemptAt).toBe(now);
    expect(first.nextTryAt).toBe(now + MINUTE);
    const second = claimed(first, now + MINUTE);
    expect(second.firstAttemptAt).toBe(now);
    expect(second.nextTryAt).toBe(now + 3 * MINUTE);
  });

  it("keeps a failing timer, and marks it failed only after the give-up time since its first try", () => {
    // Due a week ago while the install was off: first tried now.
    const tried = claimed(row({ dueAt: now - 7 * 24 * 60 * MINUTE }), now);
    const retried = afterFailure(tried, now + MINUTE, "503", 60);
    expect(retried.state).toBe("pending");
    expect(retried.lastError).toBe("503");
    // A try that ended late (a timeout) still waits its backoff after it ended.
    expect(retried.nextTryAt).toBe(now + 2 * MINUTE);
    const timedOut = afterFailure(
      claimed(tried, now + 2 * MINUTE),
      now + 7 * MINUTE,
      "timed out",
      60,
    );
    expect(timedOut.nextTryAt).toBe(now + 7 * MINUTE + backoffMs(2));
    const failed = afterFailure(retried, now + 60 * MINUTE, "503 again", 60);
    expect(failed).toMatchObject({
      state: "failed",
      lastError: "503 again",
      failedAt: now + 60 * MINUTE,
    });
  });

  it("runs only pending timers that are due, earliest first, at most perAlarm", () => {
    const rows = [
      row({ timer: "later", nextTryAt: now + MINUTE }),
      row({ timer: "failed", state: "failed", nextTryAt: now - MINUTE }),
      ...Array.from({ length: 20 }, (_, index) =>
        row({ timer: `due-${index}`, nextTryAt: now - index }),
      ),
    ];
    const due = dueTimers(rows, now);
    expect(due).toHaveLength(PLUGIN_LIMITS["timers.set"].perAlarm);
    expect(due[0]?.timer).toBe("due-19");
    expect(due.map(({ timer }) => timer)).not.toContain("later");
    expect(due.map(({ timer }) => timer)).not.toContain("failed");
  });

  it("arms for the earliest try while the install runs, and looks again later while it does not", () => {
    const rows = [
      row({ timer: "overdue", nextTryAt: now - 10 * MINUTE }),
      row({ timer: "soon", nextTryAt: now + 5 * MINUTE }),
      row({ timer: "kept", state: "failed", nextTryAt: now - MINUTE }),
    ];
    expect(nextAlarmAt(rows, now, true)).toBe(now - 10 * MINUTE);
    // Off or waiting: overdue ones wait; the alarm is not set in the past.
    expect(nextAlarmAt(rows, now, false)).toBe(now + 5 * MINUTE);
    expect(nextAlarmAt([rows[0] as TimerRow], now, false)).toBe(
      now + PLUGIN_LIMITS["timers.set"].parkedCheckMinutes * MINUTE,
    );
    expect(nextAlarmAt([rows[2] as TimerRow], now, true)).toBeUndefined();
  });

  it("refuses a new timer when a list is full, and never makes room by dropping one", () => {
    const guards = { perInstall: 2, failedKept: 1 };
    const full = [
      row({ timer: "a" }),
      row({ timer: "b" }),
      row({ timer: "old", state: "failed" }),
    ];
    expect(setAdmission(full, "c", guards)).toBe("failedKept");
    expect(setAdmission(full.slice(0, 2), "c", guards)).toBe("perInstall");
    // Setting a pending timer again replaces it; a failed one is reset.
    expect(setAdmission(full.slice(0, 2), "a", guards)).toBe("ok");
    expect(setAdmission(full, "old", { perInstall: 3, failedKept: 1 })).toBe(
      "ok",
    );
  });

  it("calls a try late a minute after it was due", () => {
    expect(isLate(now, now + 59_000)).toBe(false);
    expect(isLate(now, now + 60_000)).toBe(true);
  });

  it("closes an off install's object and keeps its timers; only removal empties it", () => {
    expect(sweepAction({ installRemoved: false, perThread: false })).toBe(
      "close",
    );
    expect(sweepAction({ installRemoved: true, perThread: false })).toBe(
      "destroy",
    );
    expect(sweepAction({ installRemoved: false, perThread: true })).toBe(
      "destroy",
    );
  });
});
