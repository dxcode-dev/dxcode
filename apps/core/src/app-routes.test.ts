import { defaultThreadModelSelection } from "@dx/domain";
import { start } from "@flue/runtime/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {},
  RpcTarget: class {},
  env: { DX_RUNTIME_MODE: "deployed" },
}));
vi.mock("./auth/better-auth.js", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("./auth/better-auth.js")>();
  return {
    ...original,
    createAuth: () => ({
      api: {
        // A signed-in browser: any request with a cookie.
        getSession: async ({ headers }: { headers: Headers }) =>
          headers.get("cookie") === null
            ? null
            : {
                session: {
                  id: "session-1",
                  userId: "test-user",
                  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
                },
                user: { id: "test-user" },
              },
        verifyApiKey: async () => ({
          valid: true,
          key: {
            configId: "user-keys",
            referenceId: "test-user",
            permissions: { dx: ["agents:access"] },
          },
        }),
      },
    }),
  };
});

import { DxAgent } from "./agents/dx-agent.js";
import app from "./app.js";
import { d1Session } from "./persistence/d1-session.js";
import { PLUGIN_UI_KIT_VERSION } from "./plugins/screens/kit.js";
import {
  createTestBindings,
  TEST_API_TOKEN,
  TEST_USER_ID,
} from "./testing/bindings.js";
import { provideThreads } from "./threads/threads.js";

const threadId = "thr_00000000-0000-4000-8000-000000000051";
/** `DX_AUTH_TRUSTED_ORIGINS` in the test bindings. */
const TRUSTED_ORIGIN = "https://dx.test";
const timingSafeEqual = vi.fn(
  (left: ArrayBuffer | ArrayBufferView, right: ArrayBuffer | ArrayBufferView) =>
    new TextDecoder().decode(left) === new TextDecoder().decode(right),
);
const startupBatches = vi.fn(async (_statements: ReadonlyArray<unknown>) => []);

const ownedThreadBinding = {
  prepare: (sql: string) => ({
    bind: (...values: ReadonlyArray<unknown>) => ({
      values,
      // The sender's name for the message author tag.
      first: async () => ({ name: "Test User", email: null }),
      all: async () => ({
        // The Thread is private: nobody to tag.
        results: sql.includes("JOIN member")
          ? []
          : [
              {
                id: threadId,
                title: "Test thread",
                project_id: "prj_00000000-0000-4000-8000-000000000052",
                owner_user_id: TEST_USER_ID,
                agent_instructions: "",
                agent_instructions_revision: 0,
                agent_instructions_version: 1,
                model_selection: JSON.stringify(defaultThreadModelSelection()),
                plugin_snapshot_json: "[]",
                skill_snapshot_json: "[]",
                visibility: "private",
                workspace_policy_revision: 0,
                workspace_policy_migration_state: "grandfathered",
                created_at: "2026-08-20T12:00:00.000Z",
                updated_at: "2026-08-20T12:00:00.000Z",
                last_activity_at: "2026-08-20T12:00:00.000Z",
                activity_status: "idle",
                lifecycle_state: "active",
                pinned_at: null,
              },
            ],
      }),
    }),
  }),
  batch: startupBatches,
} as unknown as D1Database;

beforeEach(() => {
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    configurable: true,
    value: timingSafeEqual,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  timingSafeEqual.mockClear();
  startupBatches.mockClear();
  Reflect.deleteProperty(crypto.subtle, "timingSafeEqual");
});

