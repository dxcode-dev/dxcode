import type { DatabaseSync } from "node:sqlite";
import type { PluginTarget } from "@dx/domain";
import { SCREEN_CALL_HEADER } from "@dxcode/plugin/web/protocol";
import { Hono } from "hono";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { AppEnv, Bindings } from "../../http/types.js";
import {
  memoryBucket,
  migratedTemplate,
  pluginService,
  screenPackage,
  seedPeople,
  sqliteD1,
} from "../../testing/plugin-web-fixture.js";

/*
 * The checks the screen call route makes before any operation runs
 * (wiki/plugin-screens-design.md, build order item 3's conditions for
 * mounting it), on the real migrations, the real install service, and the
 * real dispatcher; only the plugin's own code (its function, its object's
 * class) is a stub. Every case runs against both forms of the route, the
 * page's (`/v1/plugins/:installId/calls/:operation`) and the Thread's
 * (`/v1/threads/:threadId/plugins/:installId/calls/:operation`), and
 * against all three operations a screen may call: `exports.call`,
 * `views.get`, and `objects.call`. Ways the route could still be reached
 * wrongly, each a case below:
 *
 * 1. Session only: a personal API token, an organization key, or an
 *    external application's credential reaches a screen's operations, so a
 *    script holding a token calls a plugin's exports as a person.
 * 2. Origin: a page on another origin, or a cross-site request the
 *    browser marks so, reaches the route with the person's cookie.
 * 3. CSRF: a request a cross-site form or a no-cors fetch can send (no
 *    custom header, a form's content type) reaches the route.
 * 4. Rate: a screen that calls an export or an object's method in a loop
 *    is never refused, or escapes by switching form or operation; or the
 *    count is shared across people, so one person's loop refuses another;
 *    or an operator cannot raise it (it is not read through `guard`); or
 *    the plugin's own code calling its objects spends the screen's budget.
 * 5. The refusal runs the function, or the checks refuse a good call.
 * 6. A form or an operation skips a check: the Thread form, mounted beside
 *    the page form, without the middleware; `objects.call`, added later,
 *    outside the rate.
 *
 * Each check runs before the body is read, so none of them depends on what
 * the screen sends.
 */

const ran = vi.hoisted(
  () => [] as Array<{ op: string; what: string; owner: string }>,
);
const failing = vi.hoisted(() => ({ throws: false }));
vi.mock("../worker-host/worker.js", async (original) => ({
  ...(await original<typeof import("../worker-host/worker.js")>()),
  callPluginExport: async (
    dependencies: { readonly ownerUserId: string },
    fn: string,
  ) => {
    ran.push({ op: "exports.call", what: fn, owner: dependencies.ownerUserId });
    if (failing.throws) throw new Error("The export threw.");
    return { acknowledged: true };
  },
}));
// The object's class: what Core hands it, and its answer. Who may enter
// which instance is admitCaller's (objects/admission.test.ts).
vi.mock("../objects/client.js", async (original) => ({
  ...(await original<typeof import("../objects/client.js")>()),
  callObject: async (
    _bindings: unknown,
    _db: unknown,
    _install: unknown,
    input: { readonly object: string; readonly method: string },
    person?: { readonly principal: { readonly userId: string } },
  ) => {
    ran.push({
      op: "objects.call",
      what: `${input.object}.${input.method}`,
      owner: person?.principal.userId ?? "the plugin",
    });
    // The host answers a method that throws as call_failed.
    if (failing.throws)
      throw new (await import("../worker-host/refusal.js")).PluginRefused(
        "call_failed",
        "The method threw.",
      );
    return { members: [] };
  },
}));

const { pluginScreenCallRoutes, pluginThreadScreenCallRoutes } = await import(
  "./call-routes.js"
);
const { dispatchPluginOperation, screenGrants } = await import(
  "../worker-host/operations.js"
);
const { findOwnerCodePluginInstall } = await import(
  "../worker-host/resolve.js"
);

const template = migratedTemplate();
afterEach(() => {
  template.close();
  ran.length = 0;
  failing.throws = false;
});
afterAll(() => template.remove());

const ACME: PluginTarget = { scope: "workspace", id: "org_acme" } as never;
const ORIGIN = "https://dx.test";
/** Ben's Thread in Acme's Project, where Acme's install runs. */
const THREAD = "thr_00000000-0000-4000-8000-0000000000b1";
const PROJECT = "prj_00000000-0000-4000-8000-0000000000a1";

