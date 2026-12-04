import { env } from "cloudflare:test";
import { deploymentEndpoints } from "@dx/api";
import {
  ProjectRepository,
  ThreadId,
  ThreadRepository,
  type UserId,
} from "@dx/domain";
import type { FlueEventContext, FlueObservation, Sandbox } from "@flue/runtime";
import { Effect, Schema } from "effect";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAgentAdmission } from "../../src/agents/admission.js";
import app from "../../src/app.js";
import { authenticate } from "../../src/auth/authenticate.js";
import { authorizeApiTokenScope } from "../../src/auth/authorize-api-token-scope.js";
import {
  authorizeActiveThread,
  commandEnvironmentRevision,
} from "../../src/execution/command-preflight.js";
import { noOrbBilling } from "../../src/execution/orb-billing.js";
import { errorHandler } from "../../src/http/http-errors.js";
import { requestId } from "../../src/http/request-id.js";
import type { AppEnv, Bindings } from "../../src/http/types.js";
import { observeFlueEvent } from "../../src/observability/flue.js";
import {
  resolveAgentAdditionalRepositories,
  resolveAgentBugReportReader,
  resolveAgentCodePlugins,
  resolveAgentMailbox,
  resolveAgentOrbThreadState,
  resolveAgentPluginTools,
  resolveAgentRunner,
  resolveAgentStartingSpace,
  resolveAgentWorkspaceInstructions,
} from "../../src/plugins/agent-context.js";
import { createCodeTools } from "../../src/plugins/code/tools.js";
import { composeExecutionWorkspaces } from "../../src/plugins/execution/provider.js";
import { TEST_RUNNER_PROFILE_CATALOG } from "../../src/testing/bindings.js";
import { initialSubmissionId } from "../../src/threads/initial-dispatch.js";
import { createThreadRoutes } from "../../src/threads/routes.js";
import { provideThreads } from "../../src/threads/threads.js";
import {
  countD1Calls,
  type D1Call,
  summarizeD1Calls,
} from "./d1-call-counter.js";
import { project, thread } from "./fixtures.js";
import { runRepositories } from "./runtime.js";

/**
 * D1 round trips per request on the hot authenticated routes, through the
 * Worker app with a real Better Auth browser session (#1343). Each route runs
 * twice per cookie jar and the second request is counted, once the isolate's
 * session revocation view is warm:
 *
 * - cached: the session token and Better Auth's signed cache cookie, as the
 *   web app sends them;
 * - token only: the session token alone, so every session lookup reads D1.
 *
 * A request may read the session from D1 at most once and never introspects
 * the schema.
 *
 * The same counting then prices what one active person does (measure 1 of
 * wiki/architecture-direction.md, "What to measure before choosing"): open
 * Home, open a Thread, send a message, start a Thread, one agent turn with
 * a tool call, and one plugin call. A web action is the requests the web app
 * sends for it; a turn is the D1 work its Durable Object and Flue's
 * observations make. Each is counted to the response and again with the
 * work it leaves running (waitUntil).
 *
 * DX_RECORD_D1_CALLS=<name> writes the counts to
 * artifacts/request-d1-calls/<name>.json:
 *
 *   DX_RECORD_D1_CALLS=after pnpm exec vitest run \
 *     --config vitest.worker.config.ts test/worker/request-d1-calls.test.ts -u
 */

declare const __DX_RECORD_D1_CALLS__: string;

const origin = "http://dx.test";
const counter = countD1Calls(env.DB);
const bindings: Bindings = {
  DB: counter.db,
  DX_ENV: "local",
  DX_RUNTIME_MODE: "local",
  DX_AUTH_URL: origin,
  DX_AUTH_TRUSTED_ORIGINS: origin,
  BETTER_AUTH_SECRET: "request-d1-calls-secret-0000000000000",
  DX_INSTALLED_PLUGINS: "speech",
  DX_RUNNER_PROFILE_CATALOG: TEST_RUNNER_PROFILE_CATALOG,
  // Workers AI, which serves a new Thread's default model.
  AI: { run: async () => ({}) } as unknown as Ai,
  DX_STORAGE: env.DX_STORAGE,
  REALTIME_HUB: env.REALTIME_HUB,
};

