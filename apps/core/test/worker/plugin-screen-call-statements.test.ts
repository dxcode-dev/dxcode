import { env } from "cloudflare:test";
import type { UserId } from "@dx/domain";
import { SCREEN_CALL_HEADER } from "@dxcode/plugin/web/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import app from "../../src/app.js";
import type { Bindings } from "../../src/http/types.js";
import { statementShape } from "../../src/observability/boundaries.js";
import { pluginScreenCallRoutes } from "../../src/plugins/screens/call-routes.js";
import {
  TEST_CONFIG_ENCRYPTION_KEYS,
  TEST_RUNNER_PROFILE_CATALOG,
} from "../../src/testing/bindings.js";
import { countD1Calls, type D1Call } from "./d1-call-counter.js";
import { install } from "./plugin-code-fixture.js";

/**
 * Every D1 statement one plugin screen call makes, through the whole app as
 * a browser sends it: Core's real session check, the install lookup, the
 * rate admission, the audit, the operation, and whatever the app's
 * middleware adds on the way. Each statement is named as Core's trace names
 * it (`statementShape`: its keyword and first table), in the order they
 * start, split into those started before the answer came back (whether or
 * not the answer waited for them) and those started after it, in
 * `waitUntil`.
 *
 * This list is the guard the architecture verdict asks for (the plugin
 * screen-call speed work): a statement added to a screen call fails this
 * test until it is written here, where its cost is read.
 *
 * Ways the call could gain a statement unnoticed, each covered:
 * - middleware every `/v1/` request passes adds one (the live model
 *   catalog, `model_catalog_source`, read when the isolate is cold and once
 *   a minute after);
 * - the statement runs in `waitUntil`, so the answer's time hides it but the
 *   primary still pays for it;
 * - only the first call of an isolate makes it, or only a warm one.
 */

// Until screens turn on (build order item 4b, #3187), app.ts does not
// mount the call route; this mounts it as 4b does, behind every /v1/
// middleware the app registers, so the call passes all of it. Once app.ts
// mounts it, this does nothing.
if (
  !app.routes.some(
    ({ path }) => path === "/v1/plugins/:installId/calls/:operation",
  )
)
  app.route("/v1/plugins", pluginScreenCallRoutes);

const origin = "https://dx.test";
const counter = countD1Calls(env.DB);
const bindings = {
  DB: counter.db,
  LOADER: (env as unknown as { LOADER: WorkerLoader }).LOADER,
  PLUGIN_OBJECT_HOST: (env as unknown as { PLUGIN_OBJECT_HOST: unknown })
    .PLUGIN_OBJECT_HOST,
  DX_ENV: "local",
  DX_RUNTIME_MODE: "local",
  DX_AUTH_URL: origin,
  DX_AUTH_TRUSTED_ORIGINS: origin,
  BETTER_AUTH_SECRET: "screen-call-statements-secret-000000",
  DX_RUNNER_PROFILE_CATALOG: TEST_RUNNER_PROFILE_CATALOG,
  DX_CONFIG_ENCRYPTION_KEYS: TEST_CONFIG_ENCRYPTION_KEYS,
  DX_STORAGE: env.DX_STORAGE,
  REALTIME_HUB: env.REALTIME_HUB,
} as unknown as Bindings;

/** A plugin with a frame screen, an empty export, and a view. */
const probe = {
  name: "speed-probe",
  block: {
    views: [
      {
        id: "probe",
        title: "Probe",
        file: "views/probe.json",
        show: ["page"],
      },
      {
        id: "screen",
        title: "Probe screen",
        module: "web/probe.js",
        mode: "frame",
        show: ["page"],
      },
    ],
    exports: [{ name: "noop", description: "Answers at once." }],
  },
  code: `export default (dx) => {
  dx.expose({ noop: async () => ({ ok: true }) });
};`,
  files: [
    {
      name: "views/probe.json",
      content: JSON.stringify({
        title: "Probe",
        state: { n: 1 },
        parts: [{ type: "stat", label: "n", bind: "n", format: "number" }],
      }),
    },
    { name: "web/probe.js", content: "export default {};\n" },
  ],
};

interface Person {
  readonly cookie: string;
  readonly userId: UserId;
}

const signUp = async (name: string): Promise<Person> => {
  const email = `${name}-${crypto.randomUUID()}@example.com`;
  const response = await app.request(
    "/api/auth/sign-up/email",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        "cf-connecting-ip": "192.0.2.10",
      },
      body: JSON.stringify({ name, email, password: `${name}-password-123` }),
    },
    bindings,
  );
  expect(response.status).toBe(200);
  const cookie = response.headers
    .getSetCookie()
    .map((line) => line.split(";", 1)[0] ?? "")
    .join("; ");
  const user = await env.DB.prepare('SELECT id FROM "user" WHERE email = ?')
    .bind(email)
    .first<{ id: UserId }>();
  if (user === null) throw new Error("Expected the user.");
  return { cookie, userId: user.id };
};

