/**
 * Email and push stay exactly as they were when channels come from plugins.
 *
 * The snapshot beside this file was recorded on the publisher before plugin
 * channels existed. It holds, for each everyday notification, every D1
 * statement the publisher runs, how many round trips it takes, and what
 * each person received. Ways the plugin-channel work could change email and
 * push without anyone noticing, each caught by the snapshot changing:
 * - an extra read on every publish (plugin installs, phone numbers, a cap);
 * - a different statement for the reads that are there today;
 * - a person who got an email or a push no longer getting it, or the
 *   reverse;
 * - a different delivery record for email or push.
 */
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
import type { Bindings } from "../../src/http/types.js";
import {
  type NotificationEvent,
  publishNotification,
} from "../../src/notifications/publish.js";
import { registerPushSubscription } from "../../src/notifications/push-devices.js";
import { setNotificationPreference } from "../../src/notifications/repository.js";
import {
  TEST_AUTH_SECRET,
  TEST_RUNNER_PROFILE_CATALOG,
} from "../../src/testing/bindings.js";
import { countD1Calls } from "./d1-call-counter.js";
import { project, thread } from "./fixtures.js";
import { runRepositories } from "./runtime.js";

const owner = "stmt-owner" as UserId;
const member = "stmt-member" as UserId;
const quiet = "stmt-quiet" as UserId;
const workspaceId = "stmt-workspace";
const ownerProject = project(
  "prj_00000000-0000-4000-8000-000000000d01",
  owner,
  "stmt-owner-personal",
);
const sharedThread = thread(
  "thr_00000000-0000-4000-8000-000000000d01",
  ownerProject.id as ProjectId,
  owner,
);

const base64Url = (bytes: Uint8Array) => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
};

const vapid = await (async () => {
  const pair = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const raw = new Uint8Array(
    await crypto.subtle.exportKey("raw", pair.publicKey),
  );
  return { publicKey: base64Url(raw), privateKey: jwk.d ?? "" };
})();

/** A browser's subscription keys: a P-256 public key and an auth secret. */
const deviceKeys = async () => {
  const pair = (await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  )) as CryptoKeyPair;
  return {
    p256dh: base64Url(
      new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)),
    ),
    auth: base64Url(crypto.getRandomValues(new Uint8Array(16))),
  };
};

let emails: Array<{ to: string; subject: string }> = [];
let pushes: Array<string> = [];

const bindingsWith = (db: D1Database): Bindings => ({
  DB: db,
  AI: { run: async () => ({}) } as unknown as Ai,
  DX_RUNNER_PROFILE_CATALOG: TEST_RUNNER_PROFILE_CATALOG,
  DX_AUTH_URL: "https://dx.test",
  BETTER_AUTH_SECRET: TEST_AUTH_SECRET,
  DX_SIGN_IN_PROVIDERS: "email-password",
  DX_AUTH_EMAIL_FROM: "notify@dx.test",
  EMAIL: {
    send: async (message: { to: string; subject: string }) => {
      emails.push({ to: message.to, subject: message.subject });
      return { messageId: `m-${emails.length}` };
    },
  } as unknown as SendEmail,
  DX_PUSH_VAPID_PUBLIC_KEY: vapid.publicKey,
  DX_PUSH_VAPID_PRIVATE_KEY: vapid.privateKey,
});

const user = (id: string, name: string) =>
  env.DB.prepare(
    'INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, 1, 1)',
  ).bind(id, name, `${id}@example.com`);

/** What one publish did: its statements, sorted, and what people received. */
const publish = async (event: NotificationEvent) => {
  emails = [];
  pushes = [];
  const counter = countD1Calls(env.DB);
  await publishNotification(bindingsWith(counter.db), event);
  const deliveries = await env.DB.prepare(
    `SELECT notification.recipient_user_id AS recipient, delivery.channel,
            delivery.status, delivery.error
       FROM notification_delivery AS delivery
       JOIN notification ON notification.id = delivery.notification_id
      WHERE notification.source_key = ?1
      ORDER BY recipient, delivery.channel`,
  )
    .bind(event.sourceKey)
    .all();
  return {
    roundTrips: counter.calls.length,
    statements: counter.calls
      .map((call) => `${call.method}: ${call.sql.join(" ; ")}`)
      .sort(),
    emails: emails.map(({ to, subject }) => `${to}: ${subject}`).sort(),
    pushes: [...pushes].sort(),
    deliveries: deliveries.results,
  };
};