const projectId = "prj_00000000-0000-4000-8000-000000001343";
const threadId = "thr_00000000-0000-4000-8000-000000001343";
const jars = { cached: "", "token only": "" };
let signups = 0;

/**
 * What a call is for. Better Auth's Kysely adapter writes lowercase SQL with
 * quoted identifiers, unlike dx's own queries.
 */
const purpose = (sql: string) => {
  if (/sqlite_master|pragma_table_info|index_list|index_info/i.test(sql))
    return "schema introspection";
  if (/session_revocation/.test(sql)) return "session revocation";
  const betterAuth = /^(?:select|insert|update|delete)\b/.test(sql)
    ? /\b(?:from|into|update)\s+"(\w+)"/.exec(sql)?.[1]
    : undefined;
  if (betterAuth !== undefined) return `better auth ${betterAuth}`;
  return "route";
};

const purposes = (calls: ReadonlyArray<D1Call>) => {
  const counts: Record<string, number> = {};
  for (const call of calls)
    for (const sql of call.sql) {
      const key = purpose(sql);
      counts[key] = (counts[key] ?? 0) + 1;
    }
  return Object.fromEntries(Object.entries(counts).sort());
};

beforeEach(async () => {
  const email = `round-trips-${crypto.randomUUID()}@example.com`;
  const response = await app.request(
    "/api/auth/sign-up/email",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        "cf-connecting-ip": `203.0.113.${++signups}`,
      },
      body: JSON.stringify({
        name: "Round Trip Owner",
        email,
        password: "round-trip-password-123",
      }),
    },
    bindings,
  );
  expect(response.status).toBe(200);
  const cookies = response.headers
    .getSetCookie()
    .map((line) => line.split(";", 1)[0] ?? "");
  jars.cached = cookies.join("; ");
  jars["token only"] = cookies
    .filter((cookie) => cookie.includes("session_token"))
    .join("; ");
  expect(jars.cached).toContain("session_data");
  expect(jars["token only"]).not.toContain("session_data");
  const user = await env.DB.prepare('SELECT id FROM "user" WHERE email=?')
    .bind(email)
    .first<{ id: UserId }>();
  if (!user) throw new Error("Expected user");
  await runRepositories(
    Effect.gen(function* () {
      yield* (yield* ProjectRepository).insert(
        project(projectId, user.id, "Round trips"),
      );
      yield* (yield* ThreadRepository).insert(
        thread(threadId, projectId as never, user.id),
      );
    }),
  );
  await env.DB.prepare(
    "UPDATE projects SET runner_profile_id = 'a1.medium'",
  ).run();
});

/** One second of loud 16 kHz mono 16-bit PCM in a WAV container. */
const wav = () => {
  const samples = 16_000;
  const bytes = new Uint8Array(44 + samples * 2);
  const view = new DataView(bytes.buffer);
  const text = (offset: number, value: string) => {
    for (let index = 0; index < value.length; index++)
      bytes[offset + index] = value.charCodeAt(index);
  };
  text(0, "RIFF");
  view.setUint32(4, 36 + samples * 2, true);
  text(8, "WAVE");
  text(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16_000, true);
  view.setUint32(28, 32_000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, samples * 2, true);
  for (let at = 44; at < bytes.byteLength; at += 2)
    view.setInt16(at, 900, true);
  return bytes;
};

/**
 * Message send as app.ts mounts it, with Flue's native route replaced: Flue
 * keeps the message in its Durable Object, not D1, and needs a Flue-built
 * server entry the test Worker lacks.
 */
const messageApp = new Hono<AppEnv>();
messageApp.use("*", requestId);
messageApp.use("/v1/*", authenticate);
messageApp.use("/v1/*", authorizeApiTokenScope);
messageApp.route(
  "/v1/agents/dx",
  useAgentAdmission(new Hono<AppEnv>())
    .post("/:threadId", (context) =>
      context.json({ submissionId: "accepted" }, 202),
    )
    // The Thread page's history read: Flue answers it from its Durable
    // Object's storage, so only the admission reads D1.
    .get("/:threadId", (context) =>
      context.json({ messages: [], settlements: [] }),
    ),
);
messageApp.onError(errorHandler);

