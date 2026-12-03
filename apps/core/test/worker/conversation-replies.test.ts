import { env } from "cloudflare:test";
import { formatMessageAuthor } from "@dx/api";
import type { ThreadId, UserId } from "@dx/domain";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "../../src/app.js";
import {
  deleteConversationsOfThreads,
  deliverConversationReply,
  REPLY_REASON_TEXT,
  recordConversationReply,
  sweepConversationMessages,
  sweepConversationReplies,
} from "../../src/conversations/receive.js";
import type { Bindings } from "../../src/http/types.js";
import {
  conversationReplyRunner,
  conversationTurnResolver,
  notifyTurnCompleted,
  runProviderEvent,
} from "../../src/notifications/notifications.js";
import { buildZip } from "../../src/settings/plugins/bundles/zip-fixture.js";
import {
  TEST_CONFIG_ENCRYPTION_KEYS,
  TEST_RUNNER_PROFILE_CATALOG,
} from "../../src/testing/bindings.js";
import { tombstonedThreads } from "../../src/thread-deletion/thread-selection.js";
import {
  ownerWorkspaceId,
  shareChannelThread,
} from "../../src/thread-sharing/service.js";
import { ownerPrincipal } from "../../src/threads/owner-principal.js";
import { Threads, withThreads } from "../../src/threads/threads.js";
import { countD1Calls } from "./d1-call-counter.js";
import { growingTableScans } from "./query-plans.js";

/**
 * The `conversation.reply` hook (wiki/plugin-api-design.md, step 4): when a
 * turn in a Thread bound to an outside conversation settles, dx writes the
 * reply to an outbox and the plugin that receives the conversation hears
 * it, so it can post the answer where the people are. A chat plugin runs on
 * a real Dynamic Worker; its handler posts each reply to a `*.test` host the
 * test plays. Flue is a stand-in that serves each Thread's history.
 *
 * Ways it could fail, each covered below:
 * - the reply is skipped while the owner has the Thread open in dx, as the
 *   owner's notification is, so the people in the channel never hear it;
 * - a stopped (aborted) turn sends nothing, so the channel waits forever;
 * - two messages that joined one running turn each send the reply;
 * - a handler that does not accept the reply loses it, or is retried
 *   forever;
 * - a message dx accepted but could not deliver is dropped silently, and
 *   its sender is never told;
 * - an opening message that opened nothing has its conversation forgotten
 *   before its report goes out, so the report finds no binding and is
 *   dropped;
 * - a Thread no conversation is bound to sends a reply anywhere;
 * - the reply carries something other than the whole answer, its short
 *   form, and a link to the Thread;
 * - two deliveries of one reply at once (two cron runs, or a cron run and
 *   the turn's end) both run the handler, so it posts twice;
 * - a deleted Thread's replies stay, and post after the deletion;
 * - one install whose handler keeps timing out holds up everyone's replies;
 * - a turn whose history cannot be read is keyed apart from the messages
 *   that joined it, and posts twice, or is lost because nothing reads it
 *   again;
 * - a turn woken only in dx posts into the conversation, or a turn a
 *   conversation's message joined posts nothing;
 * - a reply's row does not say whether the conversation's message woke the
 *   turn or joined one woken in dx (`reach`), also once an unread turn is
 *   resolved;
 * - a turn dx resumed or retried for a conversation's message, which adds
 *   no message of its own, posts nothing;
 * - a turn whose read sees only the next turn's prompt is taken for a dx
 *   turn and dropped;
 * - a turn whose history never becomes readable is dropped silently;
 * - a message waiting on an opening message that opened nothing is
 *   forgotten with its conversation, and its sender never told;
 * - a report the handler refuses is dropped with the binding, or the
 *   binding outlives a crash between the report and the forgetting;
 * - a failed turn sends the run's error, written for the owner, which can
 *   name their plan or account;
 * - more of the transcript than the final answer leaves dx: text before or
 *   between tool calls, a tool's name, input, or output, or reasoning; or a
 *   turn that ends on a tool call sends the text written before it;
 * - two Threads' replies whose messages share an id collide, and one is
 *   dropped;
 * - a turn of a bound Thread costs more D1 statements than pinned.
 */

const flue = vi.hoisted(() => ({
  agents: new Set<string>(),
  keys: new Set<string>(),
  /** Each Thread's history as Flue's read answers it. */
  history: new Map<
    string,
    { messages: Array<unknown>; settlements: Array<unknown> }
  >(),
  /** Threads whose owner has them open in dx. */
  watching: new Map<string, Set<string>>(),
  /** Threads whose history Flue cannot serve now. */
  unreadable: new Set<string>(),
}));

vi.mock("@flue/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@flue/runtime")>();
  return {
    ...actual,
    getAgentInstance: async (_agent: unknown, id: string) =>
      flue.agents.has(id) ? { id } : null,
    dispatch: async (_agent: unknown, request: { id: string }) => {
      flue.agents.add(request.id);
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
      const key = `${threadId}:${String(delivery.idempotencyKey)}`;
      const deduplicated = flue.keys.has(key);
      flue.keys.add(key);
      return Response.json(
        { submissionId: `sub-${flue.keys.size}`, deduplicated },
        { status: 202 },
      );
    },
    // As Flue's history view reads: `promptLimit` serves only the latest
    // prompts (a person's message that started a turn; one that joined a
    // running turn is no prompt) and what followed them, with their
    // settlements and those `settlementIds` names; without it, the whole.
    readThreadAgent: async (threadId: string, search = "") => {
      if (flue.unreadable.has(threadId))
        return new Response("unavailable", { status: 503 });
      const history = flue.history.get(threadId) ?? {
        messages: [],
        settlements: [],
      };
      const params = new URLSearchParams(search.replace(/^\?/, ""));
      const limit = params.get("promptLimit");
      if (limit === null) return Response.json(history);
      type Message = { role?: string; submissionId?: string };
      type Settlement = {
        submissionId?: string;
        answeredBySubmissionId?: string;
      };
      const joined = new Set(
        (history.settlements as Array<Settlement>).flatMap((settlement) =>
          settlement.answeredBySubmissionId === undefined
            ? []
            : [settlement.submissionId],
        ),
      );
      const prompts = (history.messages as Array<Message>).flatMap(
        (message, index) =>
          message.role === "user" && !joined.has(message.submissionId)
            ? [index]
            : [],
      );
      const start =
        prompts[Math.max(0, prompts.length - Number(limit))] ??
        history.messages.length;
      const messages = history.messages.slice(start) as Array<Message>;
      const held = new Set(messages.map(({ submissionId }) => submissionId));
      const wanted = new Set(
        JSON.parse(params.get("settlementIds") ?? "[]") as Array<string>,
      );
      return Response.json({
        messages,
        settlements: (history.settlements as Array<Settlement>).filter(
          ({ submissionId, answeredBySubmissionId }) =>
            held.has(submissionId) ||
            held.has(answeredBySubmissionId) ||
            wanted.has(submissionId ?? ""),
        ),
        ...(start > 0 ? { olderCursor: "older" } : {}),
      });
    },
  };
});

