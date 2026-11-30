import { env } from "cloudflare:test";
import { ProjectRepository, ThreadRepository, type UserId } from "@dx/domain";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import app from "../../src/app.js";
import type { Bindings } from "../../src/http/types.js";
import {
  TEST_CONFIG_ENCRYPTION_KEYS,
  TEST_RUNNER_PROFILE_CATALOG,
} from "../../src/testing/bindings.js";
import { countD1Calls, summarizeD1Calls } from "./d1-call-counter.js";
import { project, thread } from "./fixtures.js";
import { runRepositories } from "./runtime.js";

/**
 * Every Artifacts API route, through the whole app as a browser calls it:
 * its D1 round trips while Artifacts is on (the second call of each, once
 * the isolate is warm), and, on a deployment with bundled plugins, its
 * refusal while the person's workspace has Artifacts off.
 *
 * Ways the switch could go wrong: a route still answers with data, or
 * changes data, while off; the check costs a D1 round trip of its own; a
 * route refuses another workspace's artifacts; turning Artifacts back on
 * leaves a route refusing.
 *
 * The "while on" part runs unchanged on main, so its counts compare:
 * DX_RECORD_D1_CALLS=<name> (with -u) writes
 * artifacts/artifact-api-d1-calls/<name>.json.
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
  BETTER_AUTH_SECRET: "artifact-api-d1-secret-0000000000000",
  DX_RUNNER_PROFILE_CATALOG: TEST_RUNNER_PROFILE_CATALOG,
  DX_CONFIG_ENCRYPTION_KEYS: TEST_CONFIG_ENCRYPTION_KEYS,
  DX_STORAGE: env.DX_STORAGE,
  REALTIME_HUB: env.REALTIME_HUB,
};

let signups = 0;

interface Person {
  readonly cookie: string;
  readonly userId: UserId;
}

const request = async (
  person: Person,
  method: string,
  path: string,
  body?: unknown,
) => {
  const pending: Array<Promise<unknown>> = [];
  counter.reset();
  const response = await app.request(
    path,
    {
      method,
      headers: {
        origin,
        cookie: person.cookie,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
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
  // Counted to the response; waitUntil work does not delay it.
  const calls = [...counter.calls];
  const text = await response.text();
  await Promise.allSettled(pending);
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return {
    status: response.status,
    // biome-ignore lint/suspicious/noExplicitAny: shapes are asserted below.
    body: json as any,
    roundTrips: summarizeD1Calls(calls).roundTrips,
  };
};

const signUp = async (name: string): Promise<Person> => {
  const email = `${name}-${crypto.randomUUID()}@example.com`;
  const response = await app.request(
    "/api/auth/sign-up/email",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        "cf-connecting-ip": `192.0.2.${++signups}`,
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

interface Setup {
  readonly person: Person;
  readonly slug: string;
  readonly threadId: string;
  readonly spaceId: string;
  readonly artifactId: string;
  readonly standaloneId: string;
  readonly folderId: string;
}

/** A person in a workspace of their own, with a Thread, artifacts, a folder. */
const setUp = async (name: string, n: number): Promise<Setup> => {
  const person = await signUp(name);
  const slug = `${name}-${n}`;
  const workspace = await request(person, "POST", "/v1/settings/workspaces", {
    displayName: `${name} team`,
    shortName: slug,
  });
  expect(workspace.status).toBe(201);
  const projectId = `prj_00000000-0000-4000-8000-00000000c${String(n).padStart(3, "0")}`;
  const threadId = `thr_00000000-0000-4000-8000-00000000c${String(n).padStart(3, "0")}`;
  const spaceId = `thr_00000000-0000-4000-8000-00000000d${String(n).padStart(3, "0")}`;
  await runRepositories(
    Effect.gen(function* () {
      yield* (yield* ProjectRepository).insert(
        project(projectId, person.userId, `${name} project`),
      );
      const threads = yield* ThreadRepository;
      yield* threads.insert(
        thread(threadId, projectId as never, person.userId),
      );
      yield* threads.insert(thread(spaceId, projectId as never, person.userId));
    }),
  );
  await env.DB.prepare("UPDATE threads SET kind = 'space' WHERE id = ?")
    .bind(spaceId)
    .run();
  const created = await request(
    person,
    "POST",
    `/v1/threads/${threadId}/artifacts`,
    { title: "Plan", markdown: "- [ ] Turn Artifacts off\n" },
  );
  expect(created.status).toBe(201);
  const inSpace = await request(
    person,
    "POST",
    `/v1/threads/${spaceId}/artifacts`,
    { title: "Space notes", markdown: "Notes" },
  );
  expect(inSpace.status).toBe(201);
  const standalone = await request(person, "POST", "/v1/artifacts", {
    title: "Standalone",
    markdown: "Standalone body",
  });
  expect(standalone.status).toBe(201);
  const folder = await request(person, "POST", "/v1/artifacts/folders", {
    name: "Plans",
  });
  expect(folder.status).toBe(201);
  return {
    person,
    slug,
    threadId,
    spaceId,
    artifactId: created.body.data.artifact.id,
    standaloneId: standalone.body.data.item.id,
    folderId: folder.body.data.folder.id,
  };
};