/**
 * Thread creation as app.ts mounts it, with what the route starts outside
 * D1 replaced: Flue's admission of the first message (answered with the
 * receipt Flue would give), the title model, the agent's warm-up, and the
 * Thread's Durable Objects.
 */
const startApp = new Hono<AppEnv>();
startApp.use("*", requestId);
startApp.use("*", provideThreads);
startApp.use("/v1/*", authenticate);
startApp.use("/v1/*", authorizeApiTokenScope);
startApp.route(
  "/v1/threads",
  createThreadRoutes(
    async (request) =>
      ({
        submissionId: await initialSubmissionId(request.id as never),
      }) as never,
    async () => undefined,
    async () => null,
    undefined,
    undefined,
    async () => undefined,
  ),
);
startApp.onError(errorHandler);

const routes: ReadonlyArray<{
  readonly app?: Hono<AppEnv>;
  readonly name: string;
  readonly status: number;
  readonly path: () => string;
  readonly init: () => RequestInit;
}> = [
  {
    name: "GET /v1/projects",
    status: 200,
    path: () => "/v1/projects",
    init: () => ({}),
  },
  {
    name: "GET /v1/threads",
    status: 200,
    path: () => "/v1/threads",
    init: () => ({}),
  },
  {
    name: "GET /v1/threads/:threadId",
    status: 200,
    path: () => `/v1/threads/${threadId}`,
    init: () => ({}),
  },
  {
    name: "POST /v1/dictation/:id",
    status: 200,
    path: () => `/v1/dictation/${crypto.randomUUID()}`,
    init: () => ({
      method: "POST",
      headers: { "content-type": "audio/wav" },
      body: wav(),
    }),
  },
  {
    app: messageApp,
    name: "POST /v1/agents/dx/:threadId",
    status: 202,
    path: () => `/v1/agents/dx/${threadId}`,
    init: () => ({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        kind: "user",
        body: "Run the tests",
        idempotencyKey: crypto.randomUUID(),
      }),
    }),
  },
];

const send = async (route: (typeof routes)[number], cookie: string) => {
  const init = route.init();
  const headers = new Headers(init.headers);
  headers.set("cookie", cookie);
  headers.set("origin", origin);
  const pending: Array<Promise<unknown>> = [];
  counter.reset();
  const response = await (route.app ?? app).request(
    route.path(),
    { ...init, headers },
    bindings,
    {
      waitUntil: (promise: Promise<unknown>) => {
        pending.push(promise);
      },
      passThroughOnException: () => {},
      props: {},
    } as unknown as ExecutionContext,
  );
  // Counted to the response; waitUntil work does not delay it.
  const calls = [...counter.calls];
  await response.arrayBuffer();
  await Promise.allSettled(pending);
  // And with the work the request left running.
  return { status: response.status, calls, all: [...counter.calls] };
};

/**
 * A warm-up send, then the counted one, both at the warm-up's instant of
 * Date. The isolate's time-based caches (its 30 s settings reads) then
 * decide alike for both, so a cache that expires between the two on a slow
 * run is not counted as the route's own statement: 'open Home' once
 * counted 42 for its 41 when one did.
 */
const warmThenCount = async (
  route: (typeof routes)[number],
  cookie: string,
) => {
  vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
  try {
    await send(route, cookie);
    return await send(route, cookie);
  } finally {
    vi.useRealTimers();
  }
};

const results: Record<string, unknown> = {};

/**
 * The most statements each route, action, and turn part may send, as last
 * recorded. A change that sends more fails here; one that sends fewer lowers
 * the number in the same pull request. Measured on 2026-12-02. The session
 * revocation read is left out: the isolate refreshes its view on a timer, so
 * whether a request makes it depends on when it runs.
 */
