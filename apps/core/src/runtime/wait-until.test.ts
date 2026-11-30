/**
 * How the waitUntil helper could fail, written before it, each tested here
 * or where a Node test can't reach:
 *
 * 1. On Cloudflare it stops behaving as the platform call: another function,
 *    a second call, a later call, or another promise. (Here: the platform
 *    call runs once, before the helper returns, with the same promise, and
 *    nothing else happens.)
 * 2. Where the platform call throws, the helper throws too, and the tool or
 *    route that deferred work fails (dx under OpenOrange before this helper).
 * 3. Work is dropped silently: the fallback stops it or forgets it.
 * 4. A failure in detached work is left unhandled: OpenOrange reports each
 *    one as a background error, and Node warns.
 * 5. A failure in detached work is swallowed with no record.
 * 6. The Durable Object sleeps or is evicted before detached work ends. Not
 *    reachable from Node: wiki/raw/openorange-run-2026-11-30/repro-waituntil
 *    runs 15 s of detached work past OpenOrange's 10 s sleep, and the
 *    OpenOrange journey checks that a file change reaches Changes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const platform = vi.hoisted(() => ({
  waitUntil: vi.fn<(promise: Promise<unknown>) => void>(),
  logged: [] as Array<{ level: string; properties: unknown }>,
}));

vi.mock("cloudflare:workers", () => ({ waitUntil: platform.waitUntil }));
vi.mock("@logtape/logtape", () => ({
  getLogger: () => ({
    info: (_message: string, properties: unknown) =>
      platform.logged.push({ level: "info", properties }),
    error: (_message: string, properties: unknown) =>
      platform.logged.push({ level: "error", properties }),
  }),
}));

const { waitUntil } = await import("./wait-until.js");

const settle = () => new Promise((done) => setTimeout(done, 0));
const unavailable = () => {
  throw new Error(
    "Disallowed operation called within global scope. Asynchronous I/O (ex: fetch() or connect()), setting a timeout, and generating random values are not allowed within global scope.",
  );
};

describe("waitUntil", () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);

  beforeEach(() => {
    platform.waitUntil.mockReset();
    platform.logged.length = 0;
    unhandled.length = 0;
    process.on("unhandledRejection", onUnhandled);
  });
  afterEach(() => {
    process.off("unhandledRejection", onUnhandled);
  });

  it("is the platform call where the platform takes it", async () => {
    const order: string[] = [];
    platform.waitUntil.mockImplementation(() => {
      order.push("platform");
    });
    const work = Promise.resolve("done");

    waitUntil(work);
    order.push("returned");
    await settle();

    expect(platform.waitUntil).toHaveBeenCalledTimes(1);
    expect(platform.waitUntil.mock.calls[0]?.[0]).toBe(work);
    expect(order).toEqual(["platform", "returned"]);
    expect(platform.logged).toEqual([]);
  });

  it("leaves a rejection to the platform where the platform takes it", async () => {
    let held: Promise<unknown> | undefined;
    platform.waitUntil.mockImplementation((promise) => {
      held = promise;
    });
    const work = Promise.reject(new Error("platform owns this"));

    waitUntil(work);
    await expect(held).rejects.toThrow("platform owns this");
    expect(platform.logged).toEqual([]);
  });

  it("runs the work on where the platform call throws", async () => {
    platform.waitUntil.mockImplementation(unavailable);
    let finished = false;
    const work = (async () => {
      await settle();
      finished = true;
    })();

    expect(() => waitUntil(work)).not.toThrow();
    expect(finished).toBe(false);
    await work;
    expect(finished).toBe(true);
    expect(unhandled).toEqual([]);
  });

  it("logs a failure of detached work instead of leaving it unhandled", async () => {
    platform.waitUntil.mockImplementation(unavailable);

    waitUntil(Promise.reject(new Error("settlement failed")));
    await settle();
    await settle();

    expect(unhandled).toEqual([]);
    expect(platform.logged).toContainEqual({
      level: "error",
      properties: {
        event: "deferred_work_failed",
        cause: new Error("settlement failed"),
      },
    });
  });

  it("reports the missing platform call once, not per call", async () => {
    platform.waitUntil.mockImplementation(unavailable);
    vi.resetModules();
    const fresh = await import("./wait-until.js");

    fresh.waitUntil(Promise.resolve());
    fresh.waitUntil(Promise.resolve());
    await settle();

    expect(
      platform.logged.filter(
        (entry) =>
          (entry.properties as { event?: string }).event ===
          "wait_until_detached",
      ),
    ).toHaveLength(1);
  });
});