/** `select session_revocation`; a batch names each of its statements. */
const named = (calls: ReadonlyArray<D1Call>) =>
  calls.flatMap((call) =>
    call.sql.map((sql) => {
      const shape = statementShape(sql);
      return `${call.method === "batch" ? "batch " : ""}${shape.operation} ${shape.table ?? "?"}`;
    }),
  );

/** One screen call as the screen SDK sends it, its statements counted. */
const screenCall = async (
  person: Person,
  installId: string,
  operation: string,
  body: unknown,
) => {
  const pending: Array<Promise<unknown>> = [];
  counter.reset();
  const response = await app.request(
    `${origin}/v1/plugins/${installId}/calls/${operation}`,
    {
      method: "POST",
      headers: {
        cookie: person.cookie,
        origin,
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
        [SCREEN_CALL_HEADER]: "1",
      },
      body: JSON.stringify(body),
    },
    bindings,
    {
      waitUntil: (promise: Promise<unknown>) => {
        pending.push(promise);
      },
      passThroughOnException: () => {},
      props: {},
    } as unknown as ExecutionContext,
  );
  const json = await response.json<{ result?: unknown }>();
  const beforeAnswer = named(counter.calls);
  const answered = counter.calls.length;
  await Promise.allSettled(pending);
  // waitUntil work may start more waitUntil work; settle it all.
  while (pending.length > 0) await Promise.allSettled(pending.splice(0));
  return {
    status: response.status,
    result: json.result,
    beforeAnswer,
    afterAnswer: named(counter.calls.slice(answered)),
  };
};

afterEach(() => {
  vi.useRealTimers();
});

/** Moves this isolate's clock a minute on: every per-isolate cache is due. */
const aMinuteLater = () => vi.setSystemTime(Date.now() + 61_000);

describe("the D1 statements of one plugin screen call", () => {
  it("are exactly these, and none reads model_catalog_source", async () => {
    // Date only, and it stands still unless moved, so whether a cache is
    // due is decided here, not by how fast the test runs.
    vi.useFakeTimers({ toFake: ["Date"] });
    const ada = await signUp("ada");
    const installId = await install(
      probe,
      { scope: "personal", id: ada.userId },
      ada.userId,
    );
    const view = () =>
      screenCall(ada, installId, "views.get", { viewId: "probe", path: "" });
    const noop = () =>
      screenCall(ada, installId, "exports.call", { fn: "noop" });

    const seen: Record<string, Awaited<ReturnType<typeof screenCall>>> = {};
    // The isolate's first /v1/ request; sign-up read the session view, so
    // move past it.
    aMinuteLater();
    seen["views.get, the isolate's first request"] = await view();
    aMinuteLater();
    seen["views.get, a minute later"] = await view();
    seen["views.get, at once again"] = await view();
    aMinuteLater();
    seen["exports.call, the isolate's first run of the plugin"] = await noop();
    aMinuteLater();
    seen["exports.call, a minute later"] = await noop();
    seen["exports.call, at once again"] = await noop();

    for (const [label, call] of Object.entries(seen))
      expect(call.status, label).toBe(200);
    expect(seen["exports.call, at once again"]?.result).toEqual({ ok: true });

    const statements = Object.fromEntries(
      Object.entries(seen).map(([label, { beforeAnswer, afterAnswer }]) => [
        label,
        { beforeAnswer, afterAnswer },
      ]),
    );
    // Named as Core's trace names them. `with owner` is the install lookup
    // (personInstall); `select user` is ctx.caller's name; the session
    // check reads `session_revocation` once its 5 s view is due.
    expect(statements).toEqual({
      "views.get, the isolate's first request": {
        beforeAnswer: [
          "select session_revocation",
          "with owner",
          "select plugin_view_state",
        ],
        afterAnswer: [],
      },
      "views.get, a minute later": {
        beforeAnswer: [
          "select session_revocation",
          "with owner",
          "select plugin_view_state",
        ],
        afterAnswer: [],
      },
      "views.get, at once again": {
        beforeAnswer: ["with owner", "select plugin_view_state"],
        afterAnswer: [],
      },
      "exports.call, the isolate's first run of the plugin": {
        beforeAnswer: [
          "select session_revocation",
          "with owner",
          "batch insert plugin_rate_admission",
          "insert plugin_audit",
          "select user",
          "select trusted_plugin_file",
        ],
        afterAnswer: [],
      },
      "exports.call, a minute later": {
        beforeAnswer: [
          "select session_revocation",
          "with owner",
          "batch insert plugin_rate_admission",
          "insert plugin_audit",
          "select user",
        ],
        afterAnswer: [],
      },
      "exports.call, at once again": {
        beforeAnswer: [
          "with owner",
          "batch insert plugin_rate_admission",
          "insert plugin_audit",
          "select user",
        ],
        afterAnswer: [],
      },
    });
    for (const [label, { beforeAnswer, afterAnswer }] of Object.entries(
      statements,
    ))
      expect([...beforeAnswer, ...afterAnswer], label).not.toContain(
        "select model_catalog_source",
      );
  });
});
