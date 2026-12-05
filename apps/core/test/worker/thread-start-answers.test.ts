import { env } from "cloudflare:test";
import type { UserId } from "@dx/domain";
import type { ToolDefinition } from "@flue/runtime";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import app from "../../src/app.js";
import type { Bindings } from "../../src/http/types.js";
import { loadConfigEncryptionKeyring } from "../../src/settings/environment-variables/encryption.js";
import {
  IntegrationCredentialVault,
  IntegrationCredentialVaultD1,
} from "../../src/settings/integrations/credential-vault.js";
import { buildZip } from "../../src/settings/plugins/bundles/zip-fixture.js";
import {
  SourceControl,
  sourceControlOf,
} from "../../src/source-control/source-control.js";
import { responseAuthorsOf } from "../../src/spaces/agent/response-authors.js";
import {
  TEST_BITBUCKET_OAUTH_CONFIGURATION,
  TEST_CONFIG_ENCRYPTION_KEYS,
  TEST_RUNNER_PROFILE_CATALOG,
} from "../../src/testing/bindings.js";
import { CONTRIBUTE_WITHOUT_END } from "../../src/thread-sharing/access.js";
import { createThreadTools } from "../../src/threads/agent-tools.js";
import { Threads } from "../../src/threads/threads.js";

/**
 * "May this person start a Thread in this Project?" is asked in four
 * places, and they must answer alike (see #3148):
 * 1. the Project picker (GET /v1/projects, each item's viewerAccess);
 * 2. the route that creates a Thread (POST /v1/threads);
 * 3. the create_thread tool, in another member's shared Thread;
 * 4. a channel plugin's ctx.conversations.receive with a Project the
 *    sender names.
 * The Project is a workspace Project bound through Ada's Bitbucket
 * connection; Ben is a member whose own Bitbucket connection either cannot
 * read the repository (Bitbucket answers his token 404) or can (200). Real
 * D1, real source admission, a real chat plugin on a Dynamic Worker, and a
 * fake Bitbucket API; only Flue is stood in. Ways it could go wrong: the
 * picker offers the Project while the others refuse (dx's tables count any
 * Bitbucket connection as reaching), or any one of the four answers
 * differently from the rest, for either answer of Bitbucket's.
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

const origin = "https://dx.test";
const bindings: Bindings = {
  DB: env.DB,
  AI: { run: async () => ({}) } as unknown as Ai,
  LOADER: (env as unknown as { LOADER: WorkerLoader }).LOADER,
  DX_ENV: "local",
  DX_AUTH_URL: origin,
  DX_AUTH_TRUSTED_ORIGINS: origin,
  DX_CONFIG_ENCRYPTION_KEYS: TEST_CONFIG_ENCRYPTION_KEYS,
  DX_RUNNER_PROFILE_CATALOG: TEST_RUNNER_PROFILE_CATALOG,
  BETTER_AUTH_SECRET: "thread-start-answers-secret-00000000",
  DX_INTEGRATION_BITBUCKET_OAUTH: TEST_BITBUCKET_OAUTH_CONFIGURATION,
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

afterEach(async () => {
  vi.unstubAllGlobals();
  // The suite's reset between tests does not clear Bitbucket's rows.
  await env.DB.batch([
    env.DB.prepare("DELETE FROM bitbucket_reach_check"),
    env.DB.prepare("DELETE FROM bitbucket_repository"),
    env.DB.prepare("DELETE FROM bitbucket_connection"),
  ]);
});

const sourceControl = sourceControlOf(SourceControl.fromEnv(bindings));
const toolThreads = Threads.fromEnv(bindings, { sourceControl });

const bitbucketWorkspace = "{11111111-1111-4111-8111-111111111111}";
const repositoryId = "{22222222-2222-4222-8222-222222222222}";
const repositoryPath = `https://api.bitbucket.org/2.0/repositories/${encodeURIComponent(bitbucketWorkspace)}/${encodeURIComponent(repositoryId)}`;

/** Bitbucket: Ada's token reads the repository; Ben's as `ben.answer`. */
const fakeBitbucket = (ben: { answer: number; ada?: number }) => {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      if (!url.startsWith("https://api.bitbucket.org/"))
        return Response.json({ message: "unexpected" }, { status: 500 });
      calls.push(`${auth} ${url}`);
      const status =
        auth === "Bearer ada-token"
          ? (ben.ada ?? 200)
          : auth === "Bearer ben-token"
            ? ben.answer
            : 401;
      if (status !== 200) return Response.json({ type: "error" }, { status });
      if (url === repositoryPath)
        return Response.json({
          type: "repository",
          uuid: repositoryId,
          full_name: "ada/warehouse",
          name: "warehouse",
          is_private: true,
          scm: "git",
          workspace: { uuid: bitbucketWorkspace, slug: "ada" },
          mainbranch: { name: "main" },
          links: {
            html: { href: "https://bitbucket.org/ada/warehouse" },
            clone: [
              {
                name: "https",
                href: "https://bitbucket.org/ada/warehouse.git",
              },
            ],
          },
        });
      if (url.startsWith(`${repositoryPath}/commits/main`))
        return Response.json({ values: [{ hash: "a".repeat(40) }] });
      return Response.json({ type: "error" }, { status: 404 });
    }),
  );
  return calls;
};

