import { env } from "cloudflare:test";
import {
  PersonalAgentInstructionsSnapshot,
  Principal,
  type ProjectId,
  ProjectRepository,
  ThreadRepository,
  type UserId,
} from "@dx/domain";
import { Effect, Schema } from "effect";
import { Hono } from "hono";
import { authorizeThread } from "../../src/auth/authorize-thread.js";
import { errorHandler } from "../../src/http/http-errors.js";
import { requestId } from "../../src/http/request-id.js";
import type { AppEnv, Bindings } from "../../src/http/types.js";
import { d1Session } from "../../src/persistence/d1-session.js";
import { TEST_RUNNER_PROFILE_CATALOG } from "../../src/testing/bindings.js";
import {
  attributeSubmission,
  guardAgentReads,
  shareThreadReads,
} from "../../src/thread-sharing/middleware.js";
import {
  sharedThreadRoutes,
  threadMemberRoutes,
  threadSharingRoutes,
} from "../../src/thread-sharing/routes.js";
import { threadRoutes } from "../../src/threads/routes.js";
import { project, thread } from "./fixtures.js";
import { runRepositories } from "./runtime.js";

/**
 * Thread sharing routes over real D1: what thread-sharing.test.ts and
 * thread-family-sharing-migration.test.ts share.
 */

export const owner = "sharing-owner" as UserId;
export const member = "sharing-member" as UserId;
export const outsider = "sharing-outsider" as UserId;
export const loner = "sharing-loner" as UserId;
export const workspaceId = "sharing-workspace";
export const otherWorkspaceId = "sharing-other-workspace";
export const personalProject = project(
  "prj_00000000-0000-4000-8000-000000000c01",
  owner,
  "owner-personal",
);
export const ownerInstructions = "Owner-only instructions: deploy with care.";
export const sharedThread = thread(
  "thr_00000000-0000-4000-8000-000000000c01",
  personalProject.id as ProjectId,
  owner,
  "2026-08-20T12:00:00.000Z",
  Schema.decodeUnknownSync(PersonalAgentInstructionsSnapshot)({
    content: ownerInstructions,
    revision: 1,
    version: 1,
  }),
);
export const lonerProject = project(
  "prj_00000000-0000-4000-8000-000000000c02",
  loner,
  "loner-personal",
);
export const lonerThread = thread(
  "thr_00000000-0000-4000-8000-000000000c02",
  lonerProject.id as ProjectId,
  loner,
);

export const bindings: Bindings = {
  DB: env.DB,
  AI: { run: async () => ({}) } as unknown as Ai,
  DX_RUNNER_PROFILE_CATALOG: TEST_RUNNER_PROFILE_CATALOG,
};

/** An External API App credential held to `workspaceId`, acting as `userId`. */
export const application = {
  id: "app-sharing",
  workspaceId,
  clientId: "dxa_sharing-application",
  credentialId: "cred-sharing",
};

export const createApp = (userId: UserId, viaApplication = false) => {
  const app = new Hono<AppEnv>();
  app.use("*", requestId);
  // As in app.ts: every request reads through a D1 session. These browser
  // requests carry a cookie but no bookmark, so an unshare or a member
  // leaving is checked from any replica, up to the replica lag late in
  // production (#1386).
  app.use("*", d1Session);
  app.use("*", async (context, next) => {
    context.set(
      "principal",
      Schema.decodeUnknownSync(Principal)({
        userId,
        credentialScopes: ["personal", "workspace"],
        ...(viaApplication ? { application } : {}),
      }),
    );
    await next();
  });
  app.route("/shared-threads", sharedThreadRoutes);
  app.use("/threads/:threadId", shareThreadReads);
  app.use("/threads/:threadId/readiness", shareThreadReads);
  app.route("/threads", threadRoutes);
  app.route("/threads", threadSharingRoutes);
  app.use("/threads/:threadId/follow", authorizeThread);
  app.route("/threads", threadMemberRoutes);
  app.use("/threads/:threadId/terminal", authorizeThread);
  app.get("/threads/:threadId/terminal", (context) => context.body(null, 204));
  app.use("/agents/:threadId", authorizeThread);
  app.use("/agents/:threadId/:subpath{.+}", authorizeThread);
  app.use("/agents/:threadId", guardAgentReads);
  app.use("/agents/:threadId", attributeSubmission);
  // Stands in for Flue's mounted router (its own `:id` parameter): reports
  // whose identity the request runs as.
  app.route(
    "/agents",
    new Hono<AppEnv>().all("/:id", async (context) =>
      context.json(
        {
          submissionId: "sub-from-member",
          principal: context.get("principal").userId,
          actor: context.get("actor").userId,
          access: context.get("threadAccess"),
          // The Thread as authorization read it, as the Changes push route
          // hands it to source control (thread-changes/routes.ts).
          threadOwner: context.get("threadOwnerUserId"),
          threadProject: context.get("threadProjectId"),
          ...(context.req.method === "POST"
            ? { delivered: await context.req.json() }
            : {}),
        },
        context.req.method === "POST" ? 202 : 200,
      ),
    ),
  );
  app.onError(errorHandler);
  return app;
};

