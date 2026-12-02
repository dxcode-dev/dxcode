import { env } from "cloudflare:test";
import {
  type ProjectId,
  ProjectRepository,
  ThreadRepository,
  type UserId,
} from "@dx/domain";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "../../src/app.js";
import type { Bindings } from "../../src/http/types.js";
import { TEST_CONFIG_ENCRYPTION_KEYS } from "../../src/testing/bindings.js";
import { project, thread } from "./fixtures.js";
import { runRepositories } from "./runtime.js";

/**
 * A D1 outage answers 503 PERSISTENCE_UNAVAILABLE with Retry-After, not a
 * generic 500 (G1, production 2026-12-01). D1 already retries read-only
 * queries up to twice itself, which is why a failed read took 15-40 s in
 * production; Core adds no retry, so an outage costs no extra wait.
 *
 * The fault is injected only at the D1 binding, with the exact messages
 * production logged; Better Auth, routing, middleware, and the error handler
 * are the real ones. Ways this could fail, each checked:
 * - Better Auth turns a failed session read into `APIError: Failed to get
 *   session` and drops the cause, so it still answers 500;
 * - a raw `D1_ERROR` thrown by a route (feedback widget script) or a typed
 *   `PersistenceUnavailable` wrapping one (Thread authorization) still
 *   answers 500;
 * - a missing or unknown session answers 503 instead of 401;
 * - a real bug in a query (`no such table`) is hidden as 503 instead of 500;
 * - the change retries and doubles the wait of a slow failure.
 */

const origin = "http://dx.test";
const PRODUCTION_FAILURES = {
  networkLost: "D1_ERROR: Network connection lost.",
  internal: "D1_ERROR: internal error; reference = cmfdr12c3q7knvi4uvmvpbop",
  bug: "D1_ERROR: no such table: missing_table: SQLITE_ERROR",
} as const;

interface Fault {
  readonly sql: RegExp;
  readonly message: string;
  readonly delayMs?: number;
}

let fault: Fault | undefined;
let faultHits = 0;

const failIfFaulted = async (query: string) => {
  if (fault === undefined || !fault.sql.test(query)) return;
  faultHits += 1;
  if (fault.delayMs !== undefined)
    await new Promise((resolve) => setTimeout(resolve, fault?.delayMs));
  throw new Error(fault.message);
};

/** Each wrapped statement's real statement and SQL, for batches. */
const real = new WeakMap<
  object,
  { readonly statement: D1PreparedStatement; readonly query: string }
>();

/** The real statement, failing its reads and writes while `fault` matches. */
const faultyStatement = (
  statement: D1PreparedStatement,
  query: string,
): D1PreparedStatement => {
  const wrapped = {
    bind: (...values: unknown[]) =>
      faultyStatement(statement.bind(...values), query),
    first: async (column?: string) => {
      await failIfFaulted(query);
      return column === undefined ? statement.first() : statement.first(column);
    },
    all: async () => {
      await failIfFaulted(query);
      return statement.all();
    },
    run: async () => {
      await failIfFaulted(query);
      return statement.run();
    },
    raw: async (options?: { columnNames?: boolean }) => {
      await failIfFaulted(query);
      return options?.columnNames === true
        ? statement.raw({ columnNames: true })
        : statement.raw();
    },
  } as unknown as D1PreparedStatement;
  real.set(wrapped, { statement, query });
  return wrapped;
};

type Preparer = Pick<D1Database, "prepare" | "batch">;

const faultyPreparer = <T extends Preparer>(target: T) => ({
  prepare: (query: string) => faultyStatement(target.prepare(query), query),
  batch: async <R>(statements: D1PreparedStatement[]) => {
    for (const statement of statements)
      await failIfFaulted(real.get(statement)?.query ?? "");
    return target.batch<R>(
      statements.map(
        (statement) => real.get(statement)?.statement ?? statement,
      ),
    );
  },
});

/** env.DB with every session and the bare binding failing while `fault` matches. */
const faultyDatabase = (db: D1Database): D1Database =>
  ({
    ...faultyPreparer(db),
    exec: (query: string) => db.exec(query),
    dump: () => db.dump(),
    withSession: (constraint?: D1SessionBookmark | D1SessionConstraint) => {
      const session = db.withSession(constraint);
      return {
        ...faultyPreparer(session),
        getBookmark: () => session.getBookmark(),
      };
    },
  }) as unknown as D1Database;

