import { env } from "cloudflare:test";
import type { SpaceProgressDay } from "@dx/api";
import {
  Principal,
  type ProjectId,
  ProjectRepository,
  type ThreadId,
  ThreadRepository,
  type UserId,
} from "@dx/domain";
import type { FlueObservation } from "@flue/runtime";
import { Effect, Schema } from "effect";
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSubscription } from "../../src/automations/subscriptions.js";
import { errorHandler } from "../../src/http/http-errors.js";
import { requestId } from "../../src/http/request-id.js";
import type { AppEnv, Bindings } from "../../src/http/types.js";
import { responseAuthorsOf } from "../../src/spaces/agent/response-authors.js";
import { spaceRoutes } from "../../src/spaces/routes.js";
import { TEST_RUNNER_PROFILE_CATALOG } from "../../src/testing/bindings.js";
import { makeThreadChangesRepository } from "../../src/thread-changes/repository-d1.js";
import { publishThreadChangesResidentCandidate } from "../../src/thread-changes/resident-publisher.js";
import { shareThreadReads } from "../../src/thread-sharing/middleware.js";
import { recordFlueThreadActivity } from "../../src/threads/activity.js";
import { createThreadTools } from "../../src/threads/agent-tools.js";
import { threadRoutes } from "../../src/threads/routes.js";
import { Threads } from "../../src/threads/threads.js";
import { project, thread } from "./fixtures.js";
import { deliverGitHubWebhook } from "./github-webhook-delivery.js";
import { runRepositories } from "./runtime.js";
import { seedSpaceUsers } from "./space-users.js";

/**
 * A Space's progress in workerd with real D1 and R2: how a thread it
 * started comes to count as shipped, what its card says then, and the
 * 30-day chart of merged pull requests and pushes.
 *
 * Ways it could go wrong: a merged PR ships no thread, ships a thread not
 * linked to it, or a closed-unmerged PR ships one; archiving from the Ship
 * outcome counts as a plain archive, or a plain archive as shipped; a later
 * signal overwrites the first reason; restoring unships a thread; a capture
 * counts a pull of the default branch, or a reset to it that dropped the
 * thread's work, as shipping it; a merge closes the thread's card instead of
 * leaving it idle; the chart counts a thread instead of each pull request,
 * counts a pull request linked to two threads twice, counts a closed,
 * unverified, or out-of-window one, misses a push to main, or keeps a merged
 * one open after its day; a day is bucketed in UTC instead of the viewer's
 * zone; someone who cannot see the Space reads its progress.
 */

// The owner still reads every repository on GitHub, which a webhook checks
// before saving a PR's state on its Threads; automations.test.ts covers an
// owner who lost access.
vi.mock("../../src/automations/access.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/automations/access.js")>()),
  ownerReadsRepository: async () => true,
}));

// Thread creation runs for real; Flue's dispatch records nothing.
vi.mock("../../src/threads/routes.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/threads/routes.js")>();
  return {
    ...actual,
    threadRoutes: actual.createThreadRoutes(
      async (request) =>
        ({
          submissionId: `sub_${(request as { id: string }).id}`,
        }) as never,
      async () => undefined,
      async () => null,
    ),
  };
});

const owner = "progress-owner" as UserId;
const member = "progress-member" as UserId;
const outsider = "progress-outsider" as UserId;
const workspaceId = "progress-workspace";
const REPO = "acme/checkout";
const fixtureProject = project(
  "prj_00000000-0000-4000-8000-00000000a153",
  owner,
  "checkout",
);
const ownerProject = {
  ...fixtureProject,
  configuration: {
    ...fixtureProject.configuration,
    runnerProfileId: "a1.medium",
  },
} as typeof fixtureProject;

const bindings: Bindings = {
  DB: env.DB,
  DX_STORAGE: env.DX_STORAGE,
  REALTIME_HUB: env.REALTIME_HUB,
  AI: { run: async () => ({}) } as unknown as Ai,
  DX_RUNNER_PROFILE_CATALOG: TEST_RUNNER_PROFILE_CATALOG,
  BYOK_CREDENTIAL_COORDINATOR: env.BYOK_CREDENTIAL_COORDINATOR,
};

/**
 * The Threads service the agent's tools use, as its Durable Object builds
 * it, with Flue's dispatch of a first message stood in for.
 */
const toolThreadsService = Threads.fromEnv(bindings, {
  openRuntime: {
    dispatchInitialMessage: async (request) =>
      ({ submissionId: `sub_${(request as { id: string }).id}` }) as never,
    titleAgent: async () => undefined,
    warmInitialAgent: async () => null,
  },
});

