import { SCREEN_CALL_HEADER } from "@dxcode/plugin/web/protocol";
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppEnv, Bindings } from "../../http/types.js";
import type { PluginInstallRecord } from "../worker-host/host.js";

// The Release gate's check of what a plugin's screen may call
// (wiki/plugin-screens-design.md, "How a screen calls dx", and its checks
// table). Ways this could fail, each a case below:
// - an operation outside the web set (views.set, threads.post, storage,
//   secrets, an unknown name) reaches its binding from a screen;
// - exports.call runs for an install whose version declares no screen;
// - exports.call runs a function the plugin does not export;
// - a screen reaches an install that does not run for the person, or a
//   repository's plugin, or a draft;
// - the call runs as someone other than the signed-in viewer;
// - a call runs without its audit row, or a failed one leaves none;
// - a body that is not a JSON object, carries fields the operation does
//   not take, or is too large, reaches a binding.

const state = vi.hoisted(() => ({
  installs: [] as Array<unknown>,
  ran: [] as Array<{
    fn: string;
    ownerUserId: string;
    personActed: boolean;
    actor?: string;
  }>,
  audits: [] as Array<Record<string, unknown>>,
  auditFails: false,
  throws: undefined as Error | undefined,
  viewState: undefined as unknown,
}));

vi.mock("../worker-host/resolve.js", () => ({
  listOwnerCodePluginInstalls: async (_db: unknown, userId: string) =>
    userId === "usr_priya" ? state.installs : [],
  // The page form finds the install through personInstall
  // (plugins/objects/admission.ts), as a socket does.
  findOwnerCodePluginInstall: async (
    _db: unknown,
    userId: string,
    installId: string,
  ) =>
    userId === "usr_priya"
      ? (state.installs as Array<{ pluginId: string }>).find(
          (install) => install.pluginId === installId,
        )
      : undefined,
  resolveThreadCodePlugins: async () => [],
}));
vi.mock("../worker-host/worker.js", () => ({
  callPluginExport: async (
    dependencies: {
      ownerUserId: string;
      actorUserId?: string;
      personActed?: true;
    },
    fn: string,
  ) => {
    if (state.throws !== undefined) throw state.throws;
    state.ran.push({
      fn,
      ownerUserId: dependencies.ownerUserId,
      personActed: dependencies.personActed === true,
      ...(dependencies.actorUserId === undefined
        ? {}
        : { actor: dependencies.actorUserId }),
    });
    return { acknowledged: true };
  },
}));
vi.mock("../services/call.js", () => ({
  callPluginService: async () => {
    throw new Error("No program in these tests.");
  },
}));
vi.mock("../views/state.js", async (original) => ({
  ...(await original<typeof import("../views/state.js")>()),
  readPluginViewState: async () =>
    state.viewState === undefined
      ? undefined
      : { state: state.viewState, version: 3 },
}));

const { pluginScreenCallRoutes } = await import("./call-routes.js");

/** D1 as far as these calls reach it: the audit's inserts, which can fail. */
const db = {
  // The dispatcher's rate admission (`screen-calls`): always admitted here;
  // call-checks.test.ts counts it on the real migrations.
  batch: async (statements: ReadonlyArray<unknown>) =>
    statements.map(() => ({ success: true, meta: { changes: 1 } })),
  prepare: (sql: string) => ({
    bind: (...values: Array<unknown>) => ({
      run: async () => {
        if (!sql.includes("INSERT INTO plugin_audit"))
          throw new Error(`Unexpected statement: ${sql}`);
        if (state.auditFails) throw new Error("D1 is down.");
        state.audits.push({
          pluginId: values[1],
          ownerUserId: values[5],
          action: values[7],
          target: values[8],
          outcome: values[9],
        });
        return { success: true, meta: {} };
      },
    }),
  }),
} as unknown as D1Database;

const code = (extra: Record<string, unknown>) =>
  ({
    permissions: {
      network: [],
      secrets: [],
      tools: [],
      ai: false,
      hooks: [],
      threads: [],
    },
    exports: [{ name: "incident_action", description: "Acknowledges." }],
    dataViews: [
      {
        id: "dashboard",
        title: "Log Watch",
        file: "views/dashboard.json",
        show: ["page"],
        integrity: "0".repeat(64),
      },
    ],
    ...extra,
  }) as unknown as PluginInstallRecord["code"];

