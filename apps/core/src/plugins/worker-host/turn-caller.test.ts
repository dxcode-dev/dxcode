import type { UserId } from "@dx/domain";
import { describe, expect, it } from "vitest";
import { responseAuthorsOf } from "../../spaces/agent/response-authors.js";
import { type CodePluginRuntime, pluginRuntimeForTurn } from "./agent.js";

// Whose role a turn's plugin tool calls carry (`personActed`, which makes
// `ctx.caller.role` read that person's standing). Ways it could fail: a
// response that read a second person's words, or words nobody wrote,
// carries the first person's role (Cara the admin in Ben's shared Thread,
// with Ben's message or a plugin's post joining); a schedule's response
// carries its owner's role; a message another Thread relayed carries the
// role of the person it acts for; one person's own words lose their role.

const ben = "usr_ben" as UserId;
const cara = "usr_cara" as UserId;
const runtime: CodePluginRuntime = {
  threadId: "thr_ben",
  ownerUserId: ben,
  plugins: [],
  host: () => {
    throw new Error("No call runs here.");
  },
};
const turn = (
  authors: ReadonlyArray<UserId | undefined>,
  byAutomation = false,
  relayed = false,
) =>
  pluginRuntimeForTurn(
    runtime,
    responseAuthorsOf(authors, { byAutomation, relayed }),
  );

describe("a turn's caller and whether their role counts", () => {
  it("reads member when Cara's words share the response with Ben's or with a plugin's", () => {
    expect(turn([cara, ben])).toMatchObject({ actorUserId: cara });
    expect(turn([cara, ben]).personActed).toBeUndefined();
    expect(turn([cara, undefined]).personActed).toBeUndefined();
    expect(turn([ben, undefined]).personActed).toBeUndefined();
  });

  it("reads member for a response nobody wrote and for a schedule's", () => {
    expect(turn([undefined]).personActed).toBeUndefined();
    expect(turn([]).personActed).toBeUndefined();
    expect(turn([ben], true).personActed).toBeUndefined();
    expect(turn([cara], true).personActed).toBeUndefined();
  });

  it("reads member for a message another Thread relayed, even an admin's: the child acts for Cara, but she did not write its words", () => {
    expect(turn([cara], false, true)).toMatchObject({ actorUserId: cara });
    expect(turn([cara], false, true).personActed).toBeUndefined();
    expect(turn([ben], false, true).personActed).toBeUndefined();
  });

  it("keeps the role of the one person who wrote every word", () => {
    expect(turn([cara])).toMatchObject({
      actorUserId: cara,
      personActed: true,
    });
    expect(turn([cara, cara]).personActed).toBe(true);
    expect(turn([ben]).personActed).toBe(true);
  });
});
