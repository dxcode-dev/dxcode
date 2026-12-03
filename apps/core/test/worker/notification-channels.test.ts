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
import type { Bindings } from "../../src/http/types.js";
import {
  askLinkedAccounts,
  LinkedAccounts,
} from "../../src/notifications/accounts.js";
import { publishNotification } from "../../src/notifications/publish.js";
import { buildZip } from "../../src/settings/plugins/bundles/zip-fixture.js";
import { TEST_CONFIG_ENCRYPTION_KEYS } from "../../src/testing/bindings.js";
import { project, thread } from "./fixtures.js";
import { runRepositories } from "./runtime.js";

/**
 * Channels from plugins (wiki/notifications.md, "Channels"): a plugin that
 * provides the `phone` kind places dx's urgent calls, with its code on a
 * real Dynamic Worker and real D1, through the routes Settings and an
 * outside provider use. The test plays the call provider: every call the
 * plugin places is a request to a `*.test` host it answers.
 *
 * Ways it could fail, each covered below:
 * - a number rings before its owner confirmed it with a test call, or a
 *   confirmation survives a changed number, or a test call can be spammed;
 * - someone other than the owner reads the number back;
 * - a call goes through an install that does not run for the person
 *   (overlap.ts): another person's own, a workspace they left, or a
 *   workspace's copy their own copy replaces;
 * - a normal (not urgent) notification reaches the phone channel at all;
 * - a plugin notifies someone outside its workspace, about a Thread outside
 *   it, or someone who cannot open the Thread, or a personal install
 *   notifies anyone but its person;
 * - the sender cannot tell who was not reached and why;
 * - an install other than the one that placed a call reports its outcome,
 *   or one outcome is overwritten by another;
 * - a person is called past the hourly cap, or twice for one event;
 * - the number reaches a log line when the provider fails.
 */

const origin = "http://dx.test";
const bindings: Bindings = {
  DB: env.DB,
  LOADER: (env as unknown as { LOADER: WorkerLoader }).LOADER,
  DX_ENV: "local",
  DX_AUTH_URL: origin,
  DX_AUTH_TRUSTED_ORIGINS: origin,
  DX_CONFIG_ENCRYPTION_KEYS: TEST_CONFIG_ENCRYPTION_KEYS,
  BETTER_AUTH_SECRET: "notification-channels-secret-0000000",
  PLUGIN_TRIGGER_DELIVERY: env.PLUGIN_TRIGGER_DELIVERY,
};

/** Fake numbers only: +1 555 0100 xx. */
const BEN = "+15550100001";
const BEN_NEW = "+15550100002";
const CAT = "+15550100003";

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
        password: "notification-channels-password-123",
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
    body: (await response.json()) as {
      data: Record<string, unknown> & { code?: string };
    },
  };
};

/**
 * A phone plugin: it places each delivery as a POST to `provider`, and its
 * direct triggers let the test act as the plugin's own code would: `alerts`
 * sends an alert, `calls` reports a call's outcome.
 */
