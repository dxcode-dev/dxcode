import { env } from "cloudflare:test";
import { parseMessageAuthor } from "@dx/api";
import {
  Principal,
  ProjectRepository,
  ThreadRepository,
  ThreadSourceAuthority,
  ThreadSourceSnapshot,
  UserId,
  WorkspaceId,
} from "@dx/domain";
import { FlueError, type Sandbox } from "@flue/runtime";
import { Effect, Schema } from "effect";
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAgentAdmission } from "../../src/agents/admission.js";
import {
  makeExecutionActivation,
  withCommandActivity,
} from "../../src/execution/activation.js";
import { authorizeActiveThread } from "../../src/execution/command-preflight.js";
import { executeTrustedSourceCommand } from "../../src/execution/guest/source-command-admission.js";
import { noOrbBilling } from "../../src/execution/orb-billing.js";
import { withSourceRuntimeAdmission } from "../../src/execution/source-preparation.js";
import { errorHandler } from "../../src/http/http-errors.js";
import { requestId } from "../../src/http/request-id.js";
import type { AppEnv, Bindings } from "../../src/http/types.js";
import {
  composeExecutionWorkspaces,
  type ExecutionActivation,
} from "../../src/plugins/execution/provider.js";
import { authorizeRunStart } from "../../src/source-control/admission.js";
import {
  SourceAuthorityRepository,
  SourceAuthorityRepositoryD1,
} from "../../src/source-control/runtime-authority.js";
import {
  githubToken,
  SourceControl,
  sourceControlOf,
} from "../../src/source-control/source-control.js";
import { TEST_RUNNER_PROFILE_CATALOG } from "../../src/testing/bindings.js";
import { markThreadRewound } from "../../src/threads/message-rewind-flag.js";
import {
  forActiveThread,
  nativeGitCredentialFor,
  readSourceThread,
} from "../../src/threads/source-thread.js";
import { countD1Calls, summarizeD1Calls } from "./d1-call-counter.js";
import { project, thread } from "./fixtures.js";
import {
  activationDeployment,
  preflightRead,
  runRepositories,
} from "./runtime.js";

/**
 * Before a message is durable, only authentication, Thread access,
 * lifecycle, and malformed input may refuse it. Source authority and
 * workspace policy are checked when the run uses them, so a failure there
 * becomes a run error and the message is kept.
 */

const now = "2026-10-17T12:00:00.000Z";
const owner = Schema.decodeUnknownSync(UserId)("admission-owner");
const workspaceId = "admission-workspace";
const workspaceProject = {
  ...project("prj_00000000-0000-4000-8000-000000000f01", owner, "Admission"),
  workspaceId: Schema.decodeUnknownSync(WorkspaceId)(workspaceId),
};
const sourceThread = thread(
  "thr_00000000-0000-4000-8000-000000000f01",
  workspaceProject.id,
  owner,
  now,
);

const bindings: Bindings = {
  DB: env.DB,
  AI: { run: async () => ({}) } as unknown as Ai,
  DX_RUNNER_PROFILE_CATALOG: TEST_RUNNER_PROFILE_CATALOG,
  DX_RUNTIME_MODE: "deployed",
  E2B_API_KEY: "deployment-key",
};

/** What reached Flue's router behind the admission stack. */
const forwarded: string[] = [];
/** The bodies of the messages Flue admitted, as admission rewrote them. */
const admittedBodies: string[] = [];

const app = () => {
  const routes = new Hono<AppEnv>();
  routes.use("*", requestId);
  routes.use("*", async (context, next) => {
    context.set(
      "principal",
      Schema.decodeUnknownSync(Principal)({
        userId: owner,
        credentialScopes: ["personal", "workspace"],
      }),
    );
    await next();
  });
  // Flue's router stands behind the real admission stack.
  const flue = new Hono<AppEnv>();
  flue.all("/:threadId/:subpath{.+}", (context) => {
    forwarded.push(`${context.req.method} ${context.req.param("subpath")}`);
    return context.json({ ok: true }, 200);
  });
  flue.get("/:threadId", (context) => {
    forwarded.push("GET history");
    return context.json({ entries: [] }, 200);
  });
  flue.post("/:threadId", async (context) => {
    forwarded.push("POST message");
    const delivered = (await context.req.json()) as { body?: unknown };
    if (typeof delivered.body === "string") admittedBodies.push(delivered.body);
    return context.json({ submissionId: "sub-1" }, 202);
  });
  routes.route(
    "/v1/agents/dx",
    useAgentAdmission(new Hono<AppEnv>()).route("/", flue),
  );
  routes.onError(errorHandler);
  return routes;
};

