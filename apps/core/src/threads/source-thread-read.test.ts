import { describe, expect, it } from "vitest";
import type { SourceThreadRead } from "../source-control/source-control.js";
import { sourceThreadRead } from "./source-thread.js";

/**
 * A `SourceThreadRead` says a `threads` row was read in this request and
 * whether the Thread was active then. Ways it could be forged: a provider or
 * caller writes `{ thread, active: true }` itself and hands out a credential
 * for an archived Thread. Only `sourceThreadRead` brands one; the casts
 * that could forge it are the architecture check's (BRAND_OWNERS).
 */
describe("SourceThreadRead", () => {
  const thread = {
    threadId: "thr_1",
    ownerUserId: "usr_1",
    projectId: "prj_1",
  };

  it("is not a literal: `{ thread, active: true }` does not compile as one", () => {
    // @ts-expect-error A literal is not a Thread read; only `sourceThreadRead` builds one.
    const forged: SourceThreadRead = { thread, active: true };
    expect(forged.active).toBe(true);
  });

  it("is not a spread that writes a value itself: active, or another owner", () => {
    const inactive = sourceThreadRead(thread, false);
    // @ts-expect-error A spread cannot say an inactive Thread is active.
    const active: SourceThreadRead = { ...inactive, active: true };
    const victim: SourceThreadRead = {
      ...inactive,
      // @ts-expect-error A spread cannot name another owner.
      thread: { ...inactive.thread, ownerUserId: "usr_victim" },
    };
    expect([active.active, victim.thread.ownerUserId]).toEqual([
      true,
      "usr_victim",
    ]);
  });

  it("is what a Thread read built, with the values it read", () => {
    const read: SourceThreadRead = sourceThreadRead(thread, false);
    expect(read).toEqual({ thread, active: false });
  });
});