const pagerZip = (
  name: string,
  provider: string,
  notifies = true,
  schedules: ReadonlyArray<{ name: string; every: string }> = [],
) =>
  buildZip([
    {
      name: "plugin.json",
      content: JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
        name,
        displayName: `Pager ${provider}`,
        version: "1.0.0",
        extensions: {
          "dev.dxcode": {
            apiVersion: 1,
            entry: "dev.dxcode/index.js",
            channels: [{ kind: "phone" }],
            triggers: [
              { name: "alerts", delivery: "direct", headers: [] },
              { name: "calls", delivery: "direct", headers: [] },
            ],
            permissions: {
              network: [provider],
              ...(notifies ? { notifications: true } : {}),
            },
            ...(schedules.length === 0 ? {} : { schedules }),
          },
        },
      }),
    },
    {
      name: "dev.dxcode/index.js",
      content: `export default (dx) => {
  dx.on("notification.deliver", async (event, ctx) => {
    const response = await ctx.fetch("https://${provider}/place", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        deliveryId: event.deliveryId,
        to: event.to,
        headline: event.message.headline,
        body: event.message.body,
        test: event.test === true,
      }),
    });
    // A careless plugin: it logs the number, quotes it when it throws, and
    // puts it in its refusal code. None of it may reach dx's logs or rows.
    ctx.log.info("placing a call to " + event.to, { to: event.to, digits: Number(event.to.slice(1)) });
    if (response.status === 500) throw new Error("could not call " + event.to);
    if (response.status === 400)
      return { accepted: false, error: "bad_number_" + event.to.slice(1) };
    return response.status === 200
      ? { accepted: true }
      : { accepted: false, error: "refused" };
  });
  dx.on("job.run", async () => {
    // Its own work fails on a number it kept from a call.
    throw new Error("could not redial +15550100003");
  });
  dx.on("trigger.request", async (event, ctx) => {
    const input = JSON.parse(event.body || "{}");
    try {
      if (event.trigger.name === "alerts")
        return { status: 200, body: await ctx.notifications.send(input) };
      return { status: 200, body: await ctx.notifications.outcome(input) };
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

/** Asks the install's code, through its direct trigger, to act. */
const asPlugin = async (
  pluginId: string,
  trigger: "alerts" | "calls",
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
    body: (await response.json()) as Record<string, unknown>,
  };
};

interface Placed {
  readonly host: string;
  readonly deliveryId: string;
  readonly to: string;
  readonly headline: string;
  readonly body: string;
  readonly test: boolean;
}

/** Every call a plugin placed, in order, and how each provider answers. */
let placed: Array<Placed> = [];
let answers: Record<string, number> = {};

const realFetch = globalThis.fetch;

beforeEach(() => {
  placed = [];
  answers = {};
  vi.spyOn(globalThis, "fetch").mockImplementation(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input as RequestInfo, init);
      const host = new URL(request.url).hostname;
      if (!host.endsWith(".test")) return realFetch(input, init);
      placed.push({
        host,
        ...((await request.json()) as Omit<Placed, "host">),
      });
      return new Response(null, { status: answers[host] ?? 200 });
    },
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

const workspace = async (
  name: string,
  members: ReadonlyArray<readonly [Person, "owner" | "admin" | "member"]>,
) => {
  const id = `org_${crypto.randomUUID()}`;
  const slug = `${name.toLowerCase()}-${crypto.randomUUID().slice(0, 8)}`;
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, 1)",
    ).bind(id, name, slug),
    ...members.map(([person, role]) =>
      env.DB.prepare(
        "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, 1)",
      ).bind(`mem_${crypto.randomUUID()}`, id, person.userId, role),
    ),
  ]);
  return { id, slug };
};

/**
 * A Thread `owner` starts in `workspaceId` (null: their personal Project),
 * shared with its members or not.
 */
const threadIn = async (
  owner: Person,
  workspaceId: string | null,
  shared: boolean,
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
  if (workspaceId !== null)
    await env.DB.prepare("UPDATE projects SET workspace_id = ?2 WHERE id = ?1")
      .bind(projectId, workspaceId)
      .run();
  if (shared) {
    const response = await call(owner, `/v1/threads/${threadId}/sharing`, {
      method: "PUT",
      body: { workspaceAccess: "contribute" },
    });
    expect(response.status).toBe(200);
  }
  return threadId;
};

const setPhone = (person: Person, number: string) =>
  call(person, "/v1/notifications/phone", {
    method: "PUT",
    body: { number },
  });

/** Sets a number and confirms it the only way there is: a test call. */
const confirmPhone = async (person: Person, number: string) => {
  expect((await setPhone(person, number)).status).toBe(200);
  expect(
    (await call(person, "/v1/notifications/phone/test", { method: "POST" }))
      .status,
  ).toBe(200);
  expect(
    (await call(person, "/v1/notifications/phone/confirm", { method: "POST" }))
      .status,
  ).toBe(200);
  placed = [];
};

const urgent = (
  threadId: ThreadId,
  recipients: ReadonlyArray<UserId>,
  key = crypto.randomUUID(),
) =>
  publishNotification(bindings, {
    topic: "alert",
    sourceKey: `test:${key}`,
    recipients,
    threadId,
    actorName: "Log Watch",
    subject: "Database timeouts jumped",
    excerpt: "p95 over 5 s on checkout-db for 10 minutes.",
    urgent: true,
  });

const phoneOf = (
  result: Awaited<ReturnType<typeof urgent>>,
  userId: UserId,
) => {
  const reach = result.recipients.find((item) => item.userId === userId);
  return {
    attempted: reach?.attempted.find(({ channel }) => channel === "phone"),
    notReached: reach?.notReached.find(({ channel }) => channel === "phone"),
  };
};

describe("phone calls from a plugin's channel", () => {
  it("ring a number only after its owner confirmed it with a test call", async () => {
    const ada = await signUp("ada");
    const ben = await signUp("ben");
    const team = await workspace("Team", [
      [ada, "owner"],
      [ben, "member"],
    ]);
    const pagerId = await installAt(
      ada,
      `/v1/settings/workspaces/${team.slug}/plugin-bundles`,
      await pagerZip(
        `com.example.pager-${crypto.randomUUID().slice(0, 8)}`,
        "calls-team.test",
      ),
    );
    const incident = await threadIn(ada, team.id, true);

    // Before any number, Settings offers the workspace's plugin.
    const empty = await call(ben, "/v1/notifications/phone");
    expect(empty.body.data).toMatchObject({
      available: true,
      providers: [
        {
          pluginId: pagerId,
          name: "Pager calls-team.test",
          scope: "workspace",
          workspaceName: "Team",
        },
      ],
    });
    expect(empty.body.data.number).toBeUndefined();

    // A number starts unconfirmed, and nothing rings it.
    expect((await setPhone(ben, "5550100001")).status).toBe(400);
    const set = await setPhone(ben, BEN);
    expect(set.body.data).toMatchObject({ number: BEN });
    expect(set.body.data.testedAt).toBeUndefined();
    expect(set.body.data.confirmedAt).toBeUndefined();
    expect(
      (await call(ben, "/v1/notifications/phone/confirm", { method: "POST" }))
        .body.data.code,
    ).toBe("PHONE_NOT_TESTED");
    expect(phoneOf(await urgent(incident, [ben.userId]), ben.userId)).toEqual({
      attempted: undefined,
      notReached: { channel: "phone", reason: "phone number not confirmed" },
    });
    expect(placed).toEqual([]);

    // Nobody else reads it back.
    expect((await call(ada, "/v1/notifications/phone")).body.data.number).toBe(
      undefined,
    );

    // The test call goes to the number through the plugin, once a minute.
    const tested = await call(ben, "/v1/notifications/phone/test", {
      method: "POST",
    });
    expect(tested.status).toBe(200);
    expect(tested.body.data.testedAt).toEqual(expect.any(String));
    expect(placed).toEqual([
      expect.objectContaining({
        host: "calls-team.test",
        to: BEN,
        test: true,
        deliveryId: expect.stringMatching(/^test_[0-9a-f]{32}$/),
      }),
    ]);
    const again = await call(ben, "/v1/notifications/phone/test", {
      method: "POST",
    });
    expect([again.status, again.body.data.code]).toEqual([
      429,
      "PHONE_TEST_TOO_SOON",
    ]);
    expect(placed).toHaveLength(1);
    // Naming another number, or removing it and adding it again, does not
    // reset the limit: test calls cost the installer, whatever the number.
    await setPhone(ben, BEN_NEW);
    await call(ben, "/v1/notifications/phone", { method: "DELETE" });
    await setPhone(ben, BEN);
    expect(
      (await call(ben, "/v1/notifications/phone/test", { method: "POST" }))
        .status,
    ).toBe(429);
    expect(placed).toHaveLength(1);
    // Starting over cleared the test, so it is placed again a minute on.
    await env.DB.prepare(
      "UPDATE person_address SET test_requested_at = '2026-01-01T00:00:00.000Z' WHERE user_id = ?",
    )
      .bind(ben.userId)
      .run();
    expect(
      (await call(ben, "/v1/notifications/phone/test", { method: "POST" }))
        .status,
    ).toBe(200);
    expect(placed).toHaveLength(2);

    // Confirmed, the next urgent alert rings it.
    const confirmed = await call(ben, "/v1/notifications/phone/confirm", {
      method: "POST",
    });
    expect(confirmed.body.data.confirmedAt).toEqual(expect.any(String));
    placed = [];
    expect(phoneOf(await urgent(incident, [ben.userId]), ben.userId)).toEqual({
      attempted: { channel: "phone", status: "sent" },
      notReached: undefined,
    });
    expect(placed).toEqual([
      expect.objectContaining({
        host: "calls-team.test",
        to: BEN,
        test: false,
        headline: "Database timeouts jumped",
        body: "p95 over 5 s on checkout-db for 10 minutes.",
      }),
    ]);

    // A new number starts over.
    const changed = await setPhone(ben, BEN_NEW);
    expect(changed.body.data).toMatchObject({ number: BEN_NEW });
    expect(changed.body.data.confirmedAt).toBeUndefined();
    placed = [];
    expect(
      phoneOf(await urgent(incident, [ben.userId]), ben.userId).notReached,
    ).toEqual({ channel: "phone", reason: "phone number not confirmed" });
    expect(placed).toEqual([]);

    // Removed, it is gone.
    const removed = await call(ben, "/v1/notifications/phone", {
      method: "DELETE",
    });
    expect(removed.body.data.number).toBeUndefined();
  });

  it("place at most five test calls a day for one person", async () => {
    const ada = await signUp("ada");
    const team = await workspace("Team", [[ada, "owner"]]);
    await installAt(
      ada,
      `/v1/settings/workspaces/${team.slug}/plugin-bundles`,
      await pagerZip(
        `com.example.pager-${crypto.randomUUID().slice(0, 8)}`,
        "calls-team.test",
      ),
    );
    await setPhone(ada, BEN);
    const statuses: Array<number> = [];
    for (let attempt = 0; attempt < 6; attempt++) {
      // A minute passes between attempts.
      await env.DB.prepare(
        "UPDATE person_address SET test_requested_at = NULL WHERE user_id = ?",
      )
        .bind(ada.userId)
        .run();
      statuses.push(
        (await call(ada, "/v1/notifications/phone/test", { method: "POST" }))
          .status,
      );
    }
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
    expect(placed).toHaveLength(5);
  });

  it("never reach the phone for a notification that is not urgent", async () => {
    const ada = await signUp("ada");
    const ben = await signUp("ben");
    const team = await workspace("Team", [
      [ada, "owner"],
      [ben, "member"],
    ]);
    await installAt(
      ada,
      `/v1/settings/workspaces/${team.slug}/plugin-bundles`,
      await pagerZip(
        `com.example.pager-${crypto.randomUUID().slice(0, 8)}`,
        "calls-team.test",
      ),
    );
    const incident = await threadIn(ada, team.id, true);
    await confirmPhone(ben, BEN);
    const result = await publishNotification(bindings, {
      topic: "alert",
      sourceKey: `test:${crypto.randomUUID()}`,
      recipients: [ben.userId],
      threadId: incident,
      actorName: "Log Watch",
      excerpt: "Deploy finished.",
    });
    expect(phoneOf(result, ben.userId)).toEqual({
      attempted: undefined,
      notReached: undefined,
    });
    expect(placed).toEqual([]);
  });

  it("go through the install that runs for the person, about any Thread, a personal Project's included", async () => {
    const ada = await signUp("ada");
    const ben = await signUp("ben");
    const team = await workspace("Team", [
      [ada, "owner"],
      [ben, "member"],
    ]);
    await installAt(
      ada,
      `/v1/settings/workspaces/${team.slug}/plugin-bundles`,
      await pagerZip(
        `com.example.pager-${crypto.randomUUID().slice(0, 8)}`,
        "calls-team.test",
      ),
    );
    const inTeam = await threadIn(ada, team.id, true);
    // Ben's own Thread in his personal Project belongs to no workspace;
    // Team's plugins serve him there as everywhere.
    const bensOwn = await threadIn(ben, null, false);
    await confirmPhone(ben, BEN);
    await urgent(inTeam, [ben.userId]);
    await urgent(bensOwn, [ben.userId]);
    expect(placed.map(({ host }) => host)).toEqual([
      "calls-team.test",
      "calls-team.test",
    ]);
    placed = [];

    // A different phone plugin of his own runs beside Team's: his own
    // calls, on his own account.
    await installAt(
      ben,
      "/v1/settings/personal/plugin-bundles",
      await pagerZip(
        `com.example.own-${crypto.randomUUID().slice(0, 8)}`,
        "calls-own.test",
      ),
    );
    await urgent(inTeam, [ben.userId]);
    await urgent(bensOwn, [ben.userId]);
    expect(placed.map(({ host }) => host)).toEqual([
      "calls-own.test",
      "calls-own.test",
    ]);
    const providers = (await call(ben, "/v1/notifications/phone")).body.data
      .providers as ReadonlyArray<{ scope: string }>;
    expect(providers.map(({ scope }) => scope)).toEqual([
      "personal",
      "workspace",
    ]);
  });

  it("follow the overlap rule for the same plugin installed by a workspace and a member", async () => {
    const ada = await signUp("ada");
    const ben = await signUp("ben");
    const team = await workspace("Team", [
      [ada, "owner"],
      [ben, "member"],
    ]);
    const name = `com.example.pager-${crypto.randomUUID().slice(0, 8)}`;
    await installAt(
      ada,
      `/v1/settings/workspaces/${team.slug}/plugin-bundles`,
      await pagerZip(name, "calls-team.test"),
    );
    const overrides = (allowed: boolean) =>
      env.DB.prepare(
        "UPDATE workspace_policy SET allow_personal_plugin_install_overrides = ? WHERE workspace_id = ?",
      )
        .bind(allowed ? 1 : 0, team.id)
        .run();
    // Ben may install his own copy only while Team allows overrides.
    await overrides(true);
    await installAt(
      ben,
      "/v1/settings/personal/plugin-bundles",
      await pagerZip(name, "calls-own.test"),
    );
    const incident = await threadIn(ada, team.id, true);
    await confirmPhone(ben, BEN);

    // While Team allows it, Ben's copy runs instead of Team's.
    await urgent(incident, [ben.userId]);
    expect(placed.map(({ host }) => host)).toEqual(["calls-own.test"]);
    placed = [];

    // Without overrides, Team's copy runs for its members and Ben's own is
    // paused: Team's provider calls.
    await overrides(false);
    await urgent(incident, [ben.userId]);
    expect(placed.map(({ host }) => host)).toEqual(["calls-team.test"]);
  });

  it("never reach someone through another person's install, or through a workspace they left", async () => {
    const ada = await signUp("ada");
    const ben = await signUp("ben");
    const cat = await signUp("cat");
    const team = await workspace("Team", [
      [ada, "owner"],
      [ben, "member"],
      [cat, "member"],
    ]);
    // Ada's own phone plugin serves Ada only.
    await installAt(
      ada,
      "/v1/settings/personal/plugin-bundles",
      await pagerZip(
        `com.example.own-${crypto.randomUUID().slice(0, 8)}`,
        "calls-ada.test",
      ),
    );
    const incident = await threadIn(ada, team.id, true);
    // Ben's number is confirmed (as if through another plugin before).
    await setPhone(ben, BEN);
    await env.DB.prepare(
      "UPDATE person_address SET tested_at = '2026-11-30T00:00:00.000Z', confirmed_at = '2026-11-30T00:00:00.000Z' WHERE user_id = ?",
    )
      .bind(ben.userId)
      .run();
    expect(
      phoneOf(await urgent(incident, [ben.userId]), ben.userId).notReached,
    ).toEqual({
      channel: "phone",
      reason: "no plugin places phone calls for them",
    });
    expect(placed).toEqual([]);

    // Team's provider reaches Cat while she is a member, and not after.
    await installAt(
      ada,
      `/v1/settings/workspaces/${team.slug}/plugin-bundles`,
      await pagerZip(
        `com.example.pager-${crypto.randomUUID().slice(0, 8)}`,
        "calls-team.test",
      ),
    );
    await confirmPhone(cat, CAT);
    const catsOwn = await threadIn(cat, null, false);
    await urgent(catsOwn, [cat.userId]);
    expect(placed.map(({ host }) => host)).toEqual(["calls-team.test"]);
    placed = [];
    await env.DB.prepare(
      "DELETE FROM member WHERE organizationId = ? AND userId = ?",
    )
      .bind(team.id, cat.userId)
      .run();
    expect(
      phoneOf(await urgent(catsOwn, [cat.userId]), cat.userId).notReached,
    ).toEqual({
      channel: "phone",
      reason: "no plugin places phone calls for them",
    });
    expect(
      (await call(cat, "/v1/notifications/phone")).body.data.providers,
    ).toEqual([]);
    expect(placed).toEqual([]);
  });

  it("stop calling through a workspace install once its installer left", async () => {
    const ada = await signUp("ada");
    const ben = await signUp("ben");
    const dan = await signUp("dan");
    const team = await workspace("Team", [
      [ada, "owner"],
      [ben, "member"],
      [dan, "admin"],
    ]);
    // Dan installs it; it runs as Dan.
    await installAt(
      dan,
      `/v1/settings/workspaces/${team.slug}/plugin-bundles`,
      await pagerZip(
        `com.example.pager-${crypto.randomUUID().slice(0, 8)}`,
        "calls-team.test",
      ),
    );
    const incident = await threadIn(ada, team.id, true);
    await confirmPhone(ben, BEN);
    await urgent(incident, [ben.userId]);
    expect(placed.map(({ host }) => host)).toEqual(["calls-team.test"]);
    placed = [];
    await env.DB.prepare(
      "DELETE FROM member WHERE organizationId = ? AND userId = ?",
    )
      .bind(team.id, dan.userId)
      .run();
    expect(
      phoneOf(await urgent(incident, [ben.userId]), ben.userId).notReached,
    ).toEqual({
      channel: "phone",
      reason: "no plugin places phone calls for them",
    });
    expect(placed).toEqual([]);
  });

  it("keep the number out of logs and stored messages when the plugin's other code throws", async () => {
    const ada = await signUp("ada");
    const team = await workspace("Team", [[ada, "owner"]]);
    const pluginId = await installAt(
      ada,
      `/v1/settings/workspaces/${team.slug}/plugin-bundles`,
      await pagerZip(
        `com.example.pager-${crypto.randomUUID().slice(0, 8)}`,
        "calls-team.test",
        true,
        [{ name: "redial", every: "5m" }],
      ),
    );
    const lines: Array<string> = [];
    for (const level of ["debug", "info", "warn", "error", "log"] as const)
      vi.spyOn(console, level).mockImplementation((...values: unknown[]) => {
        lines.push(
          values
            .map((value) => JSON.stringify(value) ?? String(value))
            .join(" "),
        );
      });
    const { sweepServiceSchedules, syncServiceSchedules } = await import(
      "../../src/plugins/services/schedules.js"
    );
    const { loadRunningInstall } = await import(
      "../../src/plugins/services/installs.js"
    );
    // The minute cron writes an install's schedules; write them now.
    const install = await loadRunningInstall(env.DB, pluginId);
    if (install === undefined) throw new Error("Expected the install.");
    await syncServiceSchedules(env.DB, install);
    const runs: Array<Promise<unknown>> = [];
    await sweepServiceSchedules(
      bindings,
      new Date(Date.now() + 10 * 60_000),
      (promise) => runs.push(promise),
    );
    await Promise.all(runs);
    expect(runs).toHaveLength(1);
    const row = await env.DB.prepare(
      "SELECT last_status, last_message FROM plugin_service_schedule WHERE plugin_id = ?",
    )
      .bind(pluginId)
      .first<{ last_status: string; last_message: string }>();
    expect(row?.last_status).toBe("failed");
    expect(row?.last_message).toContain("could not redial");
    expect(row?.last_message).not.toContain("5550100003");
    expect(lines.join("\n")).toContain("plugin_schedule");
    expect(lines.join("\n")).not.toContain("5550100003");
  });

  it("take their limits from the workspace that pays, else the deployment, set by admins only", async () => {
    const ada = await signUp("ada");
    const ben = await signUp("ben");
    const team = await workspace("Team", [
      [ada, "owner"],
      [ben, "member"],
    ]);
    const pagerId = await installAt(
      ada,
      `/v1/settings/workspaces/${team.slug}/plugin-bundles`,
      await pagerZip(
        `com.example.pager-${crypto.randomUUID().slice(0, 8)}`,
        "calls-team.test",
      ),
    );
    const incident = await threadIn(ada, team.id, true);
    await confirmPhone(ben, BEN);
    const limitsPath = `/v1/settings/workspaces/${team.slug}/notification-limits`;

    // Only its admins read or set them.
    expect((await call(ben, limitsPath)).status).toBe(403);
    expect(
      (
        await call(ben, limitsPath, {
          method: "PUT",
          body: {
            overrides: {
              urgentPerHour: 50,
              pluginAlertsPerHour: null,
              phoneTestsPerDay: null,
              phoneTestIntervalSeconds: null,
            },
          },
        })
      ).status,
    ).toBe(403);
    const defaults = await call(ada, limitsPath);
    expect(defaults.body.data).toEqual({
      deployment: {
        urgentPerHour: 10,
        pluginAlertsPerHour: 30,
        phoneTestsPerDay: 5,
        phoneTestIntervalSeconds: 60,
      },
      overrides: {
        urgentPerHour: null,
        pluginAlertsPerHour: null,
        phoneTestsPerDay: null,
        phoneTestIntervalSeconds: null,
      },
      effective: {
        urgentPerHour: 10,
        pluginAlertsPerHour: 30,
        phoneTestsPerDay: 5,
        phoneTestIntervalSeconds: 60,
      },
    });
    const outOfRange = await call(ada, limitsPath, {
      method: "PUT",
      body: {
        overrides: {
          urgentPerHour: 0,
          pluginAlertsPerHour: null,
          phoneTestsPerDay: null,
          phoneTestIntervalSeconds: null,
        },
      },
    });
    expect(outOfRange.status).toBe(400);
    const set = await call(ada, limitsPath, {
      method: "PUT",
      body: {
        overrides: {
          urgentPerHour: 2,
          pluginAlertsPerHour: 1,
          phoneTestsPerDay: 1,
          phoneTestIntervalSeconds: null,
        },
      },
    });
    expect(set.body.data.effective).toEqual({
      urgentPerHour: 2,
      pluginAlertsPerHour: 1,
      phoneTestsPerDay: 1,
      phoneTestIntervalSeconds: 60,
    });

    // Two urgent calls an hour for Team's members; the third waits.
    for (let index = 0; index < 2; index++)
      expect(
        phoneOf(await urgent(incident, [ben.userId]), ben.userId).attempted,
      ).toEqual({ channel: "phone", status: "sent" });
    expect(
      phoneOf(await urgent(incident, [ben.userId]), ben.userId).notReached,
    ).toEqual({
      channel: "phone",
      reason: "2 urgent phone deliveries in the last hour",
    });

    // One alert an hour from Team's plugin to Ben.
    const alert = {
      threadId: incident,
      to: [ben.userId],
      subject: "Disk filling up",
      message: "80% used on db-1.",
    };
    expect(
      (
        (await asPlugin(pagerId, "alerts", { ...alert, key: "a" })).body
          .recipients as ReadonlyArray<unknown>
      ).length,
    ).toBe(1);
    expect(
      (await asPlugin(pagerId, "alerts", { ...alert, key: "b" })).body.refused,
    ).toEqual([
      {
        to: ben.userId,
        reason: "this plugin reached its limit of 1 an hour for them",
      },
    ]);

    // Ben already placed today's one test call (confirming his number).
    await env.DB.prepare(
      "UPDATE person_address SET test_requested_at = NULL WHERE user_id = ?",
    )
      .bind(ben.userId)
      .run();
    const test = await call(ben, "/v1/notifications/phone/test", {
      method: "POST",
    });
    expect([test.status, test.body.data.code]).toEqual([
      429,
      "PHONE_TEST_TOO_SOON",
    ]);
    expect(String(test.body.data.message)).toContain("1 a day");
  });

  it("take the deployment's own limits from DX_NOTIFICATION_LIMITS", async () => {
    const ada = await signUp("ada");
    const ben = await signUp("ben");
    const team = await workspace("Team", [
      [ada, "owner"],
      [ben, "member"],
    ]);
    await installAt(
      ada,
      `/v1/settings/workspaces/${team.slug}/plugin-bundles`,
      await pagerZip(
        `com.example.pager-${crypto.randomUUID().slice(0, 8)}`,
        "calls-team.test",
      ),
    );
    const incident = await threadIn(ada, team.id, true);
    await confirmPhone(ben, BEN);
    const deployment: Bindings = {
      ...bindings,
      // A value out of range is ignored; dx's own stands for it.
      DX_NOTIFICATION_LIMITS: JSON.stringify({
        urgentPerHour: 1,
        phoneTestsPerDay: 0,
      }),
    };
    const shown = await app.request(
      `/v1/settings/workspaces/${team.slug}/notification-limits`,
      { headers: { cookie: ada.cookie, origin } },
      deployment,
    );
    expect(
      ((await shown.json()) as { data: { deployment: unknown } }).data
        .deployment,
    ).toEqual({
      urgentPerHour: 1,
      pluginAlertsPerHour: 30,
      phoneTestsPerDay: 5,
      phoneTestIntervalSeconds: 60,
    });
    const urgentWith = () =>
      publishNotification(deployment, {
        topic: "alert",
        sourceKey: `test:${crypto.randomUUID()}`,
        recipients: [ben.userId],
        threadId: incident,
        actorName: "Log Watch",
        subject: "Database timeouts jumped",
        excerpt: "p95 over 5 s.",
        urgent: true,
      });
    expect(phoneOf(await urgentWith(), ben.userId).attempted).toEqual({
      channel: "phone",
      status: "sent",
    });
    expect(phoneOf(await urgentWith(), ben.userId).notReached).toEqual({
      channel: "phone",
      reason: "1 urgent phone deliveries in the last hour",
    });
  });

  it("let a workspace plugin alert its members about its Threads, say who was not reached, and take outcomes only from the install that called", async () => {
    const ada = await signUp("ada");
    const ben = await signUp("ben");
    const cat = await signUp("cat");
    const dan = await signUp("dan");
    const team = await workspace("Team", [
      [ada, "owner"],
      [ben, "member"],
      [cat, "member"],
    ]);
    const elsewhere = await workspace("Elsewhere", [[dan, "owner"]]);
    const pagerId = await installAt(
      ada,
      `/v1/settings/workspaces/${team.slug}/plugin-bundles`,
      await pagerZip(
        `com.example.pager-${crypto.randomUUID().slice(0, 8)}`,
        "calls-team.test",
      ),
    );
    const otherPagerId = await installAt(
      dan,
      `/v1/settings/workspaces/${elsewhere.slug}/plugin-bundles`,
      await pagerZip(
        `com.example.pager-${crypto.randomUUID().slice(0, 8)}`,
        "calls-elsewhere.test",
      ),
    );
    const incident = await threadIn(ada, team.id, true);
    const adasOwn = await threadIn(ada, team.id, false);
    const outside = await threadIn(dan, elsewhere.id, true);
    await confirmPhone(ben, BEN);

    const alert = {
      threadId: incident,
      // An entry shaped as neither a user id nor an @handle is refused for
      // itself; the others are still notified.
      to: [`@${ben.handle}`, cat.userId, dan.userId, "@dependabot[bot]"],
      subject: "Database timeouts jumped",
      message: "p95 over 5 s on checkout-db for 10 minutes.",
      urgent: true,
      key: "incident-1",
    };
    const sent = await asPlugin(pagerId, "alerts", alert);
    expect(sent.status).toBe(200);
    expect(sent.body).toEqual({
      recipients: [
        {
          userId: ben.userId,
          notificationId: expect.stringMatching(/^ntf_[0-9a-f]{32}$/),
          attempted: [{ channel: "phone", status: "sent" }],
          // This deployment sends no email or push.
          notReached: [
            { channel: "email", reason: "unavailable" },
            { channel: "push", reason: "unavailable" },
          ],
        },
        {
          userId: cat.userId,
          notificationId: expect.stringMatching(/^ntf_[0-9a-f]{32}$/),
          attempted: [],
          notReached: [
            { channel: "email", reason: "unavailable" },
            { channel: "push", reason: "unavailable" },
            { channel: "phone", reason: "no phone number" },
          ],
        },
      ],
      refused: [
        { to: dan.userId, reason: "not a member of the plugin's workspace" },
        {
          to: "@dependabot[bot]",
          reason: "not a member of the plugin's workspace",
        },
      ],
    });
    expect(placed).toEqual([
      expect.objectContaining({ host: "calls-team.test", to: BEN }),
    ]);
    const deliveryId = placed[0]?.deliveryId ?? "";
    expect(deliveryId).toMatch(/^ntf_[0-9a-f]{32}$/);

    // The same key again notifies nobody twice.
    placed = [];
    const repeat = await asPlugin(pagerId, "alerts", alert);
    expect(
      (repeat.body.recipients as ReadonlyArray<{ duplicate?: true }>).map(
        ({ duplicate }) => duplicate,
      ),
    ).toEqual([true, true]);
    expect(placed).toEqual([]);

    // Only the install that placed the call reports how it ended, once.
    expect(
      (
        await asPlugin(otherPagerId, "calls", {
          deliveryId,
          outcome: "not_answered",
        })
      ).body,
    ).toEqual({ recorded: false });
    expect(
      (await asPlugin(pagerId, "calls", { deliveryId, outcome: "answered" }))
        .body,
    ).toEqual({ recorded: true });
    expect(
      (await asPlugin(pagerId, "calls", { deliveryId, outcome: "failed" }))
        .body,
    ).toEqual({ recorded: false });
    expect(
      await env.DB.prepare(
        "SELECT status, outcome, provider_plugin_id FROM notification_delivery WHERE notification_id = ? AND channel = 'phone'",
      )
        .bind(deliveryId)
        .first(),
    ).toEqual({
      status: "sent",
      // "answered", the name before asks, is a pickup.
      outcome: "picked_up",
      provider_plugin_id: pagerId,
    });

    // Not about a Thread outside its workspace, nor to someone who cannot
    // open the Thread.
    expect(
      (
        await asPlugin(pagerId, "alerts", {
          ...alert,
          threadId: outside,
          key: "x",
        })
      ).body,
    ).toEqual({ error: "The Thread is not in the plugin's workspace." });
    const hidden = await asPlugin(pagerId, "alerts", {
      ...alert,
      threadId: adasOwn,
      to: [ben.userId],
      key: "hidden",
    });
    expect(hidden.body).toEqual({
      recipients: [],
      refused: [{ to: ben.userId, reason: "cannot open the Thread" }],
    });
    expect(placed).toEqual([]);
  });

  it("let a personal install alert only its own person", async () => {
    const ada = await signUp("ada");
    const ben = await signUp("ben");
    const team = await workspace("Team", [
      [ada, "owner"],
      [ben, "member"],
    ]);
    const ownId = await installAt(
      ada,
      "/v1/settings/personal/plugin-bundles",
      await pagerZip(
        `com.example.own-${crypto.randomUUID().slice(0, 8)}`,
        "calls-own.test",
      ),
    );
    const incident = await threadIn(ada, team.id, true);
    const sent = await asPlugin(ownId, "alerts", {
      threadId: incident,
      to: [ben.userId],
      subject: "Hello",
      message: "Hello",
    });
    expect(sent.body).toEqual({
      recipients: [],
      refused: [
        {
          to: ben.userId,
          reason: "a personal install notifies only its own person",
        },
      ],
    });
    const self = await asPlugin(ownId, "alerts", {
      threadId: incident,
      subject: "Hello",
      message: "Hello",
    });
    expect(
      (self.body.recipients as ReadonlyArray<{ userId: string }>).map(
        ({ userId }) => userId,
      ),
    ).toEqual([ada.userId]);
  });

  it("stop at the hourly cap, and keep the number out of every log line when the provider fails", async () => {
    const ada = await signUp("ada");
    const cat = await signUp("cat");
    const team = await workspace("Team", [
      [ada, "owner"],
      [cat, "member"],
    ]);
    await installAt(
      ada,
      `/v1/settings/workspaces/${team.slug}/plugin-bundles`,
      await pagerZip(
        `com.example.pager-${crypto.randomUUID().slice(0, 8)}`,
        "calls-team.test",
      ),
    );
    const incident = await threadIn(ada, team.id, true);
    await confirmPhone(cat, CAT);

    // The provider fails: the plugin throws an error that quotes the number.
    answers["calls-team.test"] = 500;
    const lines: Array<string> = [];
    for (const level of ["debug", "info", "warn", "error", "log"] as const)
      vi.spyOn(console, level).mockImplementation((...values: unknown[]) => {
        lines.push(
          values
            .map((value) => JSON.stringify(value) ?? String(value))
            .join(" "),
        );
      });
    const failed = await urgent(incident, [cat.userId]);
    expect(phoneOf(failed, cat.userId).attempted).toEqual({
      channel: "phone",
      status: "failed",
    });
    expect(lines.join("\n")).toContain("plugin_channel_delivery_threw");

    // The provider refuses: the plugin's refusal code quotes the number.
    answers["calls-team.test"] = 400;
    const refused = await urgent(incident, [cat.userId]);
    expect(phoneOf(refused, cat.userId).attempted).toEqual({
      channel: "phone",
      status: "failed",
    });
    const text = lines.join("\n");
    expect(text).toContain("plugin_log");
    expect(text).toContain("notification_delivery_failed");
    expect(text).not.toContain("5550100003");
    const errors = await env.DB.prepare(
      `SELECT delivery.error FROM notification_delivery AS delivery
         JOIN notification ON notification.id = delivery.notification_id
        WHERE notification.recipient_user_id = ? AND delivery.channel = 'phone'`,
    )
      .bind(cat.userId)
      .all<{ error: string | null }>();
    expect(errors.results.map(({ error }) => error).sort()).toEqual([
      "provider_refused",
      "provider_threw",
    ]);
    answers["calls-team.test"] = 200;

    // Ten urgent calls an hour, the failed ones included; the eleventh
    // waits.
    for (let index = 0; index < 8; index++)
      expect(
        phoneOf(await urgent(incident, [cat.userId]), cat.userId).attempted,
      ).toEqual({ channel: "phone", status: "sent" });
    placed = [];
    expect(
      phoneOf(await urgent(incident, [cat.userId]), cat.userId).notReached,
    ).toEqual({
      channel: "phone",
      reason: "10 urgent phone deliveries in the last hour",
    });
    expect(placed).toEqual([]);
  });
});

/**
 * A chat plugin that declares a kind on `account`: people link their chat
 * identity through it, and it delivers dx's notifications to that identity.
 * The test plays the chat service: `account.link` sends the person to
 * `https://<provider>/signin`, and the service's callback is the plugin's
 * `callback` trigger, which completes the link as the plugin's code would.
 */
const chatZip = (
  name: string,
  provider: string,
  kind = "chat",
  receive = false,
  version = "1.0.0",
) =>
  buildZip([
    {
      name: "plugin.json",
      content: JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
        name,
        displayName: `Chat ${provider}`,
        version,
        extensions: {
          "dev.dxcode": {
            apiVersion: 1,
            entry: "dev.dxcode/index.js",
            channels: [
              {
                kind,
                title: "Chat",
                address: "account",
                ...(receive ? { receive: true, updates: ["reply"] } : {}),
              },
            ],
            triggers: [{ name: "callback", delivery: "direct", headers: [] }],
            permissions: { network: [provider] },
          },
        },
      }),
    },
    {
      name: "dev.dxcode/index.js",
      content: `export default (dx) => {
  dx.on("account.link", async (event, ctx) => {
    await ctx.fetch("https://${provider}/link", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    });
    return event.person.name.startsWith("code")
      ? { code: "4821", instructions: "Send 4821 to the dx bot." }
      : { redirect: "https://${provider}/signin?link=" + event.linkId };
  });
  dx.on("conversation.reply", async () => ({ accepted: true }));
  dx.on("account.unlinked", async (event, ctx) => {
    await ctx.fetch("https://${provider}/unlinked", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    });
  });
  dx.on("notification.deliver", async (event, ctx) => {
    const response = await ctx.fetch("https://${provider}/message", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    });
    return response.status === 200
      ? { accepted: true }
      : { accepted: false, error: "refused" };
  });
  dx.on("trigger.request", async (event, ctx) => {
    try {
      return {
        status: 200,
        body: await ctx.accounts.complete(JSON.parse(event.body || "{}")),
      };
    } catch (error) {
      return { status: 400, body: { error: String(error.message) } };
    }
  });
};`,
    },
  ]);

