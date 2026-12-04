import { createExecutionContext, env } from "cloudflare:test";
import { THREAD_TERMINAL_SUBPROTOCOL } from "@dx/api";
import {
  type BugReportId,
  type ProjectId,
  ProjectRepository,
  type ThreadId,
  ThreadRepository,
  UserId,
} from "@dx/domain";
import { Effect, Schema } from "effect";
import { beforeEach, describe, expect, it, vi } from "vitest";
import app from "../../src/app.js";
import { bugReportFileKey } from "../../src/bug-reports/repository.js";
import type { Bindings } from "../../src/http/types.js";
import { evaluatePortalAccess } from "../../src/portals/access.js";
import { DESKTOP_CHANNELS } from "../../src/thread-desktop/channels.js";
import { makeThreadChangesRepository } from "../../src/thread-changes/repository-d1.js";
import { TEST_CONFIG_ENCRYPTION_KEYS } from "../../src/testing/bindings.js";
import { publishThreadChangesResidentCandidate } from "../../src/thread-changes/resident-publisher.js";
import { forwardDaemonStorage } from "../../src/threads/daemon-ingress.js";
import { project, thread } from "./fixtures.js";
import { direct, seedDaemonAuthority, wokenNamespace } from "./r2-harness.js";
import { runRepositories } from "./runtime.js";

/*
 * A View-only member of a shared Thread reads its transcript and what its
 * agent shared, never its Orb (#1659). Through the real app.ts, Better Auth
 * sessions, D1, R2, and a stand-in Thread execution object that records
 * every request that would reach the Orb.
 *
 * Ways it could fail, each covered below:
 * - a route that reads the Orb (Files, files-sandbox, a Changes diff, the
 *   Terminal and its warm-up, the Desktop, Portals, processes, folders, the
 *   Thread storage list) answers a viewer, or reaches the Orb first;
 * - the check also refuses the owner or a contributor;
 * - a viewer loses what they keep: Thread detail, the Changes file list
 *   (names and counts, no contents), a file the agent shared;
 * - the work a read-only restart rescued into Thread storage opens for a
 *   viewer, in the browser or through the dxd of one of the viewer's own
 *   Threads (#2423);
 * - a viewer's bug report reads the Orb's setup scripts, its execution
 *   state, or the Worker logs into a diagnostics file the viewer can
 *   download;
 * - a viewer's bug report is matched against the owner's secret values, so
 *   where `[redacted]` lands confirms a guessed secret (#3087);
 * - a viewer's bug report keeps an owner's secret that the server's own
 *   text holds, such as a failed run's error (#3087);
 * - a Portal host admits a viewer.
 */

/** The agent's history, when a test serves one; else the real agent's. */
const agent = vi.hoisted(() => ({ history: undefined as unknown }));

vi.mock("../../src/threads/agent-routes.js", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("../../src/threads/agent-routes.js")>();
  return {
    ...real,
    readThreadAgent: (...input: Parameters<typeof real.readThreadAgent>) =>
      agent.history === undefined
        ? real.readThreadAgent(...input)
        : Promise.resolve(Response.json(agent.history)),
  };
});

const appOrigin = "http://dx.test";
const VERSION = `sha256:${"a".repeat(64)}`;
const SECRET = "API_KEY=sk-orb-secret-0000";

interface OrbCall {
  readonly path: string;
  readonly operation?: string;
}

let orbCalls: Array<OrbCall> = [];

