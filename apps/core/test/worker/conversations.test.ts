import { env } from "cloudflare:test";
import {
  type ProjectId,
  ProjectRepository,
  type ThreadId,
  ThreadRepository,
  type UserId,
} from "@dx/domain";
import { Effect } from "effect";
import { beforeEach, describe, expect, it, vi } from "vitest";
import app from "../../src/app.js";
import {
  conversationThreadId,
  deleteConversationsOfThreads,
  recordConversationReply,
  sweepConversationMessages,
} from "../../src/conversations/receive.js";
import type { Bindings } from "../../src/http/types.js";
import {
  conversationReplyRunner,
  runProviderEvent,
} from "../../src/notifications/notifications.js";
import { buildZip } from "../../src/settings/plugins/bundles/zip-fixture.js";
import { deliveryAuthors } from "../../src/spaces/agent-prompt.js";
import {
  TEST_CONFIG_ENCRYPTION_KEYS,
  TEST_RUNNER_PROFILE_CATALOG,
} from "../../src/testing/bindings.js";
import { tombstonedThreads } from "../../src/thread-deletion/thread-selection.js";
import { CONTRIBUTE_WITHOUT_END } from "../../src/thread-sharing/access.js";
import {
  ownerWorkspaceId,
  shareChannelThread,
} from "../../src/thread-sharing/service.js";
import { ownerPrincipal } from "../../src/threads/owner-principal.js";
import { Threads, withThreads } from "../../src/threads/threads.js";
import { countD1Calls } from "./d1-call-counter.js";
import { project, thread } from "./fixtures.js";
import { growingTableScans } from "./query-plans.js";
import { runRepositories } from "./runtime.js";

/**
 * `ctx.conversations.receive` (wiki/plugin-api-design.md, "Channels: notify
 * and conversations"), end to end: a chat plugin that declares a kind with
 * `receive: true` runs on a real Dynamic Worker, its direct trigger plays
 * the chat service's event delivery, and Core binds conversations and
 * writes Threads in real D1. Only Flue is a stand-in, recording each
 * message its agents admit.
 *
 * Ways it could fail, each covered below:
 * - a mention opens no Thread, or one someone other than the linked sender
 *   owns, or a reply without a mention opens a second Thread;
 * - a reply without a mention does not reach the bound Thread;
 * - the chat service delivering one message twice (a retry, or the
 *   `message` and `app_mention` twins of one mention) posts it twice, or the
 *   twin that arrives first without `start` swallows the key so the mention
 *   never opens the Thread;
 * - an unlinked sender's message is stored, or reaches a Thread;
 * - a link another install made for the same outside identity is used, so
 *   one plugin speaks as a person who linked through another;
 * - someone other than the Thread's owner posts into it;
 * - a sender starts conversations past the hourly rate, or a refused call
 *   still spends the other rates or writes a row;
 * - a message dx accepted is lost when its delivery after the answer never
 *   ran, or delivered twice by the cron;
 * - a message reaches an archived Thread, or someone who may not post
 *   learns the Thread exists from the answer: a closed Thread's link, or
 *   the Thread of a key another sender's message used;
 * - a plugin opens a Thread in a Project of another workspace the sender
 *   belongs to, or of someone else;
 * - a Project the message names opens a Project of another workspace,
 *   of another person, or a deleted one; a name that matches several picks
 *   one, or one that matches none opens a Thread with no Project; the
 *   channel's Project wins over the named one; a later message in the
 *   conversation moves its Thread to another Project, or is refused for
 *   naming one; a name's `%` or `_` matches any text;
 * - an @dx in a bound conversation, or an unlinked stranger, spends the
 *   rates of real starts and messages;
 * - messages the cron cannot deliver hold back the rest, or one that can
 *   never be delivered is retried for an hour;
 * - the sender edits a message from the conversation in dx, waiting or
 *   read, and the agent answers the new text in the conversation, under a
 *   message there that says something else.
 *
 * The artifact of a run is the D1 rows each case asserts and the messages
 * Flue admitted, in order.
 */

const flue = vi.hoisted(() => ({
  agents: new Set<string>(),
  /** Admitted deliveries in order: "<threadId> <kind>: <body>". */
  admitted: [] as string[],
  keys: new Set<string>(),
  /** Threads whose agent answers 503: a post retries. */
  down: new Set<string>(),
  /** Each Thread's messages waiting for its agent, as Flue lists them. */
  queued: new Map<
    string,
    Array<{ submissionId: string; body: string; acceptedAt: string }>
  >(),
  /** Flue calls that change a Thread's messages: stop, rewind, replace. */
  changed: [] as string[],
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
      if (flue.down.has(threadId))
        return new Response("unavailable", { status: 503 });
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
    listQueuedThreadMessages: async (threadId: string) =>
      flue.queued.get(threadId) ?? [],
    replaceQueuedThreadMessage: async (threadId: string) => {
      flue.changed.push(`${threadId} replace`);
      return { replaced: true };
    },
    stopThreadAgent: async (threadId: string) => {
      flue.changed.push(`${threadId} stop`);
    },
    rewindThreadAgent: async (threadId: string) => {
      flue.changed.push(`${threadId} rewind`);
      return new Response(null, { status: 200 });
    },
    readThreadAgent: async (threadId: string) =>
      flue.agents.has(threadId)
        ? Response.json({ messages: [{ id: "m1" }], settlements: [] })
        : new Response(null, { status: 404 }),
  };
});

const origin = "http://dx.test";
const bindings: Bindings = {
  DB: env.DB,
  AI: { run: async () => ({}) } as unknown as Ai,
  LOADER: (env as unknown as { LOADER: WorkerLoader }).LOADER,
  DX_ENV: "local",
  DX_AUTH_URL: origin,
  DX_AUTH_TRUSTED_ORIGINS: origin,
  DX_CONFIG_ENCRYPTION_KEYS: TEST_CONFIG_ENCRYPTION_KEYS,
  DX_RUNNER_PROFILE_CATALOG: TEST_RUNNER_PROFILE_CATALOG,
  BETTER_AUTH_SECRET: "conversations-secret-000000000000000",
  BYOK_CREDENTIAL_COORDINATOR: env.BYOK_CREDENTIAL_COORDINATOR,
  PLUGIN_TRIGGER_DELIVERY: env.PLUGIN_TRIGGER_DELIVERY,
};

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
        password: "conversations-password-123",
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

const workspace = async (
  members: ReadonlyArray<readonly [Person, "owner" | "admin" | "member"]>,
) => {
  const id = `org_${crypto.randomUUID()}`;
  const slug = `acme-${crypto.randomUUID().slice(0, 8)}`;
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, 'Acme', ?, 1)",
    ).bind(id, slug),
    ...members.map(([person, role]) =>
      env.DB.prepare(
        "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, 1)",
      ).bind(`mem_${crypto.randomUUID()}`, id, person.userId, role),
    ),
  ]);
  return { id, slug };
};

/**
 * A chat plugin whose kind brings messages in. Its `events` trigger plays
 * the chat service's event delivery: the body is the input of one
 * `ctx.conversations.receive` call, and the answer, or the refusal, is the
 * trigger's reply.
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
            permissions: {},
          },
        },
      }),
    },
    {
      name: "dev.dxcode/index.js",
      content: `export default (dx) => {
  dx.on("notification.deliver", async () => ({ accepted: true }));
  dx.on("conversation.reply", async () => ({ accepted: true }));
  dx.on("trigger.request", async (event, ctx) => {
    try {
      return {
        status: 200,
        body: await ctx.conversations.receive(JSON.parse(event.body || "{}")),
      };
    } catch (error) {
      return { status: 400, body: { refused: error.code, message: String(error.message) } };
    }
  });
};`,
    },
  ]);

const installAt = async (person: Person, base: string, zip: Uint8Array) => {
  const send = (path: string) =>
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
  const preview = await send(`${base}/preview?name=p.zip`);
  expect(preview.status).toBe(200);
  const { data } = await preview.json<{ data: { integrity: string } }>();
  const installed = await send(
    `${base}?name=p.zip&integrity=${data.integrity}`,
  );
  expect(installed.status, await installed.clone().text()).toBe(201);
  return (await installed.json<{ data: { id: string } }>()).data.id;
};

/** Links an outside identity to a person through one install. */
const link = (person: Person, pluginId: string, externalId: string) =>
  env.DB.prepare(
    // A link the person confirmed on dx's screen: only such a link names a
    // sender.
    `INSERT INTO linked_account (user_id, plugin_id, kind, external_id, label, linked_at, confirmed_at)
     VALUES (?1, ?2, 'chat', ?3, NULL, ?4, ?4)`,
  )
    .bind(person.userId, pluginId, externalId, new Date().toISOString())
    .run();

/** The chat service delivers one message to the install's trigger. */
const deliver = async (pluginId: string, message: Record<string, unknown>) => {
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
      body: JSON.stringify({ kind: "chat", place: "channel", ...message }),
    },
    bindings,
  );
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  };
};

const rows = async (pluginId: string) =>
  (
    await env.DB.prepare(
      `SELECT key, thread_id, sender_user_id, text, state FROM channel_inbox
        WHERE plugin_id = ? ORDER BY received_at, key`,
    )
      .bind(pluginId)
      .all<Record<string, unknown>>()
  ).results;

const bindingsOf = async (pluginId: string) =>
  (
    await env.DB.prepare(
      `SELECT conversation, thread_id, owner_user_id, first_key FROM channel_thread
        WHERE plugin_id = ? ORDER BY created_at`,
    )
      .bind(pluginId)
      .all<Record<string, unknown>>()
  ).results;

/** The cron's handles, as scheduled.ts builds them. */
const handles = {
  db: env.DB,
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
  runReply: conversationReplyRunner({
    db: env.DB,
    runEvent: (provider, event, payload, timeoutMs) =>
      runProviderEvent(bindings, env.DB, provider, event, payload, timeoutMs),
  }),
};

const minuteAgo = () => new Date(Date.now() - 60_000).toISOString();

const rateCounts = async (pluginId: string) =>
  Object.fromEntries(
    (
      await env.DB.prepare(
        `SELECT rate, count(*) AS n FROM plugin_rate_admission
          WHERE plugin_id = ? GROUP BY rate`,
      )
        .bind(pluginId)
        .all<{ rate: string; n: number }>()
    ).results.map(({ rate, n }) => [rate, n]),
  );

const admittedIn = (threadId: unknown) =>
  flue.admitted.filter((line) => line.startsWith(`${String(threadId)} `));

/** Acme: Ada (owner) installed the chat plugin; Ada and Ben linked. */
const acme = async () => {
  const ada = await signUp("ada");
  const ben = await signUp("ben");
  const team = await workspace([
    [ada, "owner"],
    [ben, "member"],
  ]);
  const pluginId = await installAt(
    ada,
    `/v1/settings/workspaces/${team.slug}/plugin-bundles`,
    await chatZip(`com.example.chat-${crypto.randomUUID().slice(0, 8)}`),
  );
  await link(ada, pluginId, "T1:U42");
  await link(ben, pluginId, "T1:U43");
  return { ada, ben, team, pluginId };
};