/** What the chat service received, by path. */
const sentTo = (host: string, path: string) =>
  placed
    .filter((item) => item.host === host)
    .map((item) => item as unknown as Record<string, unknown>)
    .filter((item) => item.path === path);

/** Connect (POST) or Remove (DELETE) a chat link through one install. */
const linkPath = (pluginId: string, kind = "chat") =>
  `/v1/notifications/channels/${kind}/links/${pluginId}`;

/** One browser: a person's dx session, and the link cookies Connect set in it. */
interface Browser {
  readonly person: Person;
  /** `name=value` of each link cookie this browser holds. */
  readonly links: Array<string>;
}

const browserOf = (person: Person): Browser => ({ person, links: [] });

/** The browser's Cookie header: its session and its link cookies. */
const cookieOf = (browser: Browser) =>
  [browser.person.cookie, ...browser.links].filter(Boolean).join("; ");

/** Which browser pressed Connect for each linkId, for `finish` below. */
const connectedIn = new Map<string, Browser>();

/**
 * Presses Connect in `browser`: dx's answer, the Set-Cookie it sent, and
 * the link it started. The browser keeps the cookie, as a real one does.
 */
const connect = async (browser: Browser, pluginId: string, kind = "chat") => {
  const response = await app.request(
    linkPath(pluginId, kind),
    {
      method: "POST",
      headers: {
        cookie: cookieOf(browser),
        origin,
        "content-type": "application/json",
      },
    },
    bindings,
  );
  const setCookie =
    response.headers
      .getSetCookie()
      .find((value) => value.startsWith("__Secure-dx_link_")) ?? "";
  const cookie = /^(__Secure-dx_link_([0-9a-f]{32})=[^;]+)/.exec(setCookie);
  if (cookie?.[1] !== undefined && cookie[2] !== undefined) {
    browser.links.push(cookie[1]);
    connectedIn.set(`lnk_${cookie[2]}`, browser);
  }
  return {
    status: response.status,
    body: (await response.json()) as {
      data: Record<string, unknown> & { code?: string };
    },
    setCookie,
    linkId: cookie?.[2] === undefined ? undefined : `lnk_${cookie[2]}`,
  };
};