const request = (path: string, method = "GET", body?: unknown) =>
  app().request(
    `/v1/agents/dx/${sourceThread.id}${path}`,
    {
      method,
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    bindings,
  );

const send = (body: string) =>
  request("", "POST", { kind: "user", body, idempotencyKey: body });

/** The agent route traffic a person makes while a run is refused. */
const conversationTraffic = async () => ({
  message: (await send("Run the tests")).status,
  stop: (await request("/abort", "POST")).status,
  history: (await request("")).status,
  stream: (await request("/stream")).status,
});

const admitted = { message: 202, stop: 200, history: 200, stream: 200 };

/** The run's credentialed source work asks the D1 authority first. */
const sourceAuthority = () =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* (yield* SourceAuthorityRepository).resolve(
        yield* Effect.promise(() => preflightRead(env.DB, sourceThread.id)),
        { operation: "fetch", invocationSource: "agent-command" },
      );
    }).pipe(Effect.provide(SourceAuthorityRepositoryD1(env.DB))),
  );

/** Flue's sandbox factory for the run, over a provider that records activation. */
const orbActivation = () => {
  const activate = vi.fn<ExecutionActivation["activate"]>(
    async () => ({}) as Sandbox,
  );
  const workspaces = composeExecutionWorkspaces(
    bindings,
    {
      e2b: {
        workspace: { create: vi.fn(), connect: vi.fn(), release: vi.fn() },
      },
    },
    () => ({
      activate,
      reconnect: vi.fn(),
      ensureDaemon: vi.fn(),
      recordResidentTerminalInput: vi.fn(),
      recordResidentTerminalHeartbeat: vi.fn(),
    }),
    noOrbBilling,
    [{ providerId: "e2b", capabilities: ["execution.workspace"] }],
  );
  return {
    activate,
    run: () => workspaces.sandboxFactory.createSandbox({ id: sourceThread.id }),
  };
};

/**
 * The run's Orb start through Core's real activation pipeline, over a
 * provider that, like every provider, runs Core's admission first; its
 * `create` call stands for the Orb waking.
 */
const orbStart = (runBindings: Bindings = bindings) => {
  const create = vi.fn(async () => {
    throw new Error("Orb started.");
  });
  const provider = async (
    _context: unknown,
    _owner: unknown,
    options: { readonly authorize: () => Promise<void> },
  ) => {
    await options.authorize();
    return create();
  };
  const workspaces = composeExecutionWorkspaces(
    runBindings,
    {
      e2b: {
        workspace: { create: provider, connect: vi.fn(), release: vi.fn() },
      },
    },
    makeExecutionActivation(
      { orbBilling: noOrbBilling },
      activationDeployment(),
    ),
    noOrbBilling,
    [{ providerId: "e2b", capabilities: ["execution.workspace"] }],
  );
  return {
    create,
    run: () => workspaces.sandboxFactory.createSandbox({ id: sourceThread.id }),
  };
};

/** Every outbound request a step makes to GitHub. */
const githubRequests = async (step: () => Promise<unknown>) => {
  const spy = vi.spyOn(globalThis, "fetch");
  try {
    await step();
    return spy.mock.calls.filter(([input]) =>
      new URL(
        input instanceof Request ? input.url : String(input),
      ).hostname.endsWith("github.com"),
    );
  } finally {
    spy.mockRestore();
  }
};

const sourceDenied = (reason: string) =>
  expect.objectContaining({
    type: "source_authorization_denied",
    meta: expect.objectContaining({
      code: "SOURCE_AUTHORIZATION_DENIED",
      reason,
    }),
  });