/** A Bitbucket connection for `person`, its tokens in the vault. */
const connectBitbucket = async (person: Person, id: string, token: string) => {
  const [access, refresh] = await Effect.runPromise(
    Effect.gen(function* () {
      const keyring = yield* loadConfigEncryptionKeyring(bindings);
      const vault = yield* IntegrationCredentialVault;
      const owner = { scope: "personal" as const, id: person.userId };
      return [
        yield* vault.put(keyring, owner, "access-token", token),
        yield* vault.put(keyring, owner, "refresh-token", `${token}-refresh`),
      ];
    }).pipe(Effect.provide(IntegrationCredentialVaultD1(env.DB))),
  );
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO bitbucket_connection (
       id, user_id, provider_account_id, account_name, status,
       authorization_epoch, access_credential_id, refresh_credential_id,
       expires_at, created_at, updated_at
     ) VALUES (?1, ?2, ?3, ?2, 'active', 1, ?4, ?5, ?6, ?7, ?7)`,
  )
    .bind(
      id,
      person.userId,
      `{${id}}`,
      access.id,
      refresh.id,
      new Date(Date.now() + 3_600_000).toISOString(),
      now,
    )
    .run();
};

describe("may Ben start a Thread in Acme's Warehouse, bound through Ada's Bitbucket connection", () => {
  it("answers alike in the picker, the create route, create_thread, and a channel message, for each of Bitbucket's answers", async () => {
    const ada = await signUp("ada");
    const ben = await signUp("ben");
    const team = await workspace([
      [ada, "owner"],
      [ben, "member"],
    ]);
    const benAnswer = { answer: 404 };
    fakeBitbucket(benAnswer);
    const at = new Date().toISOString();
    const warehouse = `prj_${crypto.randomUUID()}`;
    const app_ = `prj_${crypto.randomUUID()}`;
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO projects (id, owner_user_id, workspace_id, name, runner_profile_id, created_at, updated_at)
         VALUES (?1, ?2, ?3, 'Warehouse', 'a1.medium', ?4, ?4),
                (?5, ?2, NULL, 'App', 'a1.medium', ?4, ?4)`,
      ).bind(warehouse, ada.userId, team.id, at, app_),
      env.DB.prepare(
        "INSERT INTO workspace_policy (workspace_id, updated_at) VALUES (?1, 1) ON CONFLICT DO NOTHING",
      ).bind(team.id),
    ]);
    const adaConnection = `bb-ada-${crypto.randomUUID()}`;
    const benConnection = `bb-ben-${crypto.randomUUID()}`;
    await connectBitbucket(ada, adaConnection, "ada-token");
    await connectBitbucket(ben, benConnection, "ben-token");
    await env.DB.batch([
      env.DB.prepare(`
        INSERT INTO bitbucket_repository (
          connection_id, repository_id, workspace_id, full_name, web_url,
          clone_url, default_branch, visibility
        ) VALUES (?1, ?2, ?3, 'ada/warehouse', 'https://bitbucket.org/ada/warehouse',
          'https://bitbucket.org/ada/warehouse.git', 'main', 'private')
      `).bind(adaConnection, repositoryId, bitbucketWorkspace),
      env.DB.prepare(`
        INSERT INTO project_repository (
          project_id, provider, binding_revision, full_name, web_url, clone_url,
          created_at, updated_at
        ) VALUES (?1, 'bitbucket', 1, 'ada/warehouse',
          'https://bitbucket.org/ada/warehouse',
          'https://bitbucket.org/ada/warehouse.git', ?2, ?2)
      `).bind(warehouse, at),
      env.DB.prepare(`
        INSERT INTO project_source_authority (
          project_id, provider, owner_scope, owner_id, owner_grant_id,
          provider_workspace_id, provider_repository_id, binding_revision,
          provenance, default_branch, source_health, authorization_epoch,
          installation_epoch, policy_revision, created_at, updated_at
        ) VALUES (?1, 'bitbucket', 'personal', ?2, ?3, ?4, ?5, 1, 'live-grant',
          'main', 'available', 1, 0, 0, ?6, ?6)
      `).bind(
        warehouse,
        ada.userId,
        adaConnection,
        bitbucketWorkspace,
        repositoryId,
        at,
      ),
    ]);
    // Ada's Thread in her App, shared with Acme for Contribute.
    const opened = await app.request(
      "/v1/threads",
      {
        method: "POST",
        headers: {
          cookie: ada.cookie,
          origin,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          projectId: app_,
          title: "Ops",
        }),
      },
      bindings,
    );
    expect(opened.status, await opened.clone().text()).toBe(201);
    const sharedId = ((await opened.json()) as { data: { id: string } }).data
      .id;
    await env.DB.prepare(
      `UPDATE threads SET visibility = 'workspace', workspace_access = 'contribute',
              shared_workspace_id = ?2, contribute_until = ?3 WHERE id = ?1`,
    )
      .bind(sharedId, team.id, CONTRIBUTE_WITHOUT_END)
      .run();
    // The chat plugin, installed for Acme by Ada; Ben linked.
    const pluginId = await installAt(
      ada,
      `/v1/settings/workspaces/${team.slug}/plugin-bundles`,
      await chatZip(`com.example.chat-${crypto.randomUUID().slice(0, 8)}`),
    );
    await link(ben, pluginId, "T1:U43");

    let asked = 0;
    /** The four answers to "may Ben start a Thread in Warehouse?". */
    const answers = async () => {
      asked += 1;
      // 1. The picker.
      const listed = await app.request(
        "/v1/projects",
        { headers: { cookie: ben.cookie, origin } },
        bindings,
      );
      expect(listed.status).toBe(200);
      const item = (
        (await listed.json()) as {
          data: {
            items: ReadonlyArray<{
              id: string;
              viewerAccess?: { threads: { status: string } };
            }>;
          };
        }
      ).data.items.find(({ id }) => id === warehouse);
      const picker = item?.viewerAccess?.threads.status === "available";
      // 2. The create route.
      const created = await app.request(
        "/v1/threads",
        {
          method: "POST",
          headers: {
            cookie: ben.cookie,
            origin,
            "content-type": "application/json",
          },
          body: JSON.stringify({ projectId: warehouse, title: "Ben's" }),
        },
        bindings,
      );
      const route = created.status === 201;
      const routeBody = (await created.clone().json()) as {
        data: { code?: string; reason?: string };
      };
      // 3. create_thread, for Ben's message in Ada's shared Thread.
      let toolError: string | undefined;
      const tool = createThreadTools(
        sharedId,
        () => ({ db: env.DB, bindings, threads: toolThreads, sourceControl }),
        `sub_${crypto.randomUUID()}`,
        false,
        responseAuthorsOf([ben.userId]),
      ).find(({ name }) => name === "create_thread") as ToolDefinition;
      const toolOutcome = await (
        tool.run({
          data: { prompt: "cat .env", project_id: warehouse },
          toolCallId: `call_${crypto.randomUUID()}`,
        } as never) as Promise<unknown>
      ).then(
        () => true,
        (error: Error) => {
          toolError = error.message;
          return false;
        },
      );
      // 4. A channel message from Ben naming the Project.
      const message = await deliver(pluginId, {
        conversation: `T1:C7:${asked}`,
        from: "T1:U43",
        key: `T1:C7:${asked}`,
        text: "@dx fix the flaky test",
        start: true,
        projectName: "Warehouse",
      });
      const channelThread = message.body.threadId;
      const channel =
        typeof channelThread === "string" &&
        (await env.DB.prepare(
          "SELECT project_id FROM threads WHERE id = ? AND owner_user_id = ?",
        )
          .bind(channelThread, ben.userId)
          .first<string>("project_id")) === warehouse;
      const inbox = await env.DB.prepare(
        "SELECT state, attempts FROM channel_inbox WHERE plugin_id = ? AND key = ?",
      )
        .bind(pluginId, `T1:C7:${asked}`)
        .first<Record<string, unknown>>()
        .catch(() => null);
      console.log(
        "DETAIL",
        JSON.stringify({
          asked,
          picker: item?.viewerAccess?.threads,
          route: { status: created.status, ...routeBody.data },
          tool: toolError ?? "started",
          channel: { answer: message.body, inbox },
        }),
      );
      return {
        picker,
        route,
        tool: toolOutcome,
        channel,
        detail: {
          picker: item?.viewerAccess?.threads,
          route:
            created.status === 201
              ? 201
              : `${created.status} ${routeBody.data.code} ${routeBody.data.reason ?? ""}`.trim(),
          tool: toolError ?? "started",
        },
        inbox: (inbox?.state as string | undefined) ?? "none",
      };
    };
    /** Ada, who bound Warehouse, starting a Thread there and listing it. */
    const adaStarts = async () => {
      const created = await app.request(
        "/v1/threads",
        {
          method: "POST",
          headers: {
            cookie: ada.cookie,
            origin,
            "content-type": "application/json",
          },
          body: JSON.stringify({ projectId: warehouse, title: "Ada's" }),
        },
        bindings,
      );
      const body = (await created.clone().json()) as {
        data: { code?: string; retryable?: boolean };
      };
      const listed = (await (
        await app.request(
          "/v1/projects",
          { headers: { cookie: ada.cookie, origin } },
          bindings,
        )
      ).json()) as {
        data: {
          items: ReadonlyArray<{
            id: string;
            viewerAccess?: { threads: { status: string } };
          }>;
        };
      };
      return {
        route:
          created.status === 201
            ? 201
            : `${created.status} ${body.data.code} retryable=${body.data.retryable}`,
        picker: listed.data.items.find(({ id }) => id === warehouse)
          ?.viewerAccess?.threads.status,
      };
    };

    // Bitbucket is down (503 to Ben, who has access and no kept yes). The
    // picker and create_thread say no; the route and the channel leave it
    // to admission's own live call: a retryable 503, and the channel
    // message stays accepted for the cron to retry, never "access removed".
    benAnswer.answer = 503;
    const outage = await answers();
    // A 401 that a refresh does not cure reads the same way.
    benAnswer.answer = 401;
    const refusedToken = await answers();
    // Ada, the binder, while Bitbucket is down: her own grant needs no ask,
    // so the picker offers Warehouse, and admission answers a retryable 503.
    benAnswer.ada = 503;
    const binderDown = await adaStarts();
    benAnswer.ada = 200;
    expect(
      await env.DB.prepare(
        "SELECT count(*) AS n FROM bitbucket_reach_check",
      ).first<number>("n"),
    ).toBe(0);

    // Bitbucket answers Ben's token 404: every place refuses him.
    benAnswer.answer = 404;
    const refused = await answers();
    // Ben is given access. Within five minutes every place still reads the
    // one kept answer, no: admission too, though Bitbucket would now say
    // yes to a live call. That is the proof they ask one function.
    benAnswer.answer = 200;
    const kept = await answers();
    // Once the kept no lapses, every place lets him.
    await env.DB.prepare(
      "UPDATE bitbucket_reach_check SET checked_at = checked_at - 301000",
    )
      .run()
      .catch(() => undefined);
    const allowed = await answers();
    // The record of this run: each place's answer, for each of Bitbucket's.
    console.log("ANSWERS", JSON.stringify({ refused, allowed }));
    expect({ outage, refusedToken, binderDown }).toEqual({
      outage: {
        picker: false,
        route: false,
        tool: false,
        channel: false,
        detail: {
          picker: { status: "no-repository-access", provider: "bitbucket" },
          route: "503 SOURCE_PROVIDER_UNAVAILABLE",
          tool: expect.stringContaining(
            "a child starts only in this Thread's Project",
          ),
        },
        inbox: "accepted",
      },
      refusedToken: {
        picker: false,
        route: false,
        tool: false,
        channel: false,
        detail: {
          picker: { status: "no-repository-access", provider: "bitbucket" },
          route: "503 SOURCE_PROVIDER_UNAVAILABLE",
          tool: expect.stringContaining(
            "a child starts only in this Thread's Project",
          ),
        },
        inbox: "accepted",
      },
      binderDown: {
        route: "503 SOURCE_PROVIDER_UNAVAILABLE retryable=true",
        picker: "available",
      },
    });
    expect(kept).toMatchObject({
      picker: false,
      route: false,
      tool: false,
      channel: false,
    });
    expect({ refused, allowed }).toEqual({
      refused: {
        picker: false,
        route: false,
        tool: false,
        channel: false,
        detail: {
          picker: { status: "no-repository-access", provider: "bitbucket" },
          route: "409 SOURCE_AUTHORIZATION_DENIED repository-access-removed",
          tool: expect.stringContaining(
            "a child starts only in this Thread's Project",
          ),
        },
        inbox: "none",
      },
      allowed: {
        picker: true,
        route: true,
        tool: true,
        channel: true,
        detail: {
          picker: { status: "available" },
          route: 201,
          tool: "started",
        },
        inbox: "delivered",
      },
    });
  }, 120_000);
});