const bindings = {
  DB: faultyDatabase(env.DB),
  LOADER: env.LOADER,
  REALTIME_HUB: env.REALTIME_HUB,
  DX_ENV: "local",
  DX_AUTH_URL: origin,
  DX_AUTH_TRUSTED_ORIGINS: origin,
  DX_CONFIG_ENCRYPTION_KEYS: TEST_CONFIG_ENCRYPTION_KEYS,
  BETTER_AUTH_SECRET: "d1-outage-responses-secret-0000000000",
} as unknown as Bindings;

let signups = 0;
const signIn = async () => {
  signups += 1;
  const email = `d1-outage-${signups}@example.test`;
  const response = await app.request(
    "/api/auth/sign-up/email",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        "cf-connecting-ip": `192.0.2.${signups + 120}`,
      },
      body: JSON.stringify({
        name: "D1 Outage",
        email,
        password: "d1-outage-password-123",
      }),
    },
    bindings,
  );
  expect(response.status).toBe(200);
  const cookie = response.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
  const userId = (await env.DB.prepare('SELECT id FROM "user" WHERE email = ?')
    .bind(email)
    .first<string>("id")) as UserId;
  const n = String(3_100 + signups).padStart(12, "0");
  const projectId = `prj_00000000-0000-4000-8000-${n}` as ProjectId;
  const threadId = `thr_00000000-0000-4000-9000-${n}`;
  await runRepositories(
    Effect.gen(function* () {
      yield* (yield* ProjectRepository).insert(
        project(projectId, userId, "Outage"),
      );
      yield* (yield* ThreadRepository).insert(
        thread(threadId, projectId, userId),
      );
    }),
  );
  return { cookie, threadId };
};

interface Observation {
  readonly status: number;
  readonly code: unknown;
  readonly retryAfter: string | null;
  readonly ms: number;
  readonly faultHits: number;
  readonly logged: ReadonlyArray<string>;
}

let logged: string[] = [];

/** One request through the real app, with what it answered and logged. */
const observe = async (
  name: string,
  path: string,
  cookie: string | undefined,
  injected?: Fault,
): Promise<Observation> => {
  fault = injected;
  faultHits = 0;
  logged = [];
  const started = performance.now();
  const response = await app.request(
    path,
    { headers: cookie === undefined ? { origin } : { cookie, origin } },
    bindings,
  );
  const ms = Math.round(performance.now() - started);
  fault = undefined;
  const text = await response.text();
  let code: unknown;
  try {
    code = (JSON.parse(text) as { data?: { code?: unknown } }).data?.code;
  } catch {
    code = undefined;
  }
  const observation = {
    status: response.status,
    code,
    retryAfter: response.headers.get("retry-after"),
    ms,
    faultHits,
    logged: logged.filter((line) =>
      /request_failed|persistence_unavailable/.test(line),
    ),
  };
  // One line per case, for the before/after proof report.
  cases?.push({ name, ...observation });
  return observation;
};

const capture =
  (level: string) =>
  (...args: unknown[]) => {
    logged.push(
      `${level} ${args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" ")}`,
    );
  };

// Each case's observation lands in the test's meta: `--reporter=json` keeps it.
let cases: Array<{ name: string } & Observation> | undefined;

beforeEach((context) => {
  cases = [];
  (context.task.meta as { cases?: unknown }).cases = cases;
  vi.spyOn(console, "error").mockImplementation(capture("error"));
  vi.spyOn(console, "warn").mockImplementation(capture("warn"));
});
afterEach(() => {
  vi.restoreAllMocks();
  fault = undefined;
});

const SESSION_READ = /\bfrom\s+"?session"?/i;
const unavailable = (observation: Observation) => {
  expect(observation.faultHits).toBeGreaterThan(0);
  expect(observation).toMatchObject({
    status: 503,
    code: "PERSISTENCE_UNAVAILABLE",
  });
  expect(Number(observation.retryAfter)).toBeGreaterThan(0);
  // A known infrastructure failure is a warning, not an unhandled error,
  // and it names D1's own message even where the thrown error drops it.
  expect(
    observation.logged.some(
      (line) => line.startsWith("warn ") && line.includes("D1_ERROR: "),
    ),
  ).toBe(true);
  expect(
    observation.logged.some((line) => line.includes("request_failed")),
  ).toBe(false);
};

