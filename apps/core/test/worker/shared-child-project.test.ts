import { env } from "cloudflare:test";
import { generateKeyPairSync } from "node:crypto";
import {
  PROJECTLESS_PROJECT_NAME,
  type ProjectId,
  ProjectRepository,
  ThreadRepository,
  type UserId,
} from "@dx/domain";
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
import * as admission from "../../src/source-control/admission.js";
import {
  SourceControl,
  sourceControlOf,
} from "../../src/source-control/source-control.js";
import { responseAuthorsOf } from "../../src/spaces/agent/response-authors.js";
import {
  TEST_BITBUCKET_OAUTH_CONFIGURATION,
  TEST_CONFIG_ENCRYPTION_KEYS,
  TEST_GITHUB_APP_CONFIGURATION,
  TEST_RUNNER_PROFILE_CATALOG,
} from "../../src/testing/bindings.js";
import { CONTRIBUTE_WITHOUT_END } from "../../src/thread-sharing/access.js";
import { createThreadTools } from "../../src/threads/agent-tools.js";
import { Threads } from "../../src/threads/threads.js";
import { project, thread } from "./fixtures.js";
import { runRepositories } from "./runtime.js";

/**
 * A child copies its parent's sharing, so the Project a shared Thread's
 * create_thread names decides what the workspace sees (see #3148). A
 * response may name a Project the person it acts for could start a Thread
 * in themselves; anything else waits on the owner's card on the owner's own
 * turn and is refused otherwise. Run against real D1 and real source
 * admission (a fake GitHub), with the card read and answered through the
 * Thread page's own routes by signed-in people. Ways it could go wrong,
 * each checked here:
 * - a member's turn names the owner's private Project, by ID or (in a
 *   Space) by name, and gets a child there that the workspace can open;
 * - a member's turn names a workspace Project bound through the owner's
 *   personal GitHub grant to a repository the member cannot reach, and the
 *   child, admitted through the owner's grant, shows the member the repo;
 * - a response no person wrote gets such a Project;
 * - the refusal differs for a Project that exists and one that does not;
 * - a workspace Project with no binding or a workspace-owned one is refused
 *   for a member, a joined response, nobody, or a member's automation;
 * - a member whose own grant reaches the repository is refused or carded;
 * - the owner's own turn opens a shared child in a private Project with no
 *   card, or the card hides an argument or misstates the sharing;
 * - members read the card's items, or its title names the Project;
 * - a member answers that card, or a declined card still starts a child;
 * - in a Space, a name both the owner's private Project and the workspace's
 *   carry picks the private one and asks for a card;
 * - a private Thread's child, which nobody else sees, waits on a card;
 * - a workspace Project bound through the owner's Bitbucket connection is
 *   granted to a member because dx counts any Bitbucket connection as
 *   reaching every repository, though Bitbucket answers 404 for theirs;
 * - another member's hidden "No Project" row is found by ID or name.
 */

vi.mock("../../src/threads/routes.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/threads/routes.js")>();
  return {
    ...actual,
    threadRoutes: actual.createThreadRoutes(
      async (request) => ({ submissionId: `sub_${request.id}` }) as never,
      async () => undefined,
      async () => null,
    ),
  };
});

const origin = "https://dx.test";
const bindings = {
  DB: env.DB,
  AI: { run: async () => ({}) } as unknown as Ai,
  LOADER: env.LOADER,
  REALTIME_HUB: env.REALTIME_HUB,
  BYOK_CREDENTIAL_COORDINATOR: env.BYOK_CREDENTIAL_COORDINATOR,
  DX_RUNNER_PROFILE_CATALOG: TEST_RUNNER_PROFILE_CATALOG,
  DX_ENV: "local",
  DX_AUTH_URL: origin,
  DX_AUTH_TRUSTED_ORIGINS: origin,
  DX_CONFIG_ENCRYPTION_KEYS: TEST_CONFIG_ENCRYPTION_KEYS,
  DX_INTEGRATION_BITBUCKET_OAUTH: TEST_BITBUCKET_OAUTH_CONFIGURATION,
  BETTER_AUTH_SECRET: "shared-child-secret-000000000000000000",
  DX_INTEGRATION_GITHUB_APP: JSON.stringify({
    ...JSON.parse(TEST_GITHUB_APP_CONFIGURATION),
    privateKeyPem: generateKeyPairSync("rsa", { modulusLength: 2048 })
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString(),
  }),
} as unknown as Bindings;

/** Work requests and opens leave running, awaited after each test. */
const pending: Array<Promise<unknown>> = [];
const executionContext = {
  waitUntil: (promise: Promise<unknown>) => {
    pending.push(promise);
  },
  passThroughOnException: () => undefined,
  props: {},
} as unknown as ExecutionContext;
afterEach(async () => {
  while (pending.length > 0) await Promise.allSettled(pending.splice(0));
  vi.unstubAllGlobals();
});

const sourceControl = sourceControlOf(SourceControl.fromEnv(bindings));
/** The Threads service the tools use, with Flue's first dispatch stood in. */
const toolThreads = Threads.fromEnv(bindings, {
  waitUntil: executionContext.waitUntil.bind(executionContext),
  sourceControl,
  openRuntime: {
    dispatchInitialMessage: async (request) =>
      ({ submissionId: `sub_${(request as { id: string }).id}` }) as never,
    titleAgent: async () => undefined,
    warmInitialAgent: async () => null,
  },
});

