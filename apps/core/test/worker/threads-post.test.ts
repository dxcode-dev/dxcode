import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { Threads, withThreads } from "../../src/threads/threads.js";
import {
  bindings,
  createProjectViaApi,
  createThreadViaApi,
  otherPrincipal,
  owner,
  principal,
} from "./product-route-fixture.js";

/**
 * `Threads.post` and `Threads.read`, the Threads module's own functions
 * (wiki/plugin-api-design.md, step 2), in workerd with real D1, real
 * authorization and admission. Only Flue is a stand-in, with its rule that
 * a send naming no agent incarnation may not create the agent.
 *
 * Ways they could fail: a post lands before the Thread's first message, or
 * is refused for want of it; a post into a Thread whose first message
 * failed reaches Flue; the same key is admitted twice; someone who cannot
 * reach the Thread posts into it or reads it; an archived Thread takes a
 * message; a plugin's note wakes the agent.
 */

const flue = vi.hoisted(() => ({
  agents: new Set<string>(),
  /** Admitted deliveries in order: "<threadId> <kind>: <body>". */
  admitted: [] as string[],
  keys: new Set<string>(),
  requests: 0,
  /** Reads answered 404 before the conversation is readable, per Thread. */
  unreadable: new Map<string, number>(),
}));

vi.mock("@flue/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@flue/runtime")>();
  return {
    ...actual,
    getAgentInstance: async (_agent: unknown, id: string) =>
      flue.agents.has(id) ? { id } : null,
    // A new Thread's first message: it creates the agent.
    dispatch: async (
      _agent: unknown,
      request: { id: string; message: { body?: string } },
    ) => {
      if (!flue.keys.has(`${request.id}:initial`)) {
        flue.keys.add(`${request.id}:initial`);
        flue.agents.add(request.id);
        flue.admitted.push(`${request.id} first: ${request.message.body}`);
      }
      const { initialSubmissionId } = await import(
        "../../src/threads/initial-dispatch.js"
      );
      return { submissionId: await initialSubmissionId(request.id as never) };
    },
  };
});

vi.mock("../../src/threads/agent-routes.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/threads/agent-routes.js")>();
  return {
    ...actual,
    sendThreadAgent: async (
      threadId: string,
      delivery: Record<string, unknown>,
    ) => {
      flue.requests++;
      if (!flue.agents.has(threadId))
        return Response.json(
          {
            error: {
              type: "invalid_request",
              message: "Request is malformed.",
              details: "The agent requires creation data.",
            },
          },
          { status: 400 },
        );
      const key = `${threadId}:${String(delivery.idempotencyKey)}`;
      const deduplicated = flue.keys.has(key);
      if (!deduplicated) {
        flue.keys.add(key);
        flue.admitted.push(
          `${threadId} ${String(delivery.kind)}: ${String(delivery.body)}`,
        );
      }
      return Response.json(
        { submissionId: `sub-${flue.admitted.length}`, deduplicated },
        { status: 202 },
      );
    },
    readThreadAgent: async (threadId: string) => {
      const unreadable = flue.unreadable.get(threadId) ?? 0;
      if (unreadable > 0) flue.unreadable.set(threadId, unreadable - 1);
      return flue.agents.has(threadId) && unreadable === 0
        ? Response.json({ messages: [{ id: "m1" }], settlements: [] })
        : new Response(null, { status: 404 });
    },
  };
});