const install = (
  pluginId: string,
  extra: Partial<PluginInstallRecord> & { screens?: boolean } = {},
): PluginInstallRecord => {
  const { screens = true, ...rest } = extra;
  return {
    pluginId,
    name: "log-watch",
    displayName: "Log Watch",
    scope: "workspace",
    targetId: "org_acme",
    version: "1.5.0",
    integrity: "1".repeat(64),
    code: code(
      screens
        ? {
            screens: [
              {
                id: "oncall",
                title: "On-call schedule",
                module: "web/oncall.js",
                show: ["page"],
                mode: "frame",
                places: ["tab"],
                connect: [],
                allow: [],
              },
            ],
          }
        : {},
    ),
    ...rest,
  };
};

const app = new Hono<AppEnv>()
  .use(async (context, next) => {
    context.set("requestId", "req_1");
    const userId = context.req.header("x-user") ?? "usr_priya";
    context.set("principal", {
      userId,
    } as AppEnv["Variables"]["principal"]);
    // A browser session, as the route's checks require.
    context.set("browserSession", {
      sessionId: "ses_1",
      userId,
      expiresAt: 0,
    } as AppEnv["Variables"]["browserSession"]);
    await next();
  })
  .route("/v1/plugins", pluginScreenCallRoutes);

const post = (
  path: string,
  body: unknown,
  user = "usr_priya",
): Promise<Response> =>
  Promise.resolve(
    app.request(
      `http://dx.test/v1/plugins/${path}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-user": user,
          // What a screen's SDK sends from its frame on dx's origin.
          origin: "https://dx.test",
          "sec-fetch-site": "same-origin",
          [SCREEN_CALL_HEADER]: "1",
        },
        body: typeof body === "string" ? body : JSON.stringify(body),
      },
      {
        DB: db,
        DX_ENV: "local",
        DX_AUTH_URL: "https://dx.test",
        DX_AUTH_TRUSTED_ORIGINS: "https://dx.test",
        BETTER_AUTH_SECRET: "call-routes-secret-00000000000000000",
      } as unknown as Bindings,
    ),
  );

const answer = async (response: Response) => ({
  status: response.status,
  body: (await response.json()) as {
    result?: unknown;
    data?: { code: string; message?: string };
  },
});

beforeEach(() => {
  state.installs = [
    install("plg_7"),
    install("plg_plain", { screens: false, name: "local-mcp" }),
    install("plg_repo", { scope: "repository" }),
    install("plg_draft", {
      draft: { folder: "/w/alert-notes", threadId: "thr_1" },
    }),
  ];
  state.ran = [];
  state.audits = [];
  state.auditFails = false;
  state.throws = undefined;
  state.viewState = undefined;
});

describe("what a screen may call", () => {
  it("runs an export as the signed-in viewer, with its audit row first", async () => {
    const { status, body } = await answer(
      await post("plg_7/calls/exports.call", {
        fn: "incident_action",
        args: { id: "inc_9" },
      }),
    );
    expect({ status, body }).toEqual({
      status: 200,
      body: { result: { acknowledged: true } },
    });
    // The viewer's own click: ctx.caller is Priya, with her role.
    expect(state.ran).toEqual([
      { fn: "incident_action", ownerUserId: "usr_priya", personActed: true },
    ]);
    expect(state.audits).toMatchObject([
      {
        action: "screen.call",
        target: "incident_action",
        outcome: "success",
        ownerUserId: "usr_priya",
        pluginId: "plg_7",
      },
    ]);
  });

  it.each([
    ["views.set", { viewId: "dashboard", path: "", value: 1 }],
    ["threads.post", { text: "hello" }],
    ["storage.get", { key: "k" }],
    ["secrets.get", { name: "TOKEN" }],
    ["plugins.call", { plugin: "slack", fn: "x" }],
    ["fetch", { url: "https://example.com" }],
    // A person's upload reaches its own route, with the file as the body.
    [
      "files.upload",
      { key: "upload/a", name: "a.txt", mediaType: "text/plain" },
    ],
    ["files.put", { key: "a", name: "a.txt", mediaType: "text/plain" }],
    ["no.such", {}],
  ])("refuses %s, which a screen may not call", async (operation, input) => {
    const { status, body } = await answer(
      await post(`plg_7/calls/${operation}`, input),
    );
    expect({ status, code: body.data?.code }).toEqual({
      status: 404,
      code: "not_found",
    });
    expect(state.ran).toEqual([]);
  });

  it("refuses exports.call on an install that declares no screen", async () => {
    const { status, body } = await answer(
      await post("plg_plain/calls/exports.call", { fn: "incident_action" }),
    );
    expect({ status, code: body.data?.code }).toEqual({
      status: 403,
      code: "not_granted",
    });
    expect(state.ran).toEqual([]);
  });

  it("refuses a function the plugin does not export, with a row", async () => {
    const { status, body } = await answer(
      await post("plg_7/calls/exports.call", { fn: "save_oncall" }),
    );
    expect({ status, code: body.data?.code }).toEqual({
      status: 404,
      code: "not_found",
    });
    expect(state.ran).toEqual([]);
    expect(state.audits).toMatchObject([
      { action: "screen.call", target: "save_oncall", outcome: "rejected" },
    ]);
  });

  it.each([
    ["another person's view of it", "plg_7", "usr_mallory"],
    ["an install that does not exist", "plg_nope", "usr_priya"],
    ["a repository's plugin", "plg_repo", "usr_priya"],
    ["a draft", "plg_draft", "usr_priya"],
  ])("answers 404 for %s", async (_case, installId, user) => {
    const { status, body } = await answer(
      await post(
        `${installId}/calls/exports.call`,
        { fn: "incident_action" },
        user,
      ),
    );
    expect({ status, code: body.data?.code }).toEqual({
      status: 404,
      code: "not_found",
    });
    expect(state.ran).toEqual([]);
  });

  it.each([
    ["a body that is not JSON", "{"],
    ["a JSON array", "[]"],
    ["a field exports.call does not take", { fn: "incident_action", as: "x" }],
    ["a function name that is no export name", { fn: "../x" }],
  ])("refuses %s before any code runs", async (_case, body) => {
    const { status, body: refused } = await answer(
      await post("plg_7/calls/exports.call", body),
    );
    expect({ status, code: refused.data?.code }).toEqual({
      status: 400,
      code: "bad_input",
    });
    expect(state.ran).toEqual([]);
  });

  it("refuses a body over the operation's webInputBytes as too_large, naming the limit", async () => {
    const { status, body } = await answer(
      await post("plg_7/calls/exports.call", {
        fn: "incident_action",
        args: "x".repeat(70_000),
      }),
    );
    expect({ status, code: body.data?.code }).toEqual({
      status: 413,
      code: "too_large",
    });
    expect(body.data?.message).toContain("65,536 bytes");
    expect(state.ran).toEqual([]);
  });

  it("does not run a call whose audit row cannot be written", async () => {
    state.auditFails = true;
    const response = await post("plg_7/calls/exports.call", {
      fn: "incident_action",
    });
    expect(response.status).toBe(500);
    expect(state.ran).toEqual([]);
  });

  it("answers call_failed with a failed row when the function throws", async () => {
    state.throws = new Error("incident inc_9 is closed");
    const { status, body } = await answer(
      await post("plg_7/calls/exports.call", { fn: "incident_action" }),
    );
    expect({ status, code: body.data?.code }).toEqual({
      status: 502,
      code: "call_failed",
    });
    expect(state.audits.map(({ outcome }) => outcome)).toEqual([
      "success",
      "failed",
    ]);
  });

  it("reads a declared view's state at a path, and refuses an undeclared view", async () => {
    state.viewState = { oncall: { now: "Priya" } };
    expect(
      await answer(
        await post("plg_7/calls/views.get", {
          viewId: "dashboard",
          path: "oncall.now",
        }),
      ),
    ).toEqual({ status: 200, body: { result: "Priya" } });
    const missing = await answer(
      await post("plg_plain/calls/views.get", { viewId: "secret", path: "" }),
    );
    expect({ status: missing.status, code: missing.body.data?.code }).toEqual({
      status: 404,
      code: "not_found",
    });
  });
});
