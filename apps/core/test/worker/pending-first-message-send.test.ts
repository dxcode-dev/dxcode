import { env } from "cloudflare:test";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { useAgentAdmission } from "../../src/agents/admission.js";
import { errorHandler } from "../../src/http/http-errors.js";
import { requestId } from "../../src/http/request-id.js";
import type { AppEnv } from "../../src/http/types.js";
import {
  deliverInitialDispatch,
  type InitialDispatcher,
  initialSubmissionId,
} from "../../src/threads/initial-dispatch.js";
import { answerSendsWhileFirstMessagePending } from "../../src/threads/initial-dispatch-delivery.js";
import {
  bindings,
  createProjectViaApi,
  createThreadViaApi,
  owner,
  principal,
} from "./product-route-fixture.js";

/**
 * A plugin opens a Thread and posts into it at once (`threads.open`, then
 * `threads.post`). The Thread's first message reaches its agent after the
 * open answers, so the post can reach Flue before the agent exists. A send
 * from Core (a plugin, mail, an automation, a Space) carries no `uid` and
 * no creation data, so Flue refuses it: "Request is malformed." (#2752).
 *
 * Ways this could fail: the post is refused; the post lands before the
 * first message, so the first message is no longer first; the first
 * message is admitted twice; a Thread whose first message failed starts
 * anyway; a send Flue admits pays for a D1 read or a second delivery; the
 * post is admitted twice.
 */

/**
 * Flue's rules for a send, as its runtime applies them: a send that names
 * no agent incarnation (`uid`) and carries no creation data (`initialData`)
 * may not create the agent. Every admitted send is kept, in order, once per
 * idempotency key.
 */
const fakeFlue = () => {
  let agent = false;
  const admitted: string[] = [];
  const keys = new Set<string>();
  /** Requests Flue's router answered, admitted or not. */
  let requests = 0;
  const admit = (body: string, key: string | undefined) => {
    if (key !== undefined && keys.has(key)) return;
    if (key !== undefined) keys.add(key);
    admitted.push(body);
  };
  const flue = new Hono<AppEnv>();
  flue.post("/:id", async (context) => {
    requests++;
    const sent = (await context.req.json()) as Record<string, unknown>;
    if (!agent && !("initialData" in sent) && !("uid" in sent))
      return context.json(
        {
          error: {
            type: "invalid_request",
            message: "Request is malformed.",
            details:
              "The agent requires creation data matching its initialData schema.",
          },
        },
        400,
      );
    // Flue's own checks of the message, after the instance's.
    if (
      typeof sent.idempotencyKey === "string" &&
      sent.idempotencyKey.length > 256
    )
      return context.json(
        {
          error: {
            type: "invalid_request",
            message: "Request is malformed.",
            details: "`idempotencyKey` must be at most 256 characters.",
          },
        },
        400,
      );
    agent = true;
    admit(
      `${String(sent.kind)}: ${String(sent.body)}`,
      typeof sent.idempotencyKey === "string" ? sent.idempotencyKey : undefined,
    );
    return context.json({ submissionId: `sub-${admitted.length}` }, 202);
  });
  /** The first message's delivery, as `dispatch(DxAgent, …)` does it. */
  const dispatch: InitialDispatcher = async (request) => {
    agent = true;
    admit(
      `first: ${request.message.kind === "user" ? request.message.body : ""}`,
      "initial",
    );
    return {
      submissionId: await initialSubmissionId(request.id as never),
    } as Awaited<ReturnType<InitialDispatcher>>;
  };
  return {
    flue,
    dispatch,
    admitted,
    requests: () => requests,
  };
};

