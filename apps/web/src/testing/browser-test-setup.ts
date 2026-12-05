import { afterEach, vi } from "vitest";
import { commands } from "vitest/browser";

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

declare module "vitest/browser" {
  interface BrowserCommands {
    /** Registered in vitest.browser.config.ts. */
    dxConsoleTail: (lines: string[]) => Promise<void>;
  }
}

// The page's latest console lines go to the host about once a second and
// after each test, so a test file stuck past every timeout still shows where
// it stopped (StuckTestRecorder in vitest.config.mts). It only observes.
const consoleTail: string[] = [];
let tailPending = false;
let tailSentAt = 0;
const sendTail = () => {
  tailPending = false;
  tailSentAt = Date.now();
  void commands.dxConsoleTail([...consoleTail]).catch(() => undefined);
};
// The first line in a second goes out at once (a page about to block still
// sends it); later ones wait for the rest of that second.
const scheduleTail = () => {
  if (tailPending) return;
  tailPending = true;
  setTimeout(sendTail, Math.max(0, 1_000 - (Date.now() - tailSentAt)));
};
const describeArgument = (value: unknown) => {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
};
for (const level of ["log", "info", "warn", "error", "debug"] as const) {
  const original = console[level].bind(console);
  console[level] = (...args: unknown[]) => {
    consoleTail.push(
      `${new Date().toISOString()} ${level} ${args.map(describeArgument).join(" ").slice(0, 2_000)}`,
    );
    if (consoleTail.length > 40) consoleTail.shift();
    scheduleTail();
    original(...args);
  };
}
afterEach(sendTail);