describe("application route map", () => {
  it("authenticates every method at the /v1 base and current or future subpaths", async () => {
    const methods = [
      "GET",
      "HEAD",
      "POST",
      "PUT",
      "PATCH",
      "DELETE",
      "OPTIONS",
    ];
    const paths = [
      "/v1",
      "/v1/",
      "/v1/projects",
      `/v1/agents/dx/${threadId}`,
      `/v1/agents/dx/${threadId}/abort`,
      `/v1/agents/dx/${threadId}/attachments/attachment-1`,
      `/v1/agents/dx/${threadId}/future/native/path`,
    ];

    for (const method of methods) {
      for (const path of paths) {
        const response = await app.request(
          path,
          { method },
          createTestBindings(),
        );
        expect(response.status, `${method} ${path}`).toBe(401);
        expect(
          response.headers.get("www-authenticate"),
          `${method} ${path}`,
        ).toBe("Bearer");
      }
    }
  });

  it("observes an admitted native Flue submission through the mounted app", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    await using _runtime = await start({ agents: [DxAgent], providers: [] });

    const response = await app.request(
      `/v1/agents/dx/${threadId}`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${TEST_API_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          uid: null,
          initialData: {
            personalInstructions: "",
            settingsRevision: 0,
            settingsVersion: 1,
            selection: defaultThreadModelSelection(),
            mcpConnections: [],
            plugins: [],
            skills: [],
          },
          kind: "user",
          body: "Observe this admission.",
        }),
      },
      createTestBindings({ DB: ownedThreadBinding }),
    );

    expect(response.status).toBe(202);
    expect(response.headers.get("server-timing")).toContain(
      "dx_submission_accepted",
    );
    const receipt = (await response.json()) as {
      readonly submissionId: string;
    };
    expect(startupBatches).toHaveBeenCalledOnce();
    const statements = startupBatches.mock.calls[0]?.[0] as ReadonlyArray<{
      readonly values: ReadonlyArray<unknown>;
    }>;
    expect(statements.map(({ values }) => values[4])).toEqual([
      "request_admitted",
      "submission_accepted",
      "flue_queued",
    ]);
    expect(
      statements.map(({ values }) => ({
        threadId: values[2],
        submissionId: values[3],
      })),
    ).toEqual(
      Array.from({ length: 3 }, () => ({
        threadId,
        submissionId: receipt.submissionId,
      })),
    );
  });
});

describe("plugin screen routes before item 4", () => {
  // The screen call route has no CSRF, origin, session-only, or rate check
  // yet (wiki/plugin-screens-design.md, build order item 4), so the app
  // must not reach it. Mounted, a body over the operation's webInputBytes
  // would answer 413 and an operation outside "web" the route's own
  // sentence; unmounted, every request is the app's plain 404.
  it("answers 404 for POST /v1/plugins/:installId/calls/:operation, whatever the body", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const [operation, body] of [
      ["exports.call", { fn: "incident_action" }],
      ["exports.call", { fn: "incident_action", args: "x".repeat(70_000) }],
      ["views.get", { viewId: "dashboard", path: "" }],
      ["threads.post", { text: "hi" }],
    ] as const) {
      const response = await app.request(
        `/v1/plugins/plg_7/calls/${operation}`,
        {
          method: "POST",
          // The signed-in browser, from the app's own origin, as a screen
          // in its frame would call.
          headers: {
            cookie: "dx.session_token=session-1",
            origin: TRUSTED_ORIGIN,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        },
        createTestBindings({ DB: ownedThreadBinding }),
      );
      const text = await response.text();
      expect(response.status, operation).toBe(404);
      expect(text, operation).not.toContain("A screen cannot call");
      expect(text, operation).not.toContain("No plugin installed for you");
      expect(text, operation).not.toContain("sends at most");
    }
  });

  it("answers 404 for the plugin UI kit a screen's document imports", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    // Mounted, the kit's own version answers 200 with its JavaScript.
    const response = await app.request(
      `/v1/plugins/screen-kit/${PLUGIN_UI_KIT_VERSION}/plugin-ui.js`,
      { headers: { cookie: "dx.session_token=session-1" } },
      createTestBindings({ DB: ownedThreadBinding }),
    );
    expect(response.status).toBe(404);
    expect(response.headers.get("content-type") ?? "").not.toContain(
      "javascript",
    );
  });
});

describe("request services", () => {
  // A request's Threads service, and the source control it carries, are
  // built from `env.DB` once; built before the D1 session replaces it, they
  // would read and write past the request's bookmark.
  it("are built after the request's D1 session", () => {
    const at = (handler: unknown) =>
      app.routes.findIndex((route) => route.handler === handler);
    expect(at(d1Session)).toBeGreaterThanOrEqual(0);
    expect(at(provideThreads)).toBeGreaterThan(at(d1Session));
  });
});