beforeEach(() => {
  flue.admitted = [];
});

describe("conversations.receive", () => {
  it("opens a Thread the linked sender owns on a mention, and posts a reply without one into it as its sender", async () => {
    const { ada, ben, pluginId } = await acme();
    const mention = await deliver(pluginId, {
      conversation: "T1:C9:100.1",
      place: "direct",
      from: "T1:U42",
      key: "T1:C9:100.1",
      text: "@dx why did last night's deploy fail?",
      start: true,
    });
    expect(mention).toMatchObject({
      status: 200,
      body: { created: true, repeated: false },
    });
    const threadId = mention.body.threadId;
    expect(threadId).toBe(
      await conversationThreadId(pluginId, "chat", "T1:C9:100.1"),
    );
    expect(mention.body.url).toBe(`${origin}/threads/${String(threadId)}`);
    const thread = await env.DB.prepare(
      "SELECT owner_user_id, project_id, lifecycle_state FROM threads WHERE id = ?",
    )
      .bind(threadId)
      .first();
    expect(thread).toMatchObject({
      owner_user_id: ada.userId,
      lifecycle_state: "active",
    });
    await vi.waitFor(() =>
      expect(admittedIn(threadId)).toEqual([
        expect.stringMatching(
          / first: .*@dx why did last night's deploy fail\?$/s,
        ),
      ]),
    );

    // Ada replies in the same conversation without a mention.
    const reply = await deliver(pluginId, {
      conversation: "T1:C9:100.1",
      place: "direct",
      from: "T1:U42",
      key: "T1:C9:100.2",
      text: "check the migration step too",
    });
    expect(reply).toMatchObject({
      status: 200,
      body: { threadId, created: false, repeated: false },
    });
    expect(admittedIn(threadId)).toEqual([
      expect.stringMatching(
        / first: .*@dx why did last night's deploy fail\?$/s,
      ),
      expect.stringMatching(/ user: .*check the migration step too$/s),
    ]);
    // Delivered: the outbox keeps the key and drops the text.
    expect(await rows(pluginId)).toEqual([
      {
        key: "T1:C9:100.1",
        thread_id: threadId,
        sender_user_id: ada.userId,
        text: null,
        state: "delivered",
      },
      {
        key: "T1:C9:100.2",
        thread_id: threadId,
        sender_user_id: ada.userId,
        text: null,
        state: "delivered",
      },
    ]);
    expect(await bindingsOf(pluginId)).toEqual([
      {
        conversation: "T1:C9:100.1",
        thread_id: threadId,
        owner_user_id: ada.userId,
        first_key: "T1:C9:100.1",
      },
    ]);

    // A direct message's Thread is Ada's alone.
    expect(
      await env.DB.prepare(
        "SELECT workspace_access, shared_workspace_id FROM threads WHERE id = ?",
      )
        .bind(threadId)
        .first(),
    ).toEqual({ workspace_access: "none", shared_workspace_id: null });
    // Ben, linked too, may not post into it; nothing is kept.
    expect(
      await deliver(pluginId, {
        conversation: "T1:C9:100.1",
        place: "direct",
        from: "T1:U43",
        key: "T1:C9:100.3",
        text: "and the cache",
      }),
    ).toMatchObject({
      status: 200,
      body: { declined: "sender_not_allowed" },
    });
    expect(await rows(pluginId)).toHaveLength(2);
    expect(admittedIn(threadId)).toHaveLength(2);
    // Naming the key of Ada's message tells no one else her Thread: not Ben,
    // and not a sender nobody linked.
    expect(
      await deliver(pluginId, {
        conversation: "T1:C9:100.1",
        place: "direct",
        from: "T1:U43",
        key: "T1:C9:100.2",
        text: "check the migration step too",
      }),
    ).toEqual({ status: 200, body: { declined: "sender_not_allowed" } });
    expect(
      await deliver(pluginId, {
        conversation: "T1:C9:100.1",
        place: "direct",
        from: "T1:U99",
        key: "T1:C9:100.2",
        text: "check the migration step too",
      }),
    ).toMatchObject({ status: 200, body: { declined: "sender_not_linked" } });
    expect(admittedIn(threadId)).toHaveLength(2);
    expect(ben.userId).not.toBe(ada.userId);
  });

  it("posts one message for a key delivered three times, and for a mention whose twin without start arrived first", async () => {
    const { pluginId } = await acme();
    // The `message` twin of a mention arrives before its `app_mention`.
    const twin = {
      conversation: "T1:C9:200.1",
      from: "T1:U42",
      key: "T1:C9:200.1",
      text: "@dx look at the alerts",
    };
    expect(await deliver(pluginId, twin)).toMatchObject({
      status: 200,
      body: { ignored: "not_bound" },
    });
    expect(await rows(pluginId)).toEqual([]);
    expect(await bindingsOf(pluginId)).toEqual([]);
    const opened = await deliver(pluginId, { ...twin, start: true });
    expect(opened).toMatchObject({
      status: 200,
      body: { created: true, repeated: false },
    });
    const threadId = opened.body.threadId;
    // The twin again, and the mention retried.
    expect(await deliver(pluginId, twin)).toMatchObject({
      body: { threadId, created: false, repeated: true },
    });
    expect(await deliver(pluginId, { ...twin, start: true })).toMatchObject({
      body: { threadId, created: false, repeated: true },
    });

    // A reply, delivered three times.
    const reply = {
      conversation: "T1:C9:200.1",
      from: "T1:U42",
      key: "T1:C9:200.2",
      text: "only the payments ones",
    };
    const answers = [];
    for (let attempt = 0; attempt < 3; attempt += 1)
      answers.push((await deliver(pluginId, reply)).body);
    expect(answers).toEqual([
      expect.objectContaining({ threadId, repeated: false }),
      expect.objectContaining({ threadId, repeated: true }),
      expect.objectContaining({ threadId, repeated: true }),
    ]);
    await vi.waitFor(() => expect(admittedIn(threadId)).toHaveLength(2));
    expect(admittedIn(threadId)).toEqual([
      expect.stringMatching(/ first: .*@dx look at the alerts$/s),
      expect.stringMatching(/ user: .*only the payments ones$/s),
    ]);
    expect(await rows(pluginId)).toHaveLength(2);
    // Repeats and ignored messages give their rates back.
    const counted = await env.DB.prepare(
      `SELECT rate, count(*) AS n FROM plugin_rate_admission
        WHERE plugin_id = ? GROUP BY rate ORDER BY rate`,
    )
      .bind(pluginId)
      .all();
    expect(counted.results).toEqual([
      { rate: "conversation-install", n: 2 },
      { rate: "conversation-messages", n: 2 },
      { rate: "conversation-starts", n: 1 },
    ]);
  });

  it("takes null in an optional field as left out", async () => {
    const { pluginId } = await acme();
    // Plugin code writes `projectId: null` for "no Project".
    const opened = await deliver(pluginId, {
      conversation: "T1:C9:250.1",
      from: "T1:U42",
      key: "T1:C9:250.1",
      text: "@dx no Project",
      start: true,
      projectId: null,
    });
    expect(opened).toMatchObject({ status: 200, body: { created: true } });
    // A text over the table's limit is refused before the binding runs.
    expect(
      await deliver(pluginId, {
        conversation: "T1:C9:250.1",
        from: "T1:U42",
        key: "T1:C9:250.2",
        text: "x".repeat(30_001),
      }),
    ).toMatchObject({ status: 400, body: { refused: "too_large" } });
  });

  it("declines an unlinked sender with a link to connect and stores nothing", async () => {
    const { pluginId } = await acme();
    const answer = await deliver(pluginId, {
      conversation: "T1:C9:300.1",
      from: "T1:U99",
      key: "T1:C9:300.1",
      text: "@dx hello",
      start: true,
    });
    expect(answer).toEqual({
      status: 200,
      body: {
        declined: "sender_not_linked",
        linkUrl: `${origin}/settings/integrations?connect=chat&plugin=${encodeURIComponent(pluginId)}`,
      },
    });
    expect(await rows(pluginId)).toEqual([]);
    expect(await bindingsOf(pluginId)).toEqual([]);
    expect(flue.admitted).toEqual([]);
    // A stranger spends none of the install's, the conversation's, or a
    // sender's budget.
    expect(await rateCounts(pluginId)).toEqual({});
  });

  it("never acts on a link another install made for the same identity", async () => {
    const { ada, ben, pluginId } = await acme();
    // Ben's own chat plugin also linked T1:U42, to Ben, and T1:U77 to him.
    const bensId = await installAt(
      ben,
      "/v1/settings/personal/plugin-bundles",
      await chatZip(`com.example.chat-${crypto.randomUUID().slice(0, 8)}`),
    );
    await link(ben, bensId, "T1:U42");
    // Cat links T1:U77 through Acme's install only.
    const cat = await signUp("cat");
    await env.DB.prepare(
      "INSERT INTO member (id, organizationId, userId, role, createdAt) SELECT ?, organizationId, ?, 'member', 1 FROM member WHERE userId = ? LIMIT 1",
    )
      .bind(`mem_${crypto.randomUUID()}`, cat.userId, ada.userId)
      .run();
    await link(cat, pluginId, "T1:U77");

    // Acme's install: T1:U42 is Ada, whatever Ben's plugin linked.
    const acmeAnswer = await deliver(pluginId, {
      conversation: "T1:C9:400.1",
      from: "T1:U42",
      key: "T1:C9:400.1",
      text: "@dx in Acme",
      start: true,
    });
    expect(acmeAnswer.body).toMatchObject({ created: true });
    // Ben's install: T1:U42 is Ben, in a Thread of his own.
    const bensAnswer = await deliver(bensId, {
      conversation: "T1:C9:400.1",
      from: "T1:U42",
      key: "T1:C9:400.1",
      text: "@dx in Ben's",
      start: true,
    });
    expect(bensAnswer.body).toMatchObject({ created: true });
    expect(bensAnswer.body.threadId).not.toBe(acmeAnswer.body.threadId);
    const owners = await env.DB.prepare(
      "SELECT id, owner_user_id FROM threads WHERE id IN (?, ?)",
    )
      .bind(acmeAnswer.body.threadId, bensAnswer.body.threadId)
      .all<{ id: string; owner_user_id: string }>();
    expect(
      Object.fromEntries(
        owners.results.map((row) => [row.id, row.owner_user_id]),
      ),
    ).toEqual({
      [String(acmeAnswer.body.threadId)]: ada.userId,
      [String(bensAnswer.body.threadId)]: ben.userId,
    });
    // Cat's link through Acme's install does not reach Ben's install.
    expect(
      await deliver(bensId, {
        conversation: "T1:C9:401.1",
        from: "T1:U77",
        key: "T1:C9:401.1",
        text: "@dx hi",
        start: true,
      }),
    ).toMatchObject({ body: { declined: "sender_not_linked" } });
    expect(await rows(bensId)).toHaveLength(1);

    // A kind the plugin does not declare with `receive` is refused.
    const quiet = await deliver(pluginId, {
      kind: "other",
      conversation: "T1:C9:402.1",
      from: "T1:U42",
      key: "T1:C9:402.1",
      text: "@dx",
      start: true,
    });
    expect(quiet).toMatchObject({
      status: 400,
      body: { refused: "not_granted" },
    });
  });

  it("refuses a sender's 21st start in an hour and spends nothing on the refused call", async () => {
    const { pluginId } = await acme();
    const minuteAgo = new Date(Date.now() - 60_000).toISOString();
    await env.DB.batch(
      Array.from({ length: 20 }, (_, index) =>
        env.DB.prepare(
          `INSERT INTO plugin_rate_admission (id, plugin_id, rate, subject, admitted_at)
           VALUES (?, ?, 'conversation-starts', 'T1:U42', ?)`,
        ).bind(`prl_seed_${crypto.randomUUID()}_${index}`, pluginId, minuteAgo),
      ),
    );
    const refused = await deliver(pluginId, {
      conversation: "T1:C9:500.1",
      from: "T1:U42",
      key: "T1:C9:500.1",
      text: "@dx once more",
      start: true,
    });
    expect(refused).toEqual({
      status: 400,
      body: {
        refused: "rate_limited",
        message: "One sender starts at most 20 conversations an hour.",
      },
    });
    expect(await rows(pluginId)).toEqual([]);
    expect(await bindingsOf(pluginId)).toEqual([]);
    const others = await env.DB.prepare(
      `SELECT count(*) AS n FROM plugin_rate_admission
        WHERE plugin_id = ? AND rate <> 'conversation-starts'`,
    )
      .bind(pluginId)
      .first<{ n: number }>();
    expect(others?.n).toBe(0);
    // Another sender still starts one.
    expect(
      await deliver(pluginId, {
        conversation: "T1:C9:500.2",
        from: "T1:U43",
        key: "T1:C9:500.2",
        text: "@dx mine",
        start: true,
      }),
    ).toMatchObject({ status: 200, body: { created: true } });
  });

  it("delivers, once, an accepted message whose delivery never ran, from the cron", async () => {
    const { ada, pluginId } = await acme();
    // The isolate died between the answer and the open: the binding and its
    // opening message are written, the Thread is not.
    const threadId = await conversationThreadId(
      pluginId,
      "chat",
      "T1:C9:600.1",
    );
    const twoMinutesAgo = new Date(Date.now() - 120_000).toISOString();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO channel_thread
           (plugin_id, kind, conversation, thread_id, place, owner_user_id, first_key, project_id, created_at)
         VALUES (?, 'chat', 'T1:C9:600.1', ?, 'channel', ?, 'T1:C9:600.1', NULL, ?)`,
      ).bind(pluginId, threadId, ada.userId, twoMinutesAgo),
      env.DB.prepare(
        `INSERT INTO channel_inbox
           (plugin_id, key, thread_id, sender_user_id, text, state, received_at, next_attempt_at)
         VALUES (?1, 'T1:C9:600.1', ?2, ?3, '@dx is the queue stuck?', 'accepted', ?4, ?5),
                (?1, 'T1:C9:600.2', ?2, ?3, 'the EU one', 'accepted', ?4, ?5)`,
      ).bind(pluginId, threadId, ada.userId, twoMinutesAgo, minuteAgo()),
    ]);
    expect(await sweepConversationMessages(handles)).toEqual({
      due: 2,
      delivered: 2,
    });
    await vi.waitFor(() => expect(admittedIn(threadId)).toHaveLength(2));
    expect(admittedIn(threadId)).toEqual([
      expect.stringMatching(/ first: .*@dx is the queue stuck\?$/s),
      expect.stringMatching(/ user: .*the EU one$/s),
    ]);
    expect(
      await env.DB.prepare("SELECT owner_user_id FROM threads WHERE id = ?")
        .bind(threadId)
        .first(),
    ).toEqual({ owner_user_id: ada.userId });
    // The next run finds nothing left, and the same key is a repeat.
    expect(await sweepConversationMessages(handles)).toEqual({
      due: 0,
      delivered: 0,
    });
    expect(
      await deliver(pluginId, {
        conversation: "T1:C9:600.1",
        from: "T1:U42",
        key: "T1:C9:600.2",
        text: "the EU one",
      }),
    ).toMatchObject({ body: { threadId, repeated: true } });
    expect(admittedIn(threadId)).toHaveLength(2);
    expect((await rows(pluginId)).map(({ state }) => state)).toEqual([
      "delivered",
      "delivered",
    ]);
    // An hour on, a message still undelivered is given up.
    await env.DB.prepare(
      `INSERT INTO channel_inbox
         (plugin_id, key, thread_id, sender_user_id, text, state, received_at, next_attempt_at)
       VALUES (?1, 'T1:C9:600.3', 'thr_missing', ?2, 'lost', 'accepted', ?3, ?3)`,
    )
      .bind(
        pluginId,
        ada.userId,
        new Date(Date.now() - 3_700_000).toISOString(),
      )
      .run();
    await sweepConversationMessages(handles);
    expect(
      await env.DB.prepare(
        "SELECT state, text FROM channel_inbox WHERE plugin_id = ? AND key = 'T1:C9:600.3'",
      )
        .bind(pluginId)
        .first(),
    ).toEqual({ state: "failed", text: null });
  });

  it("declines a message for an archived bound Thread", async () => {
    const { pluginId } = await acme();
    const opened = await deliver(pluginId, {
      conversation: "T1:C9:700.1",
      place: "direct",
      from: "T1:U42",
      key: "T1:C9:700.1",
      text: "@dx start",
      start: true,
    });
    const threadId = opened.body.threadId;
    await env.DB.prepare(
      "UPDATE threads SET lifecycle_state = 'archived' WHERE id = ?",
    )
      .bind(threadId)
      .run();
    expect(
      await deliver(pluginId, {
        conversation: "T1:C9:700.1",
        place: "direct",
        from: "T1:U42",
        key: "T1:C9:700.2",
        text: "still there?",
      }),
    ).toEqual({
      status: 200,
      body: {
        declined: "thread_closed",
        url: `${origin}/threads/${String(threadId)}`,
      },
    });
    // Ben may not post into it: he hears that, not that it is closed.
    expect(
      await deliver(pluginId, {
        conversation: "T1:C9:700.1",
        place: "direct",
        from: "T1:U43",
        key: "T1:C9:700.3",
        text: "me too",
      }),
    ).toEqual({ status: 200, body: { declined: "sender_not_allowed" } });
    expect(await rows(pluginId)).toHaveLength(1);
    await vi.waitFor(() => expect(admittedIn(threadId)).toHaveLength(1));
  });

  it("counts a start only when it opens a Thread", async () => {
    const { pluginId } = await acme();
    const first = {
      conversation: "T1:C9:800.1",
      from: "T1:U42",
      text: "@dx look",
      start: true,
    };
    expect(
      await deliver(pluginId, { ...first, key: "T1:C9:800.1" }),
    ).toMatchObject({ body: { created: true } });
    // Another @dx in the same Slack thread is a message, not a start.
    expect(
      await deliver(pluginId, {
        ...first,
        key: "T1:C9:800.2",
        text: "@dx and now?",
      }),
    ).toMatchObject({ body: { created: false, repeated: false } });
    expect(await rateCounts(pluginId)).toEqual({
      "conversation-install": 2,
      "conversation-messages": 2,
      "conversation-starts": 1,
    });
  });

  it("opens a Thread only in a Project of the install's workspace", async () => {
    const { ada, team, pluginId } = await acme();
    // A Project of Beta, another workspace (a person belongs to one at a
    // time, so Ada's own Project there is left from before she moved), and
    // Ada's personal Project: Acme's plugin reaches neither.
    const beta = await workspace([[await signUp("bea"), "owner"]]);
    const project = async (workspaceId: string | null) => {
      const id = `prj_${crypto.randomUUID()}`;
      const at = new Date().toISOString();
      await env.DB.prepare(
        `INSERT INTO projects (id, owner_user_id, workspace_id, name, runner_profile_id, created_at, updated_at)
         VALUES (?, ?, ?, 'P', 'a1.medium', ?, ?)`,
      )
        .bind(id, ada.userId, workspaceId, at, at)
        .run();
      return id;
    };
    // The install's workspace, as dx recorded it.
    const acmeWorkspace = (
      await env.DB.prepare("SELECT target_id FROM trusted_plugin WHERE id = ?")
        .bind(pluginId)
        .first<{ target_id: string }>()
    )?.target_id;
    expect(acmeWorkspace).toBe(team.id);
    for (const projectId of [await project(beta.id), await project(null)])
      expect(
        await deliver(pluginId, {
          conversation: `T1:C9:900.${projectId}`,
          from: "T1:U42",
          key: `T1:C9:900.${projectId}`,
          text: "@dx here",
          start: true,
          projectId,
        }),
      ).toEqual({ status: 200, body: { declined: "project_not_reachable" } });
    expect(await bindingsOf(pluginId)).toEqual([]);
    expect(await rows(pluginId)).toEqual([]);
    const acmeProject = await project(acmeWorkspace ?? "");
    const opened = await deliver(pluginId, {
      conversation: "T1:C9:900.2",
      from: "T1:U42",
      key: "T1:C9:900.2",
      text: "@dx here",
      start: true,
      projectId: acmeProject,
    });
    expect(opened).toMatchObject({ status: 200, body: { created: true } });
    expect(
      await env.DB.prepare("SELECT project_id FROM threads WHERE id = ?")
        .bind(opened.body.threadId)
        .first(),
    ).toEqual({ project_id: acmeProject });
  });

  it("opens a Thread in the Project the opening message names, among those the install reaches and the sender may open", async () => {
    const { ada, ben, team, pluginId } = await acme();
    const at = new Date().toISOString();
    const named = async (
      name: string,
      workspaceId: string | null,
      owner: Person = ada,
    ) => {
      const id = `prj_${crypto.randomUUID()}`;
      await env.DB.prepare(
        `INSERT INTO projects (id, owner_user_id, workspace_id, name, runner_profile_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'a1.medium', ?, ?)`,
      )
        .bind(id, owner.userId, workspaceId, name, at, at)
        .run();
      return id;
    };
    const apiServer = await named("api-server", team.id);
    const web = await named("web", team.id, ben);
    const webSite = await named("web-site", team.id);
    await named("app_v2", team.id);
    const gone = await named("old-docs", team.id);
    await env.DB.prepare("UPDATE projects SET deleted_at = ? WHERE id = ?")
      .bind(at, gone)
      .run();
    // dx's own placeholder that holds Threads with no Project.
    await named("No Project", team.id);
    for (let index = 1; index <= 12; index += 1)
      await named(`svc-${String(index).padStart(2, "0")}`, team.id);
    // Beta's Project and Ada's private one: Acme's install reaches neither.
    const beta = await workspace([[await signUp("bea"), "owner"]]);
    await named("beta-only", beta.id);
    await named("mine", null);
    const projectOf = async (threadId: unknown) =>
      (
        await env.DB.prepare("SELECT project_id FROM threads WHERE id = ?")
          .bind(threadId)
          .first<{ project_id: string }>()
      )?.project_id;
    const mention = (conversation: string, projectName: string) =>
      deliver(pluginId, {
        conversation,
        from: "T1:U42",
        key: `${conversation}:1`,
        text: "@dx fix the flaky test",
        start: true,
        // The channel's Project, which the named one wins over.
        projectId: apiServer,
        projectName,
      });

    // An equal name, ignoring case, wins over names containing it, and
    // over the channel's Project. Ben created web; Ada, a member, opens it.
    const opened = await mention("T1:C9:950.1", "WEB");
    expect(opened).toMatchObject({ status: 200, body: { created: true } });
    expect(await projectOf(opened.body.threadId)).toBe(web);
    // One name containing it.
    const site = await mention("T1:C9:950.2", "site");
    expect(site).toMatchObject({ status: 200, body: { created: true } });
    expect(await projectOf(site.body.threadId)).toBe(webSite);
    // Several: the names, in order, and at most ten of them.
    expect(await mention("T1:C9:950.3", "we")).toEqual({
      status: 200,
      body: { declined: "project_ambiguous", matches: ["web", "web-site"] },
    });
    const many = await mention("T1:C9:950.4", "svc");
    expect(many.body).toEqual({
      declined: "project_ambiguous",
      matches: [
        "svc-01",
        "svc-02",
        "svc-03",
        "svc-04",
        "svc-05",
        "svc-06",
        "svc-07",
        "svc-08",
        "svc-09",
        "svc-10",
      ],
    });
    // None: another workspace's, Ada's private one, a deleted one, dx's
    // "No Project" by its name or a part of it, and wildcards, which match
    // only themselves.
    for (const [index, name] of [
      "No Project",
      "proj",
      "beta-only",
      "mine",
      "old-docs",
      "docs",
      "%",
      "app%v2",
      "ap_",
    ].entries())
      expect(await mention(`T1:C9:951.${index}`, name)).toEqual({
        status: 200,
        body: { declined: "project_not_found", matches: [] },
      });
    // `_` is literal: "ap_" matched neither api-server nor app_v2 above.
    expect(
      await deliver(pluginId, {
        conversation: "T1:C9:952.1",
        from: "T1:U42",
        key: "T1:C9:952.1:1",
        text: "@dx here",
        start: true,
        projectName: "app_",
      }),
    ).toMatchObject({ body: { created: true } });
    // Nothing is kept for a declined message: the same key opens a Thread
    // once the name is right.
    const retried = await mention("T1:C9:950.3", "web-site");
    expect(retried).toMatchObject({ body: { created: true } });
    expect(await projectOf(retried.body.threadId)).toBe(webSite);
    expect(
      (await bindingsOf(pluginId))
        .map(({ conversation }) => String(conversation))
        .sort(),
    ).toEqual(["T1:C9:950.1", "T1:C9:950.2", "T1:C9:950.3", "T1:C9:952.1"]);

    // A later message in the conversation, naming another Project or none
    // that exists, goes into the same Thread, whose Project stays.
    for (const [index, projectName] of ["api-server", "nothing"].entries()) {
      const later = await deliver(pluginId, {
        conversation: "T1:C9:950.1",
        from: "T1:U43",
        key: `T1:C9:950.1:${index + 2}`,
        text: "@dx and the other one",
        start: true,
        projectName,
      });
      expect(later).toMatchObject({
        status: 200,
        body: { threadId: opened.body.threadId, created: false },
      });
    }
    expect(await projectOf(opened.body.threadId)).toBe(web);

    // A personal install reaches only the sender's private Projects.
    const own = await installAt(
      ada,
      "/v1/settings/personal/plugin-bundles",
      await chatZip(`com.example.chat-${crypto.randomUUID().slice(0, 8)}`),
    );
    await link(ada, own, "T1:U42");
    const personal = (conversation: string, projectName: string) =>
      deliver(own, {
        conversation,
        from: "T1:U42",
        key: conversation,
        text: "@dx mine",
        start: true,
        projectName,
      });
    expect((await personal("T2:C1:1.1", "web")).body).toEqual({
      declined: "project_not_found",
      matches: [],
    });
    const mine = await personal("T2:C1:1.2", "MINE");
    expect(mine).toMatchObject({ body: { created: true } });
    expect(
      (
        await env.DB.prepare(
          "SELECT p.name FROM threads t JOIN projects p ON p.id = t.project_id WHERE t.id = ?",
        )
          .bind(mine.body.threadId)
          .first<{ name: string }>()
      )?.name,
    ).toBe("mine");
    // Ben may not open Ada's private Project through his own install.
    const bens = await installAt(
      ben,
      "/v1/settings/personal/plugin-bundles",
      await chatZip(`com.example.chat-${crypto.randomUUID().slice(0, 8)}`),
    );
    await link(ben, bens, "T1:U43");
    expect(
      (
        await deliver(bens, {
          conversation: "T3:C1:1.1",
          from: "T1:U43",
          key: "T3:C1:1.1",
          text: "@dx",
          start: true,
          projectName: "mine",
        })
      ).body,
    ).toEqual({ declined: "project_not_found", matches: [] });
  });

  it("lets a direct message name the sender's private Project as well as the workspace's; a channel names only the workspace's", async () => {
    const { ada, ben, team, pluginId } = await acme();
    const at = new Date().toISOString();
    const named = async (
      name: string,
      workspaceId: string | null,
      owner: Person = ada,
    ) => {
      const id = `prj_${crypto.randomUUID()}`;
      await env.DB.prepare(
        `INSERT INTO projects (id, owner_user_id, workspace_id, name, runner_profile_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'a1.medium', ?, ?)`,
      )
        .bind(id, owner.userId, workspaceId, name, at, at)
        .run();
      return id;
    };
    // Ada's private Projects, Ben's private one, and the workspace's.
    const dx = await named("dx", null);
    const adaShared = await named("both", null);
    const teamShared = await named("both", team.id);
    const web = await named("web", team.id);
    await named("web-notes", null);
    await named("web-app", team.id);
    const adaNotes = await named("notes-x", null);
    const teamNotes = await named("notes-x", team.id);
    await named("bens-own", null, ben);
    const projectOf = async (threadId: unknown) =>
      (
        await env.DB.prepare("SELECT project_id FROM threads WHERE id = ?")
          .bind(threadId)
          .first<{ project_id: string }>()
      )?.project_id;
    const send = (
      place: "direct" | "channel",
      conversation: string,
      projectName: string,
    ) =>
      deliver(pluginId, {
        conversation,
        from: "T1:U42",
        key: conversation,
        text: "@dx research memory",
        start: true,
        place,
        projectName,
      });

    // A DM opens in Ada's private Project, as her own Thread, shared with
    // no one.
    const direct = await send("direct", "T1:D1:1.1", "dx");
    expect(direct).toMatchObject({ status: 200, body: { created: true } });
    expect(await projectOf(direct.body.threadId)).toBe(dx);
    expect(
      await env.DB.prepare(
        `SELECT t.owner_user_id, t.workspace_access, t.shared_workspace_id,
                b.shared_workspace_id AS binding_workspace
           FROM threads t JOIN channel_thread b ON b.thread_id = t.id
          WHERE t.id = ?`,
      )
        .bind(direct.body.threadId)
        .first(),
    ).toEqual({
      owner_user_id: ada.userId,
      workspace_access: "none",
      shared_workspace_id: null,
      binding_workspace: null,
    });
    // A deleted private Project is not found from a DM.
    const gone = await named("gone-mine", null);
    await env.DB.prepare("UPDATE projects SET deleted_at = ? WHERE id = ?")
      .bind(at, gone)
      .run();
    expect((await send("direct", "T1:D1:1.9", "gone-mine")).body).toEqual({
      declined: "project_not_found",
      matches: [],
    });
    // The same name in a channel: the workspace's Projects only.
    expect((await send("channel", "T1:C1:1.1", "dx")).body).toEqual({
      declined: "project_not_found",
      matches: [],
    });
    // One name in both sets: the sender's own in a DM (the architecture
    // Thread's decision of 12-04), the workspace's in a channel.
    const own = await send("direct", "T1:D1:1.2", "BOTH");
    expect(own).toMatchObject({ status: 200, body: { created: true } });
    expect(await projectOf(own.body.threadId)).toBe(adaShared);
    const channel = await send("channel", "T1:C1:1.2", "both");
    expect(channel).toMatchObject({ body: { created: true } });
    expect(await projectOf(channel.body.threadId)).toBe(teamShared);
    expect(await projectOf(channel.body.threadId)).not.toBe(adaShared);
    // An equal name in either set wins over names containing it in both.
    const exact = await send("direct", "T1:D1:1.3", "WEB");
    expect(exact).toMatchObject({ body: { created: true } });
    expect(await projectOf(exact.body.threadId)).toBe(web);
    // Names containing it, from both sets, in name order, names only; a
    // name both sets have is listed once, since naming it opens Ada's.
    expect((await send("direct", "T1:D1:1.4", "web-")).body).toEqual({
      declined: "project_ambiguous",
      matches: ["web-app", "web-notes"],
    });
    expect((await send("direct", "T1:D1:1.6", "notes")).body).toEqual({
      declined: "project_ambiguous",
      matches: ["notes-x", "web-notes"],
    });
    const ownNotes = await send("direct", "T1:D1:1.8", "notes-x");
    expect(ownNotes).toMatchObject({ body: { created: true } });
    expect(await projectOf(ownNotes.body.threadId)).toBe(adaNotes);
    // A channel looks among the workspace's alone: one match, which opens.
    const notes = await send("channel", "T1:C1:1.6", "notes");
    expect(notes).toMatchObject({ body: { created: true } });
    expect(await projectOf(notes.body.threadId)).toBe(teamNotes);
    // Its ambiguous names stay plain: they are all the workspace's.
    expect((await send("channel", "T1:C1:1.7", "b")).body).toEqual({
      declined: "project_ambiguous",
      matches: ["both", "web", "web-app"],
    });
    // Another person's private Project stays out of reach in a DM.
    expect((await send("direct", "T1:D1:1.5", "bens-own")).body).toEqual({
      declined: "project_not_found",
      matches: [],
    });
  });

  it("looks a Project name up through indexes, reading no whole table", async () => {
    const { projectsNamed } = await import("../../src/projects/access.js");
    const counter = countD1Calls(env.DB);
    for (const [workspaceId, privateToo] of [
      ["org_1", false],
      [null, false],
      ["org_1", true],
    ] as const)
      await projectsNamed(counter.db, {
        userId: "usr_1",
        workspaceId,
        privateToo,
        name: "web",
        limit: 11,
      });
    expect(
      await growingTableScans(
        env.DB,
        counter.calls.flatMap(({ source }) => source),
      ),
    ).toEqual([]);
  });

  it("puts off messages the cron cannot deliver, and fails one that can never open its Thread", async () => {
    const { ada, pluginId } = await acme();
    const opened = await deliver(pluginId, {
      conversation: "T1:C9:950.1",
      from: "T1:U42",
      key: "T1:C9:950.1",
      text: "@dx start",
      start: true,
    });
    const threadId = String(opened.body.threadId);
    // Its agent stops answering, and 50 replies wait.
    flue.down.add(threadId);
    const twoMinutesAgo = new Date(Date.now() - 120_000).toISOString();
    await env.DB.batch(
      Array.from({ length: 50 }, (_, index) =>
        env.DB.prepare(
          `INSERT INTO channel_inbox
             (plugin_id, key, thread_id, sender_user_id, text, state, received_at, next_attempt_at)
           VALUES (?, ?, ?, ?, 'stuck', 'accepted', ?, ?)`,
        ).bind(
          pluginId,
          `T1:C9:950.${index + 2}`,
          threadId,
          ada.userId,
          twoMinutesAgo,
          minuteAgo(),
        ),
      ),
    );
    // A later conversation whose isolate died before its open; its Project
    // is gone, so it can never open.
    const lostThread = await conversationThreadId(
      pluginId,
      "chat",
      "T1:C9:960.1",
    );
    const later = new Date(Date.now() - 90_000).toISOString();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO channel_thread
           (plugin_id, kind, conversation, thread_id, place, owner_user_id, first_key, project_id, created_at)
         VALUES (?, 'chat', 'T1:C9:960.1', ?, 'channel', ?, 'T1:C9:960.1', 'prj_gone', ?)`,
      ).bind(pluginId, lostThread, ada.userId, later),
      env.DB.prepare(
        `INSERT INTO channel_inbox
           (plugin_id, key, thread_id, sender_user_id, text, state, received_at, next_attempt_at)
         VALUES (?, 'T1:C9:960.1', ?, ?, '@dx gone', 'accepted', ?, ?)`,
      ).bind(
        pluginId,
        lostThread,
        ada.userId,
        later,
        new Date(Date.now() - 30_000).toISOString(),
      ),
    ]);
    const now = Date.now();
    // The first run tries the 50 that were due first; none delivers.
    expect(await sweepConversationMessages(handles, now)).toEqual({
      due: 50,
      delivered: 0,
    });
    // They wait now, so the next run reaches the one behind them.
    expect(await sweepConversationMessages(handles, now)).toEqual({
      due: 1,
      delivered: 0,
    });
    const state = (key: string) =>
      env.DB.prepare(
        "SELECT state, attempts FROM channel_inbox WHERE plugin_id = ? AND key = ?",
      )
        .bind(pluginId, key)
        .first();
    // An opening message that can never open its Thread ends the binding:
    // its row and the binding go, and the next mention starts anew.
    expect(await state("T1:C9:960.1")).toBeNull();
    expect(
      await env.DB.prepare(
        "SELECT count(*) AS n FROM channel_thread WHERE thread_id = ?",
      )
        .bind(lostThread)
        .first(),
    ).toEqual({ n: 0 });
    expect(await state("T1:C9:950.2")).toEqual({
      state: "accepted",
      attempts: 1,
    });
    // Once the agent answers and their turn comes, they arrive, once each.
    flue.down.delete(threadId);
    expect(await sweepConversationMessages(handles, now + 120_000)).toEqual({
      due: 50,
      delivered: 50,
    });
    expect(admittedIn(threadId)).toHaveLength(51);
  });
});