interface Route {
  readonly family: string;
  readonly name: string;
  readonly call: (setup: Setup) => Promise<Awaited<ReturnType<typeof request>>>;
}

let names = 0;
const fresh = () => `Folder ${++names}`;

/** Every Artifacts route, each as a person calls it. */
const ROUTES: ReadonlyArray<Route> = [
  {
    family: "thread artifacts",
    name: "GET /v1/threads/:id/artifacts",
    call: (s) =>
      request(s.person, "GET", `/v1/threads/${s.threadId}/artifacts`),
  },
  {
    family: "thread artifacts",
    name: "POST /v1/threads/:id/artifacts",
    call: (s) =>
      request(s.person, "POST", `/v1/threads/${s.threadId}/artifacts`, {
        title: "Another",
        markdown: "Body",
      }),
  },
  {
    family: "thread artifacts",
    name: "GET /v1/threads/:id/artifacts/:artifactId",
    call: (s) =>
      request(
        s.person,
        "GET",
        `/v1/threads/${s.threadId}/artifacts/${s.artifactId}`,
      ),
  },
  {
    family: "thread artifacts",
    name: "PUT /v1/threads/:id/artifacts/:artifactId",
    call: (s) =>
      request(
        s.person,
        "PUT",
        `/v1/threads/${s.threadId}/artifacts/${s.artifactId}`,
        {
          baseRevision: 1,
          markdown: "- [x] Turn Artifacts off\n",
          force: true,
        },
      ),
  },
  {
    family: "revisions",
    name: "GET /v1/threads/:id/artifacts/:artifactId/revisions/1",
    call: (s) =>
      request(
        s.person,
        "GET",
        `/v1/threads/${s.threadId}/artifacts/${s.artifactId}/revisions/1`,
      ),
  },
  {
    family: "comments",
    name: "GET /v1/threads/:id/artifacts/:artifactId/comments",
    call: (s) =>
      request(
        s.person,
        "GET",
        `/v1/threads/${s.threadId}/artifacts/${s.artifactId}/comments`,
      ),
  },
  {
    family: "comments",
    name: "POST /v1/threads/:id/artifacts/:artifactId/comments",
    call: (s) =>
      request(
        s.person,
        "POST",
        `/v1/threads/${s.threadId}/artifacts/${s.artifactId}/comments`,
        { quote: "Turn Artifacts off", body: "Checking the switch." },
      ),
  },
  {
    family: "standalone",
    name: "GET /v1/standalone-artifacts/:id",
    call: (s) =>
      request(s.person, "GET", `/v1/standalone-artifacts/${s.standaloneId}`),
  },
  {
    family: "standalone",
    name: "PUT /v1/standalone-artifacts/:id",
    call: (s) =>
      request(s.person, "PUT", `/v1/standalone-artifacts/${s.standaloneId}`, {
        baseRevision: 1,
        markdown: "Edited",
        force: true,
      }),
  },
  {
    family: "revisions",
    name: "GET /v1/standalone-artifacts/:id/revisions/1",
    call: (s) =>
      request(
        s.person,
        "GET",
        `/v1/standalone-artifacts/${s.standaloneId}/revisions/1`,
      ),
  },
  {
    family: "comments",
    name: "GET /v1/standalone-artifacts/:id/comments",
    call: (s) =>
      request(
        s.person,
        "GET",
        `/v1/standalone-artifacts/${s.standaloneId}/comments`,
      ),
  },
  {
    family: "library",
    name: "GET /v1/artifacts",
    call: (s) => request(s.person, "GET", "/v1/artifacts"),
  },
  {
    family: "library",
    name: "POST /v1/artifacts",
    call: (s) =>
      request(s.person, "POST", "/v1/artifacts", {
        title: "Made in the library",
        markdown: "Body",
      }),
  },
  {
    family: "link previews",
    name: "GET /v1/artifacts/:id",
    call: (s) => request(s.person, "GET", `/v1/artifacts/${s.artifactId}`),
  },
  {
    family: "library",
    name: "PUT /v1/artifacts/:id/sharing",
    call: (s) =>
      request(s.person, "PUT", `/v1/artifacts/${s.standaloneId}/sharing`, {
        sharing: "view",
      }),
  },
  {
    family: "folders and pins",
    name: "PUT /v1/artifacts/:id/pin",
    call: (s) => request(s.person, "PUT", `/v1/artifacts/${s.artifactId}/pin`),
  },
  {
    family: "folders and pins",
    name: "DELETE /v1/artifacts/:id/pin",
    call: (s) =>
      request(s.person, "DELETE", `/v1/artifacts/${s.artifactId}/pin`),
  },
  {
    family: "folders and pins",
    name: "PUT /v1/artifacts/:id/folder",
    call: (s) =>
      request(s.person, "PUT", `/v1/artifacts/${s.artifactId}/folder`, {
        folderId: s.folderId,
      }),
  },
  {
    family: "folders and pins",
    name: "POST /v1/artifacts/folders",
    call: (s) =>
      request(s.person, "POST", "/v1/artifacts/folders", { name: fresh() }),
  },
  {
    family: "folders and pins",
    name: "PATCH /v1/artifacts/folders/:id",
    call: (s) =>
      request(s.person, "PATCH", `/v1/artifacts/folders/${s.folderId}`, {
        name: fresh(),
      }),
  },
  {
    family: "folders and pins",
    name: "DELETE /v1/artifacts/folders/:id",
    call: async (s) => {
      // A folder of its own each time, made outside the count.
      const made = await request(s.person, "POST", "/v1/artifacts/folders", {
        name: fresh(),
      });
      return request(
        s.person,
        "DELETE",
        `/v1/artifacts/folders/${made.body?.data?.folder?.id ?? s.folderId}`,
      );
    },
  },
  {
    family: "spaces",
    name: "GET /v1/spaces/:id/artifacts",
    call: (s) => request(s.person, "GET", `/v1/spaces/${s.spaceId}/artifacts`),
  },
];