/** Answers like the Thread execution object and dxd for one small Orb. */
const execution = {
  idFromName: (name: string) => ({ name }),
  get: () => ({
    fetch: async (input: Request | string, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path !== "/daemon/request") {
        orbCalls.push({ path });
        if (path === "/diagnostics")
          return Response.json({ daemon: { connected: true } });
        if (path.endsWith("/terminal")) return new Response("terminal");
        if (path.startsWith("/proxy/") || path === "/daemon/activate")
          return new Response("ok");
        return new Response(null, { status: 503 });
      }
      const operation = (await request.json()) as { operation: string };
      orbCalls.push({ path, operation: operation.operation });
      if (operation.operation === "files.list")
        return Response.json({
          kind: "tree",
          version: VERSION,
          entries: [{ name: ".env", kind: "file", sizeBytes: SECRET.length }],
        });
      if (operation.operation === "files.read")
        return Response.json({
          kind: "editable",
          version: VERSION,
          content: SECRET,
          sizeBytes: SECRET.length,
        });
      if (operation.operation === "files.readSandbox")
        return new Response(SECRET, {
          headers: {
            "x-dx-sandbox-chunk": JSON.stringify({
              version: VERSION,
              sizeBytes: SECRET.length,
              offset: 0,
            }),
          },
        });
      return Response.json({ kind: "unavailable" });
    },
  }),
} as unknown as DurableObjectNamespace;

const bindings = {
  DB: env.DB,
  DX_STORAGE: env.DX_STORAGE,
  DX_ENV: "local",
  DX_RUNTIME_MODE: "deployed",
  DX_AUTH_URL: appOrigin,
  DX_AUTH_TRUSTED_ORIGINS: appOrigin,
  BETTER_AUTH_SECRET: "orb-viewer-integration-secret-000000000000",
  DX_CONFIG_ENCRYPTION_KEYS: TEST_CONFIG_ENCRYPTION_KEYS,
  DX_PORTAL_DOMAIN: "dxportal.test",
  THREAD_EXECUTION: execution,
  ...direct,
} as Bindings;

interface Person {
  readonly cookie: string;
  readonly userId: UserId;
}

let sequence = 0;
const signUp = async (label: string): Promise<Person> => {
  sequence += 1;
  const email = `orb-${label}-${crypto.randomUUID()}@example.com`;
  const response = await app.request(
    `${appOrigin}/api/auth/sign-up/email`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: appOrigin,
        "cf-connecting-ip": `198.51.100.${(sequence % 250) + 1}`,
      },
      body: JSON.stringify({
        name: `Orb ${label}`,
        email,
        password: "orb-viewer-password-123",
      }),
    },
    bindings,
  );
  expect(response.status).toBe(200);
  const cookie = response.headers
    .get("set-cookie")
    ?.match(/better-auth\.session_token=[^;,]+/)?.[0];
  if (cookie === undefined) throw new Error("Expected a session cookie.");
  const userId = await env.DB.prepare('SELECT id FROM "user" WHERE email = ?')
    .bind(email)
    .first<string>("id");
  if (userId === null) throw new Error("Expected a user.");
  return { cookie, userId: Schema.decodeSync(UserId)(userId) };
};

let owner: Person;
let member: Person;
let projectId: ProjectId;
let threadId: ThreadId;
let base: string;
let sharedFileId: string;
let rescuedFileId: string;
const fileId = () => `tsf_${crypto.randomUUID().replaceAll("-", "")}`;

const shareAs = (access: "view" | "contribute") =>
  env.DB.prepare(
    `UPDATE threads SET workspace_access = ?, contribute_until = ?
      WHERE id = ?`,
  )
    .bind(
      access,
      access === "contribute"
        ? new Date(Date.now() + 3_600_000).toISOString()
        : null,
      threadId,
    )
    .run();