/** A Thread whose first message is stored and not yet delivered. */
const newThread = async (name: string, firstMessage?: "pending" | "failed") => {
  const thread = (
    await createThreadViaApi((await createProjectViaApi(name)).data.id)
  ).data;
  if (firstMessage !== undefined)
    await env.DB.prepare(
      `INSERT INTO thread_initial_dispatch
         (thread_id, request_json, sender_user_id, state, failure_code, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        thread.id,
        JSON.stringify({
          id: thread.id,
          message: { kind: "user", body: "Look at the errors." },
          uid: null,
          initialData: { ownerUserId: owner },
          idempotencyKey: "initial",
        }),
        owner,
        firstMessage,
        firstMessage === "failed" ? "INITIAL_ADMISSION_UNAVAILABLE" : null,
        Date.now(),
      )
      .run();
  else flue.agents.add(thread.id);
  return thread.id;
};

const post = (
  threadId: string,
  text: string,
  key: string,
  options: { actor?: typeof principal; note?: boolean } = {},
) =>
  withThreads(Threads.fromEnv(bindings), (threads) =>
    threads.post({
      actor: options.actor ?? principal,
      threadId,
      text,
      key,
      ...(options.note === undefined
        ? {}
        : {
            attribution: {
              plugin: {
                plugin: { id: "plg_probe", name: "Probe", scope: "personal" },
                note: options.note,
              },
            },
          }),
    }),
  ).then(
    (posted) => ({ ok: true as const, ...posted }),
    (refused: { refusal: string }) => ({
      ok: false as const,
      refusal: refused.refusal,
    }),
  );

describe("Threads.post and Threads.read", () => {
  it("delivers a pending first message first, then the post, each once", async () => {
    const threadId = await newThread("threads-post-first", "pending");

    expect(await post(threadId, "A note.", "k1", { note: true })).toMatchObject(
      { ok: true, deduplicated: false },
    );
    expect(
      await post(threadId, "Wake up.", "k2", { note: false }),
    ).toMatchObject({ ok: true });
    expect(
      await post(threadId, "Wake up.", "k2", { note: false }),
    ).toMatchObject({ ok: true, deduplicated: true });

    const mine = flue.admitted.filter((line) => line.startsWith(threadId));
    expect(mine).toHaveLength(3);
    expect(mine[0]).toBe(`${threadId} first: Look at the errors.`);
    // A plugin's note is chat: no model call. Its message is a user message.
    expect(mine[1]).toMatch(/ chat: .*A note\.$/s);
    expect(mine[2]).toMatch(/ user: .*Wake up\.$/s);
    expect(
      await env.DB.prepare(
        "SELECT state FROM thread_initial_dispatch WHERE thread_id = ?",
      )
        .bind(threadId)
        .first(),
    ).toBeNull();
  });

  it("reads a new Thread once its conversation is readable, and waits for nothing else", async () => {
    // #1626: the agent took the first message, so the row is gone, but its
    // conversation answers 404 for a moment.
    const threadId = await newThread("threads-read-wait");
    flue.unreadable.set(threadId, 3);
    expect(
      await withThreads(Threads.fromEnv(bindings), (threads) =>
        threads.read({ actor: principal, threadId }),
      ),
    ).toMatchObject({ kind: "history" });
    expect(flue.unreadable.get(threadId)).toBe(0);

    // A Thread with no agent and no first message on its way reads empty at once.
    const empty = (
      await createThreadViaApi(
        (
          await createProjectViaApi("threads-read-empty")
        ).data.id,
      )
    ).data.id;
    const started = Date.now();
    expect(
      await withThreads(Threads.fromEnv(bindings), (threads) =>
        threads.read({ actor: principal, threadId: empty }),
      ),
    ).toEqual({ kind: "empty" });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("refuses a Thread whose first message failed, without reaching Flue", async () => {
    const threadId = await newThread("threads-post-failed", "failed");
    const before = flue.requests;

    expect(await post(threadId, "Wake up.", "k3")).toEqual({
      ok: false,
      refusal: "first_message_failed",
    });
    expect(flue.requests).toBe(before);
  });

  it("refuses someone who cannot reach the Thread, and an archived Thread", async () => {
    const threadId = await newThread("threads-post-reach");
    const before = flue.requests;

    expect(
      await post(threadId, "Hi.", "k4", { actor: otherPrincipal }),
    ).toEqual({ ok: false, refusal: "thread_not_found" });
    expect(
      await withThreads(Threads.fromEnv(bindings), (threads) =>
        threads.read({ actor: otherPrincipal, threadId }),
      ),
    ).toEqual({ kind: "not_found" });

    await env.DB.prepare(
      "UPDATE threads SET lifecycle_state = 'archived' WHERE id = ?",
    )
      .bind(threadId)
      .run();
    expect(await post(threadId, "Hi.", "k5")).toEqual({
      ok: false,
      refusal: "thread_archived",
    });
    expect(flue.requests).toBe(before);
    // Its history stays readable.
    expect(
      await withThreads(Threads.fromEnv(bindings), (threads) =>
        threads.read({ actor: principal, threadId }),
      ),
    ).toMatchObject({ kind: "history" });
  });
});