vi.mock("../../src/realtime/publication.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/realtime/publication.js")>();
  return {
    ...actual,
    threadPresentUsers: async (_bindings: unknown, threadId: string) =>
      flue.watching.get(threadId) ?? new Set<string>(),
  };
});

const origin = "http://dx.test";

/**
 * D1 statements one settled turn of a bound Thread costs, the plugin's own
 * reply handler included: lower it when it falls.
 */
const BOUND_TURN_STATEMENTS = 12;
const bindings: Bindings = {
  DB: env.DB,
  AI: { run: async () => ({}) } as unknown as Ai,
  LOADER: (env as unknown as { LOADER: WorkerLoader }).LOADER,
  DX_ENV: "local",
  DX_AUTH_URL: origin,
  DX_AUTH_TRUSTED_ORIGINS: origin,
  DX_CONFIG_ENCRYPTION_KEYS: TEST_CONFIG_ENCRYPTION_KEYS,
  DX_RUNNER_PROFILE_CATALOG: TEST_RUNNER_PROFILE_CATALOG,
  BETTER_AUTH_SECRET: "conversation-replies-secret-00000000",
  BYOK_CREDENTIAL_COORDINATOR: env.BYOK_CREDENTIAL_COORDINATOR,
  PLUGIN_TRIGGER_DELIVERY: env.PLUGIN_TRIGGER_DELIVERY,
};

/** Every reply the plugin posted to the chat service, in order. */
let posted: Array<Record<string, unknown>> = [];
/** The chat service's answer to a reply post. */
let chatStatus = 200;
const realFetch = globalThis.fetch;

beforeEach(() => {
  posted = [];
  chatStatus = 200;
  vi.spyOn(globalThis, "fetch").mockImplementation(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input as RequestInfo, init);
      const url = new URL(request.url);
      if (!url.hostname.endsWith(".test")) return realFetch(input, init);
      posted.push((await request.json()) as Record<string, unknown>);
      return new Response(null, { status: chatStatus });
    },
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

interface Person {
  readonly cookie: string;
  readonly userId: UserId;
}

const signUp = async (handle: string): Promise<Person> => {
  const email = `${handle}-${crypto.randomUUID()}@example.test`;
  const response = await app.request(
    "/api/auth/sign-up/email",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        "cf-connecting-ip": `203.0.113.${Math.floor(Math.random() * 250) + 1}`,
      },
      body: JSON.stringify({
        name: handle,
        email,
        password: "conversation-replies-password-123",
      }),
    },
    bindings,
  );
  expect(response.status).toBe(200);
  const user = await env.DB.prepare('SELECT id FROM "user" WHERE email = ?')
    .bind(email)
    .first<{ id: string }>();
  await env.DB.prepare(
    "UPDATE personal_account SET username = ?2 WHERE user_id = ?1",
  )
    .bind(user?.id, `${handle}${crypto.randomUUID().slice(0, 6)}`)
    .run();
  return {
    cookie: response.headers.get("set-cookie")?.split(";", 1)[0] ?? "",
    userId: (user?.id ?? "") as UserId,
  };
};

/**
 * A chat plugin whose kind brings messages in and takes the agent's
 * replies (`updates: ["reply"]`). Its `events` trigger plays the chat
 * service's events; its `conversation.reply` handler posts each reply to
 * the chat service and accepts it when the service took it.
 */
const chatZip = (name: string) =>
  buildZip([
    {
      name: "plugin.json",
      content: JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
        name,
        displayName: "Chat",
        version: "1.0.0",
        extensions: {
          "dev.dxcode": {
            apiVersion: 1,
            entry: "dev.dxcode/index.js",
            channels: [
              {
                kind: "chat",
                title: "Chat",
                address: "account",
                receive: true,
                updates: ["reply"],
              },
            ],
            triggers: [{ name: "events", delivery: "direct", headers: [] }],
            permissions: { network: ["chat.test"] },
          },
        },
      }),
    },
    {
      name: "dev.dxcode/index.js",
      content: `export default (dx) => {
  dx.on("notification.deliver", async () => ({ accepted: true }));
  dx.on("trigger.request", async (event, ctx) => ({
    status: 200,
    body: await ctx.conversations.receive(JSON.parse(event.body || "{}")),
  }));
  dx.on("conversation.reply", async (reply, ctx) => {
    const response = await ctx.fetch("https://chat.test/reply", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(reply),
    });
    return { accepted: response.status === 200 };
  });
};`,
    },
  ]);