describe("a D1 outage answers 503 with Retry-After", () => {
  it("answers 503 when the session read fails, on every signed-in route production saw fail", async () => {
    const { cookie, threadId } = await signIn();
    const observations: Observation[] = [];
    for (const [name, path] of [
      ["threads", "/v1/threads"],
      ["thread", `/v1/threads/${threadId}`],
      ["notifications", "/v1/notifications"],
      ["spaces", "/v1/spaces"],
      ["feedback-widget-settings", "/v1/settings/personal/feedback-widget"],
      // The transcript poll: most of production's 500s (09:18, 10:24, 16:53).
      ["agent-updates", `/v1/agents/dx/${threadId}?view=updates`],
    ] as const)
      observations.push(
        await observe(`session-network-lost:${name}`, path, cookie, {
          sql: SESSION_READ,
          message: PRODUCTION_FAILURES.networkLost,
        }),
      );
    observations.push(
      await observe("session-internal-error:threads", "/v1/threads", cookie, {
        sql: SESSION_READ,
        message: PRODUCTION_FAILURES.internal,
      }),
    );
    for (const observation of observations) unavailable(observation);
  });

  it("answers 503 when a route's own read fails after sign-in", async () => {
    const { cookie, threadId } = await signIn();
    // Thread authorization reads the Thread: a typed PersistenceUnavailable,
    // as production's 17:26:33 burst failed /automations, /disk, and the
    // agent history in the same millisecond.
    const threadReads: Observation[] = [];
    for (const [name, path] of [
      ["automations", `/v1/threads/${threadId}/automations`],
      ["disk", `/v1/threads/${threadId}/disk`],
      ["agent-history", `/v1/agents/dx/${threadId}?view=history`],
    ] as const)
      threadReads.push(
        await observe(`thread-read-network-lost:${name}`, path, cookie, {
          sql: /\bfrom\s+threads\b/i,
          message: PRODUCTION_FAILURES.networkLost,
        }),
      );
    // A public route that reads D1 directly: the raw D1_ERROR.
    const widgetRead = await observe(
      "widget-read-internal-error:script",
      "/api/feedback-widget/fbw_jjtvh336wluvbiidq2pmb7z7.js",
      undefined,
      { sql: /feedback/i, message: PRODUCTION_FAILURES.internal },
    );
    for (const observation of threadReads) unavailable(observation);
    unavailable(widgetRead);
  });

  it("adds no retry: a slow failure costs its own wait once", async () => {
    const { cookie } = await signIn();
    const slow = await observe(
      "session-slow-failure:threads",
      "/v1/threads",
      cookie,
      {
        sql: SESSION_READ,
        message: PRODUCTION_FAILURES.networkLost,
        delayMs: 1_500,
      },
    );
    unavailable(slow);
    expect(slow.faultHits).toBe(1);
    expect(slow.ms).toBeLessThan(2_900);
  });

  it("controls: healthy D1, no session, an unknown session, and a real query bug keep their answers", async () => {
    const { cookie, threadId } = await signIn();
    for (const [name, path] of [
      ["threads", "/v1/threads"],
      ["thread", `/v1/threads/${threadId}`],
      ["notifications", "/v1/notifications"],
      ["spaces", "/v1/spaces"],
    ] as const) {
      const healthy = await observe(`control-healthy:${name}`, path, cookie);
      expect(healthy.status).toBe(200);
      expect(healthy.retryAfter).toBeNull();
    }
    expect(
      (await observe("control-no-cookie:threads", "/v1/threads", undefined))
        .status,
    ).toBe(401);
    expect(
      (
        await observe(
          "control-unknown-session:threads",
          "/v1/threads",
          "better-auth.session_token=unknown.session",
        )
      ).status,
    ).toBe(401);
    const bug = await observe(
      "control-query-bug:threads",
      "/v1/threads",
      cookie,
      {
        sql: SESSION_READ,
        message: PRODUCTION_FAILURES.bug,
      },
    );
    expect(bug.faultHits).toBeGreaterThan(0);
    expect(bug).toMatchObject({ status: 500, code: "INTERNAL_SERVER_ERROR" });
    expect(bug.retryAfter).toBeNull();
    expect(
      bug.logged.some(
        (line) =>
          line.includes("request_failed") &&
          line.includes(PRODUCTION_FAILURES.bug),
      ),
    ).toBe(true);
  });
});