/** Publishes one Changes capture: `.env` changed, with its patch. */
const publishChanges = async () => {
  const now = "2026-11-04T00:00:00.000Z";
  await env.DB.prepare(
    `INSERT INTO thread_source_snapshot (
       thread_id, project_id, binding_revision, provider,
       repository_full_name, clone_url, default_branch, initial_ref,
       initial_commit_sha, created_at
     ) VALUES (?, ?, 1, 'github', 'owner/repository',
       'https://github.com/owner/repository.git', 'main',
       'refs/heads/main', ?, ?)`,
  )
    .bind(threadId, projectId, "a".repeat(40), now)
    .run();
  const mutation = await makeThreadChangesRepository(env.DB).beginMutation(
    threadId,
    60_000,
  );
  await mutation.release();
  const published = await publishThreadChangesResidentCandidate({
    db: env.DB,
    bucket: env.DX_STORAGE,
    threadId,
    candidate: {
      type: "changes-candidate",
      token: mutation.refreshToken,
      outcome: {
        kind: "complete",
        capture: {
          fingerprint: "b".repeat(64),
          baseline: "a".repeat(40),
          head: "a".repeat(40),
          branch: "main",
          upstreamLabel: null,
          ahead: 0,
          commits: [],
          ranges: [
            {
              range: { kind: "all" },
              truncated: false,
              summary: { additions: 1, deletions: 0, files: 1 },
              files: [
                {
                  path: ".env",
                  status: "untracked",
                  additions: 1,
                  deletions: 0,
                  binary: false,
                  truncated: false,
                  patch: `@@ -0,0 +1 @@\n+${SECRET}\n`,
                },
              ],
            },
          ],
        },
      },
    },
  });
  expect(published).toBe("published");
};

/** Files the Thread keeps: a screenshot its agent shared, rescued work. */
const storeFiles = () =>
  env.DB.batch(
    [
      [sharedFileId, "shot.png", "image/png"],
      [
        rescuedFileId,
        "dx-recovered-2026-11-04T00-00-00.tar.gz",
        "application/gzip",
      ],
    ].map(([id, name, mimeType]) =>
      env.DB.prepare(
        `INSERT INTO thread_storage_files
           (id, thread_id, object_key, name, mime_type, size, state, created_at)
         VALUES (?, ?, ?, ?, ?, 10, 'ready', ?)`,
      ).bind(
        id,
        threadId,
        `thread-storage/${threadId}/${id}`,
        name,
        mimeType,
        Date.now(),
      ),
    ),
  );

beforeEach(async () => {
  sequence += 1;
  // D1 keeps Changes and Thread storage rows across tests: each test has
  // its own Thread.
  const suffix = `${Date.now().toString(16).slice(-8)}${String(sequence).padStart(4, "0")}`;
  projectId = `prj_00000000-0000-4000-8000-${suffix}` as ProjectId;
  threadId = `thr_00000000-0000-4000-8000-${suffix}` as ThreadId;
  base = `${appOrigin}/v1/threads/${threadId}`;
  sharedFileId = fileId();
  rescuedFileId = fileId();
  owner = await signUp("owner");
  member = await signUp("member");
  await runRepositories(
    Effect.gen(function* () {
      yield* (yield* ProjectRepository).insert(
        project(projectId, owner.userId, "Orb viewer access"),
      );
      yield* (yield* ThreadRepository).insert(
        thread(threadId, projectId, owner.userId),
      );
    }),
  );
  await env.DB.batch([
    env.DB.prepare(
      "INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES ('org-1659', 'Orb team', 'orb-team-1659', 1)",
    ),
    env.DB.prepare(
      `INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES
         (?1, 'org-1659', ?1, 'owner', 1), (?2, 'org-1659', ?2, 'member', 2)`,
    ).bind(owner.userId, member.userId),
    env.DB.prepare(
      "UPDATE threads SET shared_workspace_id = 'org-1659' WHERE id = ?",
    ).bind(threadId),
  ]);
  await publishChanges();
  await storeFiles();
});

const request = (
  person: Person,
  path: string,
  init: { method?: string; headers?: Record<string, string> } = {},
) =>
  app.request(
    `${base}${path}`,
    {
      method: init.method ?? "GET",
      headers: {
        cookie: person.cookie,
        origin: appOrigin,
        accept: "application/json",
        ...init.headers,
      },
    },
    bindings,
  );

const socket = (protocol?: string) => ({
  upgrade: "websocket",
  connection: "Upgrade",
  "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
  "sec-websocket-version": "13",
  ...(protocol === undefined ? {} : { "sec-websocket-protocol": protocol }),
});

