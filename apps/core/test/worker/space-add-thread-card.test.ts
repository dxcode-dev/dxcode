import { env } from "cloudflare:test";
import type { SpaceData } from "@dx/api";
import {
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
import {
  SourceControl,
  sourceControlOf,
} from "../../src/source-control/source-control.js";
import { responseAuthorsOf } from "../../src/spaces/agent/response-authors.js";
import { createSpaceTools } from "../../src/spaces/agent/tools.js";
import {
  TEST_CONFIG_ENCRYPTION_KEYS,
  TEST_RUNNER_PROFILE_CATALOG,
} from "../../src/testing/bindings.js";
import { CONTRIBUTE_WITHOUT_END } from "../../src/thread-sharing/access.js";
import { Threads } from "../../src/threads/threads.js";
import { project, thread } from "./fixtures.js";
import { runRepositories } from "./runtime.js";
import { seedSpaceUsers } from "./space-users.js";

/**
 * add_thread_to_space in a Space shared with a workspace shares the added
 * Thread's family with that workspace (see #3148). When the family's
 * Project is one the workspace cannot already start Threads in, the
 * owner's card asks first, even on the owner's own turn, since a PR comment
 * or an earlier message can steer it. Run against real D1, with the Space
 * made through its route and the card read and answered through the
 * Thread page's routes by signed-in people. Ways it could go wrong, each
 * checked here:
 * - a Thread of the owner's private Project joins with no card;
 * - a Thread of a workspace Project bound through the owner's personal
 *   grant (which members without their own access cannot reach) joins
 *   with no card;
 * - the card hides the Thread, its Project, how many Threads join, or what
 *   the share grants, or its title names them to contributors;
 * - a member answers the card, or a declined card still adds or shares;
 * - a Thread of the Space's own Project, of an unbound workspace Project,
 *   or one the owner already shared with the workspace waits on a card;
 * - the card's wait leaves the Thread half added;
 * - a Thread shared for View joins a Contribute Space with no card and
 *   becomes Contribute;
 * - only the added Thread's Project is checked, so a child in a private
 *   Project joins with no card;
 * - a child started while the card waited is shared with the rest;
 * - an agent that read the owner's mail while the card waited is shared;
 * - a narrower share alone raises a card, or another workspace's share is
 *   moved without saying so.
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

vi.mock("@flue/runtime/routing", async () => {
  const { Hono: Router } = await import("hono");
  const routes = new Router();
  routes.post("/:threadId", (context) =>
    context.json({ submissionId: "sub_space" }, 202),
  );
  routes.post("/:threadId/abort", (context) => context.body(null, 200));
  return { createAgentRouter: () => routes };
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
  BETTER_AUTH_SECRET: "space-add-card-secret-0000000000000000",
} as unknown as Bindings;

/** Work requests leave running, awaited after each test. */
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
});

const sourceControl = sourceControlOf(SourceControl.fromEnv(bindings));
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