export const send = (
  userId: UserId,
  path: string,
  method = "GET",
  body?: unknown,
) =>
  createApp(userId).request(
    path,
    {
      method,
      // A browser's cookie, without a D1 bookmark; the principal is set above.
      headers: { "content-type": "application/json", cookie: "dx-test=1" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    bindings,
  );

export const share = (body: unknown, userId = owner) =>
  send(userId, `/threads/${sharedThread.id}/sharing`, "PUT", body);

export interface Detail {
  readonly data: {
    readonly access?: string;
    readonly visibility: string;
    readonly sharing?: { workspaceAccess: string; contributeUntil?: string };
    readonly participants?: ReadonlyArray<{ userId: string; owner?: boolean }>;
    readonly skipMultiplayerConfirmation?: boolean;
    readonly agentInitialization: {
      readonly personalInstructions: string;
      readonly plugins: ReadonlyArray<unknown>;
    };
  };
}

export const detail = async (userId: UserId) => {
  const response = await send(userId, `/threads/${sharedThread.id}`);
  return {
    status: response.status,
    body: response.status === 200 ? await response.json<Detail>() : undefined,
  };
};

export const sharedList = async (userId: UserId) =>
  (
    await (
      await send(userId, "/shared-threads")
    ).json<{
      data: { items: Array<{ id: string; access: string }> };
    }>()
  ).data.items;

export const user = (id: string, name: string) =>
  env.DB.prepare(
    'INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, 1, 1)',
  ).bind(id, name, `${id}@example.com`);

/** The people, workspaces, Projects, and Threads every test starts from. */
export const seedThreadSharing = async () => {
  await env.DB.batch([
    user(owner, "Ada Owner"),
    user(member, "Ben Member"),
    user(outsider, "Cy Outsider"),
    user(loner, "Dee Loner"),
    env.DB.prepare(
      "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, 1), (?, ?, ?, 1)",
    ).bind(
      workspaceId,
      "Sharing Team",
      "sharing-team",
      otherWorkspaceId,
      "Other",
      "sharing-other",
    ),
    env.DB.prepare(
      `INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES
         ('s-owner', ?1, ?2, 'owner', 1),
         ('s-member', ?1, ?3, 'member', 2),
         ('s-outsider', ?4, ?5, 'owner', 3)`,
    ).bind(workspaceId, owner, member, otherWorkspaceId, outsider),
  ]);
  await runRepositories(
    Effect.gen(function* () {
      const projects = yield* ProjectRepository;
      const threads = yield* ThreadRepository;
      yield* projects.insert(personalProject);
      yield* projects.insert(lonerProject);
      yield* threads.insert(sharedThread);
      yield* threads.insert(lonerThread);
    }),
  );
};

/**
 * A family under sharedThread: two children, and an unrelated Thread of the
 * same owner. Call `seed` before each test.
 */
export const threadFamily = () => {
  const childA = thread(
    "thr_00000000-0000-4000-8000-000000000ca1",
    personalProject.id as ProjectId,
    owner,
  );
  const childB = thread(
    "thr_00000000-0000-4000-8000-000000000ca2",
    personalProject.id as ProjectId,
    owner,
  );
  const unrelated = thread(
    "thr_00000000-0000-4000-8000-000000000ca3",
    personalProject.id as ProjectId,
    owner,
  );
  const family = [sharedThread.id, childA.id, childB.id] as const;

  const seed = async () => {
    await runRepositories(
      Effect.gen(function* () {
        const threads = yield* ThreadRepository;
        yield* threads.insert({ ...childA, parentThreadId: sharedThread.id });
        yield* threads.insert({ ...childB, parentThreadId: sharedThread.id });
        yield* threads.insert(unrelated);
      }),
    );
  };

  const detailOf = async (userId: UserId, threadId: string) => {
    const response = await send(userId, `/threads/${threadId}`);
    return {
      status: response.status,
      body: response.status === 200 ? await response.json<Detail>() : undefined,
    };
  };
  const shareOne = (threadId: string, body: unknown, userId = owner) =>
    send(userId, `/threads/${threadId}/sharing`, "PUT", body);
  const accessOf = async (userId: UserId, threadId: string) => {
    const seen = await detailOf(userId, threadId);
    return seen.status === 200 ? seen.body?.data.access : seen.status;
  };
  return {
    childA,
    childB,
    unrelated,
    family,
    seed,
    detailOf,
    shareOne,
    accessOf,
  };
};
