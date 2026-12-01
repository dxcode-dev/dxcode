import { onTestFinished, vi } from "vitest";

/**
 * Holds `Date` at least `back` ms past the start of the current UTC month
 * for the rest of the test, so usage a test records up to `back` ms ago
 * still counts as this month's. Billing counts a month from 00:00 UTC on the
 * 1st, so at 00:05 on the 1st usage started three hours ago is last month's.
 *
 * Example: run at 00:05 UTC on 1 December with `back` of three hours, the
 * clock reads 03:05 (three hours past the 1st's 00:00, plus a minute); run
 * at 12:00 on the 15th, it reads 12:00. The clock only moves forward, so
 * rows a test wrote before stay in the past.
 */
export const holdClockInsideMonth = (back: number) => {
  const now = Date.now();
  const date = new Date(now);
  const monthStart = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
  vi.useFakeTimers({
    toFake: ["Date"],
    now: Math.max(now, monthStart + back + 60_000),
  });
  onTestFinished(() => {
    vi.useRealTimers();
  });
};