/** The confirm URL's token, the last segment of its path. */
const tokenOf = (confirmUrl: unknown) =>
  new URL(String(confirmUrl)).pathname.split("/").at(-1) ?? "";

/** What the confirm screen reads (GET) or sends (POST), from `browser`. */
const accountLinkCall = async (
  browser: Browser,
  token: string,
  step: "present" | "confirm",
) => {
  const response = await app.request(
    `/v1/notifications/account-links/${token}${step === "confirm" ? "/confirm" : ""}`,
    {
      method: step === "confirm" ? "POST" : "GET",
      headers: {
        cookie: cookieOf(browser),
        origin,
        "content-type": "application/json",
      },
    },
    bindings,
  );
  return {
    status: response.status,
    body: (await response.json()) as {
      data: Record<string, unknown> & { state?: string; reason?: string };
    },
  };
};
const present = (browser: Browser, token: string) =>
  accountLinkCall(browser, token, "present");
const confirm = (browser: Browser, token: string) =>
  accountLinkCall(browser, token, "confirm");

/** The links a person holds, straight from D1. */
const linksOf = async (person: Person) =>
  (
    await env.DB.prepare(
      "SELECT plugin_id, external_id, label FROM linked_account WHERE user_id = ?1",
    )
      .bind(person.userId)
      .all<{ plugin_id: string; external_id: string; label: string | null }>()
  ).results;