/** Ada installed the chat plugin for herself and linked her identity. */
const ada = async () => {
  const person = await signUp("ada");
  const send = (path: string, zip: Uint8Array) =>
    app.request(
      path,
      {
        method: "POST",
        headers: {
          cookie: person.cookie,
          origin,
          "content-type": "application/zip",
        },
        body: zip.slice(),
      },
      bindings,
    );
  const zip = await chatZip(
    `com.example.chat-${crypto.randomUUID().slice(0, 8)}`,
  );
  const base = "/v1/settings/personal/plugin-bundles";
  const preview = await send(`${base}/preview?name=p.zip`, zip);
  const { data } = await preview.json<{ data: { integrity: string } }>();
  const installed = await send(
    `${base}?name=p.zip&integrity=${data.integrity}`,
    zip,
  );
  expect(installed.status, await installed.clone().text()).toBe(201);
  const pluginId = (await installed.json<{ data: { id: string } }>()).data.id;
  await env.DB.prepare(
    `INSERT INTO linked_account (user_id, plugin_id, kind, external_id, label, linked_at, confirmed_at)
     VALUES (?1, ?2, 'chat', 'T1:U42', NULL, ?3, ?3)`,
  )
    .bind(person.userId, pluginId, new Date().toISOString())
    .run();
  return { person, pluginId };
};

const receive = async (pluginId: string, message: Record<string, unknown>) => {
  const { directTriggerUrl } = await import(
    "../../src/settings/triggers/direct.js"
  );
  const url = await directTriggerUrl(bindings, env.DB, pluginId, "events");
  if (url === undefined) throw new Error("Expected a trigger URL.");
  const response = await app.request(
    url,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        kind: "chat",
        place: "direct",
        from: "T1:U42",
        ...message,
      }),
    },
    bindings,
  );
  return (await response.json()) as Record<string, unknown>;
};

/** Ada mentions dx in a conversation: its bound Thread. */
const boundThread = async (pluginId: string, conversation: string) => {
  const opened = await receive(pluginId, {
    conversation,
    key: `${conversation}:1`,
    text: "@dx why is the deploy red?",
    start: true,
  });
  expect(opened).toMatchObject({ created: true });
  return String(opened.threadId);
};

/**
 * A person's message as dx writes it into a Thread: its author tag first,
 * naming the channel kind when it came from the conversation.
 */
const userMessage = (submissionId: string, from: "conversation" | "dx") => ({
  id: `user-${submissionId}`,
  role: "user",
  submissionId,
  parts: [
    {
      type: "text",
      text: `${formatMessageAuthor({
        author: { role: "owner", userId: "usr_ada", name: "Ada" },
        ...(from === "conversation" ? { channel: "chat" } : {}),
      })}\nwhy?`,
    },
  ],
});

/** A settled turn as Flue's history serves it. */
const settle = (
  threadId: string,
  turn: {
    readonly submissionId: string;
    readonly outcome: "completed" | "failed" | "aborted";
    readonly reply?: {
      readonly id: string;
      readonly text: string;
      /** The response's parts as Flue keeps them; just `text` when unset. */
      readonly parts?: ReadonlyArray<Record<string, unknown>>;
    };
    /** Who woke the turn: the conversation unless said. */
    readonly from?: "conversation" | "dx";
    /**
     * A turn dx resumed or retried with nothing added, which answers the
     * prompt before it: it has no message of a person's own.
     */
    readonly resumes?: true;
    /** Messages that joined the turn and settle with it, and where from. */
    readonly joined?: ReadonlyArray<
      string | { readonly id: string; readonly from: "conversation" | "dx" }
    >;
  },
) => {
  const joined = (turn.joined ?? []).map((entry) =>
    typeof entry === "string"
      ? { id: entry, from: turn.from ?? "conversation" }
      : entry,
  );
  const before = flue.history.get(threadId) ?? {
    messages: [],
    settlements: [],
  };
  flue.history.set(threadId, {
    messages: [
      ...before.messages,
      ...(turn.resumes === true
        ? []
        : [userMessage(turn.submissionId, turn.from ?? "conversation")]),
      ...joined.map(({ id, from }) => userMessage(id, from)),
      ...(turn.reply === undefined
        ? []
        : [
            {
              id: turn.reply.id,
              role: "assistant",
              purpose: "assistant",
              submissionId: turn.submissionId,
              parts: turn.reply.parts ?? [
                { type: "text", text: turn.reply.text },
              ],
            },
          ]),
    ],
    settlements: [
      ...before.settlements,
      { submissionId: turn.submissionId, outcome: turn.outcome },
      ...joined.map(({ id: submissionId }) => ({
        submissionId,
        outcome: turn.outcome,
        answeredBySubmissionId: turn.submissionId,
      })),
    ],
  });
};

const settled = (
  threadId: string,
  submissionId: string,
  outcome: "completed" | "failed" | "aborted",
  error?: string,
) =>
  notifyTurnCompleted(bindings, Threads.fromEnv(bindings), {
    threadId: threadId as ThreadId,
    submissionId,
    outcome,
    ...(error === undefined ? {} : { error: { message: error } }),
  });

/** The cron's reply handles, as scheduled.ts builds them. */
const replyHandles = () => ({
  db: env.DB,
  runReply: conversationReplyRunner({
    db: env.DB,
    runEvent: (provider, event, payload, timeoutMs) =>
      runProviderEvent(bindings, env.DB, provider, event, payload, timeoutMs),
  }),
  resolveTurn: conversationTurnResolver(Threads.fromEnv(bindings)),
});

/** The cron's message handles, as scheduled.ts builds them. */
const messageHandles = () => ({
  ...replyHandles(),
  threads: <A, E>(
    question: (
      threads: import("../../src/threads/threads.js").ThreadsShape,
    ) => import("effect").Effect.Effect<A, E>,
  ) => withThreads(Threads.fromEnv(bindings), question),
  actorOf: ownerPrincipal,
  origin,
  ownerWorkspace: (userId: string) =>
    ownerWorkspaceId(env.DB, userId as UserId),
  shareWithWorkspace: (share: {
    readonly threadId: string;
    readonly ownerUserId: string;
    readonly workspaceId: string;
  }) =>
    shareChannelThread(env.DB, {
      threadId: share.threadId as ThreadId,
      ownerUserId: share.ownerUserId as UserId,
      workspaceId: share.workspaceId,
    }),
});