beforeEach(async () => {
  forwarded.length = 0;
  await env.DB.batch([
    env.DB.prepare(
      'INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)',
    ).bind(owner, "Ada Owner", `${owner}@example.test`, now, now),
    env.DB.prepare(
      "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, 'Admission Team', 'admission-team', 1)",
    ).bind(workspaceId),
    env.DB.prepare(
      "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES ('adm-owner', ?, ?, 'owner', 1)",
    ).bind(workspaceId, owner),
    env.DB.prepare(`
      INSERT INTO github_installation (
        installation_id, app_id, provider_account_id, provider_account_type,
        provider_account_login, repository_selection, status,
        permissions_version, created_at, updated_at
      ) VALUES ('9401', '12345', '8401', 'organization', 'team', 'selected', 'active', 1, ?, ?)
    `).bind(now, now),
    env.DB.prepare(`
      INSERT INTO github_owner_grant (
        id, owner_scope, owner_id, installation_id, status,
        created_by_user_id, created_at, updated_at
      ) VALUES ('grant-admission', 'personal', ?1, '9401', 'active', ?1, ?2, ?2)
    `).bind(owner, now),
    env.DB.prepare(`
      INSERT INTO github_installation_repository (
        installation_id, provider_repository_id, full_name, web_url,
        visibility, entitled, last_reconciled_at
      ) VALUES ('9401', '7401', 'team/repository',
        'https://github.com/team/repository', 'private', 1, ?)
    `).bind(now),
  ]);
  await runRepositories(
    Effect.gen(function* () {
      const projects = yield* ProjectRepository;
      yield* projects.insert(workspaceProject);
      yield* projects.rebindRepositoryOwned(
        workspaceProject.id,
        owner,
        0,
        {
          provider: "github",
          bindingRevision: 1,
          fullName: "team/repository",
          webUrl: "https://github.com/team/repository",
          cloneUrl: "https://github.com/team/repository.git",
        },
        {
          provider: "github",
          ownerScope: "personal",
          ownerId: owner,
          grantId: "grant-admission",
          installationId: "9401",
          providerRepositoryId: "7401",
          bindingRevision: 1,
          provenance: "live-grant",
          defaultBranch: "main",
          health: { state: "available" },
          authorizationEpoch: 1,
          installationEpoch: 1,
          policyRevision: 0,
        },
      );
      yield* (yield* ThreadRepository).insert(sourceThread, {
        kind: "finalized",
        snapshot: Schema.decodeUnknownSync(ThreadSourceSnapshot)({
          version: 2,
          threadId: sourceThread.id,
          projectId: workspaceProject.id,
          bindingRevision: 1,
          provider: "github",
          repositoryName: "team/repository",
          cloneUrl: "https://github.com/team/repository.git",
          defaultBranch: "main",
          initialRef: "refs/heads/main",
          sourceRevision: "b".repeat(40),
          capturedAt: now,
        }),
        authority: Schema.decodeUnknownSync(ThreadSourceAuthority)({
          threadId: sourceThread.id,
          grantId: "grant-admission",
          installationId: "9401",
          providerRepositoryId: "7401",
          authorizationEpoch: 1,
          installationEpoch: 1,
          policyRevision: 0,
          privateSubmoduleRepositoryIds: [],
        }),
      });
    }),
  );
  // The fixture names a profile outside the test catalog.
  await env.DB.prepare(
    "UPDATE projects SET runner_profile_id = 'a1.medium' WHERE id = ?",
  )
    .bind(workspaceProject.id)
    .run();
});