/** Every route that reads the Orb, as the web calls it. */
const ORB_ROUTES = [
  { name: "Files tree", path: "/files" },
  { name: "Files file", path: "/files/.env" },
  {
    name: "files-sandbox",
    path: `/files-sandbox?path=${encodeURIComponent("/home/user/.bash_history")}`,
  },
  {
    name: "Changes diff",
    path: "/changes/diff?range=all&path=.env&worktree=primary",
  },
  // The owner's Project Ship settings (#2580).
  { name: "Ship plan", path: "/changes/ship" },
  {
    name: "Terminal attach",
    path: "/terminal",
    headers: socket(THREAD_TERMINAL_SUBPROTOCOL),
  },
  { name: "Terminal warm-up", path: "/terminal/warm", method: "POST" },
  { name: "Desktop status", path: "/desktop" },
  { name: "Desktop socket", path: "/desktop/ws", headers: socket() },
  { name: "Portals", path: "/portals" },
  { name: "Orb processes", path: "/memory" },
  { name: "Orb folders", path: "/disk" },
  { name: "Thread storage list", path: "/storage" },
] as const;

const expectRefused = async (response: Response, name: string) => {
  expect(response.status, name).toBe(403);
  await expect(response.json(), name).resolves.toMatchObject({
    data: { code: "THREAD_READ_ONLY" },
  });
};