/** What Core's `authenticate` sets for each kind of credential. */
const CREDENTIALS = {
  session: (userId: string) => ({
    principal: { userId, credentialScopes: ["personal"] },
    browserSession: { sessionId: "ses_1", userId, expiresAt: 0 },
  }),
  apiToken: (userId: string) => ({
    principal: {
      userId,
      credentialScopes: ["personal"],
      apiTokenScopes: ["agents:access"],
    },
  }),
  application: (userId: string) => ({
    principal: {
      userId,
      credentialScopes: ["personal"],
      application: { id: "app_1" },
    },
  }),
} as const;

type Credential = keyof typeof CREDENTIALS;

/** The two forms of the route, as Core mounts them. */
const FORMS = {
  page: (installId: string, operation: string) =>
    `/v1/plugins/${installId}/calls/${operation}`,
  thread: (installId: string, operation: string) =>
    `/v1/threads/${THREAD}/plugins/${installId}/calls/${operation}`,
} as const;
type Form = keyof typeof FORMS;

/** Each operation a screen may call, with a good input and its answer. */
const OPERATIONS = {
  "exports.call": {
    body: { fn: "incident_action", args: { id: "inc_9" } },
    result: { acknowledged: true },
    ran: "incident_action",
  },
  "views.get": {
    body: { viewId: "dashboard", path: "" },
    // Nothing published yet; the call reads state and runs no code.
    result: null,
    ran: undefined,
  },
  "objects.call": {
    body: { object: "Room", name: THREAD, method: "members", args: {} },
    result: { members: [] },
    ran: "Room.members",
  },
} as const;
type Operation = keyof typeof OPERATIONS;

const EVERY = (Object.keys(FORMS) as Array<Form>).flatMap((form) =>
  (Object.keys(OPERATIONS) as Array<Operation>).map(
    (operation) => [form, operation] as const,
  ),
);
/** The operations that run the plugin's code, and so spend `screen-calls`. */
const RATED = EVERY.filter(([, operation]) => operation !== "views.get");

const setup = async (guards?: Record<string, number>) => {
  const sqlite = template.copy();
  seedPeople(sqlite);
  sqlite
    .prepare(
      `INSERT INTO projects (id, owner_user_id, name, created_at, updated_at, workspace_id)
       VALUES (?, 'usr_ben', 'api', 1, 1, 'org_acme')`,
    )
    .run(PROJECT);
  sqlite
    .prepare(
      `INSERT INTO threads (id, project_id, owner_user_id, created_at, updated_at)
       VALUES (?, ?, 'usr_ben', 1, 1)`,
    )
    .run(THREAD, PROJECT);
  const db = sqliteD1(sqlite);
  const r2 = memoryBucket();
  const installed = await pluginService(db, r2.bucket, {
    objects: true,
  }).install(
    ACME,
    await screenPackage(
      [
        { name: "web/oncall.js", content: "export {};\n" },
        {
          name: "views/dashboard.json",
          content: JSON.stringify({
            title: "Watch",
            parts: [{ type: "text", bind: "note" }],
          }),
        },
      ],
      {
        exports: ["incident_action"],
        extension: {
          views: [
            { id: "dashboard", title: "Watch", file: "views/dashboard.json" },
            {
              id: "oncall",
              title: "On-call schedule",
              module: "web/oncall.js",
            },
          ],
          objects: [
            {
              name: "Room",
              export: "Room",
              access: "thread",
              methods: [{ name: "members", web: true, writes: false }],
            },
          ],
        },
      },
    ),
    "usr_ada",
  );
  const bindings = {
    DB: db,
    DX_STORAGE: r2.bucket,
    DX_ENV: "local",
    DX_AUTH_URL: ORIGIN,
    DX_AUTH_TRUSTED_ORIGINS: ORIGIN,
    BETTER_AUTH_SECRET: "call-checks-secret-0000000000000000",
    ...(guards === undefined
      ? {}
      : { DX_PLUGIN_GUARDS: JSON.stringify(guards) }),
  } as unknown as Bindings;
  const call = (
    form: Form,
    operation: Operation,
    options: {
      readonly user?: string;
      readonly credential?: Credential;
      readonly headers?: Record<string, string | undefined>;
      readonly body?: unknown;
    } = {},
  ) => {
    const user = options.user ?? "usr_ben";
    const set = CREDENTIALS[options.credential ?? "session"](user);
    const app = new Hono<AppEnv>()
      .use(async (context, next) => {
        context.set("requestId", "req_checks");
        context.set("principal", set.principal as never);
        if ("browserSession" in set)
          context.set("browserSession", set.browserSession as never);
        await next();
      })
      .route("/v1/plugins", pluginScreenCallRoutes)
      .route("/v1/threads", pluginThreadScreenCallRoutes);
    // What a screen's SDK sends from its frame on dx's origin.
    const headers = Object.fromEntries(
      Object.entries({
        "content-type": "application/json",
        origin: ORIGIN,
        "sec-fetch-site": "same-origin",
        [SCREEN_CALL_HEADER]: "1",
        ...options.headers,
      }).filter((entry): entry is [string, string] => entry[1] !== undefined),
    );
    return app.request(
      `${ORIGIN}${FORMS[form](installed.id, operation)}`,
      {
        method: "POST",
        headers,
        body: JSON.stringify(options.body ?? OPERATIONS[operation].body),
      },
      bindings,
    );
  };
  return { sqlite, db, bindings, installId: installed.id, call };
};