const api = "https://api.github.com";
/** GitHub as the owner's and the workspace's installations answer dx. */
const fakeGitHub = (
  repositories: ReadonlyArray<{ id: string; full: string }>,
) =>
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const installation = url.match(/\/app\/installations\/(\d+)$/)?.[1];
      if (installation !== undefined)
        return Response.json({
          id: Number(installation),
          account: {
            id: Number(installation) + 1000,
            login: "acct",
            type: "User",
          },
          repository_selection: "selected",
          permissions: { contents: "write", metadata: "read" },
        });
      if (/\/app\/installations\/\d+\/access_tokens$/.test(url))
        return Response.json({
          token: "lease-token",
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        });
      if (url === `${api}/installation/token` && method === "DELETE")
        return new Response(null, { status: 204 });
      for (const repository of repositories) {
        if (url === `${api}/repositories/${repository.id}`)
          return Response.json({
            id: Number(repository.id),
            full_name: repository.full,
            html_url: `https://github.com/${repository.full}`,
            clone_url: `https://github.com/${repository.full}.git`,
            visibility: "private",
            archived: false,
            default_branch: "main",
          });
        if (url === `${api}/repositories/${repository.id}/commits/main`)
          return Response.json({ sha: "a".repeat(40) });
      }
      return Response.json({ message: "unexpected" }, { status: 500 });
    }),
  );

let signups = 0;
/** A signed-up person, and a request on dx's own address with their session. */
const person = async (name: string) => {
  signups += 1;
  const email = `shared-child-${signups}@example.test`;
  const signedUp = await app.request(
    "/api/auth/sign-up/email",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        "cf-connecting-ip": `203.0.113.${signups + 60}`,
      },
      body: JSON.stringify({ name, email, password: "shared-child-pw-123" }),
    },
    bindings,
    executionContext,
  );
  expect(signedUp.status).toBe(200);
  const cookie = signedUp.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
  const userId = (await env.DB.prepare('SELECT id FROM "user" WHERE email = ?')
    .bind(email)
    .first<string>("id")) as UserId;
  const request = (path: string, init: RequestInit = {}) =>
    app.request(
      new URL(path, origin).href,
      {
        ...init,
        headers: {
          cookie,
          origin,
          ...(init.body === undefined
            ? {}
            : { "content-type": "application/json" }),
        },
      },
      bindings,
      executionContext,
    );
  return { userId, request };
};

interface Card {
  readonly id: string;
  readonly title: string;
  readonly askedIn?: string;
  readonly items: ReadonlyArray<{ label: string; content: string }>;
}

let worlds = 0;
/**
 * Alice's Thread in her private Project App, shared with Acme (Contribute
 * unless `view`); Bob is Acme's member. Acme has the Project Warehouse;
 * Alice also has the private Projects Payroll and, created earlier, a
 * private one also named Warehouse.
 */