describe("View-only members and the Orb (#1659)", () => {
  it("refuses a viewer every route that reads the Orb, before the Orb is reached", async () => {
    await shareAs("view");
    orbCalls = [];
    for (const route of ORB_ROUTES)
      await expectRefused(await request(member, route.path, route), route.name);
    expect(orbCalls).toEqual([]);
  });

  it("keeps a viewer's transcript, Changes file list, and shared files", async () => {
    await shareAs("view");
    const detail = await request(member, "");
    expect(detail.status).toBe(200);
    await expect(detail.json()).resolves.toMatchObject({
      data: { access: "view" },
    });

    const changes = await request(member, "/changes?range=all");
    expect(changes.status).toBe(200);
    const listed = await changes.text();
    expect(JSON.parse(listed)).toMatchObject({
      data: {
        kind: "changes",
        summary: { additions: 1, files: 1 },
        files: [{ path: ".env", status: "untracked", additions: 1 }],
      },
    });
    expect(listed).not.toContain(SECRET);

    const shared = await request(member, `/storage/${sharedFileId}/shot.png`);
    expect(shared.status).toBe(302);
    const rescued = await request(member, `/storage/${rescuedFileId}`);
    expect(rescued.status).toBe(403);
    expect(rescued.headers.get("location")).toBeNull();
  });

  for (const role of ["owner", "contributor"] as const)
    it(`lets the ${role} read every Orb route`, async () => {
      await shareAs(role === "owner" ? "view" : "contribute");
      const person = role === "owner" ? owner : member;
      for (const route of ORB_ROUTES) {
        const response = await request(person, route.path, route);
        expect(response.status, route.name).toBeGreaterThanOrEqual(200);
        expect(response.status, route.name).toBeLessThan(300);
      }
      expect(await (await request(person, "/files/.env")).text()).toContain(
        SECRET,
      );
      expect(
        await (
          await request(
            person,
            "/changes/diff?range=all&path=.env&worktree=primary",
          )
        ).text(),
      ).toContain(SECRET);
      expect((await request(person, `/storage/${rescuedFileId}`)).status).toBe(
        302,
      );
    });

  it("lets only the owner and contributors open a Portal host", async () => {
    await shareAs("view");
    expect(await evaluatePortalAccess(env.DB, member.userId, threadId)).toBe(
      "read-only",
    );
    expect(await evaluatePortalAccess(env.DB, owner.userId, threadId)).toBe(
      "allowed",
    );
    await shareAs("contribute");
    expect(await evaluatePortalAccess(env.DB, member.userId, threadId)).toBe(
      "allowed",
    );
  });

  it("never reads the Orb into a viewer's bug report", async () => {
    const report = async (person: Person) => {
      const form = new FormData();
      form.set(
        "report",
        JSON.stringify({
          message: "The Orb looks wrong",
          diagnostics: {
            threadAndApp: {
              app: {
                path: `/threads/${threadId}`,
                userAgent: "Test Browser",
                viewport: "1440x900",
                online: true,
                visibility: "visible",
              },
              logs: [],
              failedRequests: [],
              connection: [],
            },
          },
        }),
      );
      orbCalls = [];
      const response = await app.request(
        `${base}/bug-reports`,
        {
          method: "POST",
          headers: { cookie: person.cookie, origin: appOrigin },
          body: form,
        },
        bindings,
      );
      expect(response.status).toBe(201);
      const { id } = (await response.json<{ data: { id: string } }>()).data;
      const saved = await env.DX_STORAGE.get(
        bugReportFileKey(id as BugReportId, "diagnostics.json"),
      );
      return {
        reads: orbCalls.filter(({ operation }) => operation === "files.read"),
        thread: (
          JSON.parse((await saved?.text()) ?? "{}") as {
            thread: Record<
              "orbSetup" | "execution" | "workerLogs",
              { ok: boolean; error?: string }
            >;
          }
        ).thread,
      };
    };

    // A viewer reads their report back, so it holds no Orb, execution
    // state, or Worker logs (#2370).
    await shareAs("view");
    const viewer = await report(member);
    expect(viewer.reads).toEqual([]);
    const viewOnly = {
      ok: false,
      error: "The reporter can only view this Thread, so this was not read.",
    };
    expect(viewer.thread).toMatchObject({
      orbSetup: viewOnly,
      execution: viewOnly,
      workerLogs: viewOnly,
    });

    const ownReport = await report(owner);
    expect(ownReport.reads.length).toBeGreaterThan(0);
    expect(ownReport.thread.orbSetup).toMatchObject({ ok: true });
    expect(ownReport.thread.execution).toMatchObject({ ok: true });
    expect(ownReport.thread.workerLogs).not.toEqual(viewOnly);
  });

  it("never tests a viewer's guess against the owner's secret values (#3087)", async () => {
    // The owner's secret: nothing pattern-based would catch it.
    const owned = "pelican-482913";
    const saved = await app.request(
      `${appOrigin}/v1/settings/personal/environment-variables`,
      {
        method: "POST",
        headers: {
          cookie: owner.cookie,
          origin: appOrigin,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          scope: "personal",
          name: "DEPLOY_CODE",
          kind: "secret",
          value: owned,
        }),
      },
      bindings,
      createExecutionContext(),
    );
    expect(saved.status).toBe(201);
    const report = async (person: Person, guess: string) => {
      const form = new FormData();
      form.set(
        "report",
        JSON.stringify({
          message: "The diff looks wrong",
          diagnostics: {
            threadAndApp: {
              app: {
                path: `/threads/${threadId}`,
                userAgent: guess,
                viewport: "1440x900",
                online: true,
                visibility: "visible",
              },
              logs: [],
              failedRequests: [],
              connection: [],
            },
            changes: {
              view: {
                range: "all",
                diffStyle: "unified",
                overflow: "wrap",
                sortByName: false,
                expanded: [],
              },
              loaded: [{ key: "guess", data: guess }],
              truncated: false,
            },
          },
        }),
      );
      const response = await app.request(
        `${base}/bug-reports`,
        {
          method: "POST",
          headers: { cookie: person.cookie, origin: appOrigin },
          body: form,
        },
        bindings,
      );
      expect(response.status).toBe(201);
      const { id } = (await response.json<{ data: { id: string } }>()).data;
      const kept = await env.DX_STORAGE.get(
        bugReportFileKey(id as BugReportId, "diagnostics.json"),
      );
      return (await kept?.text()) ?? "";
    };

    // A viewer's right guess reads back exactly as a wrong one: no
    // `[redacted]` tells them which matched.
    await shareAs("view");
    const right = await report(member, `guess ${owned}`);
    const wrong = await report(member, "guess pelican-000000");
    expect(right).not.toContain("[redacted]");
    expect(wrong).not.toContain("[redacted]");
    // Pattern-based redaction still runs on a viewer's report.
    expect(await report(member, "token=sk-viewer-guess-000000000")).toContain(
      "[redacted]",
    );

    // The owner's own report still hides their secret.
    const own = await report(owner, `guess ${owned}`);
    expect(own).not.toContain(owned);
    expect(own).toContain("guess [redacted]");
  });

  it("hides the owner's secret in the server's own text of a viewer's report (#3087)", async () => {
    // The owner's secret: nothing pattern-based would catch it.
    const owned = "heron-731905";
    const saved = await app.request(
      `${appOrigin}/v1/settings/personal/environment-variables`,
      {
        method: "POST",
        headers: {
          cookie: owner.cookie,
          origin: appOrigin,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          scope: "personal",
          name: "SERVICE_KEY",
          kind: "secret",
          value: owned,
        }),
      },
      bindings,
      createExecutionContext(),
    );
    expect(saved.status).toBe(201);
    // A run on the owner's Thread failed with the secret in its error.
    agent.history = {
      messages: [
        {
          id: "m1",
          role: "user",
          submissionId: "sub-1",
          timestamp: "2026-12-04T00:00:00.000Z",
          parts: [{ type: "text", text: "Deploy it" }],
        },
      ],
      settlements: [
        {
          submissionId: "sub-1",
          outcome: "failed",
          error: {
            type: "ProviderError",
            message: `401 for key ${owned}`,
            details: `curl -H "X-Key: ${owned}" https://api.example.com`,
          },
        },
      ],
    };
    try {
      await shareAs("view");
      const form = new FormData();
      form.set(
        "report",
        JSON.stringify({
          message: "The run failed",
          diagnostics: {
            threadAndApp: {
              app: {
                path: `/threads/${threadId}`,
                // What the viewer's browser sent: their guess stays as typed.
                userAgent: `guess ${owned}`,
                viewport: "1440x900",
                online: true,
                visibility: "visible",
              },
              logs: [],
              failedRequests: [],
              connection: [],
            },
          },
        }),
      );
      const response = await app.request(
        `${base}/bug-reports`,
        {
          method: "POST",
          headers: { cookie: member.cookie, origin: appOrigin },
          body: form,
        },
        bindings,
      );
      expect(response.status).toBe(201);
      const { id } = (await response.json<{ data: { id: string } }>()).data;
      const kept = JSON.parse(
        (await (
          await env.DX_STORAGE.get(
            bugReportFileKey(id as BugReportId, "diagnostics.json"),
          )
        )?.text()) ?? "{}",
      ) as {
        threadAndApp: { app: { userAgent: string } };
        thread: { agent: unknown };
      };
      // The server's own text: the failed run's error, secret hidden.
      expect(kept.thread.agent).toMatchObject({
        ok: true,
        value: {
          submissions: [
            {
              submissionId: "sub-1",
              outcome: "failed",
              error: {
                message: "401 for key [redacted]",
                details: 'curl -H "X-Key: [redacted]" https://api.example.com',
              },
            },
          ],
        },
      });
      expect(JSON.stringify(kept.thread)).not.toContain(owned);
      // What the viewer sent is still never matched against the secret.
      expect(kept.threadAndApp.app.userAgent).toBe(`guess ${owned}`);
    } finally {
      agent.history = undefined;
    }
  });

  it("refuses a viewer's own dxd the rescued work the browser refuses (#2423)", async () => {
    // The member's own Thread, whose dxd asks for the owner's files.
    const memberProject = projectId.replace("-8000-", "-9000-") as ProjectId;
    const memberThread = threadId.replace("-8000-", "-9000-") as ThreadId;
    await runRepositories(
      Effect.gen(function* () {
        yield* (yield* ProjectRepository).insert(
          project(memberProject, member.userId, "Member's own"),
        );
        yield* (yield* ThreadRepository).insert(
          thread(memberThread, memberProject, member.userId),
        );
      }),
    );
    const key = `dxd_orb-viewer-member-key-${threadId.slice(-12)}`;
    await seedDaemonAuthority(memberThread, member.userId, key);
    const fetchFile = async (fileId: string) => {
      const response = await forwardDaemonStorage(
        new Request(
          `https://dxd.test/v1/dxd/${memberThread}/storage/${fileId}`,
          { headers: { authorization: `Bearer ${key}` } },
        ),
        wokenNamespace({ ...direct, DX_AUTH_URL: appOrigin }),
        memberThread,
        `/${fileId}`,
      );
      const body = await response.text();
      return { status: response.status, body };
    };

    await shareAs("view");
    expect((await fetchFile(sharedFileId)).status).toBe(200);
    const refused = await fetchFile(rescuedFileId);
    expect(refused.status).toBe(404);
    expect(refused.body).not.toContain("http");

    await shareAs("contribute");
    const allowed = await fetchFile(rescuedFileId);
    expect(allowed.status).toBe(200);
    expect(JSON.parse(allowed.body)).toMatchObject({
      name: "dx-recovered-2026-11-04T00-00-00.tar.gz",
    });
  });
});