/**
 * Sharing for channel Threads (step 4, PR 3; decided 2026-12-02): a
 * Thread started from a channel is shared with the install's workspace for
 * Contribute, permanently, and a member's message from the channel passes
 * the same check a contributor's message in dx passes.
 *
 * Ways it could fail, each covered below:
 * - a channel Thread stays private, is shared for View only, or for
 *   Contribute that ends after 7 days, so replies are refused later;
 * - it is shared with a workspace other than the install's;
 * - another linked member's reply is refused, or posted as the owner;
 * - someone who left the workspace still posts through their old link;
 * - a direct message's Thread is shared, or takes a second sender;
 * - a personal install's channel Thread is shared with a workspace;
 * - a Thread in chat mode records a channel message as chat, so the person
 *   in the channel never gets an answer;
 * - a channel Thread with no Project cannot be read by a member.
 */
describe("channel Threads", () => {
  const sharingOf = (threadId: unknown) =>
    env.DB.prepare(
      `SELECT workspace_access, shared_workspace_id, contribute_until, visibility
         FROM threads WHERE id = ?`,
    )
      .bind(threadId)
      .first();

  const openIn = async (pluginId: string, conversation: string) => {
    const opened = await deliver(pluginId, {
      conversation,
      from: "T1:U42",
      key: `${conversation}:1`,
      text: "@dx why is the queue slow?",
      start: true,
    });
    expect(opened).toMatchObject({ status: 200, body: { created: true } });
    return opened.body.threadId as string;
  };

  it("share a channel mention's Thread with the install's workspace for Contribute, permanently, and post a member's reply as them", async () => {
    const { ada, ben, team, pluginId } = await acme();
    const threadId = await openIn(pluginId, "T1:C9:1000.1");
    expect(await sharingOf(threadId)).toEqual({
      workspace_access: "contribute",
      shared_workspace_id: team.id,
      contribute_until: CONTRIBUTE_WITHOUT_END,
      visibility: "workspace",
    });
    await vi.waitFor(() => expect(admittedIn(threadId)).toHaveLength(1));
    const reply = await deliver(pluginId, {
      conversation: "T1:C9:1000.1",
      from: "T1:U43",
      key: "T1:C9:1000.1:2",
      text: "check the migration step too",
    });
    expect(reply).toMatchObject({
      status: 200,
      body: { threadId, created: false, repeated: false },
    });
    expect(admittedIn(threadId)[1]).toMatch(
      new RegExp(
        ` user: <dx_message_author role="contributor" user_id="${ben.userId}"[^>]*/>\\s*check the migration step too$`,
        "s",
      ),
    );
    // The agent sees where each message came from: its reply goes there.
    expect(admittedIn(threadId)[0]).toContain(' channel="chat"');
    expect(admittedIn(threadId)[1]).toContain(' channel="chat"');
    expect(await rows(pluginId)).toContainEqual({
      key: "T1:C9:1000.1:2",
      thread_id: threadId,
      sender_user_id: ben.userId,
      text: null,
      state: "delivered",
    });
    // The Thread is still Ada's.
    expect(
      await env.DB.prepare("SELECT owner_user_id FROM threads WHERE id = ?")
        .bind(threadId)
        .first(),
    ).toEqual({ owner_user_id: ada.userId });
  });

  it("names a channel message's linked person as its author: the owner's and a teammate's Slack messages (decided 12-04: keep it for now)", async () => {
    const { ada, ben, pluginId } = await acme();
    const conversation = "T1:C9:1025.1";
    const threadId = await openIn(pluginId, conversation);
    await vi.waitFor(() => expect(admittedIn(threadId)).toHaveLength(1));
    // Each message as Flue admits it, through the real receive and admission.
    const said = async (from: string, key: number, text: string) => {
      await deliver(pluginId, {
        conversation,
        from,
        key: `${conversation}:${key}`,
        text,
      });
      await vi.waitFor(() => expect(admittedIn(threadId)).toHaveLength(key));
      return {
        kind: "user" as const,
        body: (admittedIn(threadId)[key - 1] ?? "").replace(
          /^\S+ (first|user): /,
          "",
        ),
      };
    };
    const opened = {
      kind: "user" as const,
      body: (admittedIn(threadId)[0] ?? "").replace(/^\S+ first: /, ""),
    };
    expect(opened.body).toContain(' channel="chat"');
    // Each Slack message, as the real receive admits it, names its linked
    // person, so a response acts for them (responseActor). The join itself
    // runs through real Flue in the lifecycle test response-actor.test.ts.
    expect(deliveryAuthors(opened).people).toEqual([ada.userId]);
    const asked = await said("T1:U43", 2, "set the setup script to make ci");
    const thanks = await said("T1:U42", 3, "thanks");
    expect(asked.body).toContain(' channel="chat"');
    expect(thanks.body).toContain(' channel="chat"');
    expect(deliveryAuthors(asked).people).toEqual([ben.userId]);
    expect(deliveryAuthors(thanks).people).toEqual([ada.userId]);
  });

  it("leave a member's message from the conversation as written there: neither edit route changes it", async () => {
    const { ben, pluginId } = await acme();
    const conversation = "T1:C9:1050.1";
    const threadId = await openIn(pluginId, conversation);
    await vi.waitFor(() => expect(admittedIn(threadId)).toHaveLength(1));
    await deliver(pluginId, {
      conversation,
      from: "T1:U43",
      key: `${conversation}:2`,
      text: "check the migration step too",
    });
    // Ben's message as Flue holds it: his author tag, from the conversation.
    const body = admittedIn(threadId)[1]?.replace(/^\S+ user: /, "") ?? "";
    expect(body).toMatch(
      new RegExp(
        `^<dx_message_author [^>]*user_id="${ben.userId}"[^>]* channel="chat"`,
      ),
    );
    flue.queued.set(threadId, [
      {
        submissionId: "sub_from_chat",
        body,
        acceptedAt: new Date().toISOString(),
      },
    ]);
    const edit = (path: string, payload: Record<string, unknown>) =>
      app.request(
        `/v1/threads/${threadId}/messages/${path}/edit`,
        {
          method: "POST",
          headers: {
            cookie: ben.cookie,
            origin,
            "content-type": "application/json",
          },
          body: JSON.stringify(payload),
        },
        bindings,
      );
    for (const [path, payload] of [
      [
        "queued/sub_from_chat",
        { body: "something else", idempotencyKey: "e1" },
      ],
      [
        "entry_direct_sub_from_chat",
        { body: "something else", idempotencyKey: "e2", original: body },
      ],
    ] as const) {
      const response = await edit(path, payload);
      expect(response.status, path).toBe(403);
      expect(
        (await response.json<{ data: { code: string } }>()).data.code,
      ).toBe("MESSAGE_NOT_YOURS");
    }
    expect(flue.changed.filter((call) => call.startsWith(threadId))).toEqual(
      [],
    );
    expect(admittedIn(threadId)).toHaveLength(2);

    // The same message typed in dx, with no channel: Ben may edit it.
    const typed = body.replace(' channel="chat"', "");
    flue.queued.set(threadId, [
      {
        submissionId: "sub_typed",
        body: typed,
        acceptedAt: new Date().toISOString(),
      },
    ]);
    const own = await edit("queued/sub_typed", {
      body: "something else",
      idempotencyKey: "e3",
    });
    expect(own.status, await own.clone().text()).toBe(200);
    expect(flue.changed).toContain(`${threadId} replace`);
  });

  it("refuse a linked person who left the workspace", async () => {
    const { ben, pluginId } = await acme();
    const threadId = await openIn(pluginId, "T1:C9:1100.1");
    await env.DB.prepare("DELETE FROM member WHERE userId = ?")
      .bind(ben.userId)
      .run();
    expect(
      await deliver(pluginId, {
        conversation: "T1:C9:1100.1",
        from: "T1:U43",
        key: "T1:C9:1100.1:2",
        text: "still here",
      }),
    ).toMatchObject({ status: 200, body: { declined: "sender_not_linked" } });
    await vi.waitFor(() => expect(admittedIn(threadId)).toHaveLength(1));
    expect((await rows(pluginId)).map(({ key }) => key)).toEqual([
      "T1:C9:1100.1:1",
    ]);
  });

  it("refuse a member the owner stopped sharing with, by the same check as dx", async () => {
    const { pluginId, ada } = await acme();
    const threadId = await openIn(pluginId, "T1:C9:1150.1");
    // Ada turns sharing to View in dx: Ben may read, not write.
    const viewOnly = await app.request(
      `/v1/threads/${threadId}/sharing`,
      {
        method: "PUT",
        headers: {
          cookie: ada.cookie,
          origin,
          "content-type": "application/json",
        },
        body: JSON.stringify({ workspaceAccess: "view" }),
      },
      bindings,
    );
    expect(viewOnly.status).toBe(200);
    expect(
      await deliver(pluginId, {
        conversation: "T1:C9:1150.1",
        from: "T1:U43",
        key: "T1:C9:1150.1:2",
        text: "can I?",
      }),
    ).toEqual({ status: 200, body: { declined: "sender_not_allowed" } });
  });

  it("keep a direct message's Thread personal, and a personal install's channel Thread too", async () => {
    const { ben, pluginId } = await acme();
    const direct = await deliver(pluginId, {
      place: "direct",
      conversation: "D1:U42",
      from: "T1:U42",
      key: "D1:U42:1",
      text: "@dx just me",
      start: true,
    });
    expect(direct).toMatchObject({ body: { created: true } });
    expect(await sharingOf(direct.body.threadId)).toMatchObject({
      workspace_access: "none",
      shared_workspace_id: null,
    });
    expect(
      await deliver(pluginId, {
        place: "direct",
        conversation: "D1:U42",
        from: "T1:U43",
        key: "D1:U42:2",
        text: "me too",
      }),
    ).toEqual({ status: 200, body: { declined: "sender_not_allowed" } });
    // Ben's own install: it has no workspace, so a channel Thread is his.
    const bensId = await installAt(
      ben,
      "/v1/settings/personal/plugin-bundles",
      await chatZip(`com.example.chat-${crypto.randomUUID().slice(0, 8)}`),
    );
    await link(ben, bensId, "T1:U42");
    const own = await openIn(bensId, "T1:C9:1200.1");
    expect(await sharingOf(own)).toMatchObject({
      workspace_access: "none",
      shared_workspace_id: null,
    });
  });

  it("wake the agent for a channel message in a Thread in chat mode", async () => {
    const { pluginId } = await acme();
    const threadId = await openIn(pluginId, "T1:C9:1300.1");
    await vi.waitFor(() => expect(admittedIn(threadId)).toHaveLength(1));
    await env.DB.prepare(
      "UPDATE threads SET conversation_mode = 'chat' WHERE id = ?",
    )
      .bind(threadId)
      .run();
    for (const [from, key] of [
      ["T1:U43", "T1:C9:1300.1:2"],
      ["T1:U42", "T1:C9:1300.1:3"],
    ] as const)
      expect(
        await deliver(pluginId, {
          conversation: "T1:C9:1300.1",
          from,
          key,
          text: `question ${key}`,
        }),
      ).toMatchObject({ status: 200, body: { repeated: false } });
    expect(admittedIn(threadId).slice(1)).toEqual([
      expect.stringMatching(/ user: .*question T1:C9:1300\.1:2$/s),
      expect.stringMatching(/ user: .*question T1:C9:1300\.1:3$/s),
    ]);
  });

  it("let a member read a channel Thread with no Project, in the install's workspace", async () => {
    const { ben, team, pluginId } = await acme();
    const threadId = await openIn(pluginId, "T1:C9:1400.1");
    expect(
      await env.DB.prepare(
        `SELECT project.workspace_id FROM threads
           JOIN projects AS project ON project.id = threads.project_id
          WHERE threads.id = ?`,
      )
        .bind(threadId)
        .first(),
    ).toEqual({ workspace_id: team.id });
    const read = await app.request(
      `/v1/threads/${threadId}`,
      { headers: { cookie: ben.cookie, origin } },
      bindings,
    );
    expect(read.status, await read.clone().text()).toBe(200);
  });
  /**
   * The isolate died after Ada's mention was accepted, or its open is still
   * running or being retried: the binding and its opening message are
   * written, the Thread is not open or not shared yet.
   */
  const pendingChannel = async (
    pluginId: string,
    ada: Person,
    conversation: string,
    sharedWorkspaceId: string,
  ) => {
    const threadId = await conversationThreadId(pluginId, "chat", conversation);
    const at = new Date().toISOString();
    const later = new Date(Date.now() + 600_000).toISOString();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO channel_thread
           (plugin_id, kind, conversation, thread_id, place, owner_user_id, first_key, project_id, shared_workspace_id, created_at)
         VALUES (?, 'chat', ?, ?, 'channel', ?, ?, NULL, ?, ?)`,
      ).bind(
        pluginId,
        conversation,
        threadId,
        ada.userId,
        `${conversation}:1`,
        sharedWorkspaceId,
        at,
      ),
      env.DB.prepare(
        `INSERT INTO channel_inbox
           (plugin_id, key, thread_id, sender_user_id, text, state, received_at, next_attempt_at)
         VALUES (?, ?, ?, ?, '@dx is it down?', 'accepted', ?, ?)`,
      ).bind(pluginId, `${conversation}:1`, threadId, ada.userId, at, later),
    ]);
    return threadId;
  };

  const inboxState = async (pluginId: string, key: string) =>
    (
      await env.DB.prepare(
        "SELECT state FROM channel_inbox WHERE plugin_id = ? AND key = ?",
      )
        .bind(pluginId, key)
        .first<{ state: string }>()
    )?.state;

  it("keep a member's reply that arrives before the Thread is open, and post it as them once it is shared", async () => {
    const { ada, ben, team, pluginId } = await acme();
    const threadId = await pendingChannel(
      pluginId,
      ada,
      "T1:C9:1500.1",
      team.id,
    );
    const reply = await deliver(pluginId, {
      conversation: "T1:C9:1500.1",
      from: "T1:U43",
      key: "T1:C9:1500.1:2",
      text: "it is, since 9",
    });
    // Accepted, but the Thread it waits for is not named to Ben yet.
    expect(reply).toEqual({
      status: 200,
      body: { accepted: "pending", repeated: false },
    });
    // Delivering Ben's reply opened and shared the Thread first.
    expect(await sharingOf(threadId)).toMatchObject({
      workspace_access: "contribute",
      contribute_until: CONTRIBUTE_WITHOUT_END,
    });
    await vi.waitFor(() => expect(admittedIn(threadId)).toHaveLength(2));
    expect(admittedIn(threadId)[1]).toMatch(
      new RegExp(
        ` user: <dx_message_author role="contributor" user_id="${ben.userId}"[^>]*/>\\s*it is, since 9$`,
        "s",
      ),
    );
    expect(await inboxState(pluginId, "T1:C9:1500.1:2")).toBe("delivered");
    // Now that he may post into it, the same message again names it.
    expect(
      await deliver(pluginId, {
        conversation: "T1:C9:1500.1",
        from: "T1:U43",
        key: "T1:C9:1500.1:2",
        text: "it is, since 9",
      }),
    ).toMatchObject({ status: 200, body: { threadId, repeated: true } });
  });

  it("open a Thread its owner's alone when their workspace is no longer the install's", async () => {
    const { ada, pluginId } = await acme();
    // The open is retried after Ada moved: her workspace when it runs is
    // not the one the binding names.
    const elsewhere = await workspace([[await signUp("eve"), "owner"]]);
    const threadId = await pendingChannel(
      pluginId,
      ada,
      "T1:C9:1600.1",
      elsewhere.id,
    );
    expect(
      await sweepConversationMessages(handles, Date.now() + 700_000),
    ).toMatchObject({ due: 1, delivered: 1 });
    // Not shared with any workspace, not even for View.
    expect(await sharingOf(threadId)).toMatchObject({
      workspace_access: "none",
      shared_workspace_id: null,
      visibility: "private",
    });
    expect(
      await env.DB.prepare(
        "SELECT shared_workspace_id FROM channel_thread WHERE thread_id = ?",
      )
        .bind(threadId)
        .first(),
    ).toEqual({ shared_workspace_id: null });
    // Ben hears at once that he may not post.
    expect(
      await deliver(pluginId, {
        conversation: "T1:C9:1600.1",
        from: "T1:U43",
        key: "T1:C9:1600.1:2",
        text: "anyone?",
      }),
    ).toEqual({ status: 200, body: { declined: "sender_not_allowed" } });
  });

  it("let a second linked member write into a direct message's Thread once its owner shares it for Contribute, as in dx", async () => {
    const { ada, ben, pluginId } = await acme();
    const direct = await deliver(pluginId, {
      place: "direct",
      conversation: "D1:U42:share",
      from: "T1:U42",
      key: "D1:U42:share:1",
      text: "@dx just me, for now",
      start: true,
    });
    const threadId = String(direct.body.threadId);
    const ask = () =>
      deliver(pluginId, {
        place: "direct",
        conversation: "D1:U42:share",
        from: "T1:U43",
        key: "D1:U42:share:2",
        text: "may I?",
      });
    expect(await ask()).toEqual({
      status: 200,
      body: { declined: "sender_not_allowed" },
    });
    const shared = await app.request(
      `/v1/threads/${threadId}/sharing`,
      {
        method: "PUT",
        headers: {
          cookie: ada.cookie,
          origin,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          workspaceAccess: "contribute",
          contributeFor: "permanent",
        }),
      },
      bindings,
    );
    expect(shared.status, await shared.clone().text()).toBe(200);
    expect(await ask()).toMatchObject({
      status: 200,
      body: { threadId, repeated: false },
    });
    await vi.waitFor(() => expect(admittedIn(threadId)).toHaveLength(2));
    expect(admittedIn(threadId)[1]).toMatch(
      new RegExp(
        ` user: <dx_message_author role="contributor" user_id="${ben.userId}"[^>]*/>\\s*may I\\?$`,
        "s",
      ),
    );
  });

  it("count a waiting message sent twice against the install's rates once", async () => {
    const { ada, team, pluginId } = await acme();
    await pendingChannel(pluginId, ada, "T1:C9:1850.1", team.id);
    // The open stays pending: no delivery runs while the Thread opens.
    await env.DB.prepare(
      "UPDATE channel_inbox SET text = NULL WHERE plugin_id = ? AND key = 'T1:C9:1850.1:1'",
    )
      .bind(pluginId)
      .run();
    const waiting = {
      conversation: "T1:C9:1850.1",
      from: "T1:U43",
      key: "T1:C9:1850.1:2",
      text: "me too",
    };
    expect(await deliver(pluginId, waiting)).toEqual({
      status: 200,
      body: { accepted: "pending", repeated: false },
    });
    expect(await deliver(pluginId, waiting)).toEqual({
      status: 200,
      body: { accepted: "pending", repeated: true },
    });
    expect(await rateCounts(pluginId)).toEqual({
      "conversation-install": 1,
      "conversation-messages": 1,
    });
  });

  it("tell a member waiting for a Thread nothing of it, even when it closed meanwhile", async () => {
    const { ada, team, pluginId } = await acme();
    const threadId = await pendingChannel(
      pluginId,
      ada,
      "T1:C9:1800.1",
      team.id,
    );
    // The open landed, the share did not yet, and Ada archived it.
    await withThreads(Threads.fromEnv(bindings), (threads) =>
      threads.open({
        actor: ownerPrincipal(ada.userId),
        threadId,
        message: { text: "@dx is it down?" },
      }),
    );
    await env.DB.prepare(
      "UPDATE threads SET lifecycle_state = 'archived' WHERE id = ?",
    )
      .bind(threadId)
      .run();
    expect(
      await deliver(pluginId, {
        conversation: "T1:C9:1800.1",
        from: "T1:U43",
        key: "T1:C9:1800.1:2",
        text: "hello?",
      }),
    ).toEqual({ status: 200, body: { accepted: "pending", repeated: false } });
  });

  it("name no Thread for a repeated message whose binding is gone", async () => {
    const { pluginId } = await acme();
    const opened = await deliver(pluginId, {
      conversation: "T1:C9:1900.1",
      from: "T1:U42",
      key: "T1:C9:1900.1:1",
      text: "@dx start",
      start: true,
    });
    expect(opened).toMatchObject({ body: { created: true } });
    // A message kept while its Thread was being deleted outlived the binding.
    await env.DB.prepare("DELETE FROM channel_thread WHERE plugin_id = ?")
      .bind(pluginId)
      .run();
    expect(
      await deliver(pluginId, {
        conversation: "T1:C9:1900.1",
        from: "T1:U42",
        key: "T1:C9:1900.1:1",
        text: "@dx start",
        start: true,
      }),
    ).toEqual({ status: 200, body: { declined: "sender_not_allowed" } });
  });

  it("settle a channel's Thread its owner's when sharing refuses it, so members are refused, not retried", async () => {
    const { ada, team, pluginId } = await acme();
    const threadId = await pendingChannel(
      pluginId,
      ada,
      "T1:C9:1700.1",
      team.id,
    );
    // An earlier attempt opened it, still private, and its agent read mail
    // the workspace may not see: Share refuses it until Ada says so.
    await withThreads(Threads.fromEnv(bindings), (threads) =>
      threads.open({
        actor: ownerPrincipal(ada.userId),
        threadId,
        message: { text: "@dx is it down?" },
      }),
    );
    const mailId = `mail_${crypto.randomUUID().replaceAll("-", "")}`;
    const at = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO mail_item
           (id, owner_user_id, direction, folder, received_at, rcpt_to, conversation_key, size, disposition)
         VALUES (?, ?, 'in', 'inbox', ?, 'ada@example.test', 'k', 10, 'stored')`,
      ).bind(mailId, ada.userId, at),
      env.DB.prepare(
        "INSERT INTO mail_read_log (mail_id, thread_id, read_at) VALUES (?, ?, ?)",
      ).bind(mailId, threadId, at),
    ]);
    expect(
      await deliver(pluginId, {
        conversation: "T1:C9:1700.1",
        from: "T1:U43",
        key: "T1:C9:1700.1:2",
        text: "me too",
      }),
    ).toEqual({ status: 200, body: { accepted: "pending", repeated: false } });
    expect(await sharingOf(threadId)).toMatchObject({
      workspace_access: "none",
    });
    expect(await inboxState(pluginId, "T1:C9:1700.1:1")).toBe("delivered");
    expect(await inboxState(pluginId, "T1:C9:1700.1:2")).toBe("failed");
    // The plugin retrying the refused message learns no Thread from it.
    expect(
      await deliver(pluginId, {
        conversation: "T1:C9:1700.1",
        from: "T1:U43",
        key: "T1:C9:1700.1:2",
        text: "me too",
      }),
    ).toEqual({ status: 200, body: { declined: "sender_not_allowed" } });
    expect(
      await deliver(pluginId, {
        conversation: "T1:C9:1700.1",
        from: "T1:U43",
        key: "T1:C9:1700.1:3",
        text: "me too, again",
      }),
    ).toEqual({ status: 200, body: { declined: "sender_not_allowed" } });
  });
});