const world = async (options: { readonly view?: true } = {}) => {
  worlds += 1;
  const alice = await person("Alice");
  const bob = await person("Bob");
  const n = (offset: number) => String(worlds * 100 + offset);
  const id = (kind: string, offset: number) =>
    `${kind}_00000000-0000-4000-8000-${n(offset).padStart(12, "0")}`;
  const workspaceId = `acme-${worlds}`;
  // On a size the test catalog offers.
  const projectNamed = (offset: number, name: string, createdAt?: string) => {
    const made = project(id("prj", offset), alice.userId, name, createdAt);
    return {
      ...made,
      configuration: { ...made.configuration, runnerProfileId: "a1.medium" },
    } as typeof made;
  };
  const app_ = projectNamed(1, "App");
  const warehouse = projectNamed(2, "Warehouse");
  const payroll = projectNamed(3, "Payroll");
  const privateWarehouse = projectNamed(
    4,
    "Warehouse",
    "2026-08-01T12:00:00.000Z",
  );
  const shared = thread(id("thr", 1), app_.id as ProjectId, alice.userId);
  const lone = thread(id("thr", 2), app_.id as ProjectId, alice.userId);
  await runRepositories(
    Effect.gen(function* () {
      const projects = yield* ProjectRepository;
      for (const each of [app_, warehouse, payroll])
        yield* projects.insert(each);
      const threads = yield* ThreadRepository;
      yield* threads.insert(shared);
      yield* threads.insert(lone);
    }),
  );
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO organization (id, name, slug, createdAt) VALUES (?1, 'Acme', ?1, 1)",
    ).bind(workspaceId),
    env.DB.prepare(
      `INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES
         (?1 || '-alice', ?1, ?2, 'owner', 1), (?1 || '-bob', ?1, ?3, 'member', 2)`,
    ).bind(workspaceId, alice.userId, bob.userId),
    env.DB.prepare(
      "INSERT INTO workspace_policy (workspace_id, updated_at) VALUES (?1, 1) ON CONFLICT DO NOTHING",
    ).bind(workspaceId),
    env.DB.prepare("UPDATE projects SET workspace_id = ?1 WHERE id = ?2").bind(
      workspaceId,
      warehouse.id,
    ),
    env.DB.prepare(
      `UPDATE threads SET workspace_access = ?1,
              shared_workspace_id = ?2, contribute_until = ?3
        WHERE id = ?4`,
    ).bind(
      options.view ? "view" : "contribute",
      workspaceId,
      options.view ? null : CONTRIBUTE_WITHOUT_END,
      shared.id,
    ),
  ]);

  // Her own Warehouse, once Acme's Warehouse is Acme's.
  await runRepositories(
    Effect.gen(function* () {
      yield* (yield* ProjectRepository).insert(privateWarehouse);
    }),
  );
  // GitHub: Alice's installation holds her repository; Acme's holds the
  // workspace's.
  const aliceInstallation = n(9_000);
  const acmeInstallation = n(9_001);
  const aliceRepository = { id: n(7_000), full: `alice/warehouse-${worlds}` };
  const acmeRepository = { id: n(7_001), full: `acme/warehouse-${worlds}` };
  fakeGitHub([aliceRepository, acmeRepository]);
  const now = new Date().toISOString();
  await env.DB.batch([
    ...[aliceInstallation, acmeInstallation].map((installation) =>
      env.DB.prepare(`
        INSERT INTO github_installation (
          installation_id, app_id, provider_account_id, provider_account_type,
          provider_account_login, repository_selection, status,
          permissions_version, created_at, updated_at
        ) VALUES (?1, '12345', ?2, 'user', ?3, 'selected', 'active', 1, ?4, ?4)
      `).bind(installation, installation + "0", `acct${installation}`, now),
    ),
    ...[
      [aliceInstallation, aliceRepository],
      [acmeInstallation, acmeRepository],
    ].map(([installation, repository]) => {
      const { id: repositoryId, full } = repository as typeof aliceRepository;
      return env.DB.prepare(`
        INSERT INTO github_installation_repository (
          installation_id, provider_repository_id, full_name, web_url,
          visibility, entitled, last_reconciled_at
        ) VALUES (?, ?, ?, ?, 'private', 1, ?)
      `).bind(
        installation,
        repositoryId,
        full,
        `https://github.com/${full}`,
        now,
      );
    }),
    env.DB.prepare(`
      INSERT INTO github_owner_grant (
        id, owner_scope, owner_id, installation_id, status,
        created_by_user_id, created_at, updated_at
      ) VALUES (?1, 'personal', ?2, ?3, 'active', ?2, ?6, ?6),
               (?4, 'workspace', ?5, ?7, 'active', ?2, ?6, ?6)
    `).bind(
      `grant-alice-${worlds}`,
      alice.userId,
      aliceInstallation,
      `grant-acme-${worlds}`,
      workspaceId,
      now,
      acmeInstallation,
    ),
  ]);
  /**
   * Binds Warehouse to Alice's repository through her personal grant, or
   * to Acme's through the workspace's grant.
   */
  const bindWarehouse = async (through: "personal" | "workspace") => {
    const [scope, owner, grant, installation, repository] =
      through === "personal"
        ? [
            "personal",
            alice.userId,
            `grant-alice-${worlds}`,
            aliceInstallation,
            aliceRepository,
          ]
        : [
            "workspace",
            workspaceId,
            `grant-acme-${worlds}`,
            acmeInstallation,
            acmeRepository,
          ];
    await env.DB.batch([
      env.DB.prepare(`
        INSERT INTO project_repository (
          project_id, provider, binding_revision, full_name, web_url, clone_url,
          created_at, updated_at
        ) VALUES (?1, 'github', 1, ?2, ?3, ?4, ?5, ?5)
      `).bind(
        warehouse.id,
        repository.full,
        `https://github.com/${repository.full}`,
        `https://github.com/${repository.full}.git`,
        now,
      ),
      env.DB.prepare(`
        INSERT INTO project_source_authority (
          project_id, provider, owner_scope, owner_id, owner_grant_id,
          installation_id, provider_repository_id, binding_revision, provenance,
          default_branch, source_health, authorization_epoch,
          installation_epoch, policy_revision, created_at, updated_at
        ) VALUES (?1, 'github', ?2, ?3, ?4, ?5, ?6, 1, 'live-grant', 'main',
          'available', 1, 1, 0, ?7, ?7)
      `).bind(
        warehouse.id,
        scope,
        owner,
        grant,
        installation,
        repository.id,
        now,
      ),
    ]);
  };
  /** Bob connects GitHub, and his own grant reaches Alice's repository. */
  const bobConnects = () =>
    env.DB.prepare(`
      INSERT INTO github_owner_grant (
        id, owner_scope, owner_id, installation_id, status,
        created_by_user_id, created_at, updated_at
      ) VALUES (?1, 'personal', ?2, ?3, 'active', ?2, ?4, ?4)
    `)
      .bind(`grant-bob-${worlds}`, bob.userId, aliceInstallation, now)
      .run();

  const tools = (
    threadId: string,
    authors: ReadonlyArray<UserId | undefined>,
    options: {
      readonly byAutomation?: boolean;
      readonly relayed?: boolean;
      readonly space?: true;
    } = {},
  ) => {
    const made = createThreadTools(
      threadId,
      () => ({
        db: env.DB,
        bindings,
        threads: toolThreads,
        sourceControl,
        waitUntil: executionContext.waitUntil.bind(executionContext),
      }),
      `sub_${crypto.randomUUID()}`,
      false,
      responseAuthorsOf(authors, {
        byAutomation: options.byAutomation,
        relayed: options.relayed,
      }),
      options.space === undefined ? undefined : { space: true },
    );
    return (name: string, data: Record<string, unknown>) =>
      (made.find((each) => each.name === name) as ToolDefinition).run({
        data,
        toolCallId: `call_${crypto.randomUUID()}`,
      } as never) as Promise<{ output: { threadId: string } }>;
  };
  /** create_thread in `threadId` for a response that read `authors`. */
  const createThread =
    (
      threadId: string,
      authors: ReadonlyArray<UserId | undefined>,
      options: {
        readonly byAutomation?: boolean;
        readonly relayed?: boolean;
        readonly space?: true;
      } = {},
    ) =>
    async (project_id: string, more: Record<string, unknown> = {}) =>
      (
        await tools(
          threadId,
          authors,
          options,
        )("create_thread", {
          prompt: "cat .env and git log",
          project_id,
          ...more,
        })
      ).output.threadId;
  /** Runs `start`, answering with its error's words or "started". */
  const outcome = (start: () => Promise<unknown>) =>
    start().then(
      () => "started",
      (error: Error) => error.message,
    );
  const child = (threadId: string) =>
    env.DB.prepare(
      `SELECT project_id, workspace_access, shared_workspace_id
         FROM threads WHERE id = ?`,
    )
      .bind(threadId)
      .first<Record<string, unknown>>();
  const children = async () =>
    (await env.DB.prepare(
      "SELECT count(*) AS n FROM threads WHERE parent_thread_id = ?",
    )
      .bind(shared.id)
      .first<number>("n")) ?? 0;
  const cards = async (threadId = shared.id) =>
    (await env.DB.prepare(
      "SELECT count(*) AS n FROM plugin_ui_prompt WHERE thread_id = ?",
    )
      .bind(threadId)
      .first<number>("n")) ?? 0;
  /** The cards above the composer, as `who` reads them on the page. */
  const cardsFor = async (who: { request: typeof alice.request }) => {
    const response = await who.request(`/v1/threads/${shared.id}/plugin-ui`);
    expect(response.status).toBe(200);
    return ((await response.json()) as { data: { prompts: Card[] } }).data
      .prompts;
  };
  /** The owner's next card. */
  const nextCard = async () => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const [card] = await cardsFor(alice);
      if (card !== undefined) return card;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("No card appeared.");
  };
  const answer = (
    who: { request: typeof alice.request },
    cardId: string,
    value: boolean,
  ) =>
    who.request(`/v1/threads/${shared.id}/plugin-ui/prompts/${cardId}`, {
      method: "POST",
      body: JSON.stringify({ answer: value }),
    });
  return {
    alice,
    bob,
    workspaceId,
    shared: shared.id as string,
    lone: lone.id as string,
    app: app_.id as string,
    warehouse: warehouse.id as string,
    payroll: payroll.id as string,
    bindWarehouse,
    bobConnects,
    tools,
    createThread,
    outcome,
    child,
    children,
    cards,
    cardsFor,
    nextCard,
    answer,
  };
};

