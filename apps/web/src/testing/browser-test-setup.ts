import { vi } from "vitest";

// Every browser test renders with `act`, so React must expect it.
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// vi.waitFor and vi.waitUntil wait 5 s by default, as expect.poll does in
// vitest.browser.config.ts, not Vitest's 1 s: a first, cold load of a lazy
// chunk on a loaded release runner outlasted 1 s. A test's own timeout wins.
const WAIT_MS = 5_000;
type WaitOptions = Parameters<typeof vi.waitFor>[1];
const withBudget = (options: WaitOptions) =>
  typeof options === "number" ? options : { timeout: WAIT_MS, ...options };
const { waitFor, waitUntil } = vi;
Object.assign(vi, {
  waitFor: ((callback, options) =>
    waitFor(callback, withBudget(options))) as typeof vi.waitFor,
  waitUntil: ((callback, options) =>
    waitUntil(callback, withBudget(options))) as typeof vi.waitUntil,
});
