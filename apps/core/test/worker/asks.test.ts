import { env } from "cloudflare:test";
import {
  type ProjectId,
  ProjectRepository,
  type ThreadId,
  ThreadRepository,
  type UserId,
} from "@dx/domain";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "../../src/app.js";
import { sweepAsks } from "../../src/asks/asks.js";
import { signAnswerToken, verifyAnswerToken } from "../../src/asks/tokens.js";
import type { Bindings } from "../../src/http/types.js";
import type { ChannelDelivery } from "../../src/notifications/channels/channel.js";
import { notificationEmail } from "../../src/notifications/channels/email.js";
import { pushPayload } from "../../src/notifications/channels/push.js";
import { buildZip } from "../../src/settings/plugins/bundles/zip-fixture.js";
import { TEST_CONFIG_ENCRYPTION_KEYS } from "../../src/testing/bindings.js";
import { project, thread } from "./fixtures.js";
import { runRepositories } from "./runtime.js";

/**
 * Asks (wiki/notifications.md, "Asks"): a plugin pages people with an ask,
 * they answer from the phone, push, email, or the web, and the plugin hears
 * how. Its code runs on a real Dynamic Worker with real D1, through the
 * routes a person, a call provider, and dx's own sweep use. One plugin both
 * sends the alerts and places the calls, and remembers every event it
 * hears in its storage, which a trigger reads back.
 *
 * Ways it could fail, each covered below:
 * - a page that asks gives the phone no choices, or one that doesn't ask
 *   gives it some;
 * - someone the ask did not name answers or even sees it, or someone named
 *   who can no longer open the Thread answers;
 * - a second answer overwrites the first, or the sender hears an answer
 *   twice or never;
 * - a channel answers for a delivery another install made, or an install
 *   reads or answers an ask it did not open;
 * - voicemail counts as an answer, or a channel's outcome never reaches the
 *   sender, or reaches it under another notification id;
 * - a call still ringing for someone else keeps ringing after an answer,
 *   or the call that took the answer is hung up;
 * - a deadline never fires, fires twice, or a moved deadline never fires;
 *   an ask outlives its 24 hours, or is answered after them;
 * - an email link answers when a scanner opens it, a forged or expired
 *   token answers, or a token answers twice;
 * - a closed ask keeps asking, or a new page reopens it;
 * - a page asks about another Thread under an ask that belongs to one.
 */

const origin = "http://dx.test";
const SECRET = "asks-secret-000000000000000000000000";
const bindings: Bindings = {
  DB: env.DB,
  LOADER: (env as unknown as { LOADER: WorkerLoader }).LOADER,
  DX_ENV: "local",
  DX_AUTH_URL: origin,
  DX_AUTH_TRUSTED_ORIGINS: origin,
  DX_CONFIG_ENCRYPTION_KEYS: TEST_CONFIG_ENCRYPTION_KEYS,
  BETTER_AUTH_SECRET: SECRET,
  PLUGIN_TRIGGER_DELIVERY: env.PLUGIN_TRIGGER_DELIVERY,
};

/** Fake numbers only: +1 555 0100 xx. */
const ADA_PHONE = "+15550100011";
const BEN_PHONE = "+15550100012";

interface Person {
  readonly cookie: string;
  readonly userId: UserId;
  readonly handle: string;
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
        password: "asks-password-1234567",
      }),
    },
    bindings,
  );
  expect(response.status).toBe(200);
  const user = await env.DB.prepare('SELECT id FROM "user" WHERE email = ?')
    .bind(email)
    .first<{ id: string }>();
  const unique = `${handle}${crypto.randomUUID().slice(0, 6)}`;
  await env.DB.prepare(
    "UPDATE personal_account SET username = ?2 WHERE user_id = ?1",
  )
    .bind(user?.id, unique)
    .run();
  return {
    cookie: response.headers.get("set-cookie")?.split(";", 1)[0] ?? "",
    userId: (user?.id ?? "") as UserId,
    handle: unique,
  };
};