const PINNED = {
  requests: {
    "GET /v1/projects (cached)": 2,
    "GET /v1/threads (cached)": 5,
    "GET /v1/threads/:threadId (cached)": 11,
    "POST /v1/dictation/:id (cached)": 13,
    "POST /v1/agents/dx/:threadId (cached)": 6,
    "GET /v1/projects (token only)": 4,
    "GET /v1/threads (token only)": 7,
    "GET /v1/threads/:threadId (token only)": 13,
    "POST /v1/dictation/:id (token only)": 13,
    "POST /v1/agents/dx/:threadId (token only)": 8,
  } as Record<string, number>,
  actions: {
    "open Home": 41,
    "open a Thread": 32,
    "send a message": 6,
    "start a Thread": 26,
  } as Record<string, number>,
  turn: { start: 34, "model call": 6, "tool call": 3, end: 21 } as Record<
    string,
    number
  >,
  pluginCall: 6,
};

/** Statements, less the session revocation read (see PINNED). */
const pinnedStatements = (calls: ReadonlyArray<D1Call>) =>
  calls
    .flatMap((call) => call.sql)
    .filter((sql) => purpose(sql) !== "session revocation").length;

const pinned = (
  kind: keyof Omit<typeof PINNED, "pluginCall">,
  name: string,
  statements: number,
  sent = "",
) =>
  expect(
    statements,
    `${name}: ${statements} statements; lower PINNED.${kind} when it falls${sent === "" ? "" : `. Sent: ${sent}`}`,
  ).toBeLessThanOrEqual(PINNED[kind][name] ?? 0);

describe("D1 round trips per authenticated request", () => {
  describe.each(Object.keys(jars) as Array<keyof typeof jars>)("%s", (jar) => {
    it.each(routes)("$name", async (route) => {
      const { status, calls } = await warmThenCount(route, jars[jar]);
      const counts = purposes(calls);
      const summary = summarizeD1Calls(calls);
      results[`${route.name} (${jar})`] = {
        status,
        ...summary,
        purposes: counts,
      };
      pinned("requests", `${route.name} (${jar})`, pinnedStatements(calls));
      expect(status).toBe(route.status);
      expect(counts["schema introspection"]).toBeUndefined();
      expect(counts["better auth session"] ?? 0).toBeLessThanOrEqual(1);
      expect(counts["better auth user"] ?? 0).toBeLessThanOrEqual(1);
    });
  });
});

describe("Sharing the request's session lookup", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const sessionToken = (jar: string) =>
    decodeURIComponent(
      /session_token=([^;.]+)/.exec(jar)?.[1] ?? "missing-session-token",
    );

  /** Ends the session in D1 as another isolate would, unseen by this one. */
  const endSessionElsewhere = async (jar: string) => {
    const token = sessionToken(jar);
    const sessions = () =>
      env.DB.prepare('SELECT count(*) AS count FROM "session" WHERE token=?')
        .bind(token)
        .first("count");
    expect(await sessions()).toBe(1);
    await env.DB.prepare('DELETE FROM "session" WHERE token=?')
      .bind(token)
      .run();
    expect(await sessions()).toBe(0);
  };

  const dictation = routes.find(
    (route) => route.name === "POST /v1/dictation/:id",
  );
  if (dictation === undefined) throw new Error("Expected dictation route.");
  const security = {
    name: "GET /v1/settings/personal/security/sessions",
    status: 200,
    path: () => "/v1/settings/personal/security/sessions",
    init: () => ({}),
  };

  it.each([dictation, security])(
    "refuses a revoked session at once on $name, though the cookie cache still admits it",
    async (route) => {
      // The isolate trusts its view of ended sessions for
      // sessionRevocationWindowMs (5 s) of Date.now(). On the real clock a
      // loaded run could outlast it mid-test, so the cache layer, not the
      // browser-session check, refused the session (401, not 403).
      vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
      const before = await send(route, jars.cached);
      expect(before.status).toBe(route.status);
      await endSessionElsewhere(jars.cached);
      // Within the revocation window this isolate still trusts the cache...
      expect((await send(routes[0] ?? route, jars.cached)).status).toBe(200);
      // ...but a browser-session check reads D1 and refuses it.
      const after = await send(route, jars.cached);
      expect(after.status).toBe(403);
      expect(
        after.calls.filter((call) =>
          call.sql.some((sql) => purpose(sql) === "better auth session"),
        ),
      ).toHaveLength(1);
    },
  );

  it.each([dictation, security])(
    "refuses a revoked token-only session at once on $name",
    async (route) => {
      expect((await send(route, jars["token only"])).status).toBe(route.status);
      await endSessionElsewhere(jars["token only"]);
      const after = await send(route, jars["token only"]);
      expect(after.status).toBe(401);
    },
  );
});