/** `/v1/agents/dx` as Core mounts it, sending as a plugin when asked. */
const agentRoutes = (flue: ReturnType<typeof fakeFlue>) => {
  const app = new Hono<AppEnv>();
  app.use("*", requestId);
  app.use("*", async (context, next) => {
    context.set("principal", principal);
    if (context.req.header("x-test-plugin") !== undefined)
      context.set("messagePlugin", {
        plugin: { id: "plg_probe", name: "Probe", scope: "personal" },
        note: context.req.header("x-test-plugin") === "note",
      });
    await next();
  });
  const routes = useAgentAdmission(new Hono<AppEnv>());
  routes.use(
    "/:threadId",
    answerSendsWhileFirstMessagePending(flue.flue, {
      deliver: (_bindings, pending) => {
        return deliverInitialDispatch(
          {
            db: env.DB,
            dispatch: flue.dispatch,
            linkAttachments: async () => undefined,
            invalidate: async () => undefined,
          },
          pending,
        );
      },
    }),
  );
  routes.route("/", flue.flue);
  app.route("/v1/agents/dx", routes);
  app.onError(errorHandler);
  const send = (
    threadId: string,
    body: Record<string, unknown>,
    as?: "note" | "message",
  ) =>
    app.request(
      `/v1/agents/dx/${threadId}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(as === undefined ? {} : { "x-test-plugin": as }),
        },
        body: JSON.stringify(body),
      },
      bindings,
    );
  return { send };
};

/** A Thread whose first message is stored and not yet delivered. */
const openedThread = async (name: string, state = "pending") => {
  const thread = (
    await createThreadViaApi((await createProjectViaApi(name)).data.id)
  ).data;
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
      state,
      state === "failed" ? "INITIAL_ADMISSION_UNAVAILABLE" : null,
      Date.now(),
    )
    .run();
  return thread.id;
};

const firstMessageRow = (threadId: string) =>
  env.DB.prepare(
    "SELECT state FROM thread_initial_dispatch WHERE thread_id = ?",
  )
    .bind(threadId)
    .first<{ state: string }>();

describe("A send into a new Thread before its agent has the first message", () => {
  it("delivers the first message first, then a plugin's note and message, each once", async () => {
    const flue = fakeFlue();
    const { send } = agentRoutes(flue);
    const threadId = await openedThread("post-after-open");

    const note = await send(
      threadId,
      { kind: "user", body: "A note.", idempotencyKey: "service:1" },
      "note",
    );
    expect(note.status).toBe(202);
    const message = await send(
      threadId,
      { kind: "user", body: "Wake up.", idempotencyKey: "service:2" },
      "message",
    );
    expect(message.status).toBe(202);

    // The first message stays first, and each message is admitted once.
    expect(flue.admitted).toHaveLength(3);
    expect(flue.admitted[0]).toBe("first: Look at the errors.");
    expect(flue.admitted[1]).toMatch(/^chat: .*A note\.$/s);
    expect(flue.admitted[2]).toMatch(/^user: .*Wake up\.$/s);
    await expect(firstMessageRow(threadId)).resolves.toBeNull();

    // The same post again converges on the one already admitted.
    const again = await send(
      threadId,
      { kind: "user", body: "Wake up.", idempotencyKey: "service:2" },
      "message",
    );
    expect(again.status).toBe(202);
    expect(flue.admitted).toHaveLength(3);
  });

  it("keeps the refusal when the Thread's first message failed to start", async () => {
    const flue = fakeFlue();
    const { send } = agentRoutes(flue);
    const threadId = await openedThread("post-after-failed-open", "failed");

    const post = await send(
      threadId,
      { kind: "user", body: "Wake up.", idempotencyKey: "service:3" },
      "message",
    );

    expect(post.status).toBe(400);
    expect(flue.admitted).toEqual([]);
    expect(flue.requests()).toBe(1);
    await expect(firstMessageRow(threadId)).resolves.toEqual({
      state: "failed",
    });
  });

  it("costs a send Flue admits nothing, and sends a refusal on an established Thread again only once", async () => {
    const flue = fakeFlue();
    const { send } = agentRoutes(flue);
    const threadId = await openedThread("post-established");
    // The first message reached the agent; the row is gone.
    await send(threadId, { kind: "user", body: "Warm up." }, "message");
    const requestsBefore = flue.requests();

    const post = await send(
      threadId,
      { kind: "user", body: "Wake up.", idempotencyKey: "service:4" },
      "message",
    );
    expect(post.status).toBe(202);
    expect(flue.requests() - requestsBefore).toBe(1);

    // Refused for its own input: tried once more, and the refusal stands.
    const bad = await send(
      threadId,
      { kind: "user", body: "Wake up.", idempotencyKey: "k".repeat(300) },
      "message",
    );
    expect(bad.status).toBe(400);
    await expect(bad.json()).resolves.toMatchObject({
      error: { type: "invalid_request" },
    });
    expect(flue.requests() - requestsBefore).toBe(3);
  });
});