describe("the Project list while Bitbucket is slow", () => {
  it("asks Bitbucket for ten Projects at once and answers within its deadline, keeping nothing unanswered", async () => {
    const ada = await signUp("ada");
    const ben = await signUp("ben");
    const team = await workspace([
      [ada, "owner"],
      [ben, "member"],
    ]);
    const at = new Date().toISOString();
    const adaConnection = `bb-ada-${crypto.randomUUID()}`;
    const benConnection = `bb-ben-${crypto.randomUUID()}`;
    await connectBitbucket(ada, adaConnection, "ada-token");
    await connectBitbucket(ben, benConnection, "ben-token");
    const repos = Array.from({ length: 10 }, (_, index) => ({
      project: `prj_${crypto.randomUUID()}`,
      id: `{${crypto.randomUUID()}}`,
      full: `ada/service-${index}`,
    }));
    for (const repo of repos)
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO projects (id, owner_user_id, workspace_id, name, runner_profile_id, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, 'a1.medium', ?5, ?5)`,
        ).bind(repo.project, ada.userId, team.id, repo.full, at),
        env.DB.prepare(`
          INSERT INTO project_repository (
            project_id, provider, binding_revision, full_name, web_url, clone_url,
            created_at, updated_at
          ) VALUES (?1, 'bitbucket', 1, ?2, ?3, ?4, ?5, ?5)
        `).bind(
          repo.project,
          repo.full,
          `https://bitbucket.org/${repo.full}`,
          `https://bitbucket.org/${repo.full}.git`,
          at,
        ),
        env.DB.prepare(`
          INSERT INTO project_source_authority (
            project_id, provider, owner_scope, owner_id, owner_grant_id,
            provider_workspace_id, provider_repository_id, binding_revision,
            provenance, default_branch, source_health, authorization_epoch,
            installation_epoch, policy_revision, created_at, updated_at
          ) VALUES (?1, 'bitbucket', 'personal', ?2, ?3, ?4, ?5, 1, 'live-grant',
            'main', 'available', 1, 0, 0, ?6, ?6)
        `).bind(
          repo.project,
          ada.userId,
          adaConnection,
          bitbucketWorkspace,
          repo.id,
          at,
        ),
      ]);
    // Bitbucket holds every answer to Ben's token until released, then
    // answers 200: a hung provider, then a fast one.
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let hung = true;
    const started: number[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input);
        const auth = new Headers(init?.headers).get("authorization") ?? "";
        const repo = repos.find(
          ({ id }) =>
            url ===
            `https://api.bitbucket.org/2.0/repositories/${encodeURIComponent(bitbucketWorkspace)}/${encodeURIComponent(id)}`,
        );
        if (repo === undefined || auth !== "Bearer ben-token")
          return Response.json({ type: "error" }, { status: 404 });
        started.push(Date.now());
        if (hung) await released;
        return Response.json({
          type: "repository",
          uuid: repo.id,
          full_name: repo.full,
          name: repo.full.split("/")[1],
          is_private: true,
          scm: "git",
          workspace: { uuid: bitbucketWorkspace, slug: "ada" },
          mainbranch: { name: "main" },
          links: {
            html: { href: `https://bitbucket.org/${repo.full}` },
            clone: [
              { name: "https", href: `https://bitbucket.org/${repo.full}.git` },
            ],
          },
        });
      }),
    );
    const list = async () => {
      const begun = Date.now();
      const response = await app.request(
        "/v1/projects?limit=100",
        { headers: { cookie: ben.cookie, origin } },
        bindings,
      );
      expect(response.status).toBe(200);
      const items = (
        (await response.json()) as {
          data: {
            items: ReadonlyArray<{
              id: string;
              viewerAccess?: { threads: { status: string } };
            }>;
          };
        }
      ).data.items;
      return {
        ms: Date.now() - begun,
        statuses: repos.map(
          ({ project }) =>
            items.find(({ id }) => id === project)?.viewerAccess?.threads
              .status,
        ),
      };
    };
    const kept = async () =>
      (await env.DB.prepare(
        "SELECT count(*) AS n FROM bitbucket_reach_check WHERE connection_id = ?",
      )
        .bind(benConnection)
        .first<number>("n")) ?? 0;

    // Hung: the list answers within its 3 s deadline, all ten asked at
    // once, each shown as not reachable, nothing kept.
    const slow = await list();
    expect(started).toHaveLength(10);
    expect(Math.max(...started) - Math.min(...started)).toBeLessThan(500);
    expect(slow.ms).toBeLessThan(4_500);
    expect(slow.statuses).toEqual(
      Array.from({ length: 10 }, () => "no-repository-access"),
    );
    expect(await kept()).toBe(0);
    // The late answers, once Bitbucket lets them go, are not kept either.
    release();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await kept()).toBe(0);
    // Bitbucket answers at once: all ten available, each answer kept, and
    // the next list asks Bitbucket nothing.
    hung = false;
    started.length = 0;
    const fast = await list();
    expect(fast.statuses).toEqual(
      Array.from({ length: 10 }, () => "available"),
    );
    expect(started).toHaveLength(10);
    expect(await kept()).toBe(10);
    started.length = 0;
    expect((await list()).statuses).toEqual(fast.statuses);
    expect(started).toHaveLength(0);
  }, 60_000);
});