/** A request the web app sends, as `send` takes it. */
const request = (
  name: string,
  path: () => string,
  init: () => RequestInit = () => ({}),
  routeApp?: Hono<AppEnv>,
) => ({
  name,
  status: 0,
  path,
  init,
  ...(routeApp === undefined ? {} : { app: routeApp }),
});

const json = (method: string, body: unknown) => () => ({
  method,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

/**
 * What the web app sends for each action (apps/web: bootstrap.ts,
 * same-origin-fetch.ts, router.tsx, home-route.tsx, thread-workspace.tsx,
 * thread-mutations.ts). Requests only some people send, such as Spaces,
 * the mailbox, or a Thread shared with them, are left out; so are the
 * realtime socket and Flue's live stream, which hold a connection open.
 */
const actions: ReadonlyArray<{
  readonly name: string;
  readonly requests: ReadonlyArray<ReturnType<typeof request>>;
}> = [
  {
    // A cold load of / once signed in, with the desktop composer mounted.
    name: "open Home",
    requests: [
      request("GET /api/auth/get-session", () => "/api/auth/get-session"),
      request("GET /v1/shell", () => "/v1/shell"),
      request(
        "GET /v1/settings/personal/account",
        () => "/v1/settings/personal/account",
      ),
      request("GET /v1/sidebar-layout", () => "/v1/sidebar-layout"),
      // A deployment whose web app asks for its deployment status sends
      // this; one without that endpoint (public dx) never does.
      ...(deploymentEndpoints.some(
        ({ method, path }) =>
          method === "GET" && path === "/v1/deployment/cloud/status",
      )
        ? [
            request(
              "GET /v1/deployment/cloud/status",
              () => "/v1/deployment/cloud/status",
            ),
          ]
        : []),
      request("GET /v1/onboarding", () => "/v1/onboarding"),
      request("GET /v1/bug-reports/access", () => "/v1/bug-reports/access"),
      request(
        "PUT /v1/settings/personal/time-zone",
        () => "/v1/settings/personal/time-zone",
        json("PUT", { timeZone: "Asia/Kolkata" }),
      ),
      request(
        "GET /v1/settings/personal/feedback-widget",
        () => "/v1/settings/personal/feedback-widget",
      ),
      request("GET /v1/plugin-agents/modes", () => "/v1/plugin-agents/modes"),
      request("GET /v1/plugins/views", () => "/v1/plugins/views"),
      request(
        "GET /v1/settings/personal/orb-providers",
        () => "/v1/settings/personal/orb-providers",
      ),
      request(
        "GET /v1/drafts/workspaces/personal/new-thread",
        () => "/v1/drafts/workspaces/personal/new-thread",
      ),
    ],
  },
  {
    // From Home: what the Thread page adds to the app shell.
    name: "open a Thread",
    requests: [
      request("GET /v1/threads/:threadId", () => `/v1/threads/${threadId}`),
      request(
        "GET /v1/threads/:threadId/layout",
        () => `/v1/threads/${threadId}/layout`,
      ),
      request(
        "GET /v1/agents/dx/:threadId?view=history",
        () =>
          `/v1/agents/dx/${threadId}?view=history&promptLimit=5&maxBytes=1048576`,
        undefined,
        messageApp,
      ),
      request(
        "GET /v1/threads/:threadId/draft",
        () => `/v1/threads/${threadId}/draft`,
      ),
      request("GET /v1/projects/:projectId", () => `/v1/projects/${projectId}`),
      request(
        "GET /v1/threads/:threadId/plugin-ui",
        () => `/v1/threads/${threadId}/plugin-ui`,
      ),
      request(
        "GET /v1/threads/:threadId/message-reactions",
        () => `/v1/threads/${threadId}/message-reactions`,
      ),
      request("GET /v1/asks?threadId", () => `/v1/asks?threadId=${threadId}`),
      request(
        "GET /v1/threads/:threadId/automations",
        () => `/v1/threads/${threadId}/automations`,
      ),
      request(
        "POST /v1/threads/:threadId/seen",
        () => `/v1/threads/${threadId}/seen`,
        json("POST", {}),
      ),
    ],
  },
  {
    // The message reaches Flue's Durable Object; the turn it starts is
    // counted below.
    name: "send a message",
    requests: [
      routes.find((route) => route.name === "POST /v1/agents/dx/:threadId") ??
        request("missing", () => "/"),
    ],
  },
  {
    // The composer's send: the Thread and its first message in one request.
    // The Thread page it opens is "open a Thread".
    name: "start a Thread",
    requests: [
      request(
        "POST /v1/threads",
        () => "/v1/threads",
        () =>
          json("POST", {
            threadId: `thr_${crypto.randomUUID()}`,
            projectId,
            initialMessage: { body: "Fix the flaky test", attachments: [] },
          })(),
        startApp,
      ),
    ],
  },
];

const actionResults: Record<string, unknown> = {};
const total = (
  counted: ReadonlyArray<{ calls: ReadonlyArray<D1Call> }>,
): { roundTrips: number; statements: number } =>
  counted.reduce(
    (sum, { calls }) => {
      const { roundTrips, statements } = summarizeD1Calls(calls);
      return {
        roundTrips: sum.roundTrips + roundTrips,
        statements: sum.statements + statements,
      };
    },
    { roundTrips: 0, statements: 0 },
  );

describe("D1 calls per action of one active person", () => {
  it.each(actions)("$name", async (action) => {
    const requests: Record<string, unknown> = {};
    const toResponse: Array<{ calls: ReadonlyArray<D1Call> }> = [];
    const withBackground: Array<{ calls: ReadonlyArray<D1Call> }> = [];
    for (const route of action.requests) {
      // Warm, as in the per-route counts: the isolate has served the person.
      const { status, calls, all } = await warmThenCount(route, jars.cached);
      expect(status, route.name).toBeLessThan(300);
      toResponse.push({ calls });
      withBackground.push({ calls: all });
      requests[route.name] = {
        status,
        ...summarizeD1Calls(calls),
        withBackground: summarizeD1Calls(all),
        purposes: purposes(all),
      };
    }
    actionResults[action.name] = {
      requests: action.requests.length,
      toResponse: total(toResponse),
      withBackground: total(withBackground),
      byRequest: requests,
    };
    pinned(
      "actions",
      action.name,
      withBackground.reduce(
        (sum, { calls }) => sum + pinnedStatements(calls),
        0,
      ),
      // Which statements each request sent, so a failure names the extra one.
      JSON.stringify(
        Object.fromEntries(
          action.requests.map((route, index) => [
            route.name,
            (withBackground[index]?.calls ?? [])
              .flatMap((call) => call.sql)
              .map((sql) => sql.replace(/\s+/g, " ").slice(0, 60)),
          ]),
        ),
      ),
    );
  });
});

/**
 * Reads with `env.DB` counted: the agent's Durable Object reads D1 through
 * the Worker's own `env`, not a binding handed to it.
 */
const withCountedEnv = async <T>(run: () => Promise<T>) => {
  const real = env.DB;
  (env as { DB: D1Database }).DB = counter.db;
  try {
    return await run();
  } finally {
    (env as { DB: D1Database }).DB = real;
  }
};

const turnResults: Record<string, unknown> = {};

describe("D1 calls in one agent turn with a tool call", () => {
  it("counts the turn's start, each model call, the tool call, and its end", async () => {
    const submissionId = `sub-${crypto.randomUUID()}`;
    const typedThreadId = Schema.decodeSync(ThreadId)(threadId);
    const steps: Array<{
      readonly step: string;
      readonly part: string;
      readonly calls: ReadonlyArray<D1Call>;
    }> = [];
    const step = async (
      part: string,
      name: string,
      run: () => Promise<unknown>,
    ) => {
      counter.reset();
      await run();
      steps.push({ step: name, part, calls: [...counter.calls] });
    };

    // Turn start: DxAgent.resolvePromptData's reads for a workspace Thread
    // (agents/dx-agent.ts). Model routing runs in the BYOK coordinator's
    // Durable Object, not here.
    await step("start", "resolvePromptData reads", () =>
      withCountedEnv(async () => {
        await resolveAgentOrbThreadState(threadId);
        await Promise.all([
          resolveAgentPluginTools(threadId, submissionId),
          resolveAgentBugReportReader(threadId),
          resolveAgentMailbox(threadId),
          resolveAgentWorkspaceInstructions(threadId),
          resolveAgentStartingSpace(threadId),
          resolveAgentCodePlugins(threadId),
          resolveAgentAdditionalRepositories(threadId),
          resolveAgentRunner(threadId),
        ]);
      }),
    );
    // The Orb's activation, up to the provider's start, as
    // agent-turn-d1-rounds.test.ts runs it.
    await step("start", "Orb activation before the provider", () =>
      composeExecutionWorkspaces(
        {
          ...bindings,
          DX_RUNTIME_MODE: "deployed",
          E2B_API_KEY: "key",
          DX_RUNNER_PROFILE_CATALOG: TEST_RUNNER_PROFILE_CATALOG,
        },
        {
          e2b: {
            workspace: { create: vi.fn(), connect: vi.fn(), release: vi.fn() },
          },
        },
        () => ({
          activate: async () => ({}) as Sandbox,
          reconnect: vi.fn(),
          ensureDaemon: vi.fn(),
          recordResidentTerminalInput: vi.fn(),
          recordResidentTerminalHeartbeat: vi.fn(),
        }),
        noOrbBilling,
        [{ providerId: "e2b", capabilities: ["execution.workspace"] }],
      ).sandboxFactory.createSandbox({ id: threadId }),
    );

    // What Flue reports as the turn runs, each delivered to Core's observer
    // with the counted binding (observability/flue.ts).
    const context = {
      env: {
        ...bindings,
        BYOK_CREDENTIAL_COORDINATOR: env.BYOK_CREDENTIAL_COORDINATOR,
      },
    } as unknown as FlueEventContext;
    let eventIndex = 0;
    const observe = (part: string, fields: Record<string, unknown>) =>
      step(part, String(fields.type), () =>
        observeFlueEvent(
          {
            v: 3,
            eventIndex: eventIndex++,
            timestamp: new Date().toISOString(),
            instanceId: threadId,
            submissionId,
            ...fields,
          } as unknown as FlueObservation,
          context,
        ),
      );
    const model = {
      providerId: "anthropic",
      providerName: "Anthropic",
      requestedModel: "claude-opus-5-5",
      api: "anthropic-messages",
    };
    const modelCall = async (turnId: string) => {
      await observe("model call", {
        type: "turn_request",
        turnId,
        purpose: "agent",
        request: {
          ...model,
          input: { systemPrompt: "You are dx.", messages: [], tools: [] },
        },
      });
      await observe("model call", { type: "turn_start", turnId });
      await observe("model call", { type: "turn_first_output", turnId });
      await observe("model call", {
        type: "turn",
        turnId,
        purpose: "agent",
        durationMs: 800,
        request: model,
        response: {
          responseModel: "claude-opus-5-5",
          usage: {
            input: 300,
            output: 120,
            cacheRead: 9_000,
            cacheWrite: 700,
            totalTokens: 10_120,
            cost: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              total: 0,
            },
          },
        },
        isError: false,
      });
    };

    await observe("start", { type: "submission_queued", kind: "user" });
    await observe("start", {
      type: "submission_running",
      kind: "user",
      attemptCount: 1,
      maxAttempts: 3,
    });
    await modelCall("turn-1");
    // One bash command: its preflight (execution/activation.ts) authorizes
    // the Thread and reads the environment revision; then Flue reports it.
    await observe("tool call", {
      type: "tool_start",
      toolCallId: "call-1",
      toolName: "bash",
    });
    await step("tool call", "command preflight", async () => {
      await authorizeActiveThread(counter.db, typedThreadId);
      await commandEnvironmentRevision(bindings, typedThreadId);
    });
    await observe("tool call", {
      type: "tool",
      toolCallId: "call-1",
      toolName: "bash",
      origin: "model",
      durationMs: 1_200,
      isError: false,
    });
    await modelCall("turn-2");
    await observe("end", {
      type: "submission_settled",
      outcome: "completed",
    });
    await observe("end", { type: "idle" });

    const parts: Record<string, { roundTrips: number; statements: number }> =
      {};
    for (const { part, calls } of steps) {
      const { roundTrips, statements } = summarizeD1Calls(calls);
      const sum = parts[part] ?? { roundTrips: 0, statements: 0 };
      parts[part] = {
        roundTrips: sum.roundTrips + roundTrips,
        statements: sum.statements + statements,
      };
    }
    for (const [part, { statements }] of Object.entries(parts))
      pinned("turn", part, part === "model call" ? statements / 2 : statements);
    turnResults["one turn: two model calls, one bash command"] = {
      total: total(steps),
      byPart: parts,
      bySteps: steps.map(({ step: name, part, calls }) => ({
        part,
        step: name,
        ...summarizeD1Calls(calls),
        rowsRead: calls.reduce((sum, call) => sum + (call.rowsRead ?? 0), 0),
        writes: calls
          .flatMap((call) => call.sql)
          .filter((sql) => /^(insert|update|delete|replace)\b/i.test(sql))
          .length,
      })),
    };
  });

  it("counts one plugin call: code_exec through the Code plugin", async () => {
    counter.reset();
    const [execute] = createCodeTools(
      [],
      { threadId, submissionId: "sub-plugin-call" },
      { kind: "first-party", pluginId: "code", capabilities: ["code.execute"] },
      () => ({ db: counter.db, bindings }),
    );
    if (execute === undefined) throw new Error("code_exec must mount");
    expect(
      await execute.run({
        data: { code: 'text("ok")' },
        signal: new AbortController().signal,
      } as never),
    ).toBe("ok");
    turnResults["one plugin call: code_exec"] = {
      ...summarizeD1Calls(counter.calls),
      purposes: purposes(counter.calls),
    };
    expect(summarizeD1Calls(counter.calls).statements).toBeLessThanOrEqual(
      PINNED.pluginCall,
    );
  });
});

describe("Recording", () => {
  it("records the counts when asked", async () => {
    if (__DX_RECORD_D1_CALLS__ === "") return;
    await expect(
      `${JSON.stringify(
        {
          source:
            "apps/core/test/worker/request-d1-calls.test.ts (local workerd, real D1)",
          notes: [
            "Counted up to the response, on the second request per route and cookie jar.",
            "roundTrips: D1 calls (a batch is one); statements: each batched statement; sequential: longest chain of non-overlapping calls.",
            "purposes: statements by what they are for; route is the route's own work.",
            "actions: the requests the web app sends for each action, each counted on its second send; toResponse stops at the response, withBackground adds the work it left running.",
            "agent: one turn's D1 calls by step, through the agent's reads, Flue's observations, and the command preflight; model routing in the BYOK coordinator's Durable Object is not counted.",
          ],
          requests: results,
          actions: actionResults,
          agent: turnResults,
        },
        null,
        2,
      )}\n`,
    ).toMatchFileSnapshot(
      `../../../../artifacts/request-d1-calls/${__DX_RECORD_D1_CALLS__}.json`,
    );
  });
});