/** A reply's id as dx stores and sends it: its Thread, then its name. */
const idIn = (threadId: string, replyId: string) => `${threadId}:${replyId}`;

const replyRows = async (pluginId: string) =>
  (
    await env.DB.prepare(
      `SELECT reply_id, outcome, state, attempts FROM channel_reply
        WHERE plugin_id = ? ORDER BY created_at, reply_id`,
    )
      .bind(pluginId)
      .all<Record<string, unknown>>()
  ).results;

/** Each reply row's `reach`: how the conversation's message reached its turn. */
const reachOf = async (pluginId: string) =>
  (
    await env.DB.prepare(
      `SELECT reply_id, reach FROM channel_reply
        WHERE plugin_id = ? ORDER BY created_at, reply_id`,
    )
      .bind(pluginId)
      .all<Record<string, unknown>>()
  ).results;

describe("conversation.reply", () => {
  it("reaches the plugin with the whole reply, its short form, and a link, while the owner has the Thread open", async () => {
    const { person, pluginId } = await ada();
    const threadId = await boundThread(pluginId, "D1:U42:a");
    flue.watching.set(threadId, new Set([person.userId]));
    const text =
      "**The deploy failed** on the `migrate` step.\n\n- 0264 timed out\n- rerun it after the lock clears";
    settle(threadId, {
      submissionId: "sub_a1",
      outcome: "completed",
      reply: { id: "msg_a1", text },
    });
    await settled(threadId, "sub_a1", "completed");
    expect(posted).toEqual([
      {
        kind: "chat",
        conversation: "D1:U42:a",
        threadId,
        replyId: idIn(threadId, "msg_a1"),
        outcome: "completed",
        text,
        excerpt: expect.stringMatching(
          /^The deploy failed on the migrate step/,
        ),
        link: `${origin}/threads/${threadId}`,
      },
    ]);
    expect(await replyRows(pluginId)).toEqual([
      {
        reply_id: idIn(threadId, "msg_a1"),
        outcome: "completed",
        state: "delivered",
        attempts: 1,
      },
    ]);
  });

  it("tells the plugin a stopped turn ended, as aborted", async () => {
    const { pluginId } = await ada();
    const threadId = await boundThread(pluginId, "D1:U42:b");
    settle(threadId, { submissionId: "sub_b1", outcome: "aborted" });
    await settled(threadId, "sub_b1", "aborted");
    expect(posted).toMatchObject([
      { threadId, outcome: "aborted", replyId: idIn(threadId, "turn:sub_b1") },
    ]);
    expect(String(posted[0]?.text)).toMatch(/stopped/i);
  });

  it("sends one reply for messages that joined one running turn", async () => {
    const { pluginId } = await ada();
    const threadId = await boundThread(pluginId, "D1:U42:c");
    settle(threadId, {
      submissionId: "sub_c1",
      outcome: "completed",
      reply: { id: "msg_c1", text: "Both answered here." },
      joined: ["sub_c2"],
    });
    await settled(threadId, "sub_c1", "completed");
    await settled(threadId, "sub_c2", "completed");
    expect(posted.map(({ replyId }) => replyId)).toEqual([
      idIn(threadId, "msg_c1"),
    ]);
  });

  it("retries a reply the handler did not accept, with backoff, and gives up after an hour", async () => {
    const { pluginId } = await ada();
    const threadId = await boundThread(pluginId, "D1:U42:d");
    chatStatus = 503;
    settle(threadId, {
      submissionId: "sub_d1",
      outcome: "completed",
      reply: { id: "msg_d1", text: "Here." },
    });
    await settled(threadId, "sub_d1", "completed");
    expect(posted).toHaveLength(1);
    expect(await replyRows(pluginId)).toMatchObject([
      { reply_id: idIn(threadId, "msg_d1"), state: "pending", attempts: 1 },
    ]);
    // Not due yet: nothing is tried.
    await sweepConversationReplies(replyHandles(), Date.now());
    expect(posted).toHaveLength(1);
    // Due, still refused.
    await sweepConversationReplies(replyHandles(), Date.now() + 120_000);
    expect(posted).toHaveLength(2);
    // An hour on, dx gives up without trying again.
    await sweepConversationReplies(replyHandles(), Date.now() + 3_700_000);
    expect(posted).toHaveLength(2);
    expect(await replyRows(pluginId)).toMatchObject([
      { reply_id: idIn(threadId, "msg_d1"), state: "failed", attempts: 2 },
    ]);
    // A handler that accepts takes the next reply at once.
    chatStatus = 200;
    settle(threadId, {
      submissionId: "sub_d2",
      outcome: "completed",
      reply: { id: "msg_d2", text: "Now." },
    });
    await settled(threadId, "sub_d2", "completed");
    expect(posted.at(-1)).toMatchObject({ replyId: idIn(threadId, "msg_d2") });
  });

  it("tells the plugin about a message dx accepted but could not deliver, as failed", async () => {
    const { person, pluginId } = await ada();
    const threadId = await boundThread(pluginId, "D1:U42:e");
    // A reply dx kept, whose delivery never succeeded within the hour.
    await env.DB.prepare(
      `INSERT INTO channel_inbox
         (plugin_id, key, thread_id, sender_user_id, text, state, received_at, next_attempt_at)
       VALUES (?1, 'D1:U42:e:2', ?2, ?3, 'and the cache?', 'accepted', ?4, ?4)`,
    )
      .bind(
        pluginId,
        threadId,
        person.userId,
        new Date(Date.now() - 3_700_000).toISOString(),
      )
      .run();
    await sweepConversationMessages(messageHandles());
    await sweepConversationReplies(replyHandles(), Date.now() + 120_000);
    expect(posted).toMatchObject([
      {
        kind: "chat",
        conversation: "D1:U42:e",
        threadId,
        replyId: idIn(threadId, "message:D1:U42:e:2"),
        outcome: "failed",
        reason: "message_expired",
        text: REPLY_REASON_TEXT.message_expired,
        link: `${origin}/threads/${threadId}`,
      },
    ]);
  });

  it("tells the sender of an opening message that opened nothing before its conversation is forgotten", async () => {
    const { person, pluginId } = await ada();
    // Two conversations whose opening message opened no Thread: one the
    // cron gives up on after an hour, one whose Project is gone, so its open
    // fails for good when the cron delivers it.
    const unopened = async (
      conversation: string,
      receivedAt: string,
      nextAttemptAt: string,
      projectId: string | null,
    ) => {
      const threadId = `thr_${crypto.randomUUID()}`;
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO channel_thread
             (plugin_id, kind, conversation, thread_id, place, owner_user_id, first_key, project_id, shared_workspace_id, created_at)
           VALUES (?1, 'chat', ?2, ?3, 'direct', ?4, ?2 || ':1', ?5, NULL, ?6)`,
        ).bind(
          pluginId,
          conversation,
          threadId,
          person.userId,
          projectId,
          receivedAt,
        ),
        env.DB.prepare(
          `INSERT INTO channel_inbox
             (plugin_id, key, thread_id, sender_user_id, text, state, received_at, next_attempt_at)
           VALUES (?1, ?2 || ':1', ?3, ?4, '@dx look', 'accepted', ?5, ?6)`,
        ).bind(
          pluginId,
          conversation,
          threadId,
          person.userId,
          receivedAt,
          nextAttemptAt,
        ),
      ]);
      return threadId;
    };
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
    const late = await unopened(
      "D1:U42:o",
      ago(7_200_000),
      new Date(Date.now() + 600_000).toISOString(),
      null,
    );
    const refused = await unopened(
      "D1:U42:p",
      ago(120_000),
      ago(60_000),
      "prj_gone",
    );
    await sweepConversationMessages(messageHandles());
    // Each report went out in the sweep that forgot its conversation: no
    // sweep of replies ran.
    expect(
      posted.map(({ conversation, threadId, replyId, outcome, reason }) => ({
        conversation,
        threadId,
        replyId,
        outcome,
        reason,
      })),
    ).toEqual(
      expect.arrayContaining([
        {
          conversation: "D1:U42:o",
          threadId: late,
          replyId: idIn(late, "message:D1:U42:o:1"),
          outcome: "failed",
          reason: "message_expired",
        },
        {
          conversation: "D1:U42:p",
          threadId: refused,
          replyId: idIn(refused, "message:D1:U42:p:1"),
          outcome: "failed",
          reason: "thread_not_opened",
        },
      ]),
    );
    expect(posted).toHaveLength(2);
    // Then forgotten: the next mention opens anew. The two reports stay,
    // delivered, so a late retry of either repeats.
    expect(
      await env.DB.prepare(
        `SELECT (SELECT count(*) FROM channel_thread WHERE plugin_id = ?1) AS bindings,
                (SELECT count(*) FROM channel_inbox WHERE plugin_id = ?1) AS messages,
                (SELECT count(*) FROM channel_reply WHERE plugin_id = ?1) AS replies`,
      )
        .bind(pluginId)
        .first(),
    ).toEqual({ bindings: 0, messages: 0, replies: 2 });
    await sweepConversationReplies(replyHandles(), Date.now() + 120_000);
    expect(posted).toHaveLength(2);
    expect(
      await receive(pluginId, {
        conversation: "D1:U42:o",
        key: "D1:U42:o:2",
        text: "@dx look again",
        start: true,
      }),
    ).toMatchObject({ created: true });
  });

  it("tells every message waiting on a failed opening message, and keeps trying when the handler refuses, with the binding gone", async () => {
    const { person, pluginId } = await ada();
    // A mention whose Project is gone, so its open fails for good, and a
    // second message from the conversation still waiting on it.
    const threadId = `thr_${crypto.randomUUID()}`;
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO channel_thread
           (plugin_id, kind, conversation, thread_id, place, owner_user_id, first_key, project_id, shared_workspace_id, created_at)
         VALUES (?1, 'chat', 'D1:U42:w', ?2, 'direct', ?3, 'D1:U42:w:1', 'prj_gone', NULL, ?4)`,
      ).bind(pluginId, threadId, person.userId, ago(120_000)),
      env.DB.prepare(
        `INSERT INTO channel_inbox
           (plugin_id, key, thread_id, sender_user_id, text, state, received_at, next_attempt_at)
         VALUES (?1, 'D1:U42:w:1', ?2, ?3, '@dx look', 'accepted', ?4, ?4)`,
      ).bind(pluginId, threadId, person.userId, ago(120_000)),
      env.DB.prepare(
        `INSERT INTO channel_inbox
           (plugin_id, key, thread_id, sender_user_id, text, state, received_at, next_attempt_at)
         VALUES (?1, 'D1:U42:w:2', ?2, ?3, 'and the logs?', 'accepted', ?4, ?5)`,
      ).bind(
        pluginId,
        threadId,
        person.userId,
        ago(90_000),
        new Date(Date.now() + 600_000).toISOString(),
      ),
    ]);
    // The plugin's handler refuses for now.
    chatStatus = 503;
    await sweepConversationMessages(messageHandles());
    // The conversation is forgotten in the same batch that settled the
    // mention, whatever the handler answered; both reports wait.
    const state = async () =>
      env.DB.prepare(
        `SELECT (SELECT count(*) FROM channel_thread WHERE plugin_id = ?1) AS bindings,
                (SELECT count(*) FROM channel_inbox WHERE plugin_id = ?1) AS messages`,
      )
        .bind(pluginId)
        .first();
    expect(await state()).toEqual({ bindings: 0, messages: 0 });
    expect(await replyRows(pluginId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          reply_id: idIn(threadId, "message:D1:U42:w:1"),
          state: "pending",
        }),
        expect.objectContaining({
          reply_id: idIn(threadId, "message:D1:U42:w:2"),
          state: "pending",
        }),
      ]),
    );
    // The handler takes them on the cron's next try: both senders hear it.
    chatStatus = 200;
    posted = [];
    await sweepConversationReplies(replyHandles(), Date.now() + 120_000);
    expect(
      posted
        .map(({ replyId, reason }) => [replyId, reason])
        .sort(([a], [b]) => String(a).localeCompare(String(b))),
    ).toEqual([
      [idIn(threadId, "message:D1:U42:w:1"), "thread_not_opened"],
      [idIn(threadId, "message:D1:U42:w:2"), "thread_not_opened"],
    ]);
  });
  it("sends nothing for a Thread no conversation is bound to", async () => {
    const { person, pluginId } = await ada();
    const opened = await withThreads(Threads.fromEnv(bindings), (threads) =>
      threads.open({
        actor: ownerPrincipal(person.userId),
        message: { text: "Just dx." },
      }),
    );
    const threadId = opened.thread.id;
    settle(threadId, {
      submissionId: "sub_f1",
      outcome: "completed",
      reply: { id: "msg_f1", text: "Answered in dx." },
    });
    await settled(threadId, "sub_f1", "completed");
    await sweepConversationReplies(replyHandles(), Date.now() + 120_000);
    expect(posted).toEqual([]);
    expect(await replyRows(pluginId)).toEqual([]);
  });

  it("runs the handler once for two deliveries of one reply at once", async () => {
    const { pluginId } = await ada();
    const threadId = await boundThread(pluginId, "D1:U42:g");
    const reply = (replyId: string, text: string) =>
      recordConversationReply(env.DB, {
        threadId,
        reach: "woke",
        replyId,
        outcome: "completed",
        text,
        excerpt: text,
        link: `${origin}/threads/${threadId}`,
      });
    expect(await reply("msg_g1", "Once.")).toBeDefined();
    // The turn's end twice at once: two first tries.
    await Promise.all([
      deliverConversationReply(
        replyHandles(),
        pluginId,
        idIn(threadId, "msg_g1"),
        { first: true },
      ),
      deliverConversationReply(
        replyHandles(),
        pluginId,
        idIn(threadId, "msg_g1"),
        { first: true },
      ),
    ]);
    // Two cron runs at once, once a reply is due.
    await reply("msg_g2", "Again.");
    const later = Date.now() + 120_000;
    await Promise.all([
      sweepConversationReplies(replyHandles(), later),
      sweepConversationReplies(replyHandles(), later),
    ]);
    expect(posted.map(({ replyId }) => replyId)).toEqual([
      idIn(threadId, "msg_g1"),
      idIn(threadId, "msg_g2"),
    ]);
  });

  it("puts a reply off from the wall clock, so a later cron run does not take it while an earlier one still runs its handler", async () => {
    const { pluginId } = await ada();
    const threadId = await boundThread(pluginId, "D1:U42:l");
    chatStatus = 503;
    await recordConversationReply(env.DB, {
      threadId,
      reach: "woke",
      replyId: "msg_l1",
      outcome: "completed",
      text: "Late.",
      excerpt: "Late.",
      link: `${origin}/threads/${threadId}`,
    });
    // The reply has been due for two minutes. A cron run that started
    // 100 s ago (after four slow handlers) reaches it only now.
    const wall = Date.now();
    await env.DB.prepare(
      "UPDATE channel_reply SET next_attempt_at = ? WHERE plugin_id = ? AND reply_id = ?",
    )
      .bind(
        new Date(wall - 120_000).toISOString(),
        pluginId,
        idIn(threadId, "msg_l1"),
      )
      .run();
    await sweepConversationReplies(replyHandles(), wall - 100_000);
    // The run that started now finds nothing due: the next try was counted
    // from when the late run claimed it, not from when that run started.
    await sweepConversationReplies(replyHandles(), wall);
    expect(posted.map(({ replyId }) => replyId)).toEqual([
      idIn(threadId, "msg_l1"),
    ]);
  });

  it("drops a deleted Thread's replies: nothing is sent and no row stays", async () => {
    const { person, pluginId } = await ada();
    const threadId = await boundThread(pluginId, "D1:U42:h");
    chatStatus = 503;
    settle(threadId, {
      submissionId: "sub_h1",
      outcome: "completed",
      reply: { id: "msg_h1", text: "Secret." },
    });
    await settled(threadId, "sub_h1", "completed");
    expect(posted).toHaveLength(1);
    const deleted = await app.request(
      `/v1/threads/${threadId}`,
      { method: "DELETE", headers: { cookie: person.cookie, origin } },
      bindings,
    );
    expect(deleted.status, await deleted.clone().text()).toBeLessThan(300);
    chatStatus = 200;
    await sweepConversationReplies(replyHandles(), Date.now() + 120_000);
    expect(posted).toHaveLength(1);
    expect(await replyRows(pluginId)).toEqual([]);
    // The deletion reads channel_reply through its index.
    const counter = countD1Calls(env.DB);
    await counter.db.batch([
      ...deleteConversationsOfThreads(
        counter.db,
        tombstonedThreads([threadId as ThreadId], null),
      ),
    ]);
    expect(
      await growingTableScans(
        env.DB,
        counter.calls.flatMap(({ source }) => source),
      ),
    ).toEqual([]);
  });

  it("takes at most five of one install's replies in one cron run", async () => {
    const { pluginId } = await ada();
    const threadId = await boundThread(pluginId, "D1:U42:i");
    for (let index = 0; index < 7; index += 1)
      await recordConversationReply(env.DB, {
        threadId,
        reach: "woke",
        replyId: `msg_i${index}`,
        outcome: "completed",
        text: `Reply ${index}.`,
        excerpt: `Reply ${index}.`,
        link: `${origin}/threads/${threadId}`,
      });
    expect(
      await sweepConversationReplies(replyHandles(), Date.now() + 120_000),
    ).toEqual({ due: 5, delivered: 5 });
    expect(posted).toHaveLength(5);
  });

  it("keeps a turn whose history cannot be read, and sends its reply once the cron can read it", async () => {
    const { pluginId } = await ada();
    const threadId = await boundThread(pluginId, "D1:U42:j");
    flue.unreadable.add(threadId);
    settle(threadId, {
      submissionId: "sub_j1",
      outcome: "completed",
      reply: { id: "msg_j1", text: "Read late." },
      joined: ["sub_j2"],
    });
    // Both the turn and the message that joined it settle unread.
    await settled(threadId, "sub_j1", "completed");
    await settled(threadId, "sub_j2", "completed");
    expect(posted).toEqual([]);
    expect(await replyRows(pluginId)).toMatchObject([
      { reply_id: idIn(threadId, "settled:sub_j1"), state: "pending" },
      { reply_id: idIn(threadId, "settled:sub_j2"), state: "pending" },
    ]);
    // Not read yet: how the conversation reached the turn is unknown.
    expect(await reachOf(pluginId)).toEqual([
      { reply_id: idIn(threadId, "settled:sub_j1"), reach: null },
      { reply_id: idIn(threadId, "settled:sub_j2"), reach: null },
    ]);
    // Still unreadable a minute on: kept, tried again later.
    await sweepConversationReplies(replyHandles(), Date.now() + 120_000);
    expect(posted).toEqual([]);
    flue.unreadable.delete(threadId);
    // Readable now: both resolve to the turn's one reply, sent once.
    await sweepConversationReplies(replyHandles(), Date.now() + 600_000);
    expect(posted).toMatchObject([
      {
        replyId: idIn(threadId, "msg_j1"),
        outcome: "completed",
        text: "Read late.",
      },
    ]);
    expect(await replyRows(pluginId)).toMatchObject([
      { reply_id: idIn(threadId, "msg_j1"), state: "delivered" },
    ]);
    // The resolved reply records it, as one written at once does.
    expect(await reachOf(pluginId)).toEqual([
      { reply_id: idIn(threadId, "msg_j1"), reach: "woke" },
    ]);
  });

  it("sends only the turn's final answer, never its tool calls, their output, reasoning, or text between them", async () => {
    const { pluginId } = await ada();
    const threadId = await boundThread(pluginId, "D1:U42:q");
    const tool = (id: string, output: string) => ({
      type: "dynamic-tool",
      toolName: "bash",
      toolCallId: id,
      state: "output-available",
      input: { command: "cat /etc/app/secret.env" },
      output,
    });
    const final = "The deploy is red because **migration 0264** timed out.";
    settle(threadId, {
      submissionId: "sub_q1",
      outcome: "completed",
      reply: {
        id: "msg_q1",
        text: final,
        parts: [
          { type: "reasoning", text: "I should read the env file first." },
          { type: "text", text: "Let me look at the logs." },
          tool("call_q1", "DATABASE_PASSWORD=hunter2"),
          { type: "text", text: "Found the log; now the config." },
          tool("call_q2", "timeout after 30s on 0264"),
          { type: "text", text: final },
        ],
      },
    });
    await settled(threadId, "sub_q1", "completed");
    expect(posted).toEqual([
      expect.objectContaining({
        replyId: idIn(threadId, "msg_q1"),
        text: final,
        excerpt: "The deploy is red because migration 0264 timed out.",
      }),
    ]);
    const sent = JSON.stringify(posted);
    for (const leak of [
      "Let me look",
      "Found the log",
      "secret.env",
      "hunter2",
      "timeout after 30s",
      "bash",
      "env file",
    ])
      expect(sent).not.toContain(leak);
    // A turn that ends on a tool call, with no text after it, sends the
    // fixed sentence, not the text written before the call.
    posted = [];
    settle(threadId, {
      submissionId: "sub_q2",
      outcome: "completed",
      reply: {
        id: "msg_q2",
        text: "",
        parts: [
          { type: "text", text: "Checking the cache next." },
          tool("call_q3", "cache: 2 GB"),
        ],
      },
    });
    await settled(threadId, "sub_q2", "completed");
    expect(posted).toEqual([
      expect.objectContaining({
        replyId: idIn(threadId, "turn:sub_q2"),
        text: "The agent finished its turn and is waiting for you.",
      }),
    ]);
    expect(JSON.stringify(posted)).not.toMatch(/Checking the cache|2 GB/);
  });

  it("replies to a turn dx resumed for a message from the conversation", async () => {
    const { pluginId } = await ada();
    const threadId = await boundThread(pluginId, "D1:U42:r");
    // The mention's turn fails on the plan's limit: Slack hears it failed.
    settle(threadId, { submissionId: "sub_r1", outcome: "failed" });
    await settled(threadId, "sub_r1", "failed", "Claude plan used up.");
    // dx resumes it after the reset, adding no message: its answer is the
    // answer to the mention.
    settle(threadId, {
      submissionId: "sub_r2",
      outcome: "completed",
      reply: { id: "msg_r2", text: "Back after the reset: it is fixed." },
      resumes: true,
    });
    await settled(threadId, "sub_r2", "completed");
    expect(
      posted.map(({ replyId, outcome, text }) => [replyId, outcome, text]),
    ).toEqual([
      [idIn(threadId, "turn:sub_r1"), "failed", REPLY_REASON_TEXT.turn_failed],
      [
        idIn(threadId, "msg_r2"),
        "completed",
        "Back after the reset: it is fixed.",
      ],
    ]);
  });

  it("replies to a turn whose read sees the next turn's prompt, once the cron reads it whole", async () => {
    const { pluginId } = await ada();
    const threadId = await boundThread(pluginId, "D1:U42:s");
    settle(threadId, {
      submissionId: "sub_s1",
      outcome: "completed",
      reply: { id: "msg_s1", text: "The answer to Slack." },
    });
    // The owner's next message in dx started a turn before the first
    // turn's end read the history: the latest prompt is that one.
    settle(threadId, {
      submissionId: "sub_s2",
      outcome: "completed",
      reply: { id: "msg_s2", text: "For dx only." },
      from: "dx",
    });
    await settled(threadId, "sub_s1", "completed");
    await settled(threadId, "sub_s2", "completed");
    expect(posted).toEqual([]);
    await sweepConversationReplies(replyHandles(), Date.now() + 120_000);
    expect(posted.map(({ replyId, text }) => [replyId, text])).toEqual([
      [idIn(threadId, "msg_s1"), "The answer to Slack."],
    ]);
  });

  it("tells the conversation a turn failed when its history stays unreadable for the whole time", async () => {
    const { pluginId } = await ada();
    const threadId = await boundThread(pluginId, "D1:U42:u");
    flue.unreadable.add(threadId);
    settle(threadId, {
      submissionId: "sub_u1",
      outcome: "completed",
      reply: { id: "msg_u1", text: "Never read." },
    });
    await settled(threadId, "sub_u1", "completed");
    await sweepConversationReplies(replyHandles(), Date.now() + 3_700_000);
    expect(posted).toEqual([
      expect.objectContaining({
        replyId: idIn(threadId, "settled:sub_u1"),
        outcome: "failed",
        reason: "turn_failed",
        text: REPLY_REASON_TEXT.turn_failed,
      }),
    ]);
    flue.unreadable.delete(threadId);
  });

  it("sends a failed turn's fixed sentence and reason, never the run's error", async () => {
    const { pluginId } = await ada();
    const threadId = await boundThread(pluginId, "D1:U42:m");
    settle(threadId, { submissionId: "sub_m1", outcome: "failed" });
    await settled(
      threadId,
      "sub_m1",
      "failed",
      "Your Claude Max plan for ada@acme.test is used up until 18:00.",
    );
    expect(posted).toEqual([
      expect.objectContaining({
        replyId: idIn(threadId, "turn:sub_m1"),
        outcome: "failed",
        reason: "turn_failed",
        text: REPLY_REASON_TEXT.turn_failed,
        excerpt: REPLY_REASON_TEXT.turn_failed,
      }),
    ]);
    expect(JSON.stringify(posted)).not.toMatch(/Claude|ada@acme|plan/);
  });

  it("replies only to a turn a message from the conversation woke or joined", async () => {
    const { pluginId } = await ada();
    const threadId = await boundThread(pluginId, "D1:U42:n");
    // Woken in dx (the owner, a schedule, another Thread): nothing is
    // written, and nothing reaches the conversation.
    settle(threadId, {
      submissionId: "sub_n1",
      outcome: "completed",
      reply: { id: "msg_n1", text: "Only for dx." },
      from: "dx",
    });
    await settled(threadId, "sub_n1", "completed");
    await sweepConversationReplies(replyHandles(), Date.now() + 120_000);
    expect(posted).toEqual([]);
    expect(await replyRows(pluginId)).toEqual([]);
    // Woken from the conversation: one reply.
    settle(threadId, {
      submissionId: "sub_n2",
      outcome: "completed",
      reply: { id: "msg_n2", text: "For Slack." },
    });
    await settled(threadId, "sub_n2", "completed");
    // Woken in dx and joined by a message from the conversation: someone
    // there waits, so it replies once.
    settle(threadId, {
      submissionId: "sub_n3",
      outcome: "completed",
      reply: { id: "msg_n3", text: "For both." },
      from: "dx",
      joined: [{ id: "sub_n4", from: "conversation" }],
    });
    await settled(threadId, "sub_n3", "completed");
    await settled(threadId, "sub_n4", "completed");
    expect(posted.map(({ replyId }) => replyId)).toEqual([
      idIn(threadId, "msg_n2"),
      idIn(threadId, "msg_n3"),
    ]);
    expect(await replyRows(pluginId)).toMatchObject([
      { reply_id: idIn(threadId, "msg_n2") },
      { reply_id: idIn(threadId, "msg_n3") },
    ]);
    // Each row says how the conversation reached its turn.
    expect(await reachOf(pluginId)).toEqual([
      { reply_id: idIn(threadId, "msg_n2"), reach: "woke" },
      { reply_id: idIn(threadId, "msg_n3"), reach: "joined" },
    ]);
  });

  it("keeps apart two Threads' replies whose messages share an id", async () => {
    const { pluginId } = await ada();
    const first = await boundThread(pluginId, "D1:U42:o");
    const second = await boundThread(pluginId, "D1:U42:p");
    for (const threadId of [first, second]) {
      settle(threadId, {
        submissionId: "sub_o1",
        outcome: "completed",
        reply: { id: "entry_assistant_sub_o1", text: `In ${threadId}.` },
      });
      await settled(threadId, "sub_o1", "completed");
    }
    expect(posted.map(({ threadId, replyId }) => [threadId, replyId])).toEqual([
      [first, idIn(first, "entry_assistant_sub_o1")],
      [second, idIn(second, "entry_assistant_sub_o1")],
    ]);
  });

  it("costs a bound Thread's settled turn no more D1 statements than pinned", async () => {
    const { pluginId } = await ada();
    const threadId = await boundThread(pluginId, "D1:U42:k");
    settle(threadId, {
      submissionId: "sub_k1",
      outcome: "completed",
      reply: { id: "msg_k1", text: "Counted." },
    });
    const counter = countD1Calls(env.DB);
    await notifyTurnCompleted(
      { ...bindings, DB: counter.db },
      Threads.fromEnv({ ...bindings, DB: counter.db }),
      {
        threadId: threadId as ThreadId,
        submissionId: "sub_k1",
        outcome: "completed",
      },
    );
    expect(posted).toHaveLength(1);
    const statements = counter.calls.reduce(
      (sum, { sql }) => sum + sql.length,
      0,
    );
    expect(statements, `${statements} statements`).toBeLessThanOrEqual(
      BOUND_TURN_STATEMENTS,
    );
  });
});
