// @vitest-environment happy-dom

import { ProjectDataSchema, ThreadDetailDataSchema } from "@dx/api";
import {
  defaultThreadModelSelection,
  ProjectId,
  RunnerProfileId,
  ThreadId,
  UserId,
} from "@dx/domain";
import { createMemoryHistory } from "@tanstack/react-router";
import { Schema } from "effect";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { sidebarLayoutKeys } from "./features/navigation/sidebar-layout-queries.js";
import { onboardingKeys } from "./features/onboarding/onboarding-queries.js";
import {
  projectKeys,
  projectQueryOptions,
} from "./features/projects/project-queries.js";
import { settingsKeys } from "./features/settings/settings-context-queries.js";
import { createThreadMutationOptions } from "./features/threads/thread-mutations.js";
import {
  threadKeys,
  threadQueryOptions,
} from "./features/threads/thread-queries.js";
import { createAppRouter, ensureProjectRouteData } from "./router.js";
import { ApiError } from "./shared/api/client.js";
import { createQueryClient } from "./shared/query/query-client.js";
import { FrontendNetworkHarness } from "./testing/frontend-network-harness.js";

const userId = Schema.decodeUnknownSync(UserId)("user-1");
const projectId = Schema.decodeUnknownSync(ProjectId)(
  "prj_00000000-0000-4000-8000-000000000001",
);
const threadId = Schema.decodeUnknownSync(ThreadId)(
  "thr_00000000-0000-4000-8000-000000000001",
);
const project = Schema.decodeUnknownSync(ProjectDataSchema)({
  id: projectId,
  name: "Router project",
  configuration: {
    shipAction: "ship",
    commitAuthor: {
      preference: "dx",
      name: "dx",
      email: "noreply@dx.local",
    },
    signingPreference: "disabled",
    runnerProfileId: Schema.decodeUnknownSync(RunnerProfileId)("e2b-default"),
    publicCodeEnabled: false,
    dxCoAuthor: true,
  },
  revision: 0,
  createdAt: "2026-08-25T00:00:00.000Z",
  updatedAt: "2026-08-25T00:00:00.000Z",
});
const thread = Schema.decodeUnknownSync(ThreadDetailDataSchema)({
  id: threadId,
  title: "Test thread",
  projectId,
  visibility: "private",
  lifecycleState: "active",
  createdAt: "2026-08-25T00:00:00.000Z",
  updatedAt: "2026-08-25T00:00:00.000Z",
  lastActivityAt: "2026-08-25T00:00:00.000Z",
  activityStatus: "idle",
  agentUrl: `/v1/agents/dx/${threadId}`,
  executionWorkspace: { ready: true, preparationStatus: null },
  agentInitialization: {
    personalInstructions: "",
    settingsRevision: 0,
    settingsVersion: 1,
    selection: defaultThreadModelSelection(),
    mcpConnections: [],
    plugins: [],
    skills: [],
  },
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// These tests load the app's real lazy route modules. Importing them the first
// time takes 1-2 s alone and can pass 5 s when the release gate runs every
// file in parallel, so they get a longer timeout than the default.
const routeLoading = { timeout: 30_000 };

// The first test to load a route paid for importing its modules cold, which
// took 30 s and more beside other CPU-heavy files in a release shard. They
// load here, once, so each test times its routing: every route's component,
// and the settings manifest a settings route resolves its section from.
beforeAll(async () => {
  const router = createAppRouter(
    { queryClient: createQueryClient(), userId },
    createMemoryHistory(),
  );
  await Promise.all([
    import("./features/settings/foundation-sections.js"),
    ...Object.values(router.routesById).map((route) =>
      (
        route.options.component as { preload?: () => Promise<void> } | undefined
      )?.preload?.(),
    ),
  ]);
}, 120_000);

describe("Settings routes", routeLoading, () => {
  it("reports an unknown workspace section before a malformed workspace slug", async () => {
    vi.stubGlobal(
      "fetch",
      new FrontendNetworkHarness(() => Response.json({}, { status: 404 }))
        .fetch,
    );
    const router = createAppRouter(
      { queryClient: createQueryClient(), userId },
      createMemoryHistory({ initialEntries: ["/workspaces/Bad%20Slug!/nope"] }),
    );

    await router.load();

    const match = router.state.matches.find(
      ({ routeId }) => routeId === "/workspaces/$workspaceSlug/$section",
    );
    expect(match?.status).toBe("notFound");
    expect(match?.error).toMatchObject({
      data: { code: "SETTINGS_SECTION_NOT_FOUND", section: "nope" },
    });
  });

  // The server answers 403 for a workspace that does not exist, a former
  // short name another workspace has taken, and one the user is not in, so
  // it does not reveal which workspaces exist.
  const workspaceResponse =
    (status: number, code: string) => (request: { readonly url: string }) =>
      request.url.startsWith("/v1/settings/workspaces/")
        ? Response.json(
            {
              status: "error",
              data: { code, message: "Unavailable.", requestId: "req-1" },
            },
            { status },
          )
        : Response.json({ status: "success", data: {} });
  const loadWorkspaceAt = async (
    path: string,
    respond: ReturnType<typeof workspaceResponse>,
  ) => {
    vi.stubGlobal("fetch", new FrontendNetworkHarness(respond).fetch);
    const router = createAppRouter(
      { queryClient: createQueryClient(), userId },
      createMemoryHistory({ initialEntries: [path] }),
    );
    await router.load();
    return router;
  };

  it.each([
    ["/workspaces/$workspaceSlug", "/workspaces/nope-ws"],
    ["/workspaces/$workspaceSlug/$section", "/workspaces/nope-ws/members"],
  ])(
    "reports a workspace the user cannot open at %s as not found",
    async (routeId, path) => {
      const router = await loadWorkspaceAt(
        path,
        workspaceResponse(403, "SETTINGS_SCOPE_FORBIDDEN"),
      );

      const match = router.state.matches.find(
        (candidate) => candidate.routeId === routeId,
      );
      expect(match?.status).toBe("notFound");
      expect(match?.error).toMatchObject({
        data: { code: "WORKSPACE_NOT_FOUND", workspaceSlug: "nope-ws" },
      });
    },
  );

  // A member's former short name answers with the workspace's current one.
  it.each([
    ["/workspaces/old-ws", "/workspaces/new-ws"],
    [
      "/workspaces/old-ws/members?invite=1&view=all#pending",
      "/workspaces/new-ws/members?invite=1&view=all#pending",
    ],
  ])("redirects the former short name %s to %s", async (path, expected) => {
    const requested: Array<string> = [];
    const router = await loadWorkspaceAt(path, (request) => {
      requested.push(request.url);
      return request.url.startsWith("/v1/settings/workspaces/")
        ? Response.json({
            status: "success",
            data: {
              id: "workspace-1",
              displayName: "Renamed",
              shortName: "new-ws",
              lifecycleState: "active",
              revision: 1,
              role: "member",
            },
          })
        : Response.json({ status: "success", data: {} });
    });

    expect(router.state.location.href).toBe(expected);
    expect(
      router.state.matches.every(({ status }) => status !== "notFound"),
    ).toBe(true);
    // The redirect reuses the profile the former name answered with.
    expect(
      requested.filter((url) => url.startsWith("/v1/settings/workspaces/")),
    ).toEqual(["/v1/settings/workspaces/old-ws"]);
  });

  // A channel's account is connected on Integrations & MCP now. Links sent
  // before (a Slack DM to an unlinked sender, a sign-in's return) named
  // Notifications; they land on the kind's card with every parameter kept.
  it.each([
    [
      "/settings/notifications?connect=chat&plugin=plg_1",
      "/settings/integrations?connect=chat&plugin=plg_1",
    ],
    [
      "/settings/notifications?linked=chat",
      "/settings/integrations?linked=chat",
    ],
    ["/settings/notifications", "/settings/notifications"],
  ])("sends the former channel link %s to %s", async (path, expected) => {
    vi.stubGlobal(
      "fetch",
      new FrontendNetworkHarness(() =>
        Response.json({ status: "success", data: {} }),
      ).fetch,
    );
    const router = createAppRouter(
      { queryClient: createQueryClient(), userId },
      createMemoryHistory({ initialEntries: [path] }),
    );

    await router.load();

    expect(router.state.location.href).toBe(expected);
  });

  it("leaves another load failure to the settings page's retry state", async () => {
    const router = await loadWorkspaceAt(
      "/workspaces/qa-ws/members",
      workspaceResponse(503, "PERSISTENCE_UNAVAILABLE"),
    );

    const match = router.state.matches.find(
      ({ routeId }) => routeId === "/workspaces/$workspaceSlug/$section",
    );
    expect(match?.status).not.toBe("notFound");
  });
});

describe("Project routes", routeLoading, () => {
  const missingProjectId = "prj_00000000-0000-4000-8000-000000000000";
  const projectResponse = (request: { readonly url: string }) => {
    if (request.url === `/v1/projects/${projectId}`)
      return Response.json({ status: "success", data: project });
    if (request.url.startsWith("/v1/projects/"))
      return Response.json(
        {
          status: "error",
          data: { code: "PROJECT_NOT_FOUND", message: "Project not found." },
        },
        { status: 404 },
      );
    return Response.json({ status: "success", data: {} });
  };
  const loadAt = async (path: string) => {
    vi.stubGlobal("fetch", new FrontendNetworkHarness(projectResponse).fetch);
    const router = createAppRouter(
      { queryClient: createQueryClient(), userId },
      createMemoryHistory({ initialEntries: [path] }),
    );
    await router.load();
    return router;
  };
  const matchAt = (
    router: Awaited<ReturnType<typeof loadAt>>,
    routeId: string,
  ) => router.state.matches.find((match) => match.routeId === routeId);

  it.each([
    ["/projects/$projectId", `/projects/${missingProjectId}`],
    ["/projects/$projectId/settings", `/projects/${missingProjectId}/settings`],
    [
      "/projects/$projectId/settings/$section",
      `/projects/${missingProjectId}/settings/orb`,
    ],
  ])("keeps the shell for a missing project at %s", async (route, path) => {
    const router = await loadAt(path);

    expect(matchAt(router, "/_product")?.status).toBe("success");
    const match = matchAt(router, `/_product${route}`);
    expect(match?.status).toBe("notFound");
    expect(match?.error).toMatchObject({
      data: { code: "PROJECT_NOT_FOUND" },
    });
  });

  it.each([
    ["/projects/$projectId", "/projects/not-a-project"],
    ["/projects/$projectId/settings", "/projects/abc/settings"],
    ["/projects/$projectId/settings/$section", "/projects/abc/settings/orb"],
  ])(
    "keeps the shell for a malformed project ID at %s",
    async (route, path) => {
      const router = await loadAt(path);

      expect(matchAt(router, "/_product")?.status).toBe("success");
      const match = matchAt(router, `/_product${route}`);
      expect(match?.status).toBe("notFound");
      expect(match?.error).toMatchObject({
        data: { code: "INVALID_PROJECT_ID" },
      });
    },
  );

  it("reports an unknown project settings section instead of opening General", async () => {
    const router = await loadAt(`/projects/${projectId}/settings/bogus`);

    const match = matchAt(
      router,
      "/_product/projects/$projectId/settings/$section",
    );
    expect(match?.status).toBe("notFound");
    expect(match?.error).toMatchObject({
      data: {
        code: "PROJECT_SETTINGS_SECTION_NOT_FOUND",
        projectId,
        section: "bogus",
      },
    });
  });

  it.each(["general", "orb", "secrets"])(
    "opens the %s project settings section",
    async (section) => {
      const router = await loadAt(`/projects/${projectId}/settings/${section}`);

      expect(
        matchAt(router, "/_product/projects/$projectId/settings/$section")
          ?.status,
      ).toBe("success");
    },
  );
});

/**
 * Home checks a new account's onboarding first; these routers open home for
 * a person who finished it, as the shell already knows.
 */
const seedOnboarded = (queryClient: ReturnType<typeof createQueryClient>) =>
  queryClient.setQueryData(onboardingKeys.progress(userId), {
    setupFinishedAt: "2026-11-01T00:00:00.000Z",
    tourFinishedAt: "2026-11-01T00:00:00.000Z",
    checklistHiddenAt: "2026-11-01T00:00:00.000Z",
  });

describe("Router Query coordination", routeLoading, () => {
  it("shares intent-preloaded project data with warm route loading", async () => {
    const network = new FrontendNetworkHarness(() =>
      Response.json({ status: "success", data: project }),
    );
    vi.stubGlobal("fetch", network.fetch);
    const queryClient = createQueryClient();
    seedOnboarded(queryClient);
    const router = createAppRouter(
      { queryClient, userId },
      createMemoryHistory({ initialEntries: ["/"] }),
    );

    await router.preloadRoute({
      to: "/projects/$projectId",
      params: { projectId },
    });
    const cached = queryClient.getQueryData(
      projectKeys.detail(userId, projectId),
    );
    await router.navigate({
      to: "/projects/$projectId",
      params: { projectId },
    });

    expect(network.getCount(`/v1/projects/${projectId}`)).toBe(1);
    expect(
      queryClient.getQueryData(projectKeys.detail(userId, projectId)),
    ).toBe(cached);
    expect(cached).toMatchObject({ id: projectId, name: project.name });
    expect(
      router.state.matches.find(
        (match) => match.routeId === "/_product/projects/$projectId",
      )?.loaderData,
    ).toBeUndefined();
    expect(router.state.status).toBe("idle");
  });

  it("preloads New Thread settings for the modal at router intent", async () => {
    const network = new FrontendNetworkHarness(() =>
      Response.json({ status: "success", data: { activeScope: "personal" } }),
    );
    vi.stubGlobal("fetch", network.fetch);
    const queryClient = createQueryClient();
    seedOnboarded(queryClient);
    const router = createAppRouter(
      { queryClient, userId },
      createMemoryHistory({ initialEntries: ["/"] }),
    );

    await router.preloadRoute({ to: "/new", search: { project: undefined } });
    const cached = queryClient.getQueryData(
      settingsKeys.context(userId, { scope: "personal" }),
    );
    await router.navigate({ to: "/new", search: { project: undefined } });

    expect(network.getCount("/v1/settings/personal")).toBe(1);
    expect(cached).toBeDefined();
    expect(router.state.status).toBe("idle");
  });

  it("lets the New Thread modal render a settings preload failure", async () => {
    const network = new FrontendNetworkHarness(() =>
      Response.json(
        { status: "error", error: { code: "SETTINGS_UNAVAILABLE" } },
        { status: 503 },
      ),
    );
    vi.stubGlobal("fetch", network.fetch);
    const queryClient = createQueryClient();
    seedOnboarded(queryClient);
    const router = createAppRouter(
      { queryClient, userId },
      createMemoryHistory({ initialEntries: ["/"] }),
    );

    await router.navigate({ to: "/new", search: { project: undefined } });

    expect(router.state.location.pathname).toBe("/new");
    expect(router.state.status).toBe("idle");
    expect(
      queryClient.getQueryState(
        settingsKeys.context(userId, { scope: "personal" }),
      )?.status,
    ).toBe("error");
  });

  it("promotes a fresh listed project for detail/settings route reuse", async () => {
    const network = new FrontendNetworkHarness(() => {
      throw new Error("A listed project must not be fetched again.");
    });
    vi.stubGlobal("fetch", network.fetch);
    const queryClient = createQueryClient();
    queryClient.setQueryData(projectKeys.lists(userId), {
      pages: [{ items: [project] }],
      pageParams: [undefined],
    });

    await ensureProjectRouteData({ queryClient, userId }, projectId);

    expect(
      queryClient.getQueryData(projectKeys.detail(userId, projectId)),
    ).toBe(project);
    expect(network.getCount(`/v1/projects/${projectId}`)).toBe(0);
  });

  it("reuses fresh project route data across back/forward navigation", async () => {
    const network = new FrontendNetworkHarness(() =>
      Response.json({ status: "success", data: project }),
    );
    vi.stubGlobal("fetch", network.fetch);
    const queryClient = createQueryClient();
    seedOnboarded(queryClient);
    const router = createAppRouter(
      { queryClient, userId },
      createMemoryHistory({ initialEntries: ["/"] }),
    );
    const unsubscribe = router.history.subscribe(({ action }) => {
      void router.load({ action });
    });

    await router.load();
    await router.navigate({
      to: "/projects/$projectId",
      params: { projectId },
    });
    await router.navigate({ to: "/" });
    router.history.back();
    await vi.waitFor(() =>
      expect(router.state.location.pathname).toBe(`/projects/${projectId}`),
    );
    router.history.forward();
    await vi.waitFor(() => expect(router.state.location.pathname).toBe("/"));
    router.history.back();
    await vi.waitFor(() =>
      expect(router.state.location.pathname).toBe(`/projects/${projectId}`),
    );

    expect(network.getCount(`/v1/projects/${projectId}`)).toBe(1);
    unsubscribe();
  });

  it("navigates a newly created thread from seeded thread/project data without GETs", async () => {
    const network = new FrontendNetworkHarness((request) => {
      if (request.method === "POST" && request.url === "/v1/threads")
        return Response.json({ status: "success", data: thread });
      throw new Error(`Unexpected request: ${request.method} ${request.url}`);
    });
    vi.stubGlobal("fetch", network.fetch);
    const queryClient = createQueryClient();
    queryClient.setQueryData(projectKeys.lists(userId), {
      pages: [{ items: [project] }],
      pageParams: [undefined],
    });
    // The shell, already open where the Thread was created, loaded this.
    queryClient.setQueryData(sidebarLayoutKeys.layout(userId), {
      entries: [],
    });
    const mutation = queryClient
      .getMutationCache()
      .build(queryClient, createThreadMutationOptions(queryClient, userId));
    const router = createAppRouter(
      { queryClient, userId },
      createMemoryHistory({ initialEntries: ["/new"] }),
    );

    await mutation.execute({
      project,
      title: "Test thread",
      selection: {
        kind: "mode" as const,
        profileId: "default" as const,
        mode: "medium" as const,
      },
    });
    await router.navigate({
      to: "/threads/$threadId",
      params: { threadId },
    });
    const [cachedThread, cachedProject] = await Promise.all([
      queryClient.fetchQuery(threadQueryOptions(userId, threadId)),
      queryClient.fetchQuery(projectQueryOptions(userId, projectId)),
    ]);

    expect(cachedThread).toBe(
      queryClient.getQueryData(threadKeys.detail(userId, threadId)),
    );
    expect(cachedProject).toBe(project);
    expect(network.getCount(`/v1/threads/${threadId}`)).toBe(0);
    expect(network.getCount(`/v1/projects/${projectId}`)).toBe(0);
    expect(network.requests).toEqual([{ method: "POST", url: "/v1/threads" }]);
  });

  it("propagates critical query errors without creating loader-owned data", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValue(
          Response.json(
            { status: "error", error: { code: "PERSISTENCE_UNAVAILABLE" } },
            { status: 503 },
          ),
        ),
    );
    const queryClient = createQueryClient();

    await expect(
      ensureProjectRouteData({ queryClient, userId }, projectId),
    ).rejects.toBeInstanceOf(ApiError);
    expect(
      queryClient.getQueryData(projectKeys.detail(userId, projectId)),
    ).toBeUndefined();
  });
});