const answer = async (response: Response | Promise<Response>) => {
  const settled = await response;
  return {
    status: settled.status,
    body: (await settled.json()) as {
      result?: unknown;
      data?: { code?: string; message?: string };
    },
  };
};

/** Rows inserted, updated, or deleted on the connection so far. */
const rowsWritten = (sqlite: DatabaseSync) =>
  Number(
    (sqlite.prepare("SELECT total_changes() AS n").get() as { n: number }).n,
  );

describe.each(EVERY)(
  "the screen call route's checks: %s form, %s",
  (form, operation) => {
    it("runs a screen's call from the signed-in browser on dx's origin", async () => {
      const { call } = await setup();
      expect(await answer(call(form, operation))).toEqual({
        status: 200,
        body: { result: OPERATIONS[operation].result },
      });
      const ranName = OPERATIONS[operation].ran;
      expect(ran).toEqual(
        ranName === undefined
          ? []
          : [{ op: operation, what: ranName, owner: "usr_ben" }],
      );
    });

    it("is session only: refuses a personal API token and an external application", async () => {
      const { call } = await setup();
      for (const credential of ["apiToken", "application"] as const) {
        const refused = await answer(call(form, operation, { credential }));
        expect(refused.status, credential).toBe(403);
        expect(refused.body.data?.code, credential).toBe("not_granted");
        expect(refused.body.data?.message, credential).toContain(
          "signed-in browser",
        );
      }
      expect(ran).toEqual([]);
    });

    it("checks the origin: refuses another origin, a missing one, and a cross-site request", async () => {
      const { call } = await setup();
      for (const headers of [
        { origin: "https://evil.example" },
        { origin: undefined },
        { origin: "null" },
        { "sec-fetch-site": "cross-site" },
        { "sec-fetch-site": "same-site" },
        { "sec-fetch-site": undefined },
      ]) {
        const refused = await answer(call(form, operation, { headers }));
        expect(refused.status, JSON.stringify(headers)).toBe(403);
        expect(refused.body.data?.code, JSON.stringify(headers)).toBe(
          "not_granted",
        );
        expect(refused.body.data?.message, JSON.stringify(headers)).toContain(
          "dx's own origin",
        );
      }
      expect(ran).toEqual([]);
    });

    it("checks for CSRF: refuses a call without the screen header or as a form", async () => {
      const { call } = await setup();
      for (const headers of [
        { [SCREEN_CALL_HEADER]: undefined },
        { [SCREEN_CALL_HEADER]: "0" },
        { "content-type": "application/x-www-form-urlencoded" },
        { "content-type": "text/plain" },
      ]) {
        const refused = await answer(call(form, operation, { headers }));
        expect(refused.status, JSON.stringify(headers)).toBe(403);
        expect(refused.body.data?.code, JSON.stringify(headers)).toBe(
          "not_granted",
        );
        expect(refused.body.data?.message, JSON.stringify(headers)).toContain(
          SCREEN_CALL_HEADER,
        );
      }
      expect(ran).toEqual([]);
    });
  },
);