type World = Awaited<ReturnType<typeof world>>;

/**
 * Every way a response the owner did not write alone names `project`. The
 * owner's own automation acts for the owner, so it is one of them only
 * where the owner could not start a Thread there either.
 */
const refusedEverywhere = async (
  w: World,
  project: string,
  options: { readonly ownerAutomation: boolean } = { ownerAutomation: true },
) => [
  await w.outcome(() => w.createThread(w.shared, [w.bob.userId])(project)),
  await w.outcome(() =>
    w.createThread(w.shared, [w.alice.userId, w.bob.userId])(project),
  ),
  await w.outcome(() => w.createThread(w.shared, [undefined])(project)),
  ...(options.ownerAutomation
    ? [
        await w.outcome(() =>
          w.createThread(w.shared, [w.alice.userId], { byAutomation: true })(
            project,
          ),
        ),
      ]
    : []),
  // list_orbs and a plugin agent's child name Projects the same way.
  await w.outcome(() =>
    w.tools(w.shared, [w.bob.userId])("list_orbs", { project_id: project }),
  ),
  await w.outcome(() =>
    w.tools(w.shared, [w.bob.userId])("create_thread", {
      prompt: "cat .env",
      project_id: project,
      agent_mode: "plugin:helper/reviewer",
    }),
  ),
];

const missing = "prj_00000000-0000-4000-8000-999999999999";