/** What changes a write route makes; equal before and after while off. */
const stored = async () =>
  env.DB.prepare(
    `SELECT (SELECT count(*) FROM thread_artifact) AS artifacts,
            (SELECT count(*) FROM thread_artifact_revision) AS revisions,
            (SELECT count(*) FROM thread_artifact_comment) AS comments,
            (SELECT count(*) FROM artifact_folder) AS folders,
            (SELECT count(*) FROM artifact_folder_item) AS filed,
            (SELECT count(*) FROM artifact_pin) AS pins`,
  ).first();

const results: Record<string, unknown> = {};
const off: Record<string, unknown> = {};

/** The second call of each route, once the isolate is warm. */
const measure = async (setup: Setup) => {
  const counts: Record<string, number> = {};
  for (const route of ROUTES) {
    await route.call(setup);
    const answer = await route.call(setup);
    expect(
      answer.status,
      `${route.name}: ${JSON.stringify(answer.body)}`,
    ).toBeLessThan(300);
    counts[route.name] = answer.roundTrips;
  }
  return counts;
};

const setArtifacts = (setup: Setup, enablement: "enabled" | "disabled") =>
  request(
    setup.person,
    "PUT",
    `/v1/settings/workspaces/${setup.slug}/first-party-plugins/artifacts/enablement`,
    { enablement },
  );

describe("Artifacts API while on", () => {
  it("answers every route, and records its D1 round trips", async () => {
    const counts = await measure(await setUp("artifacts-on", 1));
    for (const route of ROUTES)
      results[route.name] = {
        family: route.family,
        roundTrips: counts[route.name],
      };
    if (__DX_RECORD_D1_CALLS__ === "") return;
    await expect(
      `${JSON.stringify(
        {
          source:
            "apps/core/test/worker/artifact-api-d1-rounds.test.ts (local workerd, real D1)",
          notes: [
            "D1 round trips to the response (a batch is one), on the second call of each route.",
          ],
          results,
        },
        null,
        2,
      )}\n`,
    ).toMatchFileSnapshot(
      `../../../../artifacts/artifact-api-d1-calls/${__DX_RECORD_D1_CALLS__}.json`,
    );
  });
});

describe("Artifacts API while the workspace has it off", () => {
  it("refuses every route with PLUGIN_OFF for artifacts and changes nothing; another workspace keeps it; on again answers", async () => {
    const admin = await setUp("artifacts-admin", 2);
    const other = await setUp("artifacts-other", 3);
    const on = await measure(admin);
    expect((await setArtifacts(admin, "disabled")).status).toBe(200);
    const before = await stored();
    for (const route of ROUTES) {
      const answer = await route.call(admin);
      off[route.name] = {
        family: route.family,
        status: answer.status,
        body: answer.body,
        roundTrips: answer.roundTrips,
        roundTripsOn: on[route.name],
      };
      expect(answer.status, route.name).toBe(403);
      expect(answer.body?.data?.code, route.name).toBe("PLUGIN_OFF");
      expect(answer.body?.data?.plugin, route.name).toBe("artifacts");
      expect(answer.body?.data?.message, route.name).toBe(
        "Artifacts is off for this workspace. Nothing in it is deleted, and a workspace admin turns it back on in Settings → Plugins.",
      );
      // The refusal is read with what the route already reads.
      expect(
        answer.roundTrips,
        `${route.name} refused in ${answer.roundTrips} round trips`,
      ).toBeLessThanOrEqual(on[route.name] ?? 0);
    }
    // Not a row changed: writes are refused before they write.
    expect(await stored()).toEqual(before);
    // Another workspace's artifacts keep working.
    await measure(other);
    // Back on, every route answers again.
    expect((await setArtifacts(admin, "enabled")).status).toBe(200);
    await measure(admin);
    if (__DX_RECORD_D1_CALLS__ === "") return;
    await expect(`${JSON.stringify({ off }, null, 2)}\n`).toMatchFileSnapshot(
      `../../../../artifacts/artifact-api-d1-calls/${__DX_RECORD_D1_CALLS__}-off.json`,
    );
  });
});