const appFor = (userId: UserId) => {
  const app = new Hono<AppEnv>();
  app.use("*", requestId);
  app.use("*", async (context, next) => {
    context.set(
      "principal",
      Schema.decodeUnknownSync(Principal)({
        userId,
        credentialScopes: ["personal", "workspace"],
      }),
    );
    await next();
  });
  app.route("/v1/spaces", spaceRoutes);
  app.use("/v1/threads/:threadId", shareThreadReads);
  app.route("/v1/threads", threadRoutes);
  app.onError(errorHandler);
  return app;
};

const send = async (
  userId: UserId,
  path: string,
  method = "GET",
  body?: unknown,
) => {
  const response = await appFor(userId).request(
    path,
    {
      method,
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    bindings,
  );
  return {
    status: response.status,
    // biome-ignore lint/suspicious/noExplicitAny: test reads loose JSON.
    body: (await response.json().catch(() => undefined)) as any,
  };
};

const createSpace = async (sharing: "workspace" | "private" = "workspace") =>
  (
    await send(owner, "/v1/spaces", "POST", {
      projectId: ownerProject.id,
      name: "Checkout v2",
      sharing,
    })
  ).body.data.space.threadId as ThreadId;

/**
 * Settles every turn the Space's threads have running, as Flue reports a
 * turn's end. Writing the threads' status alone left their submissions
 * working, and the next activity any of them recorded put it back.
 */
const finishTurns = async (spaceId: ThreadId) => {
  const { results } = await env.DB.prepare(
    `SELECT submission.thread_id, submission.submission_id
       FROM thread_activity_submission AS submission
       JOIN threads ON threads.id = submission.thread_id
      WHERE threads.parent_thread_id = ? AND submission.state = 'working'`,
  )
    .bind(spaceId)
    .all<{ thread_id: string; submission_id: string }>();
  expect(results.length).toBeGreaterThan(0);
  for (const { thread_id, submission_id } of results)
    await recordFlueThreadActivity(
      {
        type: "submission_settled",
        instanceId: thread_id,
        submissionId: submission_id,
        outcome: "completed",
        timestamp: new Date().toISOString(),
      } as unknown as FlueObservation,
      { id: "fixture", agentName: "dx", env: { DB: env.DB } } as never,
    );
};

let children = 0;
/** A thread the Space's agent starts, through its create_thread tool. */
const startChild = async (spaceId: ThreadId, title: string) => {
  children += 1;
  const tools = createThreadTools(
    spaceId,
    () => ({ db: env.DB, bindings, threads: toolThreadsService }),
    `sub_progress_${children}`,
    false,
    responseAuthorsOf([owner]),
  );
  const tool = tools.find(({ name }) => name === "create_thread");
  if (tool === undefined) throw new Error("No create_thread tool.");
  const started = (await tool.run({
    data: { prompt: title, title },
    toolCallId: `call_${children}`,
  } as never)) as { output: { threadId: string } };
  return started.output.threadId as ThreadId;
};

const shipState = (threadId: ThreadId) =>
  env.DB.prepare(
    "SELECT shipped_at, ship_reason, archived_at, lifecycle_state FROM threads WHERE id = ?",
  )
    .bind(threadId)
    .first<{
      shipped_at: number | null;
      ship_reason: string | null;
      archived_at: number | null;
      lifecycle_state: string;
    }>();

const progress = async (
  spaceId: ThreadId,
  query = "",
  userId: UserId = owner,
) => send(userId, `/v1/spaces/${spaceId}/progress${query}`);

const spaceThreadState = async (spaceId: ThreadId, threadId: ThreadId) =>
  (
    (await send(owner, `/v1/spaces/${spaceId}/threads`)).body.data
      .items as Array<{ id: string; state: string }>
  ).find(({ id }) => id === threadId)?.state;

const user = (id: string, name: string) =>
  env.DB.prepare(
    'INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, 1, 1)',
  ).bind(id, name, `${id}@example.com`);

const mergedPull = (number: number, mergedAt: string) => ({
  repository: { full_name: REPO },
  sender: { login: "alice" },
  pull_request: {
    number,
    title: "Fix coupon rounding",
    body: "",
    state: "closed",
    merged: true,
    merged_at: mergedAt,
    closed_at: mergedAt,
    merge_commit_sha: "c".repeat(40),
    updated_at: mergedAt,
    user: { login: "alice" },
  },
});

beforeEach(async () => {
  await env.DB.batch([
    user(owner, "Ada Owner"),
    user(member, "Ben Member"),
    user(outsider, "Cy Outsider"),
    env.DB.prepare(
      "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, 'Progress', 'progress', 1)",
    ).bind(workspaceId),
    env.DB.prepare(
      `INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES
         ('pr-owner', ?1, ?2, 'owner', 1), ('pr-member', ?1, ?3, 'member', 2)`,
    ).bind(workspaceId, owner, member),
    env.DB.prepare(
      "INSERT INTO workspace_policy (workspace_id, updated_at) VALUES (?1, 1) ON CONFLICT DO NOTHING",
    ).bind(workspaceId),
  ]);
  await runRepositories(
    Effect.gen(function* () {
      yield* (yield* ProjectRepository).insert(ownerProject);
    }),
  );
});

beforeEach(() => seedSpaceUsers([owner, member, outsider]));

/**
 * A member's browser with the Space open: its realtime socket in the
 * workspace's hub, present on the Space's topic only, collecting the Space's
 * own thread events.
 */
const watchSpaceAs = async (userId: UserId, spaceId: ThreadId) => {
  const audience = `workspace:${workspaceId}`;
  const response = await env.REALTIME_HUB.getByName(audience).fetch(
    "https://realtime.internal/subscribe",
    {
      headers: {
        upgrade: "websocket",
        "x-dx-realtime-audience": audience,
        "x-dx-realtime-participant": userId,
        "x-dx-realtime-client": crypto.randomUUID(),
      },
    },
  );
  const socket = response.webSocket;
  if (socket === null) throw new Error("Expected realtime WebSocket.");
  const frames: Array<Record<string, unknown>> = [];
  socket.addEventListener("message", (event) => {
    frames.push(JSON.parse(event.data as string));
  });
  socket.accept();
  socket.send(
    JSON.stringify({ type: "presence.join", topic: `thread:${spaceId}` }),
  );
  const settle = () => new Promise((resolve) => setTimeout(resolve, 100));
  await settle();
  frames.splice(0);
  return {
    /** How many times the Space was announced since the last call. */
    spaceAnnouncements: async () => {
      await settle();
      return frames
        .splice(0)
        .filter(
          (frame) =>
            frame.type === "thread.invalidated" && frame.threadId === spaceId,
        ).length;
    },
    close: () => socket.close(),
  };
};

describe("a Space's members see its threads change live", () => {
  it("announces the Space when one of its threads is archived, restored, ship-archived, or ships by a merge", async () => {
    const spaceId = await createSpace();
    const research = await startChild(spaceId, "Survey providers");
    const fixer = await startChild(spaceId, "Fix coupon rounding");
    const viewer = await watchSpaceAs(member, spaceId);

    // The owner archives a child; the member, who has only the Space open,
    // hears about it.
    expect(
      (
        await send(owner, `/v1/threads/${research}/archive`, "PATCH", {
          archived: true,
        })
      ).status,
    ).toBe(200);
    expect(await viewer.spaceAnnouncements()).toBeGreaterThan(0);

    expect(
      (
        await send(owner, `/v1/threads/${research}/archive`, "PATCH", {
          archived: false,
        })
      ).status,
    ).toBe(200);
    expect(await viewer.spaceAnnouncements()).toBeGreaterThan(0);

    expect(
      (
        await send(owner, `/v1/threads/${research}/archive`, "PATCH", {
          archived: true,
          reason: "ship",
        })
      ).status,
    ).toBe(200);
    expect(await viewer.spaceAnnouncements()).toBeGreaterThan(0);

    // A merged pull request ships its linked thread.
    await createSubscription(env.DB, owner, {
      title: "PR #21 comments and reviews",
      repository: REPO,
      kind: "pr-comments",
      filter: { prNumber: 21 },
      destination: "this-thread",
      threadId: fixer,
      projectId: null,
      agentMode: null,
      instructions: null,
      automatic: true,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    await viewer.spaceAnnouncements();
    await deliverGitHubWebhook(
      bindings,
      Threads.fromEnv(bindings),
      "pull_request",
      "closed",
      mergedPull(21, new Date().toISOString()),
    );
    expect((await shipState(fixer))?.ship_reason).toBe("pull_request_merged");
    expect(await viewer.spaceAnnouncements()).toBeGreaterThan(0);
    viewer.close();
    // Four lifecycle changes in one test: past the 5 s default under load.
  }, 15_000);
});

describe("how a Space's thread ships", () => {
  it("ships the threads linked to a pull request when it merges, and only then", async () => {
    const spaceId = await createSpace();
    const fixer = await startChild(spaceId, "Fix coupon rounding");
    const bystander = await startChild(spaceId, "Write checkout tests");
    // Both finished their turns; a thread that runs again is open, not shipped.
    await finishTurns(spaceId);
    // The agent subscribes to the PR it opened, which links the thread.
    for (const [threadId, number] of [
      [fixer, 12],
      [bystander, 13],
    ] as const)
      await createSubscription(env.DB, owner, {
        title: `PR #${number} comments and reviews`,
        repository: REPO,
        kind: "pr-comments",
        filter: { prNumber: number },
        destination: "this-thread",
        threadId,
        projectId: null,
        agentMode: null,
        instructions: null,
        automatic: true,
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      });

    // Closing PR #13 without merging ships nothing; neither does another
    // repository's PR #12.
    await deliverGitHubWebhook(
      bindings,
      Threads.fromEnv(bindings),
      "pull_request",
      "closed",
      {
        ...mergedPull(13, new Date().toISOString()),
        pull_request: {
          ...mergedPull(13, new Date().toISOString()).pull_request,
          merged: false,
          merged_at: null,
        },
      },
    );
    await deliverGitHubWebhook(
      bindings,
      Threads.fromEnv(bindings),
      "pull_request",
      "closed",
      {
        ...mergedPull(12, new Date().toISOString()),
        repository: { full_name: "acme/elsewhere" },
      },
    );
    expect((await shipState(fixer))?.shipped_at).toBeNull();
    expect((await shipState(bystander))?.shipped_at).toBeNull();

    const mergedAt = new Date(Date.now() - 60_000).toISOString();
    await deliverGitHubWebhook(
      bindings,
      Threads.fromEnv(bindings),
      "pull_request",
      "closed",
      mergedPull(12, mergedAt),
    );
    expect(await shipState(fixer)).toMatchObject({
      shipped_at: Date.parse(mergedAt),
      ship_reason: "pull_request_merged",
      lifecycle_state: "active",
    });
    expect((await shipState(bystander))?.shipped_at).toBeNull();
    // The merge is a fact the chart counts; it doesn't close the thread.
    expect(await spaceThreadState(spaceId, fixer)).toBe("idle");

    // The first reason stays: archiving from the Ship outcome later, and
    // restoring, keep it shipped by its merge.
    expect(
      (
        await send(owner, `/v1/threads/${fixer}/archive`, "PATCH", {
          archived: true,
          reason: "ship",
        })
      ).status,
    ).toBe(200);
    await send(owner, `/v1/threads/${fixer}/archive`, "PATCH", {
      archived: false,
    });
    expect(await shipState(fixer)).toMatchObject({
      shipped_at: Date.parse(mergedAt),
      ship_reason: "pull_request_merged",
      archived_at: null,
      lifecycle_state: "active",
    });

    const today = (await progress(spaceId)).body.data;
    // PR #12 merged; PR #13 closed unmerged and another repository's #12
    // count nowhere.
    expect(today.totals).toEqual({ merged: 1, pushed: 0, open: 0 });
    expect(
      (today.changes as Array<Record<string, unknown>>).map(
        ({ id, state, threadId }) => ({ id, state, threadId }),
      ),
    ).toEqual([{ id: `${REPO}#12`, state: "merged", threadId: fixer }]);
  });

  it("links the PR a Space's thread opened while the Space works too, and ships it on merge", async () => {
    const spaceId = await createSpace();
    const fixer = await startChild(spaceId, "Fix coupon rounding");
    const now = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT OR REPLACE INTO project_repository (project_id, provider,
           binding_revision, full_name, web_url, clone_url, created_at, updated_at)
         VALUES (?, 'github', 1, ?, 'https://github.com/acme/checkout',
           'https://github.com/acme/checkout.git', ?, ?)`,
      ).bind(ownerProject.id, REPO, now, now),
      env.DB.prepare(
        `INSERT OR REPLACE INTO github_user_authorization (id, user_id,
           provider_account_id, provider_account_login, status, created_at, updated_at)
         VALUES ('gua_progress_owner', ?, '41', 'alice', 'active', ?, ?)`,
      ).bind(owner, now, now),
      // The Space's agent is mid-turn while its thread opens the PR.
      env.DB.prepare(
        "UPDATE threads SET activity_status = 'working', last_activity_at = ?1 WHERE id IN (?2, ?3)",
      ).bind(now, spaceId, fixer),
    ]);
    await deliverGitHubWebhook(
      bindings,
      Threads.fromEnv(bindings),
      "pull_request",
      "opened",
      {
        repository: { full_name: REPO },
        sender: { login: "alice" },
        pull_request: {
          number: 31,
          user: { login: "alice" },
          head: { sha: "d".repeat(40), ref: "fix/coupon-rounding" },
          html_url: `https://github.com/${REPO}/pull/31`,
          title: "Fix coupon rounding",
          body: "",
          state: "open",
          created_at: now,
        },
      },
    );
    const links = await env.DB.prepare(
      "SELECT thread_id FROM thread_github_link WHERE number = 31",
    ).all<{ thread_id: string }>();
    expect(links.results.map(({ thread_id }) => thread_id)).toEqual([fixer]);

    await deliverGitHubWebhook(
      bindings,
      Threads.fromEnv(bindings),
      "pull_request",
      "closed",
      mergedPull(31, new Date().toISOString()),
    );
    expect(await shipState(fixer)).toMatchObject({
      ship_reason: "pull_request_merged",
    });
    expect((await shipState(spaceId))?.shipped_at).toBeNull();
  });

  it("counts an archive from the Ship outcome as shipped and any other archive as archived", async () => {
    const spaceId = await createSpace();
    const shipped = await startChild(spaceId, "Add Apple Pay");
    const research = await startChild(spaceId, "Survey payment providers");

    const ship = await send(owner, `/v1/threads/${shipped}/archive`, "PATCH", {
      archived: true,
      reason: "ship",
    });
    expect(ship.status).toBe(200);
    const shippedState = await shipState(shipped);
    expect(shippedState).toMatchObject({
      ship_reason: "ship_archived",
      lifecycle_state: "archived",
    });
    expect(typeof shippedState?.shipped_at).toBe("number");

    const plain = await send(
      owner,
      `/v1/threads/${research}/archive`,
      "PATCH",
      {
        archived: true,
      },
    );
    expect(plain.status).toBe(200);
    expect(await shipState(research)).toMatchObject({
      shipped_at: null,
      ship_reason: null,
      lifecycle_state: "archived",
    });
    // Archived either way: shipping is not a state of its own.
    expect(await spaceThreadState(spaceId, shipped)).toBe("archived");
    expect(await spaceThreadState(spaceId, research)).toBe("archived");

    // Only an archive comes from a Ship outcome.
    const refused = await send(
      owner,
      `/v1/threads/${research}/archive`,
      "PATCH",
      {
        archived: false,
        reason: "ship",
      },
    );
    expect(refused.status).toBe(400);
    expect((await shipState(research))?.lifecycle_state).toBe("archived");

    // Restoring the shipped thread keeps its work shipped; restoring the
    // research reopens it.
    await send(owner, `/v1/threads/${shipped}/archive`, "PATCH", {
      archived: false,
    });
    await send(owner, `/v1/threads/${research}/archive`, "PATCH", {
      archived: false,
    });
    expect(await shipState(shipped)).toMatchObject({
      ship_reason: "ship_archived",
      archived_at: null,
    });
    // Nothing merged or was pushed, so the chart counts nothing.
    const data = (await progress(spaceId)).body.data;
    expect(data.totals).toEqual({ merged: 0, pushed: 0, open: 0 });
  });
});

