import { withMessageAuthor } from "@dx/api";
import type { UserId } from "@dx/domain";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `useResponseRequesters` as Flue drives it: a render per delivered message,
 * then that message's `useAgentStart`, with state kept in the record stream.
 *
 * Ways it could go wrong: a message that joined the response is forgotten,
 * so the newest author (the owner) stands alone; one response's authors
 * carry into the next, locking the owner out; a render before the joined
 * message's start hook leaves that message out; a message no person wrote
 * counts as the owner's; a resumed attempt forgets earlier authors.
 */

const flue = vi.hoisted(() => ({
  stream: new Map<string, unknown>(),
  starts: [] as Array<() => void>,
  delivery: undefined as unknown,
}));

vi.mock("@flue/runtime", () => ({
  usePersistentState: (name: string, defaultValue: unknown) => [
    flue.stream.has(name) ? flue.stream.get(name) : defaultValue,
    (next: unknown) =>
      flue.stream.set(
        name,
        typeof next === "function"
          ? (next as (previous: unknown) => unknown)(
              flue.stream.has(name) ? flue.stream.get(name) : defaultValue,
            )
          : next,
      ),
  ],
  useAgentStart: (run: () => void) => {
    flue.starts.push(run);
  },
  useDelivery: () => flue.delivery,
  // No chat copied ahead of these deliveries.
  useDeliveredChat: () => [],
}));

const { useResponseRequesters } = await import("./response-requesters.js");

const owner = "usr_owner" as UserId;
const member = "usr_member" as UserId;

/** A person's message as admission tags it; a signal for no person. */
const delivering = (requester: UserId | undefined) => {
  flue.delivery =
    requester === undefined
      ? { kind: "signal", type: "event", body: "" }
      : {
          kind: "user",
          body: withMessageAuthor(
            {
              author: {
                role: requester === owner ? "owner" : "contributor",
                userId: requester,
                name: requester,
              },
            },
            "hi",
          ),
        };
};

/** Renders for one delivered message and runs its start hook, as Flue does. */
const deliver = (submissionId: string, requester: UserId | undefined) => {
  flue.starts.length = 0;
  delivering(requester);
  const before = useResponseRequesters(submissionId);
  for (const start of flue.starts) start();
  return [...before];
};

/** The render before the next model call. */
const render = (submissionId: string, requester: UserId | undefined) => {
  flue.starts.length = 0;
  delivering(requester);
  return [...useResponseRequesters(submissionId)];
};

beforeEach(() => flue.stream.clear());

describe("useResponseRequesters", () => {
  it("names every author a response read, not only the newest", () => {
    // Its own render already counts the joined message.
    expect(deliver("sub_a", member)).toEqual([member]);
    expect(deliver("sub_a", owner)).toEqual([member, owner]);
    expect(render("sub_a", owner)).toEqual([member, owner]);
    // An automation's message (no person) is never the owner's.
    deliver("sub_b", owner);
    deliver("sub_b", undefined);
    expect(render("sub_b", owner)).toEqual([owner, undefined]);
  });

  it("starts each response afresh, and a resumed attempt keeps the authors", () => {
    deliver("sub_a", member);
    deliver("sub_a", owner);
    // A resumed attempt renders again from the same stream.
    expect(render("sub_a", owner)).toEqual([member, owner]);
    expect(deliver("sub_c", owner)).toEqual([owner]);
    expect(render("sub_c", owner)).toEqual([owner]);
  });
});