let signups = 0;
/** A signed-up person, and a request on dx's own address with their session. */
const person = async (name: string) => {
  signups += 1;
  const email = `space-add-card-${signups}@example.test`;
  const signedUp = await app.request(
    "/api/auth/sign-up/email",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        "cf-connecting-ip": `203.0.113.${signups + 160}`,
      },
      body: JSON.stringify({ name, email, password: "space-add-card-pw-1" }),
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
 * Alice's Space in her Project App, shared with Acme, where Bob is a
 * member. Alice has Threads in her private Payroll (one with a child), in
 * Acme's unbound Warehouse, in Acme's Payments (bound through her personal
 * GitHub grant), in App, and one in Payroll she shared with Acme by hand.
 */
const world = async () => {
  worlds += 1;
  const alice = await person("Alice");
  const bob = await person("Bob");
  await seedSpaceUsers([alice.userId, bob.userId]);
  const n = (offset: number) => String(worlds * 100 + offset);
  const id = (kind: string, offset: number) =>
    `${kind}_00000000-0000-4000-8000-${n(offset).padStart(12, "0")}`;
  const workspaceId = `acme-${worlds}`;
  const named = (offset: number, name: string) => {
    const made = project(id("prj", offset), alice.userId, name);
    return {
      ...made,
      configuration: { ...made.configuration, runnerProfileId: "a1.medium" },
    } as typeof made;
  };
  const appProject = named(1, "App");
  const payroll = named(2, "Payroll");
  const warehouse = named(3, "Warehouse");
  const payments = named(4, "Payments");
  const threadIn = (offset: number, projectId: string, title: string) => ({
    ...thread(id("thr", offset), projectId as ProjectId, alice.userId),
    title,
  });
  const payrollThread = threadIn(1, payroll.id, "Payroll audit");
  const payrollChild = {
    ...threadIn(2, payroll.id, "Payroll audit, part 2"),
    parentThreadId: payrollThread.id,
  };
  const warehouseThread = threadIn(3, warehouse.id, "Warehouse stock");
  const paymentsThread = threadIn(4, payments.id, "Payments retry");
  const appThread = threadIn(5, appProject.id, "App polish");
  const sharedByHand = threadIn(6, payroll.id, "Payroll notes");
  const sharedForever = threadIn(7, payroll.id, "Payroll runbook");
  const release = threadIn(8, appProject.id, "Release");
  const warehouseViewed = threadIn(10, warehouse.id, "Warehouse audit");
  const betaShared = threadIn(11, payroll.id, "Payroll for Beta");
  const releaseChild = {
    ...threadIn(9, payroll.id, "Release payroll check"),
    parentThreadId: release.id,
  };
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
  ]);
  await runRepositories(
    Effect.gen(function* () {
      const projects = yield* ProjectRepository;
      for (const each of [appProject, payroll, warehouse, payments])
        yield* projects.insert(each);
      const threads = yield* ThreadRepository;
      for (const each of [
        payrollThread,
        payrollChild,
        warehouseThread,
        paymentsThread,
        appThread,
        sharedByHand,
        sharedForever,
        release,
        releaseChild,
        warehouseViewed,
        betaShared,
      ])
        yield* threads.insert(each as typeof payrollThread);
    }),
  );
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE projects SET workspace_id = ?1 WHERE id IN (?2, ?3)",
    ).bind(workspaceId, warehouse.id, payments.id),
    env.DB.prepare(
      "UPDATE threads SET parent_thread_id = ?1 WHERE id = ?2",
    ).bind(payrollThread.id, payrollChild.id),
    env.DB.prepare(
      "UPDATE threads SET parent_thread_id = ?1 WHERE id = ?2",
    ).bind(release.id, releaseChild.id),
    // Warehouse audit shared with Acme for View; Payroll for Beta shared
    // with another workspace, Beta.
    env.DB.prepare(
      "INSERT INTO organization (id, name, slug, createdAt) VALUES (?1, 'Beta', ?1, 1)",
    ).bind(`beta-${worlds}`),
    env.DB.prepare(
      `UPDATE threads SET visibility = 'workspace', workspace_access = 'view',
              shared_workspace_id = ?1 WHERE id = ?2`,
    ).bind(workspaceId, warehouseViewed.id),
    env.DB.prepare(
      `UPDATE threads SET visibility = 'workspace', workspace_access = 'view',
              shared_workspace_id = ?1 WHERE id = ?2`,
    ).bind(`beta-${worlds}`, betaShared.id),
    // Shared with Acme by hand for Contribute without end.
    env.DB.prepare(
      `UPDATE threads SET visibility = 'workspace', workspace_access = 'contribute',
              shared_workspace_id = ?1, contribute_until = ?2 WHERE id = ?3`,
    ).bind(workspaceId, CONTRIBUTE_WITHOUT_END, sharedForever.id),
    env.DB.prepare(
      `UPDATE threads SET visibility = 'workspace', workspace_access = 'view',
              shared_workspace_id = ?1 WHERE id = ?2`,
    ).bind(workspaceId, sharedByHand.id),
    // Payments is bound through Alice's personal GitHub grant.
    env.DB.prepare(`
      INSERT INTO github_installation (
        installation_id, app_id, provider_account_id, provider_account_type,
        provider_account_login, repository_selection, status,
        permissions_version, created_at, updated_at
      ) VALUES (?1, '12345', ?1 || '0', 'user', 'alice', 'selected', 'active', 1, ?2, ?2)
    `).bind(`96${n(0)}`, now),
    env.DB.prepare(`
      INSERT INTO github_owner_grant (
        id, owner_scope, owner_id, installation_id, status,
        created_by_user_id, created_at, updated_at
      ) VALUES (?1, 'personal', ?2, ?3, 'active', ?2, ?4, ?4)
    `).bind(`grant-alice-${worlds}`, alice.userId, `96${n(0)}`, now),
    env.DB.prepare(`
      INSERT INTO project_repository (
        project_id, provider, binding_revision, full_name, web_url, clone_url,
        created_at, updated_at
      ) VALUES (?1, 'github', 1, 'alice/payments', 'https://github.com/alice/payments',
        'https://github.com/alice/payments.git', ?2, ?2)
    `).bind(payments.id, now),
    env.DB.prepare(`
      INSERT INTO project_source_authority (
        project_id, provider, owner_scope, owner_id, owner_grant_id,
        installation_id, provider_repository_id, binding_revision, provenance,
        default_branch, source_health, authorization_epoch,
        installation_epoch, policy_revision, created_at, updated_at
      ) VALUES (?1, 'github', 'personal', ?2, ?4, ?5, '7601', 1,
        'live-grant', 'main', 'available', 1, 1, 0, ?3, ?3)
    `).bind(
      payments.id,
      alice.userId,
      now,
      `grant-alice-${worlds}`,
      `96${n(0)}`,
    ),
  ]);
  // The Space, shared with Acme through its own route.
  const created = await alice.request("/v1/spaces", {
    method: "POST",
    body: JSON.stringify({
      projectId: appProject.id,
      name: "Checkout",
      goal: "Ship it",
      sharing: "workspace",
    }),
  });
  expect(created.status).toBe(201);
  const spaceId = ((await created.json()) as { data: { space: SpaceData } })
    .data.space.threadId as string;
  await env.DB.prepare(
    `UPDATE threads SET workspace_access = 'contribute', contribute_until = ?2
      WHERE id = ?1`,
  )
    .bind(spaceId, CONTRIBUTE_WITHOUT_END)
    .run();
  const add = (threadId: string) => {
    const tool = createSpaceTools(
      spaceId,
      () => ({
        db: env.DB,
        bindings,
        threads: toolThreads,
        sourceControl,
        waitUntil: executionContext.waitUntil.bind(executionContext),
      }),
      `sub_${crypto.randomUUID()}`,
      responseAuthorsOf([alice.userId]),
    ).find(({ name }) => name === "add_thread_to_space") as ToolDefinition;
    return (
      tool.run({
        data: { thread: threadId },
        toolCallId: `call_${crypto.randomUUID()}`,
      } as never) as Promise<{ output: { added: string[] } }>
    ).then(
      (result) => result.output.added,
      (error: Error) => error.message,
    );
  };
  const row = (threadId: string) =>
    env.DB.prepare(
      `SELECT parent_thread_id, workspace_access, shared_workspace_id
         FROM threads WHERE id = ?`,
    )
      .bind(threadId)
      .first<Record<string, unknown>>();
  const cards = async () =>
    (await env.DB.prepare(
      "SELECT count(*) AS n FROM plugin_ui_prompt WHERE thread_id = ?",
    )
      .bind(spaceId)
      .first<number>("n")) ?? 0;
  const cardsFor = async (who: { request: typeof alice.request }) => {
    const response = await who.request(`/v1/threads/${spaceId}/plugin-ui`);
    expect(response.status).toBe(200);
    return ((await response.json()) as { data: { prompts: Card[] } }).data
      .prompts;
  };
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
    who.request(`/v1/threads/${spaceId}/plugin-ui/prompts/${cardId}`, {
      method: "POST",
      body: JSON.stringify({ answer: value }),
    });
  /** A new child of `parentId` in Payroll, as one starting mid-card. */
  const startChild = async (parentId: string) => {
    const child = {
      ...threadIn(50, payroll.id, "Started while the card waited"),
      parentThreadId: parentId,
    };
    await runRepositories(
      Effect.gen(function* () {
        yield* (yield* ThreadRepository).insert(child as typeof payrollThread);
      }),
    );
    await env.DB.prepare(
      "UPDATE threads SET parent_thread_id = ?1 WHERE id = ?2",
    )
      .bind(parentId, child.id)
      .run();
    return child.id as string;
  };
  return {
    alice,
    bob,
    workspaceId,
    spaceId,
    startChild,
    /** The Thread's agent reads one of Alice's emails, as read_email logs it. */
    readMail: async (threadId: string) => {
      const mailId = `mail_${crypto.randomUUID().replaceAll("-", "")}`;
      const at = new Date().toISOString();
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO mail_item
             (id, owner_user_id, direction, folder, received_at, rcpt_to, conversation_key, size, disposition)
           VALUES (?, ?, 'in', 'inbox', ?, 'alice@example.test', 'k', 10, 'stored')`,
        ).bind(mailId, alice.userId, at),
        env.DB.prepare(
          "INSERT INTO mail_read_log (mail_id, thread_id, read_at) VALUES (?, ?, ?)",
        ).bind(mailId, threadId, at),
      ]);
    },
    payroll: payroll.id as string,
    payments: payments.id as string,
    threads: {
      payroll: payrollThread.id as string,
      payrollChild: payrollChild.id as string,
      warehouse: warehouseThread.id as string,
      payments: paymentsThread.id as string,
      app: appThread.id as string,
      sharedByHand: sharedByHand.id as string,
      sharedForever: sharedForever.id as string,
      release: release.id as string,
      releaseChild: releaseChild.id as string,
      warehouseViewed: warehouseViewed.id as string,
      betaShared: betaShared.id as string,
    },
    add,
    row,
    cards,
    cardsFor,
    nextCard,
    answer,
  };
};

describe("add_thread_to_space in a Space shared with a workspace", () => {
  it("waits on the owner's card for a Thread of a Project the workspace cannot reach, which members cannot read or answer", async () => {
    const w = await world();
    const before = await w.row(w.threads.payroll);
    // Declined: nothing joins, nothing is shared.
    const declined = w.add(w.threads.payroll);
    const card = await w.nextCard();
    expect(card.title).toBe("Add a Thread from another Project to this Space?");
    expect(card.askedIn).toBeUndefined();
    expect(card.items).toEqual([
      {
        label: "Thread",
        format: "text",
        content: `Payroll audit (${w.threads.payroll})`,
      },
      {
        label: "Project",
        format: "text",
        content: `Payroll (${w.payroll}), which Acme cannot start Threads in.`,
      },
      {
        label: "Threads",
        format: "text",
        content: `Payroll audit (${w.threads.payroll}, Payroll)\nPayroll audit, part 2 (${w.threads.payrollChild}, Payroll)`,
      },
      {
        label: "Shared",
        format: "text",
        content:
          "Shared with Acme for Contribute, like this Space: its members can write in these Threads and read their transcripts, Orbs, files, Terminal, and diffs, which hold Payroll's repository and Project variables.",
      },
    ]);
    // Bob sees that a card waits, with no Thread or Project, and cannot answer.
    const seen = await w.cardsFor(w.bob);
    expect(seen).toEqual([
      expect.objectContaining({
        title: "Add a Thread from another Project to this Space?",
        items: [],
      }),
    ]);
    expect(JSON.stringify(seen)).not.toContain("Payroll");
    expect((await w.answer(w.bob, card.id, true)).status).toBe(403);
    expect((await w.answer(w.alice, card.id, false)).status).toBe(200);
    expect(await declined).toBe(
      "The owner declined the card to add this Thread. Nothing was added.",
    );
    expect(await w.row(w.threads.payroll)).toEqual(before);
    expect((await w.row(w.threads.payrollChild))?.workspace_access).toBe(
      "none",
    );
    // Allowed: the family joins and is shared with Acme.
    const allowed = w.add(w.threads.payroll);
    const second = await w.nextCard();
    expect((await w.answer(w.alice, second.id, true)).status).toBe(200);
    expect(await allowed).toEqual(
      [w.threads.payroll, w.threads.payrollChild].sort(),
    );
    for (const id of [w.threads.payroll, w.threads.payrollChild])
      expect(await w.row(id)).toMatchObject({
        workspace_access: "contribute",
        shared_workspace_id: w.workspaceId,
      });
    expect(await w.cards()).toBe(2);
  }, 60_000);

  it("asks for a workspace Project bound through the owner's personal grant too", async () => {
    const w = await world();
    const declined = w.add(w.threads.payments);
    const card = await w.nextCard();
    expect(card.items[1]).toEqual({
      label: "Project",
      format: "text",
      content: `Payments (${w.payments}), which Acme cannot start Threads in.`,
    });
    expect((await w.answer(w.alice, card.id, false)).status).toBe(200);
    expect(await declined).toBe(
      "The owner declined the card to add this Thread. Nothing was added.",
    );
    expect((await w.row(w.threads.payments))?.parent_thread_id).toBeNull();
  }, 60_000);

  it("adds with no card a Thread of the Space's Project, of an unbound workspace Project, or one shared for Contribute without end", async () => {
    const w = await world();
    for (const id of [
      w.threads.app,
      w.threads.warehouse,
      w.threads.sharedForever,
    ]) {
      expect(await w.add(id)).toEqual([id]);
      expect(await w.row(id)).toEqual({
        parent_thread_id: w.spaceId,
        workspace_access: "contribute",
        shared_workspace_id: w.workspaceId,
      });
    }
    expect(await w.cards()).toBe(0);
  }, 60_000);

  it("asks for a Thread shared for View when the Space gives Contribute, which would hand members its Orb", async () => {
    const w = await world();
    const declined = w.add(w.threads.sharedByHand);
    const card = await w.nextCard();
    expect(card.items).toEqual([
      {
        label: "Thread",
        format: "text",
        content: `Payroll notes (${w.threads.sharedByHand})`,
      },
      {
        label: "Project",
        format: "text",
        content: `Payroll (${w.payroll}), which Acme cannot start Threads in.`,
      },
      {
        label: "Sharing now",
        format: "text",
        content:
          "Shared with Acme for View; joining gives it this Space's access.",
      },
      {
        label: "Threads",
        format: "text",
        content: `Payroll notes (${w.threads.sharedByHand}, Payroll)`,
      },
      expect.objectContaining({ label: "Shared" }),
    ]);
    expect((await w.answer(w.alice, card.id, false)).status).toBe(200);
    expect(await declined).toBe(
      "The owner declined the card to add this Thread. Nothing was added.",
    );
    expect(await w.row(w.threads.sharedByHand)).toEqual({
      parent_thread_id: null,
      workspace_access: "view",
      shared_workspace_id: w.workspaceId,
    });
    const allowed = w.add(w.threads.sharedByHand);
    expect(
      (await w.answer(w.alice, (await w.nextCard()).id, true)).status,
    ).toBe(200);
    expect(await allowed).toEqual([w.threads.sharedByHand]);
    expect(await w.row(w.threads.sharedByHand)).toEqual({
      parent_thread_id: w.spaceId,
      workspace_access: "contribute",
      shared_workspace_id: w.workspaceId,
    });
  }, 60_000);

  it("asks for a Thread of the Space's own Project whose child is in a private Project, naming that Project", async () => {
    const w = await world();
    const declined = w.add(w.threads.release);
    const card = await w.nextCard();
    expect(card.items.slice(0, 3)).toEqual([
      {
        label: "Thread",
        format: "text",
        content: `Release (${w.threads.release})`,
      },
      {
        label: "Project",
        format: "text",
        content: `Payroll (${w.payroll}), which Acme cannot start Threads in.`,
      },
      {
        label: "Threads",
        format: "text",
        content: `Release (${w.threads.release}, App)\nRelease payroll check (${w.threads.releaseChild}, Payroll)`,
      },
    ]);
    expect((await w.answer(w.alice, card.id, false)).status).toBe(200);
    expect(await declined).toBe(
      "The owner declined the card to add this Thread. Nothing was added.",
    );
    for (const id of [w.threads.release, w.threads.releaseChild])
      expect(await w.row(id)).toMatchObject({ workspace_access: "none" });
    expect((await w.row(w.threads.releaseChild))?.parent_thread_id).toBe(
      w.threads.release,
    );
  }, 60_000);

  it("refuses at Allow when the family changed while the card waited, and shares nothing", async () => {
    const w = await world();
    const pending = w.add(w.threads.payroll);
    const card = await w.nextCard();
    const started = await w.startChild(w.threads.payroll);
    expect((await w.answer(w.alice, card.id, true)).status).toBe(200);
    expect(await pending).toBe(
      "The Thread's family changed while the card waited, so it is not what the owner allowed. Nothing was added; ask again.",
    );
    for (const id of [w.threads.payroll, w.threads.payrollChild, started])
      expect(await w.row(id)).toMatchObject({ workspace_access: "none" });
    expect((await w.row(w.threads.payroll))?.parent_thread_id).toBeNull();
  }, 60_000);
  it("refuses at Allow when the family's agent read the owner's mail while the card waited, and shares nothing", async () => {
    const w = await world();
    const pending = w.add(w.threads.payroll);
    const card = await w.nextCard();
    await w.readMail(w.threads.payroll);
    expect((await w.answer(w.alice, card.id, true)).status).toBe(200);
    expect(await pending).toBe(
      "That thread's agent read email from the owner's Mail, and Space members would see it. Ask the owner to share that thread with the workspace themselves (Share in the thread), then add it.",
    );
    for (const id of [w.threads.payroll, w.threads.payrollChild])
      expect(await w.row(id)).toMatchObject({
        parent_thread_id: id === w.threads.payroll ? null : w.threads.payroll,
        workspace_access: "none",
      });
  }, 60_000);

  it("adds with no card a Thread shared for View when every Project in its family is one the workspace reaches", async () => {
    const w = await world();
    expect(await w.add(w.threads.warehouseViewed)).toEqual([
      w.threads.warehouseViewed,
    ]);
    expect(await w.row(w.threads.warehouseViewed)).toEqual({
      parent_thread_id: w.spaceId,
      workspace_access: "contribute",
      shared_workspace_id: w.workspaceId,
    });
    expect(await w.cards()).toBe(0);
  }, 60_000);

  it("names another workspace's share on the card and says joining moves it", async () => {
    const w = await world();
    const declined = w.add(w.threads.betaShared);
    const card = await w.nextCard();
    expect(card.items.find(({ label }) => label === "Sharing now")).toEqual({
      label: "Sharing now",
      format: "text",
      content:
        "Shared with Beta for View; joining moves the share to Acme, with this Space's access.",
    });
    expect((await w.answer(w.alice, card.id, false)).status).toBe(200);
    expect(await declined).toBe(
      "The owner declined the card to add this Thread. Nothing was added.",
    );
    expect(await w.row(w.threads.betaShared)).toMatchObject({
      parent_thread_id: null,
      workspace_access: "view",
    });
  }, 60_000);
});