describe("a thread whose commits reach the default branch", () => {
  const projectId = "prj_00000000-0000-4000-8000-00000000a154" as ProjectId;
  const baseline = "a".repeat(40);
  let sequence = 0;

  /** A thread with an Orb checkout of `main`, as the daemon reports it. */
  const seedThread = async () => {
    sequence += 1;
    const threadId =
      `thr_00000000-0000-4000-8000-0000000a15${String(sequence).padStart(2, "0")}` as ThreadId;
    await runRepositories(
      Effect.gen(function* () {
        const projects = yield* ProjectRepository;
        yield* projects
          .insert(project(projectId, owner, "Orb checkout"))
          .pipe(Effect.ignore);
        yield* (yield* ThreadRepository).insert(
          thread(threadId, projectId, owner),
        );
      }),
    );
    await env.DB.prepare(
      `INSERT INTO thread_source_snapshot (
         thread_id, project_id, binding_revision, provider,
         repository_full_name, clone_url, default_branch, initial_ref,
         initial_commit_sha, created_at
       ) VALUES (?, ?, 1, 'github', ?, 'https://github.com/acme/checkout.git',
         'main', 'refs/heads/main', ?, ?)`,
    )
      .bind(threadId, projectId, REPO, baseline, new Date().toISOString())
      .run();
    return threadId;
  };

  const commit = (sha: string, subject: string) => ({
    sha: sha.repeat(40),
    shortSha: sha.repeat(7),
    subject,
  });
  const file = (path: string, status = "modified") => ({
    path,
    status,
    additions: 1,
    deletions: 0,
    binary: false,
    truncated: false,
    patch: "@@ -1 +1,2 @@\n line\n+added\n",
  });
  const range = (
    kind: { kind: "all" | "uncommitted" } | { kind: "commit"; sha: string },
    files: ReadonlyArray<ReturnType<typeof file>>,
  ) => ({
    range: kind,
    truncated: false,
    summary: { additions: files.length, deletions: 0, files: files.length },
    files,
  });

  let fingerprints = 0;
  /** One capture from the thread's daemon, published as Core publishes it. */
  const capture = async (
    threadId: ThreadId,
    state: {
      readonly upstreamLabel: string | null;
      readonly ahead: number;
      readonly commits: ReadonlyArray<ReturnType<typeof commit>>;
      readonly ranges: ReadonlyArray<ReturnType<typeof range>>;
    },
  ) => {
    fingerprints += 1;
    const repository = makeThreadChangesRepository(env.DB);
    const mutation = await repository.beginMutation(threadId, 60_000);
    await mutation.release();
    let shipped = false;
    const outcome = await publishThreadChangesResidentCandidate({
      db: env.DB,
      bucket: env.DX_STORAGE,
      threadId,
      candidate: {
        type: "changes-candidate",
        token: mutation.refreshToken,
        outcome: {
          kind: "complete",
          capture: {
            fingerprint: fingerprints.toString(16).padStart(64, "0"),
            baseline,
            head: state.commits[0]?.sha ?? baseline,
            branch: "main",
            ...state,
          },
        },
      },
      onShipped: () => {
        shipped = true;
      },
    });
    expect(outcome).toBe("published");
    return shipped;
  };

  it("ships when the thread's unpushed commits land on origin's default branch", async () => {
    const threadId = await seedThread();
    const work = [commit("2", "Round coupon totals"), commit("1", "Add test")];
    expect(
      await capture(threadId, {
        upstreamLabel: "origin/main",
        ahead: 2,
        commits: work,
        ranges: [range({ kind: "all" }, [file("cart.ts")])],
      }),
    ).toBe(false);
    expect((await shipState(threadId))?.shipped_at).toBeNull();
    // Ship rebased onto origin/main and pushed: new SHAs, same commits.
    const rebased = [
      commit("4", "Round coupon totals"),
      commit("3", "Add test"),
      commit("9", "Someone else's fix"),
    ];
    expect(
      await capture(threadId, {
        upstreamLabel: "origin/main",
        ahead: 0,
        commits: rebased,
        ranges: [range({ kind: "all" }, [file("cart.ts")])],
      }),
    ).toBe(true);
    expect(await shipState(threadId)).toMatchObject({
      ship_reason: "default_branch",
    });
  });

  it("ships when uncommitted work is committed and pushed in one go", async () => {
    const threadId = await seedThread();
    await capture(threadId, {
      upstreamLabel: "origin/main",
      ahead: 0,
      commits: [],
      ranges: [
        range({ kind: "all" }, [
          file("cart.ts"),
          file("notes.md", "untracked"),
        ]),
        range({ kind: "uncommitted" }, [
          file("cart.ts"),
          file("notes.md", "untracked"),
        ]),
      ],
    });
    expect(
      await capture(threadId, {
        upstreamLabel: "origin/main",
        ahead: 0,
        commits: [commit("5", "Round coupon totals")],
        ranges: [
          range({ kind: "all" }, [file("cart.ts")]),
          range({ kind: "commit", sha: "5".repeat(40) }, [file("cart.ts")]),
        ],
      }),
    ).toBe(true);
    expect((await shipState(threadId))?.ship_reason).toBe("default_branch");
  });

  it("does not ship a pull of the default branch, a reset that dropped the work, or a pushed feature branch", async () => {
    // Pulled main with nothing of its own.
    const puller = await seedThread();
    await capture(puller, {
      upstreamLabel: "origin/main",
      ahead: 0,
      commits: [],
      ranges: [range({ kind: "all" }, [])],
    });
    expect(
      await capture(puller, {
        upstreamLabel: "origin/main",
        ahead: 0,
        commits: [commit("9", "Someone else's fix")],
        ranges: [range({ kind: "all" }, [file("other.ts")])],
      }),
    ).toBe(false);

    // Reset to origin/main, dropping its own commit.
    const resetter = await seedThread();
    await capture(resetter, {
      upstreamLabel: "origin/main",
      ahead: 1,
      commits: [commit("6", "Experiment")],
      ranges: [range({ kind: "all" }, [file("cart.ts")])],
    });
    expect(
      await capture(resetter, {
        upstreamLabel: "origin/main",
        ahead: 0,
        commits: [commit("9", "Someone else's fix")],
        ranges: [range({ kind: "all" }, [file("other.ts")])],
      }),
    ).toBe(false);

    // Pushed to a feature branch for a pull request.
    const pusher = await seedThread();
    await capture(pusher, {
      upstreamLabel: "origin/main",
      ahead: 1,
      commits: [commit("7", "Round coupon totals")],
      ranges: [range({ kind: "all" }, [file("cart.ts")])],
    });
    expect(
      await capture(pusher, {
        upstreamLabel: "origin/fix-rounding",
        ahead: 0,
        commits: [commit("7", "Round coupon totals")],
        ranges: [range({ kind: "all" }, [file("cart.ts")])],
      }),
    ).toBe(false);
    for (const threadId of [puller, resetter, pusher])
      expect((await shipState(threadId))?.shipped_at).toBeNull();
  });
});