const call = async (
  person: Person,
  path: string,
  init: { readonly method?: string; readonly body?: unknown } = {},
) => {
  const response = await app.request(
    path,
    {
      method: init.method ?? "GET",
      headers: {
        cookie: person.cookie,
        origin,
        "content-type": "application/json",
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    },
    bindings,
  );
  return {
    status: response.status,
    // biome-ignore lint/suspicious/noExplicitAny: test reads loosely
    body: (await response.json()) as { data: any },
  };
};

/**
 * A pager plugin: it sends alerts (`alerts`), places each phone delivery as
 * a POST to `provider` and reports for it (`calls`), drives `ctx.asks`
 * (`asks`), and remembers every event about asks it hears.
 */
const pagerZip = (name: string, provider: string) =>
  buildZip([
    {
      name: "plugin.json",
      content: JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
        name,
        displayName: "Pager",
        version: "1.0.0",
        extensions: {
          "dev.dxcode": {
            apiVersion: 1,
            entry: "dev.dxcode/index.js",
            channels: [{ kind: "phone" }],
            triggers: [
              { name: "alerts", delivery: "direct", headers: [] },
              { name: "calls", delivery: "direct", headers: [] },
              { name: "asks", delivery: "direct", headers: [] },
            ],
            permissions: { network: [provider], notifications: true },
          },
        },
      }),
    },
    {
      name: "dev.dxcode/index.js",
      content: `export default (dx) => {
  for (const name of ["ask.answered", "ask.deadline", "ask.expired", "notification.outcome", "notification.withdraw"])
    dx.on(name, async (event, ctx) => {
      await ctx.storage.set("heard:" + Date.now() + ":" + Math.random(), { name, event });
    });
  dx.on("notification.deliver", async (event, ctx) => {
    const response = await ctx.fetch("https://${provider}/place", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deliveryId: event.deliveryId, to: event.to, ask: event.ask ?? null, test: event.test === true }),
    });
    return response.status === 200 ? { accepted: true } : { accepted: false, error: "refused" };
  });
  dx.on("trigger.request", async (event, ctx) => {
    const input = JSON.parse(event.body || "{}");
    try {
      if (event.trigger.name === "alerts")
        return { status: 200, body: await ctx.notifications.send(input) };
      if (event.trigger.name === "calls")
        return { status: 200, body: input.op === "respond"
          ? await ctx.notifications.respond(input.args)
          : await ctx.notifications.outcome(input.args) };
      if (input.op === "heard") {
        const heard = [];
        for (const key of await ctx.storage.list("heard:")) heard.push(await ctx.storage.get(key));
        return { status: 200, body: { heard } };
      }
      return { status: 200, body: { result: await ctx.asks[input.op](input.id, input.args) } };
    } catch (error) {
      return { status: 400, body: { error: String(error.message) } };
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
  expect(installed.status).toBe(201);
  return (await installed.json<{ data: { id: string } }>()).data.id;
};

/** Acts as the plugin's own code, through one of its direct triggers. */
const asPlugin = async (
  pluginId: string,
  trigger: "alerts" | "calls" | "asks",
  input: unknown,
) => {
  const { directTriggerUrl } = await import(
    "../../src/settings/triggers/direct.js"
  );
  const url = await directTriggerUrl(bindings, env.DB, pluginId, trigger);
  if (url === undefined) throw new Error("Expected a trigger URL.");
  const response = await app.request(
    url,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    },
    bindings,
  );
  return {
    status: response.status,
    // biome-ignore lint/suspicious/noExplicitAny: test reads loosely
    body: (await response.json()) as any,
  };
};

interface Heard {
  readonly name: string;
  readonly event: Record<string, unknown>;
}

const heard = async (pluginId: string): Promise<ReadonlyArray<Heard>> =>
  (await asPlugin(pluginId, "asks", { op: "heard" })).body.heard;

/** Waits until the plugin heard what `match` looks for. */
const waitToHear = (
  pluginId: string,
  match: (items: ReadonlyArray<Heard>) => boolean,
) =>
  vi.waitFor(
    async () => {
      const items = await heard(pluginId);
      if (!match(items)) throw new Error(JSON.stringify(items));
      return items;
    },
    { timeout: 15_000, interval: 250 },
  );

interface Placed {
  readonly deliveryId: string;
  readonly to: string;
  readonly ask: { readonly choices: ReadonlyArray<{ id: string }> } | null;
  readonly test: boolean;
}

let placed: Array<Placed> = [];
const realFetch = globalThis.fetch;

beforeEach(() => {
  placed = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input as RequestInfo, init);
      if (!new URL(request.url).hostname.endsWith(".test"))
        return realFetch(input, init);
      placed.push((await request.json()) as Placed);
      return new Response(null, { status: 200 });
    },
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Ada owns a workspace with Ben and Cat; Dan is outside it. */
const team = async () => {
  const [ada, ben, cat, dan] = await Promise.all([
    signUp("ada"),
    signUp("ben"),
    signUp("cat"),
    signUp("dan"),
  ]);
  const id = `org_${crypto.randomUUID()}`;
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, 1)",
    ).bind(id, "Team", `team-${crypto.randomUUID().slice(0, 8)}`),
    ...[
      [ada, "owner"],
      [ben, "member"],
      [cat, "member"],
    ].map(([person, role]) =>
      env.DB.prepare(
        "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, 1)",
      ).bind(`mem_${crypto.randomUUID()}`, id, (person as Person).userId, role),
    ),
  ]);
  const slug = (
    await env.DB.prepare("SELECT slug FROM organization WHERE id = ?")
      .bind(id)
      .first<{ slug: string }>()
  )?.slug;
  const pluginId = await installAt(
    ada,
    `/v1/settings/workspaces/${slug}/plugin-bundles`,
    await pagerZip(
      `com.example.pager-${crypto.randomUUID().slice(0, 8)}`,
      "calls-asks.test",
    ),
  );
  const threadId = await sharedThread(ada, id);
  for (const [person, phone] of [
    [ada, ADA_PHONE],
    [ben, BEN_PHONE],
  ] as const) {
    expect(
      (
        await call(person, "/v1/notifications/phone", {
          method: "PUT",
          body: { number: phone },
        })
      ).status,
    ).toBe(200);
    expect(
      (await call(person, "/v1/notifications/phone/test", { method: "POST" }))
        .status,
    ).toBe(200);
    expect(
      (
        await call(person, "/v1/notifications/phone/confirm", {
          method: "POST",
        })
      ).status,
    ).toBe(200);
  }
  placed = [];
  return { ada, ben, cat, dan, workspaceId: id, pluginId, threadId };
};

const sharedThread = async (
  owner: Person,
  workspaceId: string,
): Promise<ThreadId> => {
  const projectId = `prj_${crypto.randomUUID()}`;
  const threadId = `thr_${crypto.randomUUID()}` as ThreadId;
  await runRepositories(
    Effect.gen(function* () {
      yield* (yield* ProjectRepository).insert(
        project(projectId, owner.userId, `p-${projectId.slice(4, 12)}`),
      );
      yield* (yield* ThreadRepository).insert(
        thread(threadId, projectId as ProjectId, owner.userId),
      );
    }),
  );
  await env.DB.prepare("UPDATE projects SET workspace_id = ?2 WHERE id = ?1")
    .bind(projectId, workspaceId)
    .run();
  const response = await call(owner, `/v1/threads/${threadId}/sharing`, {
    method: "PUT",
    body: { workspaceAccess: "contribute" },
  });
  expect(response.status).toBe(200);
  return threadId;
};

/** One page of an incident, as Log Watch sends it. */
const page = (
  pluginId: string,
  threadId: ThreadId,
  to: ReadonlyArray<Person>,
  ask: { readonly id: string; readonly deadline?: string },
  key = crypto.randomUUID(),
) =>
  asPlugin(pluginId, "alerts", {
    threadId,
    to: to.map(({ handle }) => `@${handle}`),
    subject: "Database timeouts jumped",
    message: "p95 over 5 s on checkout-db for 10 minutes.",
    urgent: true,
    key,
    ask,
  });

const deliveryOf = (
  sent: {
    recipients: ReadonlyArray<{ userId: string; notificationId?: string }>;
  },
  person: Person,
) => {
  const id = sent.recipients.find(
    ({ userId }) => userId === person.userId,
  )?.notificationId;
  if (id === undefined) throw new Error("Expected a notification.");
  return id;
};

describe("asks", () => {
  it("offer press 1 on the phone, take the first answer, and stop the other calls", async () => {
    const { ada, ben, cat, pluginId, threadId } = await team();

    const sent = await page(pluginId, threadId, [ada, ben], { id: "inc-1" });
    expect(sent.status).toBe(200);
    expect(sent.body.ask).toEqual({ id: "inc-1", state: "open" });
    expect(placed).toHaveLength(2);
    for (const placedCall of placed)
      expect(placedCall.ask?.choices.map(({ id }) => id)).toEqual([
        "acknowledge",
      ]);

    // A page without an ask offers nothing to press.
    placed = [];
    await asPlugin(pluginId, "alerts", {
      threadId,
      to: [`@${ben.handle}`],
      subject: "FYI",
      message: "Nothing to acknowledge.",
      urgent: true,
    });
    expect(placed).toHaveLength(1);
    expect(placed[0]?.ask).toBeNull();

    // Ben sees it in the Thread; Cat, whom it did not name, sees nothing
    // and cannot answer it.
    const listed = await call(ben, `/v1/asks?threadId=${threadId}`);
    expect(listed.status).toBe(200);
    expect(listed.body.data.items).toHaveLength(1);
    const item = listed.body.data.items[0];
    expect(item).toMatchObject({
      threadId,
      from: "Pager",
      subject: "Database timeouts jumped",
      state: "open",
      choices: [{ id: "acknowledge", label: "Acknowledge" }],
    });
    expect((await call(cat, "/v1/asks")).body.data.items).toEqual([]);
    expect(
      (
        await call(cat, `/v1/asks/${item.id}/answer`, {
          method: "POST",
          body: { choice: "acknowledge" },
        })
      ).status,
    ).toBe(404);

    // Ben presses 1.
    const pressed = await asPlugin(pluginId, "calls", {
      op: "respond",
      args: { deliveryId: deliveryOf(sent.body, ben), choice: "acknowledge" },
    });
    expect(pressed.body).toEqual({ answered: true, state: "answered" });

    // Ada answers on the web a moment later: it doesn't count, and she
    // sees who took it and how.
    const late = await call(ada, `/v1/asks/${item.id}/answer`, {
      method: "POST",
      body: { choice: "acknowledge" },
    });
    expect(late.status).toBe(200);
    expect(late.body.data).toMatchObject({
      answered: false,
      ask: {
        state: "answered",
        answer: { userId: ben.userId, channel: "phone", choice: "acknowledge" },
      },
    });
    expect((await call(ada, "/v1/asks")).body.data.items).toEqual([]);

    // The plugin heard one answer, Ada's call still ringing was withdrawn,
    // and Ben's call, which took the key press, was left to say goodbye.
    const items = await waitToHear(
      pluginId,
      (all) =>
        all.some(({ name }) => name === "ask.answered") &&
        all.some(({ name }) => name === "notification.withdraw"),
    );
    expect(items.filter(({ name }) => name === "ask.answered")).toEqual([
      {
        name: "ask.answered",
        event: expect.objectContaining({
          ask: "inc-1",
          threadId,
          userId: ben.userId,
          choice: "acknowledge",
          channel: "phone",
        }),
      },
    ]);
    expect(
      items
        .filter(({ name }) => name === "notification.withdraw")
        .map(({ event }) => event),
    ).toEqual([
      {
        deliveryId: deliveryOf(sent.body, ada),
        kind: "phone",
        reason: "answered",
      },
    ]);

    const info = await asPlugin(pluginId, "asks", { op: "get", id: "inc-1" });
    expect(info.body.result).toMatchObject({
      id: "inc-1",
      state: "answered",
      answer: { userId: ben.userId, channel: "phone" },
    });
    expect(
      info.body.result.people.map(({ userId }: { userId: string }) => userId),
    ).toEqual(expect.arrayContaining([ada.userId, ben.userId]));
  });

  it("send outcomes to the sender, where voicemail is not an answer", async () => {
    const { ada, ben, pluginId, threadId } = await team();

    const first = await page(pluginId, threadId, [ben], { id: "inc-2" });
    const benDelivery = deliveryOf(first.body, ben);
    expect(
      (
        await asPlugin(pluginId, "calls", {
          op: "outcome",
          args: { deliveryId: benDelivery, outcome: "voicemail" },
        })
      ).body,
    ).toEqual({ recorded: true });
    // The next step pages Ada on the same ask; a plugin built before asks
    // reports her pickup as "answered".
    const second = await page(pluginId, threadId, [ada], { id: "inc-2" });
    expect(second.body.ask).toEqual({ id: "inc-2", state: "open" });
    const adaDelivery = deliveryOf(second.body, ada);
    await asPlugin(pluginId, "calls", {
      op: "outcome",
      args: { deliveryId: adaDelivery, outcome: "answered" },
    });

    const items = await waitToHear(
      pluginId,
      (all) =>
        all.filter(({ name }) => name === "notification.outcome").length === 2,
    );
    expect(
      items
        .filter(({ name }) => name === "notification.outcome")
        .map(({ event }) => event),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          ask: "inc-2",
          notificationId: benDelivery,
          userId: ben.userId,
          channel: "phone",
          outcome: "voicemail",
        }),
        expect.objectContaining({
          ask: "inc-2",
          notificationId: adaDelivery,
          userId: ada.userId,
          outcome: "picked_up",
        }),
      ]),
    );
    // Neither outcome answered it.
    const info = (await asPlugin(pluginId, "asks", { op: "get", id: "inc-2" }))
      .body.result;
    expect(info.state).toBe("open");
    expect(items.some(({ name }) => name === "ask.answered")).toBe(false);
    expect(
      info.people.find(
        ({ userId }: { userId: string }) => userId === ben.userId,
      ).notifications[0].deliveries,
    ).toEqual([
      expect.objectContaining({
        channel: "phone",
        status: "sent",
        outcome: "voicemail",
      }),
    ]);

    // Ben left the workspace, so he can't open the Thread or answer.
    await env.DB.prepare("DELETE FROM member WHERE userId = ?")
      .bind(ben.userId)
      .run();
    expect(
      (
        await asPlugin(pluginId, "calls", {
          op: "respond",
          args: { deliveryId: benDelivery, choice: "acknowledge" },
        })
      ).body,
    ).toEqual({ answered: false, state: "open" });
  });

  it("keep their asks to the install that opened them", async () => {
    const { ada, ben, pluginId, threadId } = await team();
    const sent = await page(pluginId, threadId, [ben], { id: "inc-3" });
    // Ada's own copy of a pager, a different install.
    const other = await installAt(
      ada,
      "/v1/settings/personal/plugin-bundles",
      await pagerZip(
        `com.example.other-${crypto.randomUUID().slice(0, 8)}`,
        "calls-other.test",
      ),
    );
    expect(
      (await asPlugin(other, "asks", { op: "get", id: "inc-3" })).body,
    ).toEqual({ result: null });
    expect(
      (
        await asPlugin(other, "asks", {
          op: "answer",
          id: "inc-3",
          args: { userId: ben.userId },
        })
      ).body.result,
    ).toEqual({ answered: false, ask: null });
    expect(
      (
        await asPlugin(other, "calls", {
          op: "respond",
          args: {
            deliveryId: deliveryOf(sent.body, ben),
            choice: "acknowledge",
          },
        })
      ).body,
    ).toEqual({ answered: false, state: null });
    expect(
      (await asPlugin(pluginId, "asks", { op: "get", id: "inc-3" })).body.result
        .state,
    ).toBe("open");
  });

  it("fire a deadline once, again when moved, and end after 24 hours", async () => {
    const { ben, pluginId, threadId } = await team();
    const start = Date.now();
    const deadline = new Date(start + 10 * 60_000).toISOString();
    const sent = await page(pluginId, threadId, [ben], {
      id: "inc-4",
      deadline,
    });
    expect(sent.status).toBe(200);

    expect(await sweepAsks(bindings, new Date(start + 5 * 60_000))).toEqual({
      deadlines: 0,
      expired: 0,
    });
    expect(await sweepAsks(bindings, new Date(start + 11 * 60_000))).toEqual({
      deadlines: 1,
      expired: 0,
    });
    expect(await sweepAsks(bindings, new Date(start + 12 * 60_000))).toEqual({
      deadlines: 0,
      expired: 0,
    });
    const moved = new Date(start + 20 * 60_000).toISOString();
    await asPlugin(pluginId, "asks", {
      op: "update",
      id: "inc-4",
      args: { deadline: moved },
    });
    expect(await sweepAsks(bindings, new Date(start + 21 * 60_000))).toEqual({
      deadlines: 1,
      expired: 0,
    });
    const deadlines = (
      await waitToHear(
        pluginId,
        (all) => all.filter(({ name }) => name === "ask.deadline").length === 2,
      )
    )
      .filter(({ name }) => name === "ask.deadline")
      .map(({ event }) => event.deadline);
    expect(deadlines.sort()).toEqual([deadline, moved]);

    // A day later it has expired on its own: the sender hears it, the call
    // that never ended is withdrawn, and nobody can answer any more.
    // The sweep is the deployment's: it expires other tests' asks too.
    expect(
      (await sweepAsks(bindings, new Date(start + 24 * 60 * 60_000 + 60_000)))
        .expired,
    ).toBeGreaterThanOrEqual(1);
    expect(
      (await asPlugin(pluginId, "asks", { op: "get", id: "inc-4" })).body.result
        .state,
    ).toBe("expired");
    const items = await waitToHear(
      pluginId,
      (all) =>
        all.some(({ name }) => name === "ask.expired") &&
        all.some(({ name }) => name === "notification.withdraw"),
    );
    expect(
      items.find(({ name }) => name === "notification.withdraw")?.event,
    ).toEqual({
      deliveryId: deliveryOf(sent.body, ben),
      kind: "phone",
      reason: "expired",
    });
    expect(
      (
        await asPlugin(pluginId, "calls", {
          op: "respond",
          args: {
            deliveryId: deliveryOf(sent.body, ben),
            choice: "acknowledge",
          },
        })
      ).body,
    ).toEqual({ answered: false, state: "expired" });
  });

  it("answer from an email or push token once, and never from opening the link", async () => {
    const { ada, ben, cat, pluginId, threadId } = await team();
    await page(pluginId, threadId, [ada, ben], { id: "inc-5" });
    const askId = (await call(ben, `/v1/asks?threadId=${threadId}`)).body.data
      .items[0].id as string;
    const expiresAt = Date.now() + 60 * 60_000;
    const token = (person: Person, channel: "email" | "push", at = expiresAt) =>
      signAnswerToken(SECRET, {
        askId,
        userId: person.userId,
        choice: "acknowledge",
        channel,
        expiresAt: at,
      });
    const open = (value: string) =>
      app.request(
        `/api/asks/answer?token=${encodeURIComponent(value)}`,
        {},
        bindings,
      );
    const post = (value: string) =>
      app.request(
        "/api/asks/answer",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token: value }),
        },
        bindings,
      );
    const state = async () =>
      (await asPlugin(pluginId, "asks", { op: "get", id: "inc-5" })).body.result
        .state;

    // A scanner opening Ben's email link answers nothing.
    const benEmail = await token(ben, "email");
    const page1 = await open(benEmail);
    expect(page1.status).toBe(200);
    expect(await page1.text()).toContain("Acknowledge?");
    expect(await state()).toBe("open");

    // Forged, expired, and not-named tokens answer nothing.
    const forged = `${benEmail.slice(0, -4)}AAAA`;
    expect((await post(forged)).status).toBe(400);
    expect((await post(await token(ben, "push", Date.now() - 1))).status).toBe(
      400,
    );
    expect(await (await post(await token(cat, "push"))).json()).toMatchObject({
      answered: false,
    });
    expect(await state()).toBe("open");

    // Ada's push button answers, once.
    const adaPush = await token(ada, "push");
    expect(await (await post(adaPush)).json()).toEqual({
      answered: true,
      message: "Acknowledged",
    });
    expect(await (await post(adaPush)).json()).toEqual({
      answered: false,
      message: "Already handled",
    });
    // Ben's email confirm button, too late, says so.
    const confirm = await app.request(
      `/api/asks/answer?token=${encodeURIComponent(benEmail)}`,
      { method: "POST" },
      bindings,
    );
    expect(await confirm.text()).toContain("Already handled");
    const items = await waitToHear(pluginId, (all) =>
      all.some(({ name }) => name === "ask.answered"),
    );
    expect(
      items
        .filter(({ name }) => name === "ask.answered")
        .map(({ event }) => event),
    ).toEqual([
      expect.objectContaining({
        ask: "inc-5",
        userId: ada.userId,
        channel: "push",
      }),
    ]);
  });

  it("render an ask's choices in email and push", async () => {
    const delivery: ChannelDelivery = {
      notificationId: "ntf_00000000000000000000000000000001",
      recipient: {
        userId: "usr_1" as UserId,
        name: "Ada",
        email: "ada@example.test",
      },
      content: {
        headline: "Pager alerted you",
        title: "checkout-db",
        body: "p95 over 5 s",
        subject: "Database timeouts jumped",
        preview: "p95 over 5 s",
        reason: "you are on call",
        actorName: "Pager",
      },
      topic: "alert",
      threadId: "thr_1" as ThreadId,
      topicNoun: "alert",
      links: { open: `${origin}/threads/thr_1`, unsubscribe: `${origin}/u` },
      ask: {
        choices: [{ id: "acknowledge", label: "Acknowledge" }],
        answerUrl: `${origin}/api/asks/answer`,
        tokens: { acknowledge: "a1.payload.signature" },
      },
    };
    const email = notificationEmail(delivery);
    expect(email.text).toContain(
      `Acknowledge: ${origin}/api/asks/answer?token=a1.payload.signature`,
    );
    expect(email.html).toContain(
      `href="${origin}/api/asks/answer?token=a1.payload.signature"`,
    );
    expect(pushPayload(delivery, "alert", "thr_1").ask).toEqual({
      choices: [{ id: "acknowledge", label: "Acknowledge" }],
      answerUrl: `${origin}/api/asks/answer`,
      tokens: { acknowledge: "a1.payload.signature" },
    });
    const { ask: _ask, ...plain } = delivery;
    expect(notificationEmail(plain).text).not.toContain("/api/asks/answer");
    expect(pushPayload(plain, "alert", "thr_1").ask).toBeUndefined();
  });

  it("stop asking once closed, and never reopen", async () => {
    const { ada, ben, cat, pluginId, threadId } = await team();
    const sent = await page(pluginId, threadId, [ada, ben], { id: "inc-6" });
    // Cat isn't named: the plugin can't answer for her.
    expect(
      (
        await asPlugin(pluginId, "asks", {
          op: "answer",
          id: "inc-6",
          args: { userId: cat.userId },
        })
      ).body.result,
    ).toMatchObject({ answered: false, ask: { state: "open" } });
    expect(
      (await asPlugin(pluginId, "asks", { op: "close", id: "inc-6" })).body
        .result.state,
    ).toBe("closed");
    const items = await waitToHear(
      pluginId,
      (all) =>
        all.filter(({ name }) => name === "notification.withdraw").length === 2,
    );
    expect(
      items
        .filter(({ name }) => name === "notification.withdraw")
        .map(({ event }) => event.deliveryId)
        .sort(),
    ).toEqual([deliveryOf(sent.body, ada), deliveryOf(sent.body, ben)].sort());
    expect(items.some(({ name }) => name === "ask.answered")).toBe(false);

    // Another page under the same ask goes out, but asks nothing.
    placed = [];
    const again = await page(pluginId, threadId, [ben], { id: "inc-6" });
    expect(again.body.ask).toEqual({ id: "inc-6", state: "closed" });
    expect(placed).toHaveLength(1);
    expect(placed[0]?.ask).toBeNull();
    expect((await call(ben, "/v1/asks")).body.data.items).toEqual([]);

    // An ask belongs to one Thread.
    const elsewhere = await sharedThread(
      ada,
      (
        await env.DB.prepare(
          "SELECT workspace_id FROM projects JOIN threads ON threads.project_id = projects.id WHERE threads.id = ?",
        )
          .bind(threadId)
          .first<{ workspace_id: string }>()
      )?.workspace_id ?? "",
    );
    const refused = await page(pluginId, elsewhere, [ben], { id: "inc-6" });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toContain("another Thread");
  });
  it("tell someone removed from the Thread nothing more of it, and answer nothing for them", async () => {
    const { ada, ben, pluginId, threadId } = await team();
    await page(pluginId, threadId, [ada, ben], { id: "inc-7" });
    const askId = (await call(ben, `/v1/asks?threadId=${threadId}`)).body.data
      .items[0].id as string;
    const benEmail = await signAnswerToken(SECRET, {
      askId,
      userId: ben.userId,
      choice: "acknowledge",
      channel: "email",
      expiresAt: Date.now() + 60 * 60_000,
    });
    // Ada stops sharing the Thread: Ben can no longer open it.
    expect(
      (
        await call(ada, `/v1/threads/${threadId}/sharing`, {
          method: "PUT",
          body: { workspaceAccess: "none" },
        })
      ).status,
    ).toBe(200);

    // His web answer is refused as for an ask that names someone else,
    // and carries no Thread title, subject, or answerer.
    const web = await call(ben, `/v1/asks/${askId}/answer`, {
      method: "POST",
      body: { choice: "acknowledge" },
    });
    expect(web.status).toBe(404);
    expect(web.body.data).toMatchObject({ code: "ASK_NOT_FOUND" });
    expect(JSON.stringify(web.body)).not.toContain("Database timeouts");

    // His email link no longer shows the ask's subject or answers.
    const opened = await app.request(
      `/api/asks/answer?token=${encodeURIComponent(benEmail)}`,
      {},
      bindings,
    );
    expect(opened.status).toBe(400);
    expect(await opened.text()).not.toContain("Database timeouts");
    const posted = await app.request(
      "/api/asks/answer",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: benEmail }),
      },
      bindings,
    );
    expect(await posted.json()).toMatchObject({ answered: false });

    // Ada, who owns the Thread, still answers.
    const answered = await call(ada, `/v1/asks/${askId}/answer`, {
      method: "POST",
      body: { choice: "acknowledge" },
    });
    expect(answered.status).toBe(200);
    expect(answered.body.data.answered).toBe(true);
  });

  it("refuse an oversized answer body, and a long token before splitting it", async () => {
    const { ada, pluginId, threadId } = await team();
    await page(pluginId, threadId, [ada], { id: "inc-8" });
    const askId = (await call(ada, `/v1/asks?threadId=${threadId}`)).body.data
      .items[0].id as string;
    const token = await signAnswerToken(SECRET, {
      askId,
      userId: ada.userId,
      choice: "acknowledge",
      channel: "push",
      expiresAt: Date.now() + 60 * 60_000,
    });
    // A genuine token in a body past the 4 KB cap is not read.
    const huge = await app.request(
      "/api/asks/answer",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token, padding: "x".repeat(8 * 1024) }),
      },
      bindings,
    );
    expect(huge.status).toBe(400);
    expect(await huge.json()).toMatchObject({ answered: false });
    // A token longer than any signed one is refused before it is split.
    const split = vi.spyOn(String.prototype, "split");
    expect(await verifyAnswerToken(SECRET, ".".repeat(100_000))).toBe(
      undefined,
    );
    expect(split).not.toHaveBeenCalled();
    split.mockRestore();
    // The same token in a small body answers.
    const small = await app.request(
      "/api/asks/answer",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
      },
      bindings,
    );
    expect(await small.json()).toMatchObject({ answered: true });
  });
});