describe("linked accounts on a plugin's channel", () => {
  /**
   * Ways it could fail, each covered below:
   * - a plugin links an identity to someone who never pressed Connect, or
   *   another install completes a link dx asked a different one for;
   * - a link completes after it expired, or twice with different
   *   identities;
   * - one outside identity is linked to two people through one install;
   * - a link through one install replaces or unlinks the link through
   *   another, so someone whose workspace and own plugin both provide the
   *   kind keeps one;
   * - a link starts through an install that does not run for the person;
   * - a workspace's Thread reaches the person through another workspace's
   *   install, or reaches them twice;
   * - the plugin learns the person's dx id;
   * - a notification reaches the account without the person turning the
   *   kind on, or before they linked one, or after they removed it;
   * - the plugin that linked an account never hears it was removed;
   * - Settings offers a kind no plugin that runs for them declares;
   * - a person opens links without bound;
   * - a manifest claims a kind dx owns, or a kind on the wrong address.
   */
  beforeEach(() => {
    // The chat service records each request's path too.
    vi.mocked(globalThis.fetch).mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input as RequestInfo, init);
        const url = new URL(request.url);
        if (!url.hostname.endsWith(".test")) return realFetch(input, init);
        placed.push({
          host: url.hostname,
          path: url.pathname,
          ...((await request.json()) as object),
        } as unknown as Placed);
        return new Response(null, { status: answers[url.hostname] ?? 200 });
      },
    );
  });

  const complete = (pluginId: string, input: unknown) =>
    asPluginTrigger(pluginId, "callback", input);
  /**
   * The whole sign-in, as the person's browser goes through it: the plugin
   * completes, and the browser that pressed Connect opens the confirm URL
   * and presses Confirm. Answers as `complete` did when it wrote the link.
   */
  const finish = async (
    pluginId: string,
    input: {
      readonly linkId: string;
      readonly externalId: string;
      readonly label?: string;
    },
  ) => {
    const completed = await complete(pluginId, input);
    if (typeof completed.body.confirmUrl !== "string") return completed;
    const browser = connectedIn.get(input.linkId);
    if (browser === undefined) throw new Error("No browser pressed Connect.");
    const token = tokenOf(completed.body.confirmUrl);
    const shown = await present(browser, token);
    const done =
      shown.body.data.state === "confirm"
        ? await confirm(browser, token)
        : shown;
    return {
      status: done.status,
      body: (done.body.data.state === "linked"
        ? { linked: true, kind: done.body.data.kind }
        : { linked: false, refused: done.body.data.reason }) as Record<
        string,
        unknown
      >,
    };
  };

  it("link only the person who pressed Connect, through the install dx asked, once per identity and install", async () => {
    const ada = await signUp("ada");
    const ben = await signUp("ben");
    const cat = await signUp("cat");
    const team = await workspace("Team", [
      [ada, "owner"],
      [ben, "member"],
      [cat, "member"],
    ]);
    const chatId = await installAt(
      ada,
      `/v1/settings/workspaces/${team.slug}/plugin-bundles`,
      await chatZip(
        `com.example.chat-${crypto.randomUUID().slice(0, 8)}`,
        "chat-team.test",
      ),
    );
    // Another plugin of the same kind, Ben's own: it runs for Ben only.
    const otherId = await installAt(
      ben,
      "/v1/settings/personal/plugin-bundles",
      await chatZip(
        `com.example.chat-${crypto.randomUUID().slice(0, 8)}`,
        "chat-own.test",
      ),
    );

    // Settings lists the kind for Ada, unlinked, with its provider.
    const listed = await call(ada, "/v1/notifications/channels");
    expect(listed.status).toBe(200);
    expect(listed.body.data.channels).toEqual([
      {
        kind: "chat",
        title: "Chat",
        address: "account",
        providers: [
          expect.objectContaining({ pluginId: chatId, scope: "workspace" }),
        ],
        accounts: [],
      },
    ]);
    // An install that does not run for her cannot be linked through: Ben's
    // own plugin is his alone.
    const stranger = await connect(browserOf(ada), otherId);
    expect(stranger.status).toBe(400);
    expect(stranger.body.data.code).toBe("CHANNEL_UNAVAILABLE");
    expect(sentTo("chat-own.test", "/link")).toEqual([]);
    // The kind's rows are offered, off, and unavailable until linked.
    const rows = (await call(ada, "/v1/settings/personal/notifications")).body
      .data.subscriptions as ReadonlyArray<Record<string, unknown>>;
    expect(
      rows.filter((row) => row.channel === "chat").map((row) => row.title),
    ).toEqual([
      "Mentions on Chat",
      "Agent updates on Chat",
      "Snoozed Threads on Chat",
      "Agent notifications on Chat",
      "Alerts on Chat",
    ]);

    // Ada presses Connect: dx asks the provider, which never learns her id.
    const started = await connect(browserOf(ada), chatId);
    expect(started.status).toBe(200);
    const asked = sentTo("chat-team.test", "/link");
    expect(asked).toHaveLength(1);
    const linkId = String(asked[0]?.linkId);
    expect(linkId).toMatch(/^lnk_[0-9a-f]{32}$/);
    expect(started.body.data).toEqual({
      redirect: `https://chat-team.test/signin?link=${linkId}`,
      expiresAt: asked[0]?.expiresAt,
    });
    expect(asked[0]).toMatchObject({
      kind: "chat",
      person: { name: "ada" },
      returnUrl: `${origin}/settings/notifications?linked=chat`,
    });
    expect(JSON.stringify(asked)).not.toContain(ada.userId);

    // Ben's own plugin cannot complete a link dx asked another for, and a
    // made-up link completes nothing.
    expect(
      (await complete(otherId, { linkId, externalId: "T1:U42" })).body,
    ).toEqual({ linked: false, refused: "link_not_found" });
    expect(
      (
        await complete(chatId, {
          linkId: `lnk_${"0".repeat(32)}`,
          externalId: "T1:U42",
        })
      ).body,
    ).toEqual({ linked: false, refused: "link_not_found" });

    // The provider completes it; the callback retried changes nothing, and
    // the same link cannot then name another identity.
    expect(
      (
        await finish(chatId, {
          linkId,
          externalId: "T1:U42",
          label: "@ada in Acme",
        })
      ).body,
    ).toEqual({ linked: true, kind: "chat" });
    expect(
      (await complete(chatId, { linkId, externalId: "T1:U42" })).body,
    ).toEqual({ linked: true, kind: "chat" });
    expect(
      (await complete(chatId, { linkId, externalId: "T1:U99" })).body,
    ).toEqual({ linked: false, refused: "link_not_found" });
    expect(
      (await call(ada, "/v1/notifications/channels")).body.data.channels,
    ).toEqual([
      expect.objectContaining({
        kind: "chat",
        accounts: [
          {
            pluginId: chatId,
            name: expect.any(String),
            label: "@ada in Acme",
            linkedAt: expect.any(String),
            active: true,
          },
        ],
      }),
    ]);

    // Ben's own plugin, which runs for him before the workspace's, claims
    // the identity Ada linked. Its word is its own: Ada's link stands.
    const benStarted = await connect(browserOf(ben), otherId);
    expect(benStarted.status).toBe(200);
    const benLink = String(sentTo("chat-own.test", "/link")[0]?.linkId);
    expect(
      (await finish(otherId, { linkId: benLink, externalId: "T1:U42" })).body,
    ).toEqual({ linked: true, kind: "chat" });
    expect(
      (await call(ada, "/v1/notifications/channels")).body.data.channels,
    ).toEqual([
      expect.objectContaining({
        accounts: [
          expect.objectContaining({
            pluginId: chatId,
            label: "@ada in Acme",
            active: true,
          }),
        ],
      }),
    ]);

    // Through the workspace's plugin, which vouched for Ada, the identity
    // is hers: Cat cannot link it too.
    const catStarted = await connect(browserOf(cat), chatId);
    expect(catStarted.status).toBe(200);
    const catLink = String(sentTo("chat-team.test", "/link")[1]?.linkId);
    expect(
      (await complete(chatId, { linkId: catLink, externalId: "T1:U42" })).body,
    ).toEqual({ linked: false, refused: "account_taken" });
    expect(
      (await finish(chatId, { linkId: catLink, externalId: "T1:U7" })).body,
    ).toEqual({ linked: true, kind: "chat" });

    // Cat connects again with another identity: the install hears that the
    // one it replaced was removed.
    await connect(browserOf(cat), chatId);
    const relink = String(sentTo("chat-team.test", "/link")[2]?.linkId);
    expect(
      (await finish(chatId, { linkId: relink, externalId: "T1:U8" })).body,
    ).toEqual({ linked: true, kind: "chat" });
    expect(sentTo("chat-team.test", "/unlinked")).toEqual([
      expect.objectContaining({ kind: "chat", externalId: "T1:U7" }),
    ]);
  });

  it("deliver only through the install that linked the account, and list a link whose install is gone so it can be removed", async () => {
    const ada = await signUp("ada");
    const ben = await signUp("ben");
    const team = await workspace("Team", [
      [ada, "owner"],
      [ben, "member"],
    ]);
    const teamId = await installAt(
      ada,
      `/v1/settings/workspaces/${team.slug}/plugin-bundles`,
      await chatZip(
        `com.example.chat-${crypto.randomUUID().slice(0, 8)}`,
        "chat-linked.test",
      ),
    );
    const incident = await threadIn(ada, team.id, true);
    await connect(browserOf(ben), teamId);
    const linkId = String(sentTo("chat-linked.test", "/link")[0]?.linkId);
    expect(
      (await finish(teamId, { linkId, externalId: "ACME:U7" })).body,
    ).toEqual({ linked: true, kind: "chat" });
    await call(ben, "/v1/settings/personal/notifications", {
      method: "PUT",
      body: { topic: "alert", channel: "chat", enabled: true },
    });

    // Ben's own plugin of the same kind now runs for him first. Alerts
    // still go only through the workspace's, which linked the account.
    const ownId = await installAt(
      ben,
      "/v1/settings/personal/plugin-bundles",
      await chatZip(
        `com.example.chat-${crypto.randomUUID().slice(0, 8)}`,
        "chat-other.test",
      ),
    );
    placed = [];
    const reached = await urgent(incident, [ben.userId]);
    const chatReach = reached.recipients[0]?.attempted.find(
      ({ channel }) => channel === "chat",
    );
    expect(chatReach).toEqual({ channel: "chat", status: "sent" });
    expect(sentTo("chat-linked.test", "/message")).toEqual([
      expect.objectContaining({ to: "ACME:U7" }),
    ]);
    expect(sentTo("chat-other.test", "/message")).toEqual([]);

    // The workspace's plugin is removed: nothing reaches the account, and
    // Settings still lists the link, inactive, so Ben can remove it.
    const removedPlugin = await call(
      ada,
      `/v1/settings/workspaces/${team.slug}/plugin-bundles/${teamId}`,
      { method: "DELETE" },
    );
    expect(removedPlugin.status).toBeLessThan(300);
    placed = [];
    const after = await urgent(incident, [ben.userId]);
    expect(
      after.recipients[0]?.notReached.find(({ channel }) => channel === "chat"),
    ).toEqual({
      channel: "chat",
      reason:
        "the plugins that linked their chat accounts no longer run for them",
    });
    expect(sentTo("chat-other.test", "/message")).toEqual([]);
    expect(
      (await call(ben, "/v1/notifications/channels")).body.data.channels,
    ).toEqual([
      expect.objectContaining({
        kind: "chat",
        providers: [expect.objectContaining({ pluginId: ownId })],
        accounts: [
          expect.objectContaining({ pluginId: teamId, active: false }),
        ],
      }),
    ]);
    const rows = (await call(ben, "/v1/settings/personal/notifications")).body
      .data.subscriptions as ReadonlyArray<Record<string, unknown>>;
    expect(
      rows.find((row) => row.channel === "chat" && row.topic === "alert"),
    ).toMatchObject({ available: false });

    // Ben's own plugin goes too: the kind is declared for nobody, and the
    // link is still listed until he removes it.
    await call(ben, `/v1/settings/personal/plugin-bundles/${ownId}`, {
      method: "DELETE",
    });
    expect(
      (await call(ben, "/v1/notifications/channels")).body.data.channels,
    ).toEqual([
      {
        kind: "chat",
        title: "chat",
        address: "account",
        providers: [],
        accounts: [
          expect.objectContaining({ pluginId: teamId, active: false }),
        ],
      },
    ]);
    const removed = await call(ben, linkPath(teamId), {
      method: "DELETE",
    });
    expect(removed.body.data.channels).toEqual([]);
  });

  it("hold one link per install, and deliver a workspace's Thread only through that workspace's link or the person's own", async () => {
    const ada = await signUp("ada");
    const ben = await signUp("ben");
    const cat = await signUp("cat");
    // A person belongs to one workspace at most: Ben is in Acme, and also
    // runs his own chat plugin. Beta is Cat's.
    const acme = await workspace("Acme", [
      [ada, "owner"],
      [ben, "member"],
    ]);
    const beta = await workspace("Beta", [[cat, "owner"]]);
    const acmeId = await installAt(
      ada,
      `/v1/settings/workspaces/${acme.slug}/plugin-bundles`,
      await chatZip(
        `com.example.chat-${crypto.randomUUID().slice(0, 8)}`,
        "chat-acme.test",
      ),
    );
    const ownId = await installAt(
      ben,
      "/v1/settings/personal/plugin-bundles",
      await chatZip(
        `com.example.chat-${crypto.randomUUID().slice(0, 8)}`,
        "chat-mine.test",
      ),
    );
    const acmeThread = await threadIn(ada, acme.id, true);
    const betaThread = await threadIn(cat, beta.id, false);
    const own = await threadIn(ben, null, false);
    const linkThrough = async (
      pluginId: string,
      host: string,
      externalId: string,
    ) => {
      const started = await connect(browserOf(ben), pluginId);
      expect(started.status).toBe(200);
      const linkId = String(sentTo(host, "/link").at(-1)?.linkId);
      expect(
        (await finish(pluginId, { linkId, externalId, label: externalId }))
          .body,
      ).toEqual({ linked: true, kind: "chat" });
    };

    // Ben links through both installs: the second keeps the first, and
    // neither install hears of the other's.
    await linkThrough(acmeId, "chat-acme.test", "ACME:U7");
    await linkThrough(ownId, "chat-mine.test", "MINE:U9");
    expect(sentTo("chat-acme.test", "/unlinked")).toEqual([]);
    const listed = (await call(ben, "/v1/notifications/channels")).body.data
      .channels as ReadonlyArray<Record<string, unknown>>;
    expect(listed).toEqual([
      expect.objectContaining({
        kind: "chat",
        accounts: expect.arrayContaining([
          expect.objectContaining({
            pluginId: acmeId,
            label: "ACME:U7",
            active: true,
          }),
          expect.objectContaining({
            pluginId: ownId,
            label: "MINE:U9",
            active: true,
          }),
        ]),
      }),
    ]);
    expect(listed[0]?.accounts).toHaveLength(2);
    await call(ben, "/v1/settings/personal/notifications", {
      method: "PUT",
      body: { topic: "alert", channel: "chat", enabled: true },
    });
    const chatMessages = () => [
      ...sentTo("chat-acme.test", "/message").map((item) => item.to),
      ...sentTo("chat-mine.test", "/message").map((item) => item.to),
    ];

    // Acme's Thread goes through Acme's install, though his own runs for
    // him first; his own Project's Thread through his own. Once each.
    placed = [];
    await urgent(acmeThread, [ben.userId]);
    expect(chatMessages()).toEqual(["ACME:U7"]);
    placed = [];
    await urgent(own, [ben.userId]);
    expect(chatMessages()).toEqual(["MINE:U9"]);
    // Beta has no link of his: its Thread takes his own link, never
    // Acme's.
    placed = [];
    await urgent(betaThread, [ben.userId]);
    expect(chatMessages()).toEqual(["MINE:U9"]);

    // He removes his own link: his plugin hears which identity, Acme's
    // link stays, and Beta's Thread does not cross into Acme's chat.
    const removed = await call(ben, linkPath(ownId), { method: "DELETE" });
    expect(removed.status).toBe(200);
    expect(removed.body.data.channels).toEqual([
      expect.objectContaining({
        accounts: [expect.objectContaining({ pluginId: acmeId })],
      }),
    ]);
    expect(sentTo("chat-mine.test", "/unlinked")).toEqual([
      expect.objectContaining({ kind: "chat", externalId: "MINE:U9" }),
    ]);
    expect(sentTo("chat-acme.test", "/unlinked")).toEqual([]);
    placed = [];
    const crossed = await urgent(betaThread, [ben.userId]);
    expect(
      crossed.recipients[0]?.notReached.find(
        ({ channel }) => channel === "chat",
      ),
    ).toEqual({
      channel: "chat",
      reason: "no chat account linked for this Thread's workspace",
    });
    expect(chatMessages()).toEqual([]);
    await urgent(acmeThread, [ben.userId]);
    expect(chatMessages()).toEqual(["ACME:U7"]);
    // His own Project's Thread, with only Acme's link left, goes there.
    placed = [];
    await urgent(own, [ben.userId]);
    expect(chatMessages()).toEqual(["ACME:U7"]);
    // A Thread that is gone has no workspace to choose by: no account.
    placed = [];
    const gone = await urgent(`thr_${crypto.randomUUID()}` as ThreadId, [
      ben.userId,
    ]);
    expect(
      gone.recipients[0]?.notReached.find(({ channel }) => channel === "chat"),
    ).toEqual({ channel: "chat", reason: "the Thread no longer exists" });
    expect(chatMessages()).toEqual([]);

    // Two links through his own install finish at once: one stands, and
    // the install hears the other was replaced. One request completed
    // twice at once with two identities links one of them.
    const startOwn = async () => {
      await connect(browserOf(ben), ownId);
      return String(sentTo("chat-mine.test", "/link").at(-1)?.linkId);
    };
    const first = await startOwn();
    const second = await startOwn();
    placed = [];
    const both = await Promise.all([
      finish(ownId, { linkId: first, externalId: "MINE:A" }),
      finish(ownId, { linkId: second, externalId: "MINE:B" }),
    ]);
    expect(both.map(({ body }) => body)).toEqual([
      { linked: true, kind: "chat" },
      { linked: true, kind: "chat" },
    ]);
    const ownLink = (
      (await call(ben, "/v1/notifications/channels")).body.data.channels[0]
        .accounts as ReadonlyArray<{ pluginId: string; label?: string }>
    ).filter(({ pluginId }) => pluginId === ownId);
    expect(ownLink).toHaveLength(1);
    const winner = String(
      (
        await env.DB.prepare(
          "SELECT external_id FROM linked_account WHERE user_id = ?1 AND plugin_id = ?2",
        )
          .bind(ben.userId, ownId)
          .first<{ external_id: string }>()
      )?.external_id,
    );
    expect(sentTo("chat-mine.test", "/unlinked")).toEqual([
      expect.objectContaining({
        externalId: winner === "MINE:A" ? "MINE:B" : "MINE:A",
      }),
    ]);
    const twice = await startOwn();
    const raced = await Promise.all([
      finish(ownId, { linkId: twice, externalId: "MINE:C" }),
      finish(ownId, { linkId: twice, externalId: "MINE:D" }),
    ]);
    expect(
      raced.filter(({ body }) => body.linked === true).map(({ body }) => body),
    ).toEqual([{ linked: true, kind: "chat" }]);
    expect(raced.map(({ body }) => body)).toContainEqual({
      linked: false,
      refused: "link_not_found",
    });
  });

  it("refuse a link that expired, and more than five open at once", async () => {
    const ada = await signUp("ada");
    const chatId = await installAt(
      ada,
      "/v1/settings/personal/plugin-bundles",
      await chatZip(
        `com.example.chat-${crypto.randomUUID().slice(0, 8)}`,
        "chat-expiry.test",
      ),
    );
    for (let index = 0; index < 5; index++)
      expect((await connect(browserOf(ada), chatId)).status).toBe(200);
    const sixth = await connect(browserOf(ada), chatId);
    expect(sixth.status).toBe(429);
    expect(sixth.body.data.code).toBe("ACCOUNT_LINK_TOO_MANY");

    const linkId = String(sentTo("chat-expiry.test", "/link")[0]?.linkId);
    await env.DB.prepare(
      "UPDATE account_link_request SET expires_at = ?2 WHERE id = ?1",
    )
      .bind(linkId, new Date(Date.now() - 1_000).toISOString())
      .run();
    expect(
      (await complete(chatId, { linkId, externalId: "T1:U42" })).body,
    ).toEqual({ linked: false, refused: "link_expired" });
    // The expired one no longer counts against a new start.
    expect((await connect(browserOf(ada), chatId)).status).toBe(200);
  });

  it("offer a code instead of a sign-in page when the plugin answers one", async () => {
    const coder = await signUp("coder");
    const coderChatId = await installAt(
      coder,
      "/v1/settings/personal/plugin-bundles",
      await chatZip(
        `com.example.chat-${crypto.randomUUID().slice(0, 8)}`,
        "chat-code.test",
      ),
    );
    const started = await connect(browserOf(coder), coderChatId);
    expect(started.body.data).toEqual({
      code: "4821",
      instructions: "Send 4821 to the dx bot.",
      expiresAt: expect.any(String),
    });
    // The code reaches the bot with no browser round trip: the plugin's
    // word links it, and its message to the sender names the dx account.
    const linkId = String(sentTo("chat-code.test", "/link")[0]?.linkId);
    expect(
      (await complete(coderChatId, { linkId, externalId: "T1:U5" })).body,
    ).toEqual({ linked: true, kind: "chat" });
    expect(await linksOf(coder)).toEqual([
      { plugin_id: coderChatId, external_id: "T1:U5", label: null },
    ]);
  });

  it("deliver only the topics the person turned on, to the identity they linked, until they remove it", async () => {
    const ada = await signUp("ada");
    const ben = await signUp("ben");
    const team = await workspace("Team", [
      [ada, "owner"],
      [ben, "member"],
    ]);
    const chatId = await installAt(
      ada,
      `/v1/settings/workspaces/${team.slug}/plugin-bundles`,
      await chatZip(
        `com.example.chat-${crypto.randomUUID().slice(0, 8)}`,
        "chat-deliver.test",
      ),
    );
    const incident = await threadIn(ada, team.id, true);
    const mention = () =>
      publishNotification(bindings, {
        topic: "mention",
        sourceKey: `test:${crypto.randomUUID()}`,
        recipients: [ben.userId],
        threadId: incident,
        actorUserId: ada.userId,
        excerpt: "Can you look at checkout-db?",
      });
    const chatOf = (result: Awaited<ReturnType<typeof mention>>) => {
      const reach = result.recipients.find(
        (item) => item.userId === ben.userId,
      );
      return {
        attempted: reach?.attempted.find(({ channel }) => channel === "chat"),
        notReached: reach?.notReached.find(({ channel }) => channel === "chat"),
      };
    };

    // Off by default: nothing is read or sent for the kind.
    expect(chatOf(await mention())).toEqual({
      attempted: undefined,
      notReached: undefined,
    });
    // Turned on before linking: not reached, and the row says unavailable.
    expect(
      (
        await call(ben, "/v1/settings/personal/notifications", {
          method: "PUT",
          body: { topic: "mention", channel: "chat", enabled: true },
        })
      ).status,
    ).toBe(200);
    expect(chatOf(await mention()).notReached).toEqual({
      channel: "chat",
      reason: "no chat account linked",
    });

    await connect(browserOf(ben), chatId);
    const linkId = String(sentTo("chat-deliver.test", "/link")[0]?.linkId);
    expect(
      (await finish(chatId, { linkId, externalId: "T1:U7" })).body,
    ).toEqual({ linked: true, kind: "chat" });
    const rows = (await call(ben, "/v1/settings/personal/notifications")).body
      .data.subscriptions as ReadonlyArray<Record<string, unknown>>;
    expect(
      rows.find((row) => row.channel === "chat" && row.topic === "mention"),
    ).toMatchObject({ enabled: true, available: true });

    // A mention reaches the linked identity, not urgent; an alert he did
    // not turn on does not.
    placed = [];
    expect(chatOf(await mention()).attempted).toEqual({
      channel: "chat",
      status: "sent",
    });
    expect(sentTo("chat-deliver.test", "/message")).toEqual([
      expect.objectContaining({
        kind: "chat",
        to: "T1:U7",
        urgent: false,
        message: expect.objectContaining({ headline: "ada mentioned you" }),
      }),
    ]);
    placed = [];
    await urgent(incident, [ben.userId]);
    expect(sentTo("chat-deliver.test", "/message")).toEqual([]);

    // He removes it: the plugin hears which identity, and nothing more is
    // delivered.
    const removed = await call(ben, linkPath(chatId), {
      method: "DELETE",
    });
    expect(removed.status).toBe(200);
    expect(removed.body.data.channels).toEqual([
      expect.objectContaining({ accounts: [] }),
    ]);
    expect(sentTo("chat-deliver.test", "/unlinked")).toEqual([
      expect.objectContaining({ kind: "chat", externalId: "T1:U7" }),
    ]);
    placed = [];
    expect(chatOf(await mention()).notReached).toEqual({
      channel: "chat",
      reason: "no chat account linked",
    });
    expect(sentTo("chat-deliver.test", "/message")).toEqual([]);
  });

  it("keep Settings to the kinds declared for the person, and manifests off dx's own kinds", async () => {
    const ada = await signUp("ada");
    // No plugin declares `chat` for Ada.
    expect(
      (
        await call(ada, "/v1/settings/personal/notifications", {
          method: "PUT",
          body: { topic: "mention", channel: "chat", enabled: true },
        })
      ).status,
    ).toBe(400);
    const start = await call(ada, linkPath("plg_none"), {
      method: "POST",
    });
    expect(start.status).toBe(400);
    expect(start.body.data.code).toBe("CHANNEL_UNAVAILABLE");

    for (const [channels, reason] of [
      [[{ kind: "email", title: "Mail", address: "account" }], "dx's own"],
      [[{ kind: "chat", address: "account" }], "title is required"],
      [
        [{ kind: "chat", title: "Chat", address: "phone" }],
        'only the kind "phone"',
      ],
      [[{ kind: "phone", address: "account" }], 'set address to "phone"'],
      [[{ kind: "Chat!", title: "Chat", address: "account" }], "lowercase"],
    ] as const) {
      const zip = await buildZip([
        {
          name: "plugin.json",
          content: JSON.stringify({
            $schema:
              "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
            name: `com.example.bad-${crypto.randomUUID().slice(0, 8)}`,
            version: "1.0.0",
            extensions: {
              "dev.dxcode": {
                apiVersion: 1,
                entry: "dev.dxcode/index.js",
                channels,
              },
            },
          }),
        },
        { name: "dev.dxcode/index.js", content: "export default () => {};" },
      ]);
      const preview = await app.request(
        "/v1/settings/personal/plugin-bundles/preview?name=p.zip",
        {
          method: "POST",
          headers: {
            cookie: ada.cookie,
            origin,
            "content-type": "application/zip",
          },
          body: zip.slice(),
        },
        bindings,
      );
      expect(preview.status).toBe(400);
      expect(
        (await preview.json<{ data: { message: string } }>()).data.message,
      ).toContain(reason);
    }
  });

  it("refuse a bundle whose receiving kind takes no replies, whole, rather than turning its code off", async () => {
    // A kind that receives takes the agent's replies too: otherwise a
    // message dx could not deliver tells nobody. The plugin also brings a
    // skill, so turning only its code off would still install it, and an
    // update would silently stop its conversations.
    const ada = await signUp("ada");
    const zip = await buildZip([
      {
        name: "plugin.json",
        content: JSON.stringify({
          $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
          name: `com.example.silent-${crypto.randomUUID().slice(0, 8)}`,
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
                },
              ],
            },
          },
        }),
      },
      { name: "dev.dxcode/index.js", content: "export default () => {};" },
      {
        name: "skills/triage/SKILL.md",
        content:
          "---\nname: triage\ndescription: Triage a chat message.\n---\n\nRead it.\n",
      },
    ]);
    const preview = await app.request(
      "/v1/settings/personal/plugin-bundles/preview?name=p.zip",
      {
        method: "POST",
        headers: {
          cookie: ada.cookie,
          origin,
          "content-type": "application/zip",
        },
        body: zip.slice(),
      },
      bindings,
    );
    expect(preview.status, await preview.clone().text()).toBe(400);
    expect(
      (await preview.json<{ data: { message: string } }>()).data.message,
    ).toContain('add updates: ["reply"]');
  });
});