describe("Agent admission, in workerd with real D1", () => {
  // A person deleted a message the agent had read. Ways it could go wrong:
  // the next message reaches the agent without the mark (Claude Code then
  // resumes a session that remembers deleted turns), or every later message
  // keeps it.
  it("tags only the first message after a delete as rewound", async () => {
    admittedBodies.length = 0;
    await markThreadRewound(env.DB, sourceThread.id);
    expect((await send("After the delete")).status).toBe(202);
    expect((await send("And then")).status).toBe(202);
    expect(admittedBodies.map((body) => parseMessageAuthor(body))).toEqual([
      expect.objectContaining({ rewound: true, text: "After the delete" }),
      expect.not.objectContaining({ rewound: true }),
    ]);
    expect(
      await env.DB.prepare(
        "SELECT history_rewound_at FROM threads WHERE id = ?",
      )
        .bind(sourceThread.id)
        .first(),
    ).toEqual({ history_rewound_at: null });
  });

  it("admits messages and Stop while GitHub is unreachable or the source grant is revoked; the run's source work is refused", async () => {
    // Every GitHub request fails: the test network blocks external hosts.
    await expect(sourceAuthority()).resolves.toMatchObject({
      grantId: "grant-admission",
    });
    expect(await conversationTraffic()).toEqual(admitted);

    await env.DB.prepare(
      "UPDATE github_owner_grant SET status = 'disconnected' WHERE id = 'grant-admission'",
    ).run();
    expect(await conversationTraffic()).toEqual(admitted);
    expect(forwarded).toEqual(
      Array.from({ length: 2 }, () => [
        "POST message",
        "POST abort",
        "GET history",
        "GET stream",
      ]).flat(),
    );
    // Checkout, fetch, push, and gh all resolve this authority before a
    // credential is minted, so the run fails there and keeps the message.
    await expect(sourceAuthority()).rejects.toMatchObject({
      reason: "grant-disconnected",
    });
  });

  it("admits messages and serves reads while workspace policy refuses the runner; the run's Orb activation is refused", async () => {
    await env.DB.prepare(
      "UPDATE workspace_policy SET allow_remote_runners = 0 WHERE workspace_id = ?",
    )
      .bind(workspaceId)
      .run();
    expect(await conversationTraffic()).toEqual(admitted);

    const orb = orbActivation();
    await expect(orb.run()).rejects.toMatchObject({
      _tag: "WorkspacePolicyDenied",
      reason: "remote-runner-disabled",
    });
    expect(orb.activate).not.toHaveBeenCalled();

    await env.DB.prepare(
      "UPDATE workspace_policy SET allow_remote_runners = 1 WHERE workspace_id = ?",
    )
      .bind(workspaceId)
      .run();
    await orb.run();
    expect(orb.activate).toHaveBeenCalledOnce();
  });

  it("refuses messages and Stop to an archived Thread and keeps its history and stream readable", async () => {
    await env.DB.prepare(
      "UPDATE threads SET lifecycle_state = 'archived' WHERE id = ?",
    )
      .bind(sourceThread.id)
      .run();
    const refused = await send("Run the tests");
    expect(refused.status).toBe(409);
    await expect(refused.json()).resolves.toMatchObject({
      data: { code: "THREAD_ARCHIVED" },
    });
    expect((await request("/abort", "POST")).status).toBe(409);
    expect((await request("")).status).toBe(200);
    expect((await request("/stream")).status).toBe(200);
    expect(forwarded).toEqual(["GET history", "GET stream"]);
  });

  // The run start's D1 reads up to the Orb start, through the real
  // activation pipeline: the target read, the run's source admission, its
  // first-preparation read, and the Thread check. Source control reads no
  // `threads` row; the admission takes the Thread from the target read, so
  // the chain stays as long.
  it("admits a run start in the same serial D1 round trips", async () => {
    const counter = countD1Calls(env.DB);
    const real = env.DB;
    (env as { DB: D1Database }).DB = counter.db;
    try {
      const start = orbStart({ ...bindings, DB: counter.db });
      await expect(start.run()).rejects.toThrow("Orb started.");
    } finally {
      (env as { DB: D1Database }).DB = real;
    }
    const summary = summarizeD1Calls(counter.calls);
    // Measured on main before this change: 2 serial round trips, 9 calls,
    // 12 statements. Lower these when they fall.
    expect(summary.sequential).toBeLessThanOrEqual(2);
    expect(summary.statements).toBeLessThanOrEqual(12);
    // The admission's own read is source control's, by thread_id.
    expect(
      counter.calls
        .flatMap((call) => call.sql)
        .some((sql) => sql.includes("FROM thread_source_snapshot AS snapshot")),
    ).toBe(true);
  });

  // One agent source command, as production wraps it: the command's
  // preflight (`withCommandActivity` running `authorizeActiveThread`), then
  // its source admission and the broker, up to the provider call (GitHub is
  // unreachable here). The broker takes the Thread from the preflight's read
  // and reads no `threads` row, so the chain stays as long.
  it("admits a source command's credential in the same serial D1 round trips", async () => {
    const counter = countD1Calls(env.DB);
    const real = env.DB;
    (env as { DB: D1Database }).DB = counter.db;
    try {
      const sourceControl = sourceControlOf(
        SourceControl.fromEnv(env as unknown as Bindings),
      );
      const exec = vi.fn(async () => ({ stdout: "", stderr: "", exitCode: 0 }));
      const sandbox = await withCommandActivity(
        withSourceRuntimeAdmission(
          {
            createSandbox: async () =>
              ({ exec, cwd: "/workspace" }) as unknown as Sandbox,
          },
          sourceControl,
        ),
        () =>
          ({
            runCommand: (_timeoutMs: number, run: () => Promise<unknown>) =>
              run(),
          }) as unknown as ReturnType<
            Parameters<typeof withCommandActivity>[1]
          >,
        60_000,
        async () => {
          await authorizeActiveThread(counter.db, sourceThread.id);
        },
      ).createSandbox({ id: sourceThread.id });
      counter.reset();
      // It fails at the provider (GitHub is unreachable here), past the
      // source admission that takes the preflight's read.
      const failure = await executeTrustedSourceCommand(
        sandbox,
        "gh repo view",
        { operation: "repository-read", invocationSource: "agent-command" },
      ).then(
        () => undefined,
        (cause: unknown) => cause,
      );
      expect(failure).toBeDefined();
      expect(String(failure)).not.toMatch(/not active|another Thread/);
    } finally {
      (env as { DB: D1Database }).DB = real;
    }
    // Measured on main before this change (with #3016): 6 serial round
    // trips, 6 calls, 7 statements. Lower these when they fall.
    const summary = summarizeD1Calls(counter.calls);
    expect(summary.sequential).toBeLessThanOrEqual(6);
    expect(summary.statements).toBeLessThanOrEqual(7);
    // The preflight's read carries the Thread; the source record and the
    // authority read no `threads` row.
    expect(
      counter.calls
        .flatMap((call) => call.sql)
        .filter((sql) => /\b(FROM|JOIN) threads\b/i.test(sql)),
    ).toEqual([
      expect.stringContaining(
        "SELECT lifecycle_state, owner_user_id, project_id FROM threads",
      ),
      expect.stringContaining("WITH thread AS"),
    ]);
  });

  // Ways moving the active check to the callers could go wrong: an archived
  // or deleted Thread whose source is healthy still gets a credential from
  // the broker, now that it reads no `threads` row. Its caller's read (the
  // agent command's preflight) says it is not active; the broker refuses
  // before asking GitHub.
  it.each(["archived", "deleted"])(
    "gives a %s Thread with a healthy source no credential from the broker",
    async (state) => {
      // Control: active, the same healthy source resolves.
      await expect(sourceAuthority()).resolves.toMatchObject({
        grantId: "grant-admission",
      });
      await env.DB.prepare(
        "UPDATE threads SET lifecycle_state = ? WHERE id = ?",
      )
        .bind(state, sourceThread.id)
        .run();
      const read = await preflightRead(env.DB, sourceThread.id);
      expect(read.active).toBe(false);
      const broker = activationDeployment().sourceControl().runtimeBroker();
      const callback = vi.fn(() => Effect.void);
      expect(
        await githubRequests(async () => {
          await expect(
            Effect.runPromise(
              broker.withCommandEnvironment(
                read,
                { operation: "fetch", invocationSource: "agent-command" },
                callback,
              ),
            ),
          ).rejects.toMatchObject({ reason: "source-not-found" });
          await expect(sourceAuthority()).rejects.toMatchObject({
            reason: "source-not-found",
          });
        }),
      ).toEqual([]);
      expect(callback).not.toHaveBeenCalled();
    },
  );

  // Ways moving the active check to the callers could go wrong: an archived
  // or deleted Thread's refused run start, or its refused credentialed
  // command, still heals its captured authority (and its Project's binding)
  // onto the owner's live grant.
  it.each(["archived", "deleted"])(
    "never heals a %s Thread's source at run start or for a credentialed command",
    async (state) => {
      const captured = async () => ({
        thread: await env.DB.prepare(
          "SELECT owner_grant_id, authorization_epoch, installation_epoch FROM thread_source_authority WHERE thread_id = ?",
        )
          .bind(sourceThread.id)
          .first(),
        project: await env.DB.prepare(
          "SELECT owner_grant_id, authorization_epoch, installation_epoch FROM project_source_authority WHERE project_id = ?",
        )
          .bind(workspaceProject.id)
          .first(),
      });
      const before = await captured();
      // The grant's epochs moved without revoking anything: an active
      // Thread's refused check heals onto them.
      await env.DB.prepare(`
        INSERT INTO github_authorization_epoch (subject_kind, subject_id, epoch, updated_at)
        VALUES ('installation', '9401', 4, ?1), ('owner-grant', 'grant-admission', 3, ?1)
        ON CONFLICT(subject_kind, subject_id) DO UPDATE SET epoch = excluded.epoch
      `)
        .bind(now)
        .run();
      await env.DB.prepare(
        "UPDATE threads SET lifecycle_state = ? WHERE id = ?",
      )
        .bind(state, sourceThread.id)
        .run();

      const start = orbStart();
      await expect(start.run()).rejects.toThrow("Thread is not active.");
      expect(start.create).not.toHaveBeenCalled();
      await expect(sourceAuthority()).rejects.toMatchObject({
        _tag: "SourceControlAccessDenied",
      });
      expect(await captured()).toEqual(before);

      // Control: an archived Thread, restored, heals at its next run start
      // (a deleted Thread stays deleted).
      if (state === "deleted") return;
      await env.DB.prepare(
        "UPDATE threads SET lifecycle_state = 'active' WHERE id = ?",
      )
        .bind(sourceThread.id)
        .run();
      const restored = orbStart();
      await expect(restored.run()).rejects.toThrow("Orb started.");
      expect(await captured()).toEqual({
        thread: {
          owner_grant_id: "grant-admission",
          authorization_epoch: 3,
          installation_epoch: 4,
        },
        project: {
          owner_grant_id: "grant-admission",
          authorization_epoch: 3,
          installation_epoch: 4,
        },
      });
    },
  );

  // The window heal accepts (source-control/heal.ts): the caller read the
  // Thread active, then it was archived before heal's write, so the heal
  // moves its captured authority once. Ways that could go wrong: the moved
  // authority then issues a credential. Each credential path refuses an
  // archived Thread at the call: the agent command's preflight, the
  // terminal's native Git credential, the agent's GitHub token, and the Orb
  // start.
  it("issues no credential to a Thread archived after its run start read it active, though heal moved its authority", async () => {
    await env.DB.prepare(`
      INSERT INTO github_authorization_epoch (subject_kind, subject_id, epoch, updated_at)
      VALUES ('installation', '9401', 4, ?1), ('owner-grant', 'grant-admission', 3, ?1)
      ON CONFLICT(subject_kind, subject_id) DO UPDATE SET epoch = excluded.epoch
    `)
      .bind(now)
      .run();
    // The run start's read, made while the Thread was active.
    const read = await readSourceThread(env.DB, sourceThread.id);
    expect(read).toBeDefined();
    await env.DB.prepare(
      "UPDATE threads SET lifecycle_state = 'archived' WHERE id = ?",
    )
      .bind(sourceThread.id)
      .run();
    // The heal writes on that read: the accepted window.
    await authorizeRunStart(env.DB, sourceThread.id, Promise.resolve(read));
    expect(
      await env.DB.prepare(
        "SELECT authorization_epoch, installation_epoch FROM thread_source_authority WHERE thread_id = ?",
      )
        .bind(sourceThread.id)
        .first(),
    ).toEqual({ authorization_epoch: 3, installation_epoch: 4 });

    // Every credential path refuses the archived Thread, asking GitHub
    // nothing.
    const sourceControl = activationDeployment().sourceControl();
    const thread = {
      threadId: sourceThread.id,
      ownerUserId: owner,
      projectId: workspaceProject.id,
    };
    expect(
      await githubRequests(async () => {
        await expect(
          authorizeActiveThread(env.DB, sourceThread.id),
        ).rejects.toThrow("Thread is not active.");
        await expect(
          nativeGitCredentialFor(env.DB, sourceControl, thread, {
            host: "github.com",
          }),
        ).resolves.toBeUndefined();
        await expect(
          forActiveThread(env.DB, sourceThread.id, (active) =>
            githubToken(env as unknown as Bindings, env.DB, active),
          ),
        ).resolves.toBeUndefined();
        const start = orbStart();
        await expect(start.run()).rejects.toThrow("Thread is not active.");
        expect(start.create).not.toHaveBeenCalled();
      }),
    ).toEqual([]);
  });

  // The same for a credentialed command alone: its check's own row read
  // decides whether it may heal.
  it("heals an active Thread's credentialed command, and only while it is active", async () => {
    await env.DB.prepare(`
      INSERT INTO github_authorization_epoch (subject_kind, subject_id, epoch, updated_at)
      VALUES ('installation', '9401', 4, ?1), ('owner-grant', 'grant-admission', 3, ?1)
      ON CONFLICT(subject_kind, subject_id) DO UPDATE SET epoch = excluded.epoch
    `)
      .bind(now)
      .run();
    await env.DB.prepare(
      "UPDATE threads SET lifecycle_state = 'archived' WHERE id = ?",
    )
      .bind(sourceThread.id)
      .run();
    await expect(sourceAuthority()).rejects.toMatchObject({
      _tag: "SourceControlAccessDenied",
    });
    await env.DB.prepare(
      "UPDATE threads SET lifecycle_state = 'active' WHERE id = ?",
    )
      .bind(sourceThread.id)
      .run();
    await expect(sourceAuthority()).resolves.toMatchObject({
      grantId: "grant-admission",
      authorizationEpoch: 3,
      installationEpoch: 4,
    });
  });

  it("admits a follow-up after dx revokes or rebinds the source, then fails its run at Orb start without asking GitHub", async () => {
    // A live grant lets the run start its Orb.
    const live = orbStart();
    await expect(live.run()).rejects.toThrow("Orb started.");
    expect(live.create).toHaveBeenCalledOnce();

    await env.DB.prepare(
      "UPDATE github_owner_grant SET status = 'disconnected' WHERE id = 'grant-admission'",
    ).run();
    expect((await send("Run the tests")).status).toBe(202);
    expect(forwarded).toEqual(["POST message"]);
    const revoked = orbStart();
    let failure: unknown;
    expect(
      await githubRequests(() =>
        revoked.run().catch((cause) => {
          failure = cause;
        }),
      ),
    ).toEqual([]);
    // Flue settles the run with this error; a plain Error would lose it.
    expect(failure).toBeInstanceOf(FlueError);
    expect(failure).toEqual(sourceDenied("grant-disconnected"));
    expect(revoked.create).not.toHaveBeenCalled();

    // The Project is rebound after the Thread captured its source.
    await env.DB.prepare(
      "UPDATE github_owner_grant SET status = 'active' WHERE id = 'grant-admission'",
    ).run();
    await runRepositories(
      Effect.gen(function* () {
        yield* (yield* ProjectRepository).rebindRepositoryOwned(
          workspaceProject.id,
          owner,
          1,
          {
            provider: "github",
            bindingRevision: 2,
            fullName: "team/repository",
            webUrl: "https://github.com/team/repository",
            cloneUrl: "https://github.com/team/repository.git",
          },
          {
            provider: "github",
            ownerScope: "personal",
            ownerId: owner,
            grantId: "grant-admission",
            installationId: "9401",
            providerRepositoryId: "7401",
            bindingRevision: 2,
            provenance: "live-grant",
            defaultBranch: "main",
            health: { state: "available" },
            authorizationEpoch: 1,
            installationEpoch: 1,
            policyRevision: 0,
          },
        );
      }),
    );
    const rebound = orbStart();
    await expect(rebound.run()).rejects.toEqual(sourceDenied("stale-snapshot"));
    expect(rebound.create).not.toHaveBeenCalled();
  });
});