beforeEach(async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input as RequestInfo, init);
      if (!request.url.startsWith("https://push.test/"))
        throw new Error(`Unexpected request: ${request.url}`);
      pushes.push(request.url);
      return new Response(null, { status: 201 });
    },
  );
  await env.DB.batch([
    user(owner, "Ada Owner"),
    user(member, "Ben Member"),
    user(quiet, "Cat Quiet"),
    env.DB.prepare(
      "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, 'Statements', 'statements', 1)",
    ).bind(workspaceId),
    env.DB.prepare(
      `INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES
         ('s-owner', ?1, ?2, 'owner', 1),
         ('s-member', ?1, ?3, 'member', 2),
         ('s-quiet', ?1, ?4, 'member', 3)`,
    ).bind(workspaceId, owner, member, quiet),
  ]);
  await runRepositories(
    Effect.gen(function* () {
      yield* (yield* ProjectRepository).insert(ownerProject);
      yield* (yield* ThreadRepository).insert(sharedThread);
    }),
  );
  for (const [userId, endpoint] of [
    [owner, "https://push.test/owner"],
    [member, "https://push.test/member"],
  ] as const)
    await registerPushSubscription(env.DB, {
      userId,
      endpoint,
      ...(await deviceKeys()),
      label: "Chrome",
    });
  // Ben confirmed a phone number and the workspace has a phone plugin; Cat
  // has her own phone plugin. A notification that is not urgent never
  // looks at either: the statements below stay what they were before
  // phone calls existed.
  const now = new Date().toISOString();
  const phonePlugin = (id: string, scope: string, target: string) => [
    env.DB.prepare(
      `INSERT INTO trusted_plugin (
         id, scope, target_id, name, enabled, active_version, health_status,
         created_at, updated_at, kind
       ) VALUES (?, ?, ?, ?, 1, '1.0.0', 'unchecked', ?, ?, 'bundle')`,
    ).bind(id, scope, target, `pager-${id}`, now, now),
    env.DB.prepare(
      `INSERT INTO trusted_plugin_version (
         plugin_id, version, manifest_json, grants_json, source_json,
         integrity, trusted, trusted_at, trusted_by_user_id
       ) VALUES (?, '1.0.0', ?, '{}', '{"type":"zip","label":"pager.zip"}', ?, 1, ?, ?)`,
    ).bind(
      id,
      JSON.stringify({ code: { channels: [{ kind: "phone" }] } }),
      "d".repeat(64),
      now,
      owner,
    ),
  ];
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO person_address (user_id, kind, value, tested_at, confirmed_at, updated_at)
       VALUES (?, 'phone', '+15550100004', ?, ?, ?)`,
    ).bind(member, now, now, now),
    ...phonePlugin("plg_stmt_team", "workspace", workspaceId),
    ...phonePlugin("plg_stmt_cat", "personal", quiet),
  ]);
  // Cat turned mention email and agent push off, and has no device.
  await setNotificationPreference(env.DB, {
    userId: quiet,
    topic: "mention",
    channel: "email",
    enabled: false,
  });
  await setNotificationPreference(env.DB, {
    userId: quiet,
    topic: "agent_notification",
    channel: "push",
    enabled: false,
  });
});

const threadId = sharedThread.id as ThreadId;

describe("Email and push deliveries, statement by statement", () => {
  it("a person's mention of two members", async () => {
    expect(
      await publish({
        topic: "mention",
        sourceKey: "stmt:mention",
        recipients: [member, quiet],
        threadId,
        messageId: "msg-1",
        actorUserId: owner,
        excerpt: "@ben @cat can you look at the deploy?",
      }),
    ).toMatchSnapshot();
  });

  it("the same mention again", async () => {
    const event: NotificationEvent = {
      topic: "mention",
      sourceKey: "stmt:mention-again",
      recipients: [member],
      threadId,
      actorUserId: owner,
      excerpt: "@ben ping",
    };
    await publish(event);
    expect(await publish(event)).toMatchSnapshot();
  });

  it("an agent's notification to three people", async () => {
    expect(
      await publish({
        topic: "agent_notification",
        sourceKey: "stmt:agent",
        recipients: [owner, member, quiet],
        threadId,
        actorName: "dx",
        subject: "Deploy finished",
        excerpt: "The deploy to staging finished.",
      }),
    ).toMatchSnapshot();
  });

  it("a finished turn for the Thread's owner", async () => {
    expect(
      await publish({
        topic: "turn_completed",
        sourceKey: "stmt:turn",
        recipients: [owner],
        threadId,
        actorName: "dx",
        excerpt: "Opened the pull request.",
      }),
    ).toMatchSnapshot();
  });

  it("a snoozed Thread waking", async () => {
    expect(
      await publish({
        topic: "snooze_woke",
        sourceKey: "stmt:snooze",
        recipients: [owner],
        threadId,
        actorName: "dx",
        excerpt: "",
      }),
    ).toMatchSnapshot();
  });
});