/*
 * A personal API token never opens the Terminal or the Desktop socket, which
 * give a shell and keyboard and mouse control in the Orb, or on the owner's
 * Mac for a runner Thread (#3085). No token scope grants a shell: the owner
 * opens them from a signed-in browser.
 *
 * Ways it could fail, each covered below:
 * - a `threads:read` token, sent with the matching Origin and subprotocol
 *   as any non-browser client can, reaches the Orb through either socket;
 * - a token with every Thread scope still does;
 * - a token ends the owner's Terminal session or wakes the Orb through the
 *   Terminal's close or warm-up;
 * - the Desktop route opens a channel the token rule does not name, so a
 *   second channel opens to a `threads:read` token;
 * - an upper-case or trailing-slash spelling of a path slips past the rule;
 * - the refusal also turns the owner's browser away from any channel.
 */
describe("API tokens and the Orb's sockets (#3085)", () => {
  const SOCKETS = [
    {
      name: "Terminal attach",
      path: "/terminal",
      headers: socket(THREAD_TERMINAL_SUBPROTOCOL),
    },
    { name: "Desktop socket", path: "/desktop/ws", headers: socket() },
  ] as const;

  const mint = async (scopes: ReadonlyArray<string>) => {
    const response = await app.request(
      `${appOrigin}/v1/settings/personal/security/tokens`,
      {
        method: "POST",
        headers: {
          cookie: owner.cookie,
          origin: appOrigin,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: `Orb ${scopes.join(" ")}`, scopes }),
      },
      bindings,
    );
    expect(response.status).toBe(201);
    return (await response.json<{ data: { plaintext: string } }>()).data
      .plaintext;
  };

  const withToken = (
    token: string,
    path: string,
    init: { method?: string; headers?: Record<string, string>; body?: string },
  ) =>
    app.request(
      `${base}${path}`,
      {
        method: init.method ?? "GET",
        headers: {
          authorization: `Bearer ${token}`,
          origin: appOrigin,
          ...init.headers,
        },
        ...(init.body === undefined ? {} : { body: init.body }),
      },
      bindings,
    );

  it("refuses a threads:read or threads:write token both sockets, before the Orb is reached", async () => {
    for (const scopes of [
      ["threads:read"],
      ["threads:read", "threads:write"],
    ]) {
      const token = await mint(scopes);
      // The token still reads the Thread it is scoped to.
      expect(
        (
          await withToken(token, "", {
            headers: { accept: "application/json" },
          })
        ).status,
      ).toBe(200);
      orbCalls = [];
      for (const route of SOCKETS) {
        const response = await withToken(token, route.path, route);
        const label = `${route.name} with ${scopes.join(" ")}`;
        expect(response.status, label).toBe(403);
        await expect(response.json(), label).resolves.toMatchObject({
          data: { code: "FORBIDDEN" },
        });
      }
      for (const path of ["/terminal/warm", "/terminal/close"]) {
        const response = await withToken(token, path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ terminal: "default" }),
        });
        expect(response.status, `${path} with ${scopes.join(" ")}`).toBe(403);
      }
      expect(orbCalls).toEqual([]);
    }
  });

  it("refuses a token every channel the Desktop route serves, before the Orb is reached", async () => {
    expect(DESKTOP_CHANNELS.length).toBeGreaterThan(0);
    for (const scopes of [
      ["threads:read"],
      ["threads:read", "threads:write"],
    ]) {
      const token = await mint(scopes);
      orbCalls = [];
      for (const channel of DESKTOP_CHANNELS) {
        const response = await withToken(token, `/desktop/${channel}`, {
          headers: socket(),
        });
        const label = `/desktop/${channel} with ${scopes.join(" ")}`;
        expect(response.status, label).toBe(403);
        await expect(response.json(), label).resolves.toMatchObject({
          data: { code: "FORBIDDEN" },
        });
      }
      expect(orbCalls).toEqual([]);
    }
  });

  it("refuses a token the upper-case and trailing-slash spellings of the four paths", async () => {
    const token = await mint(["threads:read", "threads:write"]);
    const variants = [
      { path: "/terminal/", headers: socket(THREAD_TERMINAL_SUBPROTOCOL) },
      { path: "/TERMINAL", headers: socket(THREAD_TERMINAL_SUBPROTOCOL) },
      { path: "/Terminal/", headers: socket(THREAD_TERMINAL_SUBPROTOCOL) },
      { path: "/terminal/warm/", method: "POST" },
      { path: "/TERMINAL/WARM", method: "POST" },
      { path: "/terminal/close/", method: "POST" },
      { path: "/TERMINAL/CLOSE", method: "POST" },
      ...DESKTOP_CHANNELS.flatMap((channel) => [
        { path: `/desktop/${channel}/`, headers: socket() },
        { path: `/DESKTOP/${channel.toUpperCase()}`, headers: socket() },
        { path: `/Desktop/${channel.toUpperCase()}/`, headers: socket() },
      ]),
    ];
    orbCalls = [];
    for (const variant of variants) {
      const response = await withToken(token, variant.path, {
        ...variant,
        ...(variant.method === "POST"
          ? {
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ terminal: "default" }),
            }
          : {}),
      });
      expect(response.status, variant.path).toBe(403);
      await expect(response.json(), variant.path).resolves.toMatchObject({
        data: { code: "FORBIDDEN" },
      });
    }
    expect(orbCalls).toEqual([]);
  });

  it("still opens every Desktop channel for the owner's browser session", async () => {
    orbCalls = [];
    for (const channel of DESKTOP_CHANNELS) {
      const response = await request(owner, `/desktop/${channel}`, {
        headers: socket(),
      });
      expect(response.status, channel).toBeGreaterThanOrEqual(200);
      expect(response.status, channel).toBeLessThan(300);
    }
    expect(orbCalls.map(({ path }) => path)).toEqual(
      DESKTOP_CHANNELS.map(() => "/proxy/websocket"),
    );
  });

  it("still opens both sockets for the owner's browser session", async () => {
    orbCalls = [];
    for (const route of SOCKETS) {
      const response = await request(owner, route.path, route);
      expect(response.status, route.name).toBeGreaterThanOrEqual(200);
      expect(response.status, route.name).toBeLessThan(300);
    }
    expect(orbCalls.map(({ path }) => path)).toEqual([
      `/v1/threads/${threadId}/terminal`,
      "/proxy/websocket",
    ]);
  });
});