describe.each(RATED)(
  "the screen-calls rate: %s form, %s",
  (form, operation) => {
    it("limits a person's calls to an install per minute, by the guard an operator sets", async () => {
      const { call } = await setup({ "web.callsPerMinute": 2 });
      expect((await call(form, operation)).status).toBe(200);
      expect((await call(form, operation)).status).toBe(200);
      const refused = await answer(call(form, operation));
      expect(refused.status).toBe(429);
      expect(refused.body.data?.code).toBe("rate_limited");
      expect(refused.body.data?.message).toContain("2 times a minute");
      expect(refused.body.data?.message).toContain("web.callsPerMinute");
      // Per person: Ada's screen still calls while Ben's is refused. Ada
      // reaches the install from a page; Ben's Thread is not hers to open.
      expect((await call("page", operation, { user: "usr_ada" })).status).toBe(
        200,
      );
      expect(ran.map(({ owner }) => owner)).toEqual([
        "usr_ben",
        "usr_ben",
        "usr_ada",
      ]);
    });

    it("counts a call that fails toward the rate, so a screen retrying a call that throws is refused", async () => {
      const { call } = await setup({ "web.callsPerMinute": 2 });
      failing.throws = true;
      expect((await call(form, operation)).status).toBe(502);
      expect((await call(form, operation)).status).toBe(502);
      expect((await answer(call(form, operation))).body.data?.code).toBe(
        "rate_limited",
      );
      // The refused try ran nothing.
      expect(ran).toHaveLength(2);
    });
  },
);

describe("the screen-calls rate across forms and operations", () => {
  it("is one budget per person and install: switching form or operation does not escape it", async () => {
    const { call } = await setup({ "web.callsPerMinute": 3 });
    expect((await call("page", "exports.call")).status).toBe(200);
    expect((await call("thread", "objects.call")).status).toBe(200);
    expect((await call("thread", "exports.call")).status).toBe(200);
    for (const [form, operation] of RATED)
      expect(
        (await answer(call(form, operation))).body.data?.code,
        `${form} ${operation}`,
      ).toBe("rate_limited");
    // views.get reads published state and runs none of the plugin's code:
    // it spends nothing, and a full budget does not refuse it.
    expect((await call("page", "views.get")).status).toBe(200);
    expect((await call("thread", "views.get")).status).toBe(200);
    expect(ran).toHaveLength(3);
  });

  it("counts a function the plugin does not export", async () => {
    const { call } = await setup({ "web.callsPerMinute": 2 });
    const body = { fn: "nope" };
    expect((await call("page", "exports.call", { body })).status).toBe(404);
    expect((await call("thread", "exports.call", { body })).status).toBe(404);
    expect(
      (await answer(call("page", "exports.call", { body }))).body.data?.code,
    ).toBe("rate_limited");
  });

  it("leaves the plugin's own calls to its objects outside the screen's budget", async () => {
    const { db, bindings, installId } = await setup({
      "web.callsPerMinute": 1,
    });
    const install = await findOwnerCodePluginInstall(db, "usr_ada", installId);
    if (install === undefined) throw new Error("No install.");
    // The plugin's Worker code calling the same object three times, past a
    // screen's budget of one.
    for (let index = 0; index < 3; index += 1) {
      const answered = await dispatchPluginOperation(
        {
          runtime: "worker",
          install,
          grants: screenGrants(install),
          input: "strict",
          db,
          bindings,
          threads: undefined as never,
          actor: { ownerUserId: "usr_ada", requestId: `req_${index}` },
        },
        "objects.call",
        OPERATIONS["objects.call"].body,
      );
      expect(answered).toEqual({ value: { members: [] } });
    }
    expect(ran.map(({ owner }) => owner)).toEqual([
      "the plugin",
      "the plugin",
      "the plugin",
    ]);
  });
});

describe("what a screen's call writes", () => {
  it("writes the call's audit row and its rate row, and nothing else", async () => {
    const { sqlite, call } = await setup();
    const before = rowsWritten(sqlite);
    expect((await call("page", "exports.call")).status).toBe(200);
    // The audit row, written once before the function runs, and the rate's
    // row: one more than before the rate (wiki/plugin-screens-design.md).
    expect(rowsWritten(sqlite) - before).toBe(2);
    const tables = sqlite
      .prepare(
        `SELECT 'audit' AS kind, action AS name FROM plugin_audit
         UNION ALL SELECT 'rate', rate FROM plugin_rate_admission`,
      )
      .all();
    expect(tables).toEqual([
      { kind: "audit", name: "screen.call" },
      { kind: "rate", name: "screen-calls" },
    ]);
  });
});
