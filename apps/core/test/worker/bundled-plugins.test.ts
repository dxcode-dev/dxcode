import { env } from "cloudflare:test";
import { ARTIFACT_KINDS } from "@dx/api";
import {
  BUNDLED_PLUGINS,
  BundledPluginManifest,
  bundledPluginContributions,
  Principal,
  type UserId,
} from "@dx/domain";
import { Effect, Schema } from "effect";
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import { errorHandler } from "../../src/http/http-errors.js";
import { requestId } from "../../src/http/request-id.js";
import type { AppEnv, Bindings } from "../../src/http/types.js";
import { bundledPluginTools } from "../../src/plugins/bundled.js";
import { resolveSubmissionPluginTools } from "../../src/plugins/submission-tools.js";
import { CONTRIBUTES_BUNDLED_ONLY } from "../../src/settings/plugins/bundles/dx-extension.js";
import { readPluginBundle } from "../../src/settings/plugins/bundles/read-bundle.js";
import { readZipArchive } from "../../src/settings/plugins/bundles/zip.js";
import { buildZip } from "../../src/settings/plugins/bundles/zip-fixture.js";
import { settingsRoutes } from "../../src/settings/routes.js";
import { TEST_CONFIG_ENCRYPTION_KEYS } from "../../src/testing/bindings.js";
import { countD1Calls } from "./d1-call-counter.js";

/**
 * Bundled plugins (M5): Artifacts as the first. Ways it could go wrong:
 * its manifest drifts from the installed plugin format or from the code it
 * names; a member, or anyone outside the workspace, turns it off; a person
 * turns it off for themselves, so a shared Thread differs between people;
 * turning it off leaves the agent its tool, or changes another workspace;
 * the settings context or a submission pays a D1 read for it; turning it
 * back on fails to bring everything back.
 */

const admin = "bundled-admin" as UserId;
const member = "bundled-member" as UserId;
const outsider = "bundled-outsider" as UserId;
const workspaceId = "bundled-workspace";
const workspaceSlug = "bundled-plugins";
const otherWorkspaceId = "bundled-other";
const projectId = "prj_00000000-0000-4000-8000-0000000005b1";
const otherProjectId = "prj_00000000-0000-4000-8000-0000000005b2";
const memberThread = "thr_00000000-0000-4000-8000-0000000005b1";
const outsiderThread = "thr_00000000-0000-4000-8000-0000000005b2";

const deployed: Bindings = {
  DB: env.DB,
  DX_RUNTIME_MODE: "deployed",
  DX_CONFIG_ENCRYPTION_KEYS: TEST_CONFIG_ENCRYPTION_KEYS,
  DX_INSTALLED_PLUGINS: "",
};

const createApp = (userId: UserId) => {
  const app = new Hono<AppEnv>();
  app.use("*", requestId);
  app.use("*", async (context, next) => {
    context.set(
      "principal",
      Schema.decodeUnknownSync(Principal)({
        userId,
        credentialScopes: ["personal", "workspace"],
      }),
    );
    await next();
  });
  app.route("/settings", settingsRoutes);
  app.onError(errorHandler);
  return app;
};