describe("a Space's progress by day", () => {
  const DAY = 86_400_000;
  /** Noon UTC, `daysAgo` days before today (UTC). */
  const noon = (daysAgo: number) => {
    const today = new Date().toISOString().slice(0, 10);
    return Date.parse(`${today}T12:00:00Z`) - daysAgo * DAY;
  };
  const dateOf = (instant: number) =>
    new Date(instant).toISOString().slice(0, 10);
  const iso = (instant: number) => new Date(instant).toISOString();

  /** A pull request linked to a thread, as webhooks leave it. */
  const linkPull = (
    threadId: ThreadId,
    number: number,
    pull: {
      readonly state: "open" | "merged" | "closed";
      readonly changedAt: number;
      readonly linkedAt: number;
      readonly verified?: boolean;
    },
  ) =>
    env.DB.prepare(
      `INSERT INTO thread_github_link (thread_id, repository, repository_key,
         number, kind, subject_json, created_at, verified)
       VALUES (?1, ?2, lower(?2), ?3, 'pull', ?4, ?5, ?6)`,
    )
      .bind(
        threadId,
        REPO,
        number,
        JSON.stringify({
          title: `PR ${number}`,
          summary: "",
          state: pull.state,
          changedAt: iso(pull.changedAt),
        }),
        iso(pull.linkedAt),
        pull.verified === false ? 0 : 1,
      )
      .run();

  const pushedToMain = (threadId: ThreadId, at: number) =>
    env.DB.prepare(
      "UPDATE threads SET shipped_at = ?2, ship_reason = 'default_branch' WHERE id = ?1",
    )
      .bind(threadId, at)
      .run();

  it("counts each day's merged pull requests and pushes, once each, and the pull requests open when it ended", async () => {
    const spaceId = await createSpace();
    const home = await startChild(spaceId, "Signed-in home page");
    const agent37 = await startChild(spaceId, "Claude Code on agent37");
    const abandoned = await startChild(spaceId, "Survey providers");
    const pusher = await startChild(spaceId, "Notification settings");
    // One thread merged two pull requests the same day.
    await linkPull(home, 51, {
      state: "merged",
      changedAt: noon(1),
      linkedAt: noon(3),
    });
    await linkPull(home, 52, {
      state: "merged",
      changedAt: noon(1) + 3_600_000,
      linkedAt: noon(3),
    });
    // Another merged one and has a draft open; it also linked #51 later,
    // which still counts once, under the thread that linked it first.
    await linkPull(agent37, 53, {
      state: "open",
      changedAt: noon(2),
      linkedAt: noon(2),
    });
    await linkPull(agent37, 51, {
      state: "merged",
      changedAt: noon(1),
      linkedAt: noon(2),
    });
    // Closed without merging, unverified, or merged before the window:
    // none counts.
    await linkPull(abandoned, 54, {
      state: "closed",
      changedAt: noon(2),
      linkedAt: noon(4),
    });
    await linkPull(abandoned, 55, {
      state: "merged",
      changedAt: noon(2),
      linkedAt: noon(4),
      verified: false,
    });
    await linkPull(abandoned, 56, {
      state: "merged",
      changedAt: noon(20),
      linkedAt: noon(21),
    });
    // Commits pushed straight to main.
    await pushedToMain(pusher, noon(4));
    // A thread archived after its merge still counts its merge.
    await send(owner, `/v1/threads/${home}/archive`, "PATCH", {
      archived: true,
    });

    const response = await progress(spaceId, "?days=7&tz=UTC");
    expect(response.status).toBe(200);
    const data = response.body.data;
    expect(data.timeZone).toBe("UTC");
    const days = data.days as SpaceProgressDay[];
    expect(days.map(({ date }) => date)).toEqual(
      [6, 5, 4, 3, 2, 1, 0].map((ago) => dateOf(noon(ago))),
    );
    expect(
      days.map(({ merged, pushed, openAtEnd }) => [merged, pushed, openAtEnd]),
    ).toEqual([
      [0, 0, 0],
      [0, 0, 0],
      [0, 1, 0],
      [0, 0, 2],
      [0, 0, 3],
      [2, 0, 1],
      [0, 0, 1],
    ]);
    expect(days.map(({ changeIds }) => changeIds)).toEqual([
      [],
      [],
      [pusher],
      [],
      [`${REPO}#53`],
      [`${REPO}#52`, `${REPO}#51`],
      [],
    ]);
    expect(data.totals).toEqual({ merged: 2, pushed: 1, open: 1 });
    expect(
      (data.changes as Array<Record<string, unknown>>).map(
        ({ id, kind, number, state, threadId, threadTitle }) => ({
          id,
          kind,
          number,
          state,
          threadId,
          threadTitle,
        }),
      ),
    ).toEqual([
      {
        id: `${REPO}#52`,
        kind: "pull_request",
        number: 52,
        state: "merged",
        threadId: home,
        threadTitle: "Signed-in home page",
      },
      {
        id: `${REPO}#51`,
        kind: "pull_request",
        number: 51,
        state: "merged",
        threadId: home,
        threadTitle: "Signed-in home page",
      },
      {
        id: `${REPO}#53`,
        kind: "pull_request",
        number: 53,
        state: "open",
        threadId: agent37,
        threadTitle: "Claude Code on agent37",
      },
      {
        id: pusher,
        kind: "default_branch",
        number: undefined,
        state: "merged",
        threadId: pusher,
        threadTitle: "Notification settings",
      },
    ]);

    // Thirty days by default, today last.
    const month = (await progress(spaceId)).body.data
      .days as SpaceProgressDay[];
    expect(month).toHaveLength(30);
    expect(month.at(-1)?.date).toBe(dateOf(Date.now()));
  });

  it("puts a merge on the day it happened in the viewer's time zone", async () => {
    const spaceId = await createSpace();
    const child = await startChild(spaceId, "Late-night fix");
    // 03:00 UTC two days ago: the evening before in Los Angeles, midday in
    // Tokyo.
    const today = new Date().toISOString().slice(0, 10);
    const at = Date.parse(`${today}T03:00:00Z`) - 2 * DAY;
    await linkPull(child, 61, { state: "merged", changedAt: at, linkedAt: at });
    const utcDay = dateOf(at);
    const dayBefore = dateOf(at - DAY);

    const tokyo = (await progress(spaceId, "?days=7&tz=Asia%2FTokyo")).body.data
      .days as SpaceProgressDay[];
    const losAngeles = (
      await progress(spaceId, "?days=7&tz=America%2FLos_Angeles")
    ).body.data.days as SpaceProgressDay[];
    expect(tokyo.find(({ merged }) => merged > 0)?.date).toBe(utcDay);
    expect(losAngeles.find(({ merged }) => merged > 0)?.date).toBe(dayBefore);
  });

  it("shows an empty Space as thirty flat days", async () => {
    const spaceId = await createSpace("private");
    const data = (await progress(spaceId, "?tz=Europe%2FBerlin")).body.data;
    expect(data.days).toHaveLength(30);
    expect(
      (data.days as SpaceProgressDay[]).every(
        (day) =>
          day.merged === 0 &&
          day.pushed === 0 &&
          day.openAtEnd === 0 &&
          day.changeIds.length === 0,
      ),
    ).toBe(true);
    expect(data.totals).toEqual({ merged: 0, pushed: 0, open: 0 });
    expect(data.changes).toEqual([]);
  });

  it("shows progress only to those who can see the Space, and refuses a bad window", async () => {
    const shared = await createSpace("workspace");
    const secret = await createSpace("private");
    expect((await progress(shared, "", member)).status).toBe(200);
    expect((await progress(shared, "", outsider)).status).toBe(404);
    expect((await progress(secret, "", member)).status).toBe(404);
    // A plain thread is no Space.
    const child = await startChild(shared, "Not a Space");
    expect((await progress(child)).status).toBe(404);
    for (const query of [
      "?tz=Mars%2FOlympus",
      "?days=0",
      "?days=91",
      "?days=ten",
    ])
      expect((await progress(shared, query)).status).toBe(400);
  });
});