describe("confirming a linked account in the browser that pressed Connect", () => {
  /**
   * Login CSRF (wiki/plugin-api-design.md, "`people` and `accounts`"): Cara
   * presses Connect in her dx, sends the "Sign in with Chat" URL to Arjun,
   * and Arjun signs in. If that linked, Arjun's messages to dx would land
   * in Cara's Threads. Ways it could fail, each covered below:
   * - the plugin's `complete` writes the link, with no step in dx;
   * - the confirm screen passes in a browser without the cookie Connect set
   *   (Arjun's), or with another link's cookie;
   * - the confirm URL can be built from what Cara sees (the linkId in the
   *   sign-in URL), so she opens it herself once Arjun signed in;
   * - a person signed in to dx as someone else confirms the request, or is
   *   not told whose it is;
   * - an expired request is shown or confirmed;
   * - a request refused in one browser is then shown in another, or shown
   *   twice, or confirmed twice;
   * - a GET alone (a prefetch, a link scanner) writes the link, or a POST
   *   without the screen first does;
   * - the cookie is readable by script, sent over plain http, sent to
   *   other paths, or outlives the request;
   * - a browser with no dx session sees the URL without using it up, so
   *   it can be passed back to the person who pressed Connect.
   */
  beforeEach(() => {
    vi.mocked(globalThis.fetch).mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input as RequestInfo, init);
        const url = new URL(request.url);
        if (!url.hostname.endsWith(".test")) return realFetch(input, init);
        placed.push({
          host: url.hostname,
          path: url.pathname,
          ...((await request.json()) as object),
        } as unknown as Placed);
        return new Response(null, { status: 200 });
      },
    );
  });

  const emailOf = async (person: Person) =>
    String(
      (
        await env.DB.prepare('SELECT email FROM "user" WHERE id = ?1')
          .bind(person.userId)
          .first<{ email: string }>()
      )?.email,
    );

  /**
   * Cara's own chat plugin, Connect pressed in `browser`, and the plugin
   * completing with Arjun's identity: the confirm URL's token, and the
   * request.
   */
  const signedInElsewhere = async (cara: Person, browser = browserOf(cara)) => {
    const host = `chat-${crypto.randomUUID().slice(0, 8)}.test`;
    const pluginId = await installAt(
      cara,
      "/v1/settings/personal/plugin-bundles",
      await chatZip(
        `com.example.chat-${crypto.randomUUID().slice(0, 8)}`,
        host,
      ),
    );
    const started = await connect(browser, pluginId);
    expect(started.status).toBe(200);
    const linkId = String(started.linkId);
    const completed = await asPluginTrigger(pluginId, "callback", {
      linkId,
      externalId: "T1:ARJUN",
      label: "@arjun in Acme",
    });
    return {
      pluginId,
      host,
      linkId,
      browser,
      completed,
      token: tokenOf(completed.body.confirmUrl),
    };
  };

  it("write the link only when the browser that pressed Connect confirms it on dx's screen", async () => {
    const cara = await signUp("cara");
    const { pluginId, linkId, browser, completed, token } =
      await signedInElsewhere(cara);

    // Connect set a one-time cookie for this link alone: script cannot read
    // it, plain http never carries it, and it lapses with the request.
    const started = connectedIn.get(linkId);
    expect(started).toBe(browser);
    const attributes = (await env.DB.prepare(
      "SELECT browser_hash, answer FROM account_link_request WHERE id = ?1",
    )
      .bind(linkId)
      .first<{ browser_hash: string; answer: string }>()) ?? {
      browser_hash: "",
      answer: "",
    };
    expect(attributes.answer).toBe("redirect");
    expect(attributes.browser_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(browser.links[0]).not.toContain(attributes.browser_hash);

    // The plugin proved Arjun's identity: nothing is linked yet, and the
    // answer is a dx URL with a token Cara never saw (not the linkId).
    expect(completed.body).toEqual({
      linked: false,
      confirmUrl: expect.stringMatching(
        new RegExp(`^${origin}/link-account/[0-9a-f]{64}$`),
      ),
    });
    expect(String(completed.body.confirmUrl)).not.toContain(linkId.slice(4));
    expect(await linksOf(cara)).toEqual([]);
    // The linkId, which the sign-in URL carries, opens nothing.
    const guessed = await present(browser, linkId.slice(4).padEnd(64, "0"));
    expect(guessed.body.data).toEqual({
      state: "refused",
      reason: "not_found",
    });

    // Opened in the browser that pressed Connect, by the person who did:
    // the screen names both accounts. Still nothing linked.
    const shown = await present(browser, token);
    expect(shown.status).toBe(200);
    expect(shown.body.data).toEqual({
      state: "confirm",
      kind: "chat",
      service: "Chat",
      install: expect.any(String),
      label: "@arjun in Acme",
      receives: false,
      account: await emailOf(cara),
    });
    expect(await linksOf(cara)).toEqual([]);

    // Confirm, a POST: now it is linked, and Settings lists it.
    const confirmed = await confirm(browser, token);
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.data).toEqual({
      state: "linked",
      kind: "chat",
      service: "Chat",
      label: "@arjun in Acme",
    });
    expect(await linksOf(cara)).toEqual([
      { plugin_id: pluginId, external_id: "T1:ARJUN", label: "@arjun in Acme" },
    ]);
    // The plugin's callback retried says linked; the request is used up.
    expect(
      (
        await asPluginTrigger(pluginId, "callback", {
          linkId,
          externalId: "T1:ARJUN",
        })
      ).body,
    ).toEqual({ linked: true, kind: "chat" });
    expect((await confirm(browser, token)).body.data).toEqual({
      state: "refused",
      reason: "used",
    });
  });

  it("name the outside account on the screen even when the plugin gives no label", async () => {
    const cara = await signUp("cara");
    const host = `chat-${crypto.randomUUID().slice(0, 8)}.test`;
    const pluginId = await installAt(
      cara,
      "/v1/settings/personal/plugin-bundles",
      await chatZip(
        `com.example.chat-${crypto.randomUUID().slice(0, 8)}`,
        host,
      ),
    );
    const browser = browserOf(cara);
    const started = await connect(browser, pluginId);
    const completed = await asPluginTrigger(pluginId, "callback", {
      linkId: String(started.linkId),
      externalId: "T1:ARJUN",
    });
    const token = tokenOf(completed.body.confirmUrl);
    expect((await present(browser, token)).body.data).toMatchObject({
      state: "confirm",
      label: "T1:ARJUN",
    });
    expect((await confirm(browser, token)).body.data).toMatchObject({
      state: "linked",
      label: "T1:ARJUN",
    });
  });

  it("refuse a code for a kind whose messages run as the person (receive: true)", async () => {
    // Its bot can name the dx account only by a display name: Cara renames
    // herself "Arjun Rao", gets Arjun to send her code, and his messages
    // would run as her.
    const coder = await signUp("coder");
    const host = `chat-${crypto.randomUUID().slice(0, 8)}.test`;
    const pluginId = await installAt(
      coder,
      "/v1/settings/personal/plugin-bundles",
      await chatZip(
        `com.example.chat-${crypto.randomUUID().slice(0, 8)}`,
        host,
        "chat",
        true,
      ),
    );
    const started = await connect(browserOf(coder), pluginId);
    expect(started.status).toBe(400);
    expect(started.body.data.code).toBe("ACCOUNT_LINK_FAILED");
    const linkId = String(sentTo(host, "/link")[0]?.linkId);
    expect(
      await env.DB.prepare("SELECT 1 FROM account_link_request WHERE id = ?1")
        .bind(linkId)
        .first(),
    ).toBeNull();
    // A request that took a code before the install gained `receive`:
    // complete refuses it too, and nothing is linked.
    const sender = await signUp("sender");
    const redirectId = await installAt(
      sender,
      "/v1/settings/personal/plugin-bundles",
      await chatZip(
        `com.example.chat-${crypto.randomUUID().slice(0, 8)}`,
        `chat-${crypto.randomUUID().slice(0, 8)}.test`,
        "chat",
        true,
      ),
    );
    const open = await connect(browserOf(sender), redirectId);
    await env.DB.prepare(
      "UPDATE account_link_request SET answer = 'code' WHERE id = ?1",
    )
      .bind(String(open.linkId))
      .run();
    expect(
      (
        await asPluginTrigger(redirectId, "callback", {
          linkId: String(open.linkId),
          externalId: "T1:ARJUN",
        })
      ).body,
    ).toEqual({ linked: false, refused: "code_not_allowed" });
    expect(await linksOf(sender)).toEqual([]);
  });

  it("let only a link confirmed on dx's screen name a sender, even after a code link's kind gains receive", async () => {
    const personFor = (pluginId: string, externalId: string) =>
      askLinkedAccounts(LinkedAccounts.fromEnv(bindings), (accounts) =>
        accounts.personFor({ pluginId, kind: "chat", externalId }),
      );
    // A code link while the kind only sends: it links, and delivers, but
    // names no sender.
    const coder = await signUp("coder");
    const host = `chat-${crypto.randomUUID().slice(0, 8)}.test`;
    const name = `com.example.chat-${crypto.randomUUID().slice(0, 8)}`;
    const pluginId = await installAt(
      coder,
      "/v1/settings/personal/plugin-bundles",
      await chatZip(name, host),
    );
    const started = await connect(browserOf(coder), pluginId);
    expect(started.body.data).toMatchObject({ code: "4821" });
    const linkId = String(sentTo(host, "/link")[0]?.linkId);
    expect(
      (
        await asPluginTrigger(pluginId, "callback", {
          linkId,
          externalId: "T1:CODE",
        })
      ).body,
    ).toEqual({ linked: true, kind: "chat" });
    expect(await personFor(pluginId, "T1:CODE")).toBeUndefined();
    // The install gains receive: the code link still names no sender.
    const base = `/v1/settings/personal/plugin-bundles/${pluginId}/update`;
    const zip = await chatZip(name, host, "chat", true, "1.0.1");
    const send = (path: string) =>
      app.request(
        path,
        {
          method: "POST",
          headers: {
            cookie: coder.cookie,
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
    expect(
      (
        await send(
          `${base}?name=p.zip&integrity=${data.integrity}&acceptPermissions=1`,
        )
      ).status,
    ).toBe(200);
    expect(await personFor(pluginId, "T1:CODE")).toBeUndefined();
    // A link confirmed on the screen names its person.
    const cara = await signUp("cara");
    const confirmed = await signedInElsewhere(cara);
    await present(confirmed.browser, confirmed.token);
    expect(
      (await confirm(confirmed.browser, confirmed.token)).body.data.state,
    ).toBe("linked");
    expect(await personFor(confirmed.pluginId, "T1:ARJUN")).toBe(cara.userId);
  });

  it("build the confirm URL from DX_AUTH_URL's origin, so a trigger may redirect to it", async () => {
    const { isAccountLinkConfirmUrl } = await import(
      "../../src/notifications/accounts.js"
    );
    const cara = await signUp("cara");
    const host = `chat-${crypto.randomUUID().slice(0, 8)}.test`;
    const pluginId = await installAt(
      cara,
      "/v1/settings/personal/plugin-bundles",
      await chatZip(
        `com.example.chat-${crypto.randomUUID().slice(0, 8)}`,
        host,
      ),
    );
    const started = await connect(browserOf(cara), pluginId);
    // An upper-case host, the default port, and a path, as a deployment
    // may write it.
    const written = "HTTP://DX.TEST:80/base/";
    const { directTriggerUrl } = await import(
      "../../src/settings/triggers/direct.js"
    );
    const url = await directTriggerUrl(bindings, env.DB, pluginId, "callback");
    const response = await app.request(
      String(url),
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          linkId: String(started.linkId),
          externalId: "T1:ARJUN",
        }),
      },
      { ...bindings, DX_AUTH_URL: written },
    );
    const { confirmUrl } = (await response.json()) as { confirmUrl: string };
    expect(confirmUrl).toMatch(
      /^http:\/\/dx\.test\/link-account\/[0-9a-f]{64}$/,
    );
    expect(isAccountLinkConfirmUrl(confirmUrl, written)).toBe(true);
  });

  it("set the cookie HttpOnly, Secure, SameSite=Lax, on the link routes only, for the request's 15 minutes", async () => {
    const cara = await signUp("cara");
    const host = "chat-cookie.test";
    const pluginId = await installAt(
      cara,
      "/v1/settings/personal/plugin-bundles",
      await chatZip(
        `com.example.chat-${crypto.randomUUID().slice(0, 8)}`,
        host,
      ),
    );
    const started = await connect(browserOf(cara), pluginId);
    const attributes = started.setCookie
      .split(";")
      .slice(1)
      .map((part) => part.trim().toLowerCase());
    // __Secure-: a sibling subdomain cannot set one over it.
    expect(started.setCookie).toMatch(
      /^__Secure-dx_link_[0-9a-f]{32}=[0-9a-f]{64};/,
    );
    expect(attributes).toEqual(
      expect.arrayContaining([
        "httponly",
        "secure",
        "samesite=lax",
        "path=/v1/notifications/account-links",
        "max-age=900",
      ]),
    );
  });

  it("refuse a browser without the cookie, or with another link's, and use the request up", async () => {
    const cara = await signUp("cara");
    const arjun = await signUp("arjun");
    // Cara's URL, opened in Arjun's browser, signed in to his own dx.
    const forwarded = await signedInElsewhere(cara);
    const inArjuns = await present(browserOf(arjun), forwarded.token);
    expect(inArjuns.body.data).toEqual({
      state: "refused",
      reason: "wrong_browser",
    });
    // Pasted into Cara's browser afterwards, it is used up.
    expect(
      (await present(forwarded.browser, forwarded.token)).body.data,
    ).toEqual({ state: "refused", reason: "used" });
    expect(
      (await confirm(forwarded.browser, forwarded.token)).body.data,
    ).toEqual({ state: "refused", reason: "used" });

    // A cookie from another Connect, in the same session, does not stand
    // in for this link's.
    const other = await signedInElsewhere(cara);
    const elsewhere = browserOf(cara);
    const second = await signedInElsewhere(cara, elsewhere);
    elsewhere.links.splice(0, elsewhere.links.length, ...other.browser.links);
    expect((await present(elsewhere, second.token)).body.data).toEqual({
      state: "refused",
      reason: "wrong_browser",
    });
    // A forged value under the right name fails the same way.
    const third = await signedInElsewhere(cara);
    const forged = browserOf(cara);
    forged.links.push(
      `${String(third.browser.links[0]).split("=")[0]}=${"0".repeat(64)}`,
    );
    expect((await present(forged, third.token)).body.data).toEqual({
      state: "refused",
      reason: "wrong_browser",
    });
    expect((await present(third.browser, third.token)).body.data).toEqual({
      state: "refused",
      reason: "used",
    });
    expect(await linksOf(cara)).toEqual([]);
  });

  it("refuse a person signed in as someone else, and tell them whose request it is", async () => {
    const cara = await signUp("cara");
    const dan = await signUp("dan");
    const request = await signedInElsewhere(cara);
    // The same browser, now signed in to dx as Dan.
    const switched: Browser = { person: dan, links: request.browser.links };
    expect((await present(switched, request.token)).body.data).toEqual({
      state: "refused",
      reason: "wrong_account",
      account: await emailOf(cara),
    });
    expect((await present(request.browser, request.token)).body.data).toEqual({
      state: "refused",
      reason: "used",
    });
    expect(await linksOf(cara)).toEqual([]);
    expect(await linksOf(dan)).toEqual([]);

    // Shown to Cara, then confirmed as Dan: refused, and nobody linked.
    const later = await signedInElsewhere(cara);
    expect((await present(later.browser, later.token)).body.data.state).toBe(
      "confirm",
    );
    expect(
      (await confirm({ person: dan, links: later.browser.links }, later.token))
        .body.data,
    ).toEqual({
      state: "refused",
      reason: "wrong_account",
      account: await emailOf(cara),
    });
    expect((await confirm(later.browser, later.token)).body.data).toEqual({
      state: "refused",
      reason: "used",
    });
    expect(await linksOf(cara)).toEqual([]);
    expect(await linksOf(dan)).toEqual([]);
  });

  it("refuse an expired request, shown or confirmed", async () => {
    const cara = await signUp("cara");
    const expire = (linkId: string) =>
      env.DB.prepare(
        "UPDATE account_link_request SET expires_at = ?2 WHERE id = ?1",
      )
        .bind(linkId, new Date(Date.now() - 1_000).toISOString())
        .run();
    const unopened = await signedInElsewhere(cara);
    await expire(unopened.linkId);
    expect((await present(unopened.browser, unopened.token)).body.data).toEqual(
      { state: "refused", reason: "expired", minutes: 15 },
    );
    const opened = await signedInElsewhere(cara);
    expect((await present(opened.browser, opened.token)).body.data.state).toBe(
      "confirm",
    );
    await expire(opened.linkId);
    expect((await confirm(opened.browser, opened.token)).body.data).toEqual({
      state: "refused",
      reason: "expired",
      minutes: 15,
    });
    expect(await linksOf(cara)).toEqual([]);
  });

  it("refuse a request already used: shown once, confirmed once", async () => {
    const cara = await signUp("cara");
    const request = await signedInElsewhere(cara);
    expect(
      (await present(request.browser, request.token)).body.data.state,
    ).toBe("confirm");
    // Shown again, as a reload or a second tab would: used.
    expect((await present(request.browser, request.token)).body.data).toEqual({
      state: "refused",
      reason: "used",
    });
    // The screen first shown still confirms; once.
    expect(
      (await confirm(request.browser, request.token)).body.data.state,
    ).toBe("linked");
    expect((await confirm(request.browser, request.token)).body.data).toEqual({
      state: "refused",
      reason: "used",
    });
    expect(await linksOf(cara)).toHaveLength(1);
  });

  it("link nothing without Confirm: a GET alone, or a POST without the screen", async () => {
    const cara = await signUp("cara");
    // Shown, never confirmed: nothing linked, and nothing after it lapses.
    const shownOnly = await signedInElsewhere(cara);
    expect(
      (await present(shownOnly.browser, shownOnly.token)).body.data.state,
    ).toBe("confirm");
    expect(await linksOf(cara)).toEqual([]);

    // A POST with no screen shown first: refused, and the request is used.
    const posted = await signedInElsewhere(cara);
    expect((await confirm(posted.browser, posted.token)).body.data).toEqual({
      state: "refused",
      reason: "not_presented",
    });
    expect((await present(posted.browser, posted.token)).body.data).toEqual({
      state: "refused",
      reason: "used",
    });
    expect(await linksOf(cara)).toEqual([]);
  });

  it("use the request up in a signed-out browser without the cookie, and ask the one holding it to sign in", async () => {
    const cara = await signUp("cara");
    const signedOut = async (browser: Browser, token: string) => {
      const response = await app.request(
        `/v1/notifications/account-links/${token}/signed-out`,
        { headers: { cookie: browser.links.join("; ") } },
        bindings,
      );
      return {
        status: response.status,
        body: (await response.json()) as { data: Record<string, unknown> },
      };
    };
    // Arjun has no dx session: his browser lands on the URL signed out.
    // The request is used up, so he cannot pass it on to Cara.
    const forwarded = await signedInElsewhere(cara);
    const arjuns = await signedOut(browserOf(cara), forwarded.token);
    expect(arjuns.body.data).toEqual({
      state: "refused",
      reason: "wrong_browser",
    });
    // browserOf gives no link cookies; Cara's own browser now finds it used.
    expect(
      (await present(forwarded.browser, forwarded.token)).body.data,
    ).toEqual({ state: "refused", reason: "used" });
    // Cara's own browser, signed out a moment: asked to sign in, and the
    // request stays open for the screen after sign-in.
    const own = await signedInElsewhere(cara);
    expect((await signedOut(own.browser, own.token)).body.data).toEqual({
      state: "sign_in",
    });
    expect((await present(own.browser, own.token)).body.data.state).toBe(
      "confirm",
    );
    expect((await confirm(own.browser, own.token)).body.data.state).toBe(
      "linked",
    );
  });

  it("refuse Connect in one browser finished in another, end to end, with no way to reuse the request", async () => {
    const cara = await signUp("cara");
    const arjun = await signUp("arjun");
    const caras = browserOf(cara);
    const arjuns = browserOf(arjun);
    // Cara presses Connect; Arjun opens her sign-in URL and signs in; the
    // plugin sends his browser to the confirm URL.
    const request = await signedInElsewhere(cara, caras);
    expect((await present(arjuns, request.token)).body.data).toEqual({
      state: "refused",
      reason: "wrong_browser",
    });
    expect((await confirm(arjuns, request.token)).body.data).toEqual({
      state: "refused",
      reason: "used",
    });
    // Arjun sends Cara the URL: used up, shown or confirmed.
    expect((await present(caras, request.token)).body.data).toEqual({
      state: "refused",
      reason: "used",
    });
    expect((await confirm(caras, request.token)).body.data).toEqual({
      state: "refused",
      reason: "used",
    });
    // The plugin cannot reissue it with the same identity once shown.
    expect(
      (
        await asPluginTrigger(request.pluginId, "callback", {
          linkId: request.linkId,
          externalId: "T1:ARJUN",
        })
      ).body,
    ).toEqual({ linked: false, refused: "link_not_found" });
    expect(await linksOf(cara)).toEqual([]);
    expect(await linksOf(arjun)).toEqual([]);
  });
});

/** Calls one of a plugin's direct triggers as the outside service does. */
const asPluginTrigger = async (
  pluginId: string,
  trigger: string,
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
    body: (await response.json()) as Record<string, unknown>,
  };
};