const call = async (
  userId: UserId,
  path: string,
  method: "GET" | "PUT" = "GET",
  body?: unknown,
  bindings: Bindings = deployed,
) => {
  const response = await createApp(userId).request(
    `/settings${path}`,
    {
      method,
      ...(body === undefined
        ? {}
        : {
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
    },
    bindings,
  );
  return {
    status: response.status,
    // biome-ignore lint/suspicious/noExplicitAny: shapes are asserted below.
    body: (await response.json()) as any,
  };
};

const workspacePlugins = `/workspaces/${workspaceSlug}/first-party-plugins`;
const setArtifacts = (userId: UserId, enablement: "enabled" | "disabled") =>
  call(userId, `${workspacePlugins}/artifacts/enablement`, "PUT", {
    enablement,
  });
// biome-ignore lint/suspicious/noExplicitAny: shapes are asserted below.
const artifactsRow = (body: any) =>
  body.data.bundled.find((plugin: { id: string }) => plugin.id === "artifacts");

const toolNames = (toolSet: Awaited<ReturnType<typeof submissionTools>>) =>
  bundledPluginTools(
    toolSet,
    memberThread,
    () => {
      throw new Error("A tool's context is read only when it runs.");
    },
    "sub",
  ).map(({ name }) => name);

const submissionTools = (threadId: string, submissionId: string) =>
  resolveSubmissionPluginTools(
    { db: env.DB, bindings: deployed },
    threadId,
    submissionId,
  );

beforeEach(async () => {
  const at = "2026-11-27T00:00:00.000Z";
  await env.DB.batch([
    ...[admin, member, outsider].map((id) =>
      env.DB.prepare(
        'INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)',
      ).bind(id, id, `${id}@example.com`, 1, 1),
    ),
    env.DB.prepare(
      "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)",
    ).bind(workspaceId, "Bundled", workspaceSlug, 1),
    env.DB.prepare(
      "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)",
    ).bind(otherWorkspaceId, "Other", "bundled-other", 1),
    env.DB.prepare(
      "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)",
    ).bind("bundled-admin-member", workspaceId, admin, "owner", 1),
    env.DB.prepare(
      "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)",
    ).bind("bundled-member-member", workspaceId, member, "member", 1),
    env.DB.prepare(
      "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)",
    ).bind("bundled-outsider-member", otherWorkspaceId, outsider, "owner", 1),
    ...[
      [projectId, member, workspaceId],
      [otherProjectId, outsider, otherWorkspaceId],
    ].map(([id, owner, workspace]) =>
      env.DB.prepare(
        `INSERT INTO projects (
           id, owner_user_id, workspace_id, name, runner_profile_id,
           created_at, updated_at
         ) VALUES (?, ?, ?, 'Bundled', 'a1.medium', ?, ?)`,
      ).bind(id, owner, workspace, at, at),
    ),
    ...[
      [memberThread, projectId, member],
      [outsiderThread, otherProjectId, outsider],
    ].map(([id, project, owner]) =>
      env.DB.prepare(
        "INSERT INTO threads (id, project_id, owner_user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      ).bind(id, project, owner, at, at),
    ),
  ]);
});

describe("bundled plugins", () => {
  it("ship manifests in the installed plugin format, naming code that exists", async () => {
    for (const plugin of BUNDLED_PLUGINS) {
      expect(Schema.is(BundledPluginManifest)(plugin.manifest)).toBe(true);
      // The reader every installed plugin goes through reads it as the same
      // format, and refuses it as an install only because its places are
      // ones dx's own code draws: an installed plugin cannot add them yet.
      const archive = await Effect.runPromise(
        readZipArchive(
          await buildZip([
            {
              name: "plugin.json",
              content: JSON.stringify(plugin.manifest, null, 2),
            },
          ]),
          { maxArchiveBytes: 1_000_000, maxEntries: 10 },
        ),
      );
      const read = await Effect.runPromise(
        readPluginBundle(archive, { root: "", fallbackName: "x" }).pipe(
          Effect.flip,
        ),
      );
      expect(read.reason).toBe(
        `The bundle has nothing dx can import. plugin.json#extensions.dev.dxcode.contributes: ${CONTRIBUTES_BUNDLED_ONLY}`,
      );
    }
    const artifacts = bundledPluginContributions(
      BUNDLED_PLUGINS.find(({ id }) => id === "artifacts") ??
        (undefined as never),
    );
    // The tools it names are the tools it mounts, and its kinds are dx's.
    expect(toolNames([{ kind: "bundled", pluginId: "artifacts" }])).toEqual(
      (artifacts.tools ?? []).map(({ name }) => name),
    );
    expect((artifacts.artifactKinds ?? []).map(({ kind }) => kind)).toEqual([
      ...ARTIFACT_KINDS,
    ]);
  });

  it("is on, listed as built into dx, until a workspace admin turns it off for everyone in it", async () => {
    expect(
      artifactsRow((await call(member, "/personal/first-party-plugins")).body),
    ).toMatchObject({
      name: "dev.dxcode.artifacts",
      displayName: "Artifacts",
      enablement: null,
      on: true,
    });
    expect(
      (await call(member, "/personal")).body.data.pluginsOff,
    ).toBeUndefined();
    expect(toolNames(await submissionTools(memberThread, "sub_on"))).toEqual([
      "artifact",
    ]);

    // Only a workspace decides: a member is refused, a personal switch does
    // not exist, and nobody outside the workspace reaches it.
    expect((await setArtifacts(member, "disabled")).status).toBe(403);
    expect(
      (
        await call(
          member,
          "/personal/first-party-plugins/artifacts/enablement",
          "PUT",
          { enablement: "disabled" },
        )
      ).status,
    ).toBe(400);
    expect((await setArtifacts(outsider, "disabled")).status).toBe(403);

    const off = await setArtifacts(admin, "disabled");
    expect(off.status).toBe(200);
    expect(artifactsRow(off.body)).toMatchObject({
      enablement: "disabled",
      on: false,
    });
    // Everyone in the workspace sees it off; the agent loses its tool from
    // the next submission.
    expect(
      artifactsRow((await call(member, "/personal/first-party-plugins")).body),
    ).toMatchObject({
      on: false,
    });
    expect((await call(member, "/personal")).body.data.pluginsOff).toEqual([
      "artifacts",
    ]);
    expect(toolNames(await submissionTools(memberThread, "sub_off"))).toEqual(
      [],
    );
    // A submission that resolved while it was on keeps its tools.
    expect(toolNames(await submissionTools(memberThread, "sub_on"))).toEqual([
      "artifact",
    ]);
    // Another workspace is unaffected.
    expect(
      (await call(outsider, "/personal")).body.data.pluginsOff,
    ).toBeUndefined();
    expect(
      toolNames(await submissionTools(outsiderThread, "sub_outsider")),
    ).toEqual(["artifact"]);

    // Turning it back on brings it all back.
    expect(
      artifactsRow((await setArtifacts(admin, "enabled")).body),
    ).toMatchObject({
      on: true,
    });
    expect(
      (await call(member, "/personal")).body.data.pluginsOff,
    ).toBeUndefined();
    expect(toolNames(await submissionTools(memberThread, "sub_back"))).toEqual([
      "artifact",
    ]);
  });

  it("reads a tool set stored before entries had a kind, and one stored after", async () => {
    const at = "2026-11-28T00:00:00.000Z";
    const store = (submissionId: string, toolSet: unknown) =>
      env.DB.prepare(
        `INSERT INTO submission_plugin_tools
           (thread_id, submission_id, owner_user_id, tool_set_json, resolved_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          memberThread,
          submissionId,
          member,
          JSON.stringify(toolSet),
          at,
          "2027-11-28T00:00:00.000Z",
        )
        .run();
    // What main stored: first-party entries, no kind.
    await store("sub_old", [
      { pluginId: "search", capabilities: ["web.search", "web.read"] },
      { pluginId: "code", capabilities: ["code.execute"] },
    ]);
    // What this branch stores: every entry names its kind.
    await store("sub_new", [
      { kind: "first-party", pluginId: "code", capabilities: ["code.execute"] },
      { kind: "bundled", pluginId: "artifacts" },
    ]);
    expect(await submissionTools(memberThread, "sub_old")).toEqual([
      {
        kind: "first-party",
        pluginId: "search",
        capabilities: ["web.search", "web.read"],
      },
      { kind: "first-party", pluginId: "code", capabilities: ["code.execute"] },
    ]);
    expect(await submissionTools(memberThread, "sub_new")).toEqual([
      { kind: "first-party", pluginId: "code", capabilities: ["code.execute"] },
      { kind: "bundled", pluginId: "artifacts" },
    ]);
    // Only the bundled entry mounts a bundled plugin's tools.
    expect(toolNames(await submissionTools(memberThread, "sub_old"))).toEqual(
      [],
    );
    expect(toolNames(await submissionTools(memberThread, "sub_new"))).toEqual([
      "artifact",
    ]);
  });

  it("adds no D1 read to the settings context or a submission", async () => {
    await setArtifacts(admin, "disabled");
    const counted = countD1Calls(env.DB);
    const bindings = { ...deployed, DB: counted.db };
    const context = await call(member, "/personal", "GET", undefined, bindings);
    expect(context.body.data.pluginsOff).toEqual(["artifacts"]);
    // The workspace access read, then one plugin resolution batch that
    // dictation already needed, then the person's experimental features.
    const contextCalls = counted.calls.map(({ method }) => method);
    expect(
      counted.calls.filter(({ sql }) =>
        sql.some((statement) => statement.includes("plugin_setting")),
      ),
    ).toHaveLength(1);
    counted.reset();
    await resolveSubmissionPluginTools(
      { db: counted.db, bindings },
      memberThread,
      "sub_counted",
    );
    // The recorded set, the owner's resolution, then the write: as before.
    expect(counted.calls.map(({ method }) => method)).toEqual([
      "first",
      "batch",
      "batch",
    ]);
    expect(contextCalls.length).toBeGreaterThan(0);
  });
});