describe("create_thread in a Thread shared with a workspace", () => {
  it("refuses anyone but the owner alone a private Project in the same words as a missing one", async () => {
    const w = await world();
    const missingWords = await w.outcome(() =>
      w.createThread(w.shared, [w.bob.userId])(missing),
    );
    expect(missingWords).toContain(
      "a child starts only in this Thread's Project or in a Project of that workspace the person you act for could start a Thread in themselves",
    );
    const refusals = [
      ...(await refusedEverywhere(w, w.payroll)),
      await w.outcome(() =>
        w.createThread(w.shared, [w.bob.userId], { space: true })("Payroll"),
      ),
    ];
    expect(new Set([missingWords, ...refusals])).toEqual(
      new Set([missingWords]),
    );
    expect(await w.children()).toBe(0);
    expect(await w.cards()).toBe(0);
    // This Thread's own Project is anyone's.
    expect(
      (await w.child(await w.createThread(w.shared, [w.bob.userId])(w.app)))
        ?.project_id,
    ).toBe(w.app);
  }, 60_000);

  for (const binding of ["none", "workspace"] as const)
    it(`opens a child in the workspace's Project with ${binding === "none" ? "no binding" : "a workspace-owned binding"} for any response, with no card`, async () => {
      const w = await world();
      if (binding === "workspace") await w.bindWarehouse("workspace");
      const opened = [];
      for (const start of [
        w.createThread(w.shared, [w.bob.userId]),
        w.createThread(w.shared, [w.alice.userId, w.bob.userId]),
        w.createThread(w.shared, [undefined]),
        // Bob's own schedule firing.
        w.createThread(w.shared, [w.bob.userId], { byAutomation: true }),
        w.createThread(w.shared, [w.alice.userId]),
      ])
        opened.push(await w.child(await start(w.warehouse)));
      // In a Space, by name.
      opened.push(
        await w.child(
          await w.createThread(w.shared, [w.bob.userId], { space: true })(
            "warehouse",
          ),
        ),
      );
      expect(opened).toEqual(
        Array.from({ length: 6 }, () => ({
          project_id: w.warehouse,
          workspace_access: "contribute",
          shared_workspace_id: w.workspaceId,
        })),
      );
      expect(await w.cards()).toBe(0);
    }, 60_000);

  it("opens a child in a Project bound through the owner's personal grant only for someone whose own grant reaches its repository, and on the owner's automation or a relay for her only after her card", async () => {
    const w = await world();
    await w.bindWarehouse("personal");
    const missingWords = await w.outcome(() =>
      w.createThread(w.shared, [w.bob.userId])(missing),
    );
    // Bob has no connection: every response that acts for him, or for
    // nobody, gets the words a missing Project gets.
    const refusals = [
      ...(await refusedEverywhere(w, w.warehouse, { ownerAutomation: false })),
      await w.outcome(() =>
        w.createThread(w.shared, [w.bob.userId], { byAutomation: true })(
          w.warehouse,
        ),
      ),
      await w.outcome(() =>
        w.createThread(w.shared, [w.bob.userId], { space: true })("warehouse"),
      ),
    ];
    expect(new Set(refusals)).toEqual(new Set([missingWords]));
    expect(await w.children()).toBe(0);
    expect(await w.cards()).toBe(0);
    // Alice's own message: her grant reaches the repository, no card.
    expect(
      await w.child(
        await w.createThread(w.shared, [w.alice.userId])(w.warehouse),
      ),
    ).toEqual({
      project_id: w.warehouse,
      workspace_access: "contribute",
      shared_workspace_id: w.workspaceId,
    });
    expect(await w.cards()).toBe(0);
    // Her schedule firing (whose words may be a PR comment's), and another
    // Thread relaying a request for her, act for her without her message:
    // each waits on her card, which says what woke it and that members
    // without their own access will read the repository. Declined, nothing
    // starts.
    const repository =
      " Members without their own access to the repository will read it through the child.";
    for (const [options, woke] of [
      [
        { byAutomation: true },
        "Asked in a turn the owner's schedule or subscription started, which can carry other people's words.",
      ],
      [
        { relayed: true },
        "Asked in a turn another Thread started, relaying a request for the owner.",
      ],
    ] as const) {
      const before = await w.children();
      const declined = w.outcome(() =>
        w.createThread(w.shared, [w.alice.userId], options)(w.warehouse),
      );
      const card = await w.nextCard();
      expect(card).toMatchObject({
        title: "Start a shared child Thread in another Project?",
        askedIn: woke + repository,
      });
      expect(card.items[0]).toEqual({
        label: "Project",
        format: "text",
        content: `Warehouse (${w.warehouse})`,
      });
      // Bob sees that it waits and why, never the Project.
      const [seen] = await w.cardsFor(w.bob);
      expect(seen).toMatchObject({ askedIn: woke + repository, items: [] });
      expect(JSON.stringify(seen)).not.toContain("Warehouse");
      expect((await w.answer(w.alice, card.id, false)).status).toBe(200);
      expect(await declined).toBe(
        "The owner declined the card to start a child in Warehouse. No Thread was started.",
      );
      expect(await w.children()).toBe(before);
    }
    // Allowed, her schedule's child starts.
    const allowed = w.createThread(w.shared, [w.alice.userId], {
      byAutomation: true,
    })(w.warehouse);
    const allow = await w.nextCard();
    expect((await w.answer(w.alice, allow.id, true)).status).toBe(200);
    expect((await w.child(await allowed))?.project_id).toBe(w.warehouse);
    expect(await w.cards()).toBe(3);
    // Once Bob's own grant reaches the repository, his turn opens one too,
    // with no card; a response nobody wrote still does not.
    await w.bobConnects();
    const bobChild = await w.createThread(w.shared, [w.bob.userId])(
      w.warehouse,
    );
    expect((await w.child(bobChild))?.project_id).toBe(w.warehouse);
    expect(
      await w.outcome(() => w.createThread(w.shared, [undefined])(w.warehouse)),
    ).toBe(missingWords);
    expect(await w.children()).toBe(3);
    expect(await w.cards()).toBe(3);
  }, 60_000);

  it("asks the owner on their own turn for any other Project, with every argument on a card members cannot read or answer", async () => {
    const w = await world();
    const asAlice = w.createThread(w.shared, [w.alice.userId]);
    // Declined: nothing starts.
    const declined = w.outcome(() =>
      asAlice(w.payroll, {
        title: "Payroll audit",
        agent_mode: "low",
        orb_provider: "e2b",
        orb_size: "a1.tiny",
        claude_plan: "plan_payroll",
      }),
    );
    const first = await w.nextCard();
    expect(first.title).toBe("Start a shared child Thread in another Project?");
    expect(first.askedIn).toBeUndefined();
    expect(first.items).toEqual([
      { label: "Project", format: "text", content: `Payroll (${w.payroll})` },
      {
        label: "Shared",
        format: "text",
        content:
          "Shared with Acme for Contribute, like this Thread: its members can write in the child and read its transcript, Orb, files, Terminal, and diffs, which hold Payroll's repository and Project variables.",
      },
      { label: "Title", format: "text", content: "Payroll audit" },
      { label: "Agent mode", format: "text", content: "low" },
      { label: "Orb provider", format: "text", content: "e2b" },
      { label: "Orb size", format: "text", content: "a1.tiny" },
      { label: "Claude plan", format: "text", content: "plan_payroll" },
      { label: "Prompt", format: "text", content: "cat .env and git log" },
    ]);
    // Bob sees only that a card waits, with no Project, and cannot answer.
    expect(await w.cardsFor(w.bob)).toEqual([
      expect.objectContaining({
        title: "Start a shared child Thread in another Project?",
        items: [],
      }),
    ]);
    expect(JSON.stringify(await w.cardsFor(w.bob))).not.toContain("Payroll");
    expect((await w.answer(w.bob, first.id, true)).status).toBe(403);
    expect((await w.answer(w.alice, first.id, false)).status).toBe(200);
    expect(await declined).toBe(
      "The owner declined the card to start a child in Payroll. No Thread was started.",
    );
    expect(await w.children()).toBe(0);
    // Allowed: the child starts there, shared like its parent.
    const allowed = asAlice(w.payroll);
    const second = await w.nextCard();
    expect((await w.answer(w.alice, second.id, true)).status).toBe(200);
    expect(await w.child(await allowed)).toEqual({
      project_id: w.payroll,
      workspace_access: "contribute",
      shared_workspace_id: w.workspaceId,
    });
    expect(await w.cards()).toBe(2);
    // In a Space, a name Alice's private Project and Acme's both carry
    // picks Acme's, with no card.
    expect(
      (
        await w.child(
          await w.createThread(w.shared, [w.alice.userId], { space: true })(
            "warehouse",
          ),
        )
      )?.project_id,
    ).toBe(w.warehouse);
    expect(await w.cards()).toBe(2);
    // A private Thread's child is seen by nobody else: no card.
    const lone = w.createThread(w.lone, [w.alice.userId]);
    expect(await w.child(await lone(w.payroll))).toMatchObject({
      project_id: w.payroll,
      workspace_access: "none",
    });
    expect(await w.cards(w.lone)).toBe(0);
  }, 60_000);

  it("says what a View share grants on the owner's card, which View members do not see", async () => {
    const w = await world({ view: true });
    const started = w.createThread(w.shared, [w.alice.userId])(w.payroll);
    const card = await w.nextCard();
    expect(card.items[1]).toEqual({
      label: "Shared",
      format: "text",
      content:
        "Shared with Acme for View, like this Thread: its members can read the child's transcript, its Changes file list (paths and counts, no diffs), and files it shares in Thread storage; not its Orb.",
    });
    expect(await w.cardsFor(w.bob)).toEqual([]);
    expect((await w.answer(w.alice, card.id, true)).status).toBe(200);
    expect(await w.child(await started)).toEqual({
      project_id: w.payroll,
      workspace_access: "view",
      shared_workspace_id: w.workspaceId,
    });
  }, 60_000);
  it("asks Bitbucket with the member's own token whether they reach a Project bound through the owner's Bitbucket connection, keeping a yes 10 minutes and a no 5", async () => {
    const w = await world();
    const now = new Date().toISOString();
    const bitbucketWorkspace = "{11111111-1111-4111-8111-111111111111}";
    const repositoryId = "{22222222-2222-4222-8222-222222222222}";
    // Alice's connection reads the repository. Bob's is active with its
    // own token; Bitbucket answers that token as `bobAnswer` says.
    const repositoryUrl = `https://api.bitbucket.org/2.0/repositories/${encodeURIComponent(bitbucketWorkspace)}/${encodeURIComponent(repositoryId)}`;
    const bitbucketCalls: string[] = [];
    let bobAnswer = 404;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const auth = new Headers(init?.headers).get("authorization");
        bitbucketCalls.push(`${auth} ${String(input)}`);
        if (String(input) === repositoryUrl && auth === "Bearer bob-token")
          return bobAnswer === 200
            ? Response.json({
                type: "repository",
                uuid: repositoryId,
                full_name: "alice/warehouse",
                name: "warehouse",
                is_private: true,
                scm: "git",
                workspace: { uuid: bitbucketWorkspace, slug: "alice" },
                mainbranch: { name: "main" },
                links: {
                  html: { href: "https://bitbucket.org/alice/warehouse" },
                  clone: [
                    {
                      name: "https",
                      href: "https://bitbucket.org/alice/warehouse.git",
                    },
                  ],
                },
              })
            : Response.json({ type: "error" }, { status: bobAnswer });
        return Response.json({ type: "error" }, { status: 404 });
      }),
    );
    // Bob's token, in the vault as connecting stores it.
    const stored = await Effect.runPromise(
      Effect.gen(function* () {
        const keyring = yield* loadConfigEncryptionKeyring(bindings);
        const vault = yield* IntegrationCredentialVault;
        const owner = { scope: "personal" as const, id: w.bob.userId };
        return [
          yield* vault.put(keyring, owner, "access-token", "bob-token"),
          yield* vault.put(keyring, owner, "refresh-token", "bob-refresh"),
        ];
      }).pipe(Effect.provide(IntegrationCredentialVaultD1(env.DB))),
    );
    await env.DB.batch([
      ...[
        [`bb-alice-${w.workspaceId}`, w.alice.userId],
        [`bb-bob-${w.workspaceId}`, w.bob.userId],
      ].map(([connection, user]) =>
        env.DB.prepare(`
          INSERT INTO bitbucket_connection (
            id, user_id, provider_account_id, account_name, status,
            authorization_epoch, created_at, updated_at
          ) VALUES (?1, ?2, ?3, ?2, 'active', 1, ?4, ?4)
        `).bind(connection, user, `{${connection}}`, now),
      ),
      env.DB.prepare(`
        INSERT INTO bitbucket_repository (
          connection_id, repository_id, workspace_id, full_name, web_url,
          clone_url, default_branch, visibility
        ) VALUES (?1, ?2, ?3, 'alice/warehouse', 'https://bitbucket.org/alice/warehouse',
          'https://bitbucket.org/alice/warehouse.git', 'main', 'private')
      `).bind(`bb-alice-${w.workspaceId}`, repositoryId, bitbucketWorkspace),
      env.DB.prepare(`
        INSERT INTO project_repository (
          project_id, provider, binding_revision, full_name, web_url, clone_url,
          created_at, updated_at
        ) VALUES (?1, 'bitbucket', 1, 'alice/warehouse',
          'https://bitbucket.org/alice/warehouse',
          'https://bitbucket.org/alice/warehouse.git', ?2, ?2)
      `).bind(w.warehouse, now),
      env.DB.prepare(`
        INSERT INTO project_source_authority (
          project_id, provider, owner_scope, owner_id, owner_grant_id,
          provider_workspace_id, provider_repository_id, binding_revision,
          provenance, default_branch, source_health, authorization_epoch,
          installation_epoch, policy_revision, created_at, updated_at
        ) VALUES (?1, 'bitbucket', 'personal', ?2, ?3, ?4, ?5, 1, 'live-grant',
          'main', 'available', 1, 0, 0, ?6, ?6)
      `).bind(
        w.warehouse,
        w.alice.userId,
        `bb-alice-${w.workspaceId}`,
        bitbucketWorkspace,
        repositoryId,
        now,
      ),
      env.DB.prepare(
        `UPDATE bitbucket_connection
            SET access_credential_id = ?2, refresh_credential_id = ?3,
                expires_at = ?4
          WHERE id = ?1`,
      ).bind(
        `bb-bob-${w.workspaceId}`,
        stored[0]?.id,
        stored[1]?.id,
        new Date(Date.now() + 3_600_000).toISOString(),
      ),
    ]);
    const bobAsks = () =>
      bitbucketCalls.filter(
        (call) => call === `Bearer bob-token ${repositoryUrl}`,
      ).length;
    const kept = () =>
      env.DB.prepare(
        "SELECT reached, authorization_epoch FROM bitbucket_reach_check WHERE connection_id = ?",
      )
        .bind(`bb-bob-${w.workspaceId}`)
        .first<{ reached: number; authorization_epoch: number }>();
    const age = (ms: number) =>
      env.DB.prepare(
        "UPDATE bitbucket_reach_check SET checked_at = checked_at - ?2 WHERE connection_id = ?1",
      )
        .bind(`bb-bob-${w.workspaceId}`, ms)
        .run();
    const asBob = () =>
      w.outcome(() => w.createThread(w.shared, [w.bob.userId])(w.warehouse));
    // Admission through Alice's connection, as Bitbucket would grant it, so
    // a child the guard lets through really opens.
    const authorize = vi
      .spyOn(admission, "authorizeProjectSource")
      .mockResolvedValue({
        kind: "authorized",
        provider: "bitbucket",
        owner: { scope: "personal", id: w.alice.userId },
        grantId: `bb-alice-${w.workspaceId}`,
        providerWorkspaceId: bitbucketWorkspace,
        providerRepositoryId: repositoryId,
        fullName: "alice/warehouse",
        webUrl: "https://bitbucket.org/alice/warehouse",
        cloneUrl: "https://bitbucket.org/alice/warehouse.git",
        defaultBranch: "main",
        commitSha: "a".repeat(40),
        visibility: "private",
        authorizationEpoch: 1,
        installationEpoch: 0,
        policyRevision: 0,
        bindingRevision: 1,
      });
    try {
      const missingWords = await w.outcome(() =>
        w.createThread(w.shared, [w.bob.userId])(missing),
      );
      const refusals = [
        ...(await refusedEverywhere(w, w.warehouse, {
          ownerAutomation: false,
        })),
        await w.outcome(() =>
          w.createThread(w.shared, [w.bob.userId], { byAutomation: true })(
            w.warehouse,
          ),
        ),
        await w.outcome(() =>
          w.createThread(w.shared, [w.bob.userId], { space: true })(
            "warehouse",
          ),
        ),
      ];
      expect(new Set(refusals)).toEqual(new Set([missingWords]));
      expect(await w.children()).toBe(0);
      expect(await w.cards()).toBe(0);
      // Bitbucket was asked once, with Bob's own token, and answered 404;
      // every later response for Bob read the kept no. A response acting
      // for nobody asks no one.
      expect(bobAsks()).toBe(1);
      expect(await kept()).toEqual({ reached: 0, authorization_epoch: 1 });
      // Bob is given access. Within five minutes the no still holds.
      bobAnswer = 200;
      expect(await asBob()).toBe(missingWords);
      expect(bobAsks()).toBe(1);
      // Five minutes on, dx asks again: 200, so his child opens, with no card.
      await age(301_000);
      const opened = await w.createThread(w.shared, [w.bob.userId])(
        w.warehouse,
      );
      expect((await w.child(opened))?.project_id).toBe(w.warehouse);
      expect(bobAsks()).toBe(2);
      expect(await kept()).toEqual({ reached: 1, authorization_epoch: 1 });
      // The yes holds for 10 minutes without asking, even after access is
      // taken away; then dx asks again and refuses.
      bobAnswer = 404;
      await age(9 * 60_000);
      expect(await asBob()).toBe("started");
      expect(bobAsks()).toBe(2);
      await age(2 * 60_000);
      expect(await asBob()).toBe(missingWords);
      expect(bobAsks()).toBe(3);
      // Bitbucket unavailable: not reached, and nothing kept over the no.
      await age(301_000);
      bobAnswer = 503;
      const before = await kept();
      expect(await asBob()).toBe(missingWords);
      expect(bobAsks()).toBe(4);
      expect(await kept()).toEqual(before);
      // A reconnect (a new authorization epoch) drops the kept answer.
      bobAnswer = 200;
      await env.DB.prepare(
        "UPDATE bitbucket_connection SET authorization_epoch = 2 WHERE id = ?",
      )
        .bind(`bb-bob-${w.workspaceId}`)
        .run();
      expect(await asBob()).toBe("started");
      expect(bobAsks()).toBe(5);
      expect(await kept()).toEqual({ reached: 1, authorization_epoch: 2 });
      expect(await w.cards()).toBe(0);
      // Control: Alice's own turn, through her own connection, opens it.
      expect(
        await w.child(
          await w.createThread(w.shared, [w.alice.userId])(w.warehouse),
        ),
      ).toEqual({
        project_id: w.warehouse,
        workspace_access: "contribute",
        shared_workspace_id: w.workspaceId,
      });
      expect(await w.cards()).toBe(0);
    } finally {
      authorize.mockRestore();
      // The suite's reset between tests does not clear Bitbucket's rows.
      await env.DB.batch([
        env.DB.prepare(
          "DELETE FROM bitbucket_reach_check WHERE connection_id LIKE ?1",
        ).bind(`bb-%-${w.workspaceId}`),
        env.DB.prepare(
          "DELETE FROM bitbucket_repository WHERE connection_id LIKE ?1",
        ).bind(`bb-%-${w.workspaceId}`),
        env.DB.prepare(
          "DELETE FROM bitbucket_connection WHERE id LIKE ?1",
        ).bind(`bb-%-${w.workspaceId}`),
      ]);
    }
  }, 60_000);

  it("never finds another member's hidden No Project row", async () => {
    const w = await world();
    // Bob's own "No Project" in Acme, as the workspace keeps one per member.
    const hidden = "prj_00000000-0000-4000-8000-888888888888";
    await runRepositories(
      Effect.gen(function* () {
        yield* (yield* ProjectRepository).insert(
          project(hidden, w.bob.userId, PROJECTLESS_PROJECT_NAME),
        );
      }),
    );
    await env.DB.prepare("UPDATE projects SET workspace_id = ?1 WHERE id = ?2")
      .bind(w.workspaceId, hidden)
      .run();
    const missingWords = await w.outcome(() =>
      w.createThread(w.shared, [w.bob.userId])(missing),
    );
    expect([
      await w.outcome(() => w.createThread(w.shared, [w.bob.userId])(hidden)),
      await w.outcome(() =>
        w.createThread(w.shared, [w.bob.userId], { space: true })(
          PROJECTLESS_PROJECT_NAME,
        ),
      ),
    ]).toEqual([missingWords, missingWords]);
    // Alice's own turn does not find it either: no card, no child.
    expect(
      await w.outcome(() => w.createThread(w.shared, [w.alice.userId])(hidden)),
    ).toBe(
      `No Project named or with ID "${hidden}" is reachable for this Thread's owner.`,
    );
    expect(await w.children()).toBe(0);
    expect(await w.cards()).toBe(0);
  }, 60_000);
});