/**
 * Deleting a Thread deletes its conversation's binding and messages
 * (decided 2026-12-02); archiving keeps them.
 *
 * Ways it could fail: the binding outlives the deleted Thread, so the
 * conversation answers `thread_closed` for a Thread nobody can open, or a
 * mention tries to open the tombstone's id again and fails for good; the
 * kept messages of a deleted Thread linger; archiving drops the binding,
 * so a mention in an archived Thread's conversation opens a second Thread
 * instead of pointing at the archived one.
 */
describe("a conversation's Thread deleted or archived", () => {
  const asAda = (ada: Person, path: string, method: string, body?: unknown) =>
    app.request(
      path,
      {
        method,
        headers: {
          cookie: ada.cookie,
          origin,
          "content-type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      bindings,
    );

  it("deleting it lets the next mention open a new Thread", async () => {
    const { ada, pluginId } = await acme();
    const first = await deliver(pluginId, {
      conversation: "T1:C9:2000.1",
      from: "T1:U42",
      key: "T1:C9:2000.1:1",
      text: "@dx first",
      start: true,
    });
    const deletedId = String(first.body.threadId);
    const deleted = await asAda(ada, `/v1/threads/${deletedId}`, "DELETE");
    expect(deleted.status, await deleted.clone().text()).toBeLessThan(300);
    expect(await bindingsOf(pluginId)).toEqual([]);
    expect(await rows(pluginId)).toEqual([]);
    // A reply without a mention is ignored, as in a conversation never bound.
    expect(
      await deliver(pluginId, {
        conversation: "T1:C9:2000.1",
        from: "T1:U42",
        key: "T1:C9:2000.1:2",
        text: "still there?",
      }),
    ).toEqual({ status: 200, body: { ignored: "not_bound" } });
    const again = await deliver(pluginId, {
      conversation: "T1:C9:2000.1",
      from: "T1:U42",
      key: "T1:C9:2000.1:3",
      text: "@dx once more",
      start: true,
    });
    expect(again).toMatchObject({
      status: 200,
      body: { created: true, repeated: false },
    });
    expect(again.body.threadId).not.toBe(deletedId);
    expect(again.body.threadId).toBe(
      await conversationThreadId(pluginId, "chat", "T1:C9:2000.1", deletedId),
    );
    expect(
      await env.DB.prepare(
        "SELECT owner_user_id, lifecycle_state FROM threads WHERE id = ?",
      )
        .bind(again.body.threadId)
        .first(),
    ).toEqual({ owner_user_id: ada.userId, lifecycle_state: "active" });
  });

  it("refuses a mention once 64 of the conversation's Threads were deleted, with limit_reached", async () => {
    const { ada, pluginId } = await acme();
    // 64 deleted Threads, each the next id of the conversation's chain.
    const projectId = `prj_${crypto.randomUUID()}` as ProjectId;
    const ids: Array<string> = [];
    for (let index = 0; index < 64; index += 1)
      ids.push(
        await conversationThreadId(
          pluginId,
          "chat",
          "T1:C9:2200.1",
          ids.at(-1),
        ),
      );
    await runRepositories(
      Effect.gen(function* () {
        yield* (yield* ProjectRepository).insert(
          project(projectId, ada.userId, `p-${projectId.slice(4, 12)}`),
        );
        for (const id of ids)
          yield* (yield* ThreadRepository).insert(
            thread(id, projectId, ada.userId),
          );
      }),
    );
    await env.DB.prepare(
      "UPDATE threads SET lifecycle_state = 'deleted' WHERE id IN (SELECT value FROM json_each(?))",
    )
      .bind(JSON.stringify(ids))
      .run();
    expect(
      await deliver(pluginId, {
        conversation: "T1:C9:2200.1",
        from: "T1:U42",
        key: "T1:C9:2200.1:1",
        text: "@dx again",
        start: true,
      }),
    ).toMatchObject({ status: 400, body: { refused: "limit_reached" } });
  });

  it("deletes a Thread's conversation rows through indexes, reading no whole table", async () => {
    // Each deletion of a Thread, a Project, or a workspace runs these: a
    // scan of channel_inbox would read seven days of every install's
    // messages each time.
    const counter = countD1Calls(env.DB);
    await counter.db.batch([
      ...deleteConversationsOfThreads(
        counter.db,
        tombstonedThreads([`thr_${crypto.randomUUID()}` as ThreadId], null),
      ),
    ]);
    expect(
      await growingTableScans(
        env.DB,
        counter.calls.flatMap(({ source }) => source),
      ),
    ).toEqual([]);
  });

  it("archiving it keeps the binding, and the conversation answers thread_closed with its link", async () => {
    const { ada, pluginId } = await acme();
    const first = await deliver(pluginId, {
      conversation: "T1:C9:2100.1",
      from: "T1:U42",
      key: "T1:C9:2100.1:1",
      text: "@dx first",
      start: true,
    });
    const threadId = String(first.body.threadId);
    const archived = await asAda(
      ada,
      `/v1/threads/${threadId}/archive`,
      "PATCH",
      { archived: true },
    );
    expect(archived.status, await archived.clone().text()).toBeLessThan(300);
    for (const start of [false, true])
      expect(
        await deliver(pluginId, {
          conversation: "T1:C9:2100.1",
          from: "T1:U42",
          key: `T1:C9:2100.1:${start ? "m" : "r"}`,
          text: "hello?",
          ...(start ? { start: true } : {}),
        }),
      ).toEqual({
        status: 200,
        body: {
          declined: "thread_closed",
          url: `${origin}/threads/${threadId}`,
        },
      });
    expect(await bindingsOf(pluginId)).toHaveLength(1);
  });
});

/**
 * A binding lives as long as its install and its Thread (decided
 * 2026-12-03): an opening message that opened nothing, a Thread a Project's
 * or a workspace's deletion archives for good, and an install's removal
 * each delete the conversation's rows.
 *
 * Ways it could fail: such a conversation answers `thread_closed` for good
 * with a link to nothing, or to a Thread nobody may open; a removed
 * install's rows, which name people, stay with no call able to reach
 * them; a removal that changed nothing deletes another install's rows.
 */
describe("a binding's lifetime", () => {
  const conversationRows = async (pluginId: string) => ({
    bindings: (
      await env.DB.prepare(
        "SELECT count(*) AS n FROM channel_thread WHERE plugin_id = ?",
      )
        .bind(pluginId)
        .first<{ n: number }>()
    )?.n,
    messages: (
      await env.DB.prepare(
        "SELECT count(*) AS n FROM channel_inbox WHERE plugin_id = ?",
      )
        .bind(pluginId)
        .first<{ n: number }>()
    )?.n,
    replies: (
      await env.DB.prepare(
        "SELECT count(*) AS n FROM channel_reply WHERE plugin_id = ?",
      )
        .bind(pluginId)
        .first<{ n: number }>()
    )?.n,
  });

  /** A reply the agent wrote for the conversation, not yet sent. */
  const unsentReply = async (response: { readonly body: unknown }) => {
    const threadId = String((response.body as { threadId?: unknown }).threadId);
    expect(
      await recordConversationReply(env.DB, {
        threadId,
        reach: "woke",
        replyId: `msg_${crypto.randomUUID()}`,
        outcome: "completed",
        text: "On it.",
        excerpt: "On it.",
        link: `${origin}/threads/${threadId}`,
      }),
    ).toBeDefined();
  };

  const mention = (pluginId: string, conversation: string, key: string) =>
    deliver(pluginId, {
      conversation,
      from: "T1:U42",
      key,
      text: "@dx look",
      start: true,
    });

  it("ends with a failed opening message: the next mention opens a Thread", async () => {
    const { ada, team, pluginId } = await acme();
    const at = new Date(Date.now() - 120_000).toISOString();
    const threadId = await conversationThreadId(
      pluginId,
      "chat",
      "T1:C9:3000.1",
    );
    // Its Project is gone, so the open fails for good.
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO channel_thread
           (plugin_id, kind, conversation, thread_id, place, owner_user_id, first_key, project_id, shared_workspace_id, created_at)
         VALUES (?, 'chat', 'T1:C9:3000.1', ?, 'channel', ?, 'T1:C9:3000.1:1', 'prj_gone', ?, ?)`,
      ).bind(pluginId, threadId, ada.userId, team.id, at),
      env.DB.prepare(
        `INSERT INTO channel_inbox
           (plugin_id, key, thread_id, sender_user_id, text, state, received_at, next_attempt_at)
         VALUES (?, 'T1:C9:3000.1:1', ?, ?, '@dx look', 'accepted', ?, ?)`,
      ).bind(pluginId, threadId, ada.userId, at, at),
    ]);
    await sweepConversationMessages(handles);
    // Forgotten; the mention's report stays, delivered, as a repeat guard.
    expect(await conversationRows(pluginId)).toEqual({
      bindings: 0,
      messages: 0,
      replies: 1,
    });
    expect(
      await mention(pluginId, "T1:C9:3000.1", "T1:C9:3000.1:2"),
    ).toMatchObject({ status: 200, body: { created: true, threadId } });
  });

  it("ends when the cron gives up on its opening message, reading no whole table", async () => {
    const { ada, team, pluginId } = await acme();
    const twoHoursAgo = new Date(Date.now() - 7_200_000).toISOString();
    const threadId = await conversationThreadId(
      pluginId,
      "chat",
      "T1:C9:3050.1",
    );
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO channel_thread
           (plugin_id, kind, conversation, thread_id, place, owner_user_id, first_key, project_id, shared_workspace_id, created_at)
         VALUES (?, 'chat', 'T1:C9:3050.1', ?, 'channel', ?, 'T1:C9:3050.1:1', NULL, ?, ?)`,
      ).bind(pluginId, threadId, ada.userId, team.id, twoHoursAgo),
      env.DB.prepare(
        `INSERT INTO channel_inbox
           (plugin_id, key, thread_id, sender_user_id, text, state, received_at, next_attempt_at)
         VALUES (?, 'T1:C9:3050.1:1', ?, ?, '@dx look', 'accepted', ?, ?)`,
      ).bind(
        pluginId,
        threadId,
        ada.userId,
        twoHoursAgo,
        new Date(Date.now() + 600_000).toISOString(),
      ),
    ]);
    // A busy week: 40 messages of other conversations that failed, each
    // with its binding. The sweep reads none of them.
    const yesterday = new Date(Date.now() - 86_400_000).toISOString();
    await env.DB.batch(
      Array.from({ length: 40 }, (_, index) => [
        env.DB.prepare(
          `INSERT INTO channel_thread
             (plugin_id, kind, conversation, thread_id, place, owner_user_id, first_key, project_id, shared_workspace_id, created_at)
           VALUES (?, 'chat', ?, ?, 'direct', ?, ?, NULL, NULL, ?)`,
        ).bind(
          pluginId,
          `T1:C9:3051.${index}`,
          `thr_busy-${crypto.randomUUID()}`,
          ada.userId,
          `T1:C9:3051.${index}:1`,
          yesterday,
        ),
        env.DB.prepare(
          `INSERT INTO channel_inbox
             (plugin_id, key, thread_id, sender_user_id, text, state, received_at, next_attempt_at)
           VALUES (?, ?, 'thr_busy', ?, NULL, 'failed', ?, ?)`,
        ).bind(
          pluginId,
          `T1:C9:3051.${index}:1`,
          ada.userId,
          yesterday,
          yesterday,
        ),
      ]).flat(),
    );
    const counter = countD1Calls(env.DB);
    await sweepConversationMessages({ ...handles, db: counter.db });
    const conversation = (
      await env.DB.prepare(
        "SELECT count(*) AS n FROM channel_thread WHERE thread_id = ?",
      )
        .bind(threadId)
        .first<{ n: number }>()
    )?.n;
    expect(conversation).toBe(0);
    const rowsRead = counter.calls.reduce(
      (sum, { rowsRead }) => sum + (rowsRead ?? 0),
      0,
    );
    expect(rowsRead, `${rowsRead} rows read`).toBeLessThan(40);
    // The sweep's statements read through indexes: none scans a whole
    // growing table, however many messages failed this week.
    expect(
      await growingTableScans(
        env.DB,
        counter.calls.flatMap(({ source }) => source),
      ),
    ).toEqual([]);
    expect(
      await mention(pluginId, "T1:C9:3050.1", "T1:C9:3050.1:2"),
    ).toMatchObject({ status: 200, body: { created: true, threadId } });
  });

  it("keeps a binding a newer mention made when an older opening message is forgotten", async () => {
    const { ada, pluginId } = await acme();
    const threadId = await conversationThreadId(
      pluginId,
      "chat",
      "T1:C9:3060.1",
    );
    const at = new Date().toISOString();
    // A new mention bound the same Thread id, with its own first message,
    // after the old one failed.
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO channel_thread
           (plugin_id, kind, conversation, thread_id, place, owner_user_id, first_key, project_id, shared_workspace_id, created_at)
         VALUES (?, 'chat', 'T1:C9:3060.1', ?, 'direct', ?, 'T1:C9:3060.1:2', NULL, NULL, ?)`,
      ).bind(pluginId, threadId, ada.userId, at),
      env.DB.prepare(
        `INSERT INTO channel_inbox
           (plugin_id, key, thread_id, sender_user_id, text, state, received_at, next_attempt_at)
         VALUES (?, 'T1:C9:3060.1:2', ?, ?, '@dx again', 'accepted', ?, ?)`,
      ).bind(pluginId, threadId, ada.userId, at, at),
    ]);
    const { forgetUnopenedConversation } = await import(
      "../../src/conversations/deletion.js"
    );
    await env.DB.batch([
      ...forgetUnopenedConversation(
        env.DB,
        pluginId,
        threadId,
        "T1:C9:3060.1:1",
      ),
    ]);
    expect(await conversationRows(pluginId)).toEqual({
      bindings: 1,
      messages: 1,
      replies: 0,
    });
  });

  it("ends when a Project's deletion archives its Thread for good", async () => {
    const { ada, team, pluginId } = await acme();
    const projectId = `prj_${crypto.randomUUID()}`;
    const at = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO projects (id, owner_user_id, workspace_id, name, runner_profile_id, created_at, updated_at)
       VALUES (?, ?, ?, 'Gone', 'a1.medium', ?, ?)`,
    )
      .bind(projectId, ada.userId, team.id, at, at)
      .run();
    const first = await deliver(pluginId, {
      conversation: "T1:C9:3100.1",
      from: "T1:U42",
      key: "T1:C9:3100.1:1",
      text: "@dx look",
      start: true,
      projectId,
    });
    expect(first).toMatchObject({ body: { created: true } });
    const { deleteProject } = await import("../../src/projects/deletion.js");
    await deleteProject(env.DB, ada.userId, projectId, {
      confirmName: "Gone",
      threads: "keep",
    });
    expect(await conversationRows(pluginId)).toEqual({
      bindings: 0,
      messages: 0,
      replies: 0,
    });
    // The kept Thread is archived for good; the conversation opens anew.
    const again = await mention(pluginId, "T1:C9:3100.1", "T1:C9:3100.1:2");
    expect(again).toMatchObject({ status: 200, body: { created: true } });
    expect(again.body.threadId).not.toBe(first.body.threadId);
  });

  it("ends with its install, uninstalled or removed by its workspace's deletion, its unsent replies too", async () => {
    const uninstalled = await acme();
    await unsentReply(
      await mention(uninstalled.pluginId, "T1:C9:3200.1", "T1:C9:3200.1:1"),
    );
    const removed = await app.request(
      `/v1/settings/workspaces/${uninstalled.team.slug}/plugin-bundles/${uninstalled.pluginId}`,
      {
        method: "DELETE",
        headers: { cookie: uninstalled.ada.cookie, origin },
      },
      bindings,
    );
    expect(removed.status, await removed.clone().text()).toBeLessThan(300);
    expect(await conversationRows(uninstalled.pluginId)).toEqual({
      bindings: 0,
      messages: 0,
      replies: 0,
    });

    // Another workspace, deleted with its Threads kept.
    const deleted = await acme();
    await unsentReply(
      await mention(deleted.pluginId, "T1:C9:3300.1", "T1:C9:3300.1:1"),
    );
    const { deleteWorkspace } = await import(
      "../../src/settings/workspace/deletion.js"
    );
    const shortName = (
      await env.DB.prepare("SELECT slug FROM organization WHERE id = ?")
        .bind(deleted.team.id)
        .first<{ slug: string }>()
    )?.slug as string;
    await deleteWorkspace(
      env.DB,
      {
        workspaceId: deleted.team.id,
        displayName: "Acme",
        shortName,
        role: "owner",
        userId: deleted.ada.userId,
      },
      { confirmShortName: shortName, threads: "keep" },
    );
    expect(await conversationRows(deleted.pluginId)).toEqual({
      bindings: 0,
      messages: 0,
      replies: 0,
    });
    // An install that still runs keeps its conversations.
    const kept = await acme();
    await unsentReply(
      await mention(kept.pluginId, "T1:C9:3400.1", "T1:C9:3400.1:1"),
    );
    expect(await conversationRows(kept.pluginId)).toEqual({
      bindings: 1,
      messages: 1,
      replies: 1,
    });
  });
});
