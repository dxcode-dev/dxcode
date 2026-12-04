import { env } from "cloudflare:test";
import { E2B_ORB_PROFILES, Principal, type UserId } from "@dx/domain";
import { Effect, Redacted, Schema } from "effect";
import { Hono } from "hono";
import { makeE2BConnector } from "../../src/execution/e2b/connector.js";
import {
  E2BKeyRejected,
  type E2BTeamApi,
  type ListedTeamTemplate,
} from "../../src/execution/e2b/team-templates.js";
import { resolveExecutionTarget } from "../../src/execution/runner-profiles/execution.js";
import { errorHandler } from "../../src/http/http-errors.js";
import { requestId } from "../../src/http/request-id.js";
import type { AppEnv, Bindings } from "../../src/http/types.js";
import type { OrbConnectionKey } from "../../src/plugins/execution/connections-d1.js";
import type { OrbProviderConnectors } from "../../src/plugins/execution/connector.js";
import {
  makePersonalOrbProviderRoutes,
  makeWorkspaceOrbProviderRoutes,
} from "../../src/plugins/execution/orb-provider-routes.js";
import { resolveThreadExecutionPin } from "../../src/plugins/execution/orb-providers.js";
import { advanceConnection } from "../../src/plugins/execution/preparation.js";
import { TEST_CONFIG_ENCRYPTION_KEYS } from "../../src/testing/bindings.js";

/**
 * Orb provider connection routes over real D1, with one fake E2B team per
 * key: what orb-provider-routes.test.ts and
 * orb-connection-copy-migration.test.ts share.
 */

export const owner = "orb-owner" as UserId;
export const member = "orb-member" as UserId;
export const solo = "orb-solo" as UserId;
export const workspaceId = "orb-workspace";
const workspaceSlug = "orb-routes";
export const personalProject = "prj_00000000-0000-4000-8000-0000000004b1";
export const workspaceProject = "prj_00000000-0000-4000-8000-0000000004b2";
export const timestamp = "2026-10-04T00:00:00.000Z";
const capabilities = [
  "git",
  "environment-variables",
  "internet-access",
  "persistent-workspace",
  "pause-resume",
] as const;

/** A deployment that offers E2B on its own account. */
export const deployed: Bindings = {
  DB: env.DB,
  DX_RUNTIME_MODE: "deployed",
  DX_CONFIG_ENCRYPTION_KEYS: TEST_CONFIG_ENCRYPTION_KEYS,
  E2B_API_KEY: "deployment-e2b-key",
  DX_RUNNER_PROFILE_CATALOG: JSON.stringify({
    version: 1,
    defaultProfileId: "a1.medium",
    profiles: E2B_ORB_PROFILES.map((profile) => ({
      id: profile.id,
      label: profile.label,
      adapter: "e2b",
      template: `deployment-${profile.templateSuffix}`,
      resources: profile.resources,
      isolation: "sandbox",
      availability: "available",
      capabilities,
    })),
  }),
};

/** A deployment installed with no Orb provider at all. */
export const providerless: Bindings = {
  DB: env.DB,
  DX_RUNTIME_MODE: "deployed",
  DX_CONFIG_ENCRYPTION_KEYS: TEST_CONFIG_ENCRYPTION_KEYS,
};

/** One fake E2B team per key: "key-a*" keys are team-a, "key-b*" team-b. */
export const teams = new Map<string, Array<ListedTeamTemplate>>();
const teamOfKey = (apiKey: string) => (apiKey.startsWith("key-b") ? "b" : "a");
export let builds = 0;
/** Keys E2B stops accepting after they were saved. */
export const revoked = new Set<string>();
const teamApi: E2BTeamApi = {
  listTemplates: async ({ apiKey }) => {
    if (apiKey === "rejected" || revoked.has(apiKey))
      throw new E2BKeyRejected();
    return teams.get(teamOfKey(apiKey)) ?? [];
  },
  buildBase: async ({ apiKey }, name) => start(apiKey, name),
  buildProfile: async ({ apiKey }, name) => start(apiKey, name),
  // Every build finishes by the next step.
  buildStatus: async ({ apiKey }) => {
    if (revoked.has(apiKey)) throw new E2BKeyRejected();
    return "ready";
  },
};
const start = (apiKey: string, name: string) => {
  builds += 1;
  const team = teamOfKey(apiKey);
  const listed = teams.get(team) ?? [];
  listed.push({
    templateID: `t${builds}`,
    buildID: `b${builds}`,
    buildStatus: "ready",
    names: [`team-${team}/${name}`],
    aliases: [name],
  });
  teams.set(team, listed);
  return { templateId: `t${builds}`, buildId: `b${builds}` };
};
/** The recipe this "build" prepares for; a test moves it like a deploy. */
let recipeOverride: string | undefined;
export const setRecipeOverride = (recipe: string | undefined) => {
  recipeOverride = recipe;
};
const e2bConnector = makeE2BConnector(teamApi);
export const connectors: OrbProviderConnectors = {
  e2b: {
    ...e2bConnector,
    recipe: async () => recipeOverride ?? (await e2bConnector.recipe()),
  },
};

const principal = (userId: UserId) =>
  Schema.decodeUnknownSync(Principal)({
    userId,
    credentialScopes: ["personal", "workspace"],
  });

export const app = (userId: UserId) => {
  const router = new Hono<AppEnv>();
  router.use("*", requestId);
  router.use("*", async (context, next) => {
    context.set("principal", principal(userId));
    await next();
  });
  router.route(
    "/personal/orb-providers",
    makePersonalOrbProviderRoutes({ connectors }),
  );
  router.route(
    "/workspaces/:workspaceSlug/orb-providers",
    makeWorkspaceOrbProviderRoutes({ connectors }),
  );
  router.onError(errorHandler);
  return router;
};

export const call = async (
  userId: UserId,
  path: string,
  method: "GET" | "PUT" | "POST" | "DELETE" = "GET",
  body?: unknown,
  bindings: Bindings = deployed,
) => {
  const response = await app(userId).request(
    path,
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
    // biome-ignore lint/suspicious/noExplicitAny: response shapes are asserted below.
    body: (await response.json()) as any,
  };
};

export const personal = "/personal/orb-providers";
export const workspace = `/workspaces/${workspaceSlug}/orb-providers`;

export const connect = (
  userId: UserId,
  base: string,
  apiKey: string,
  bindings: Bindings = deployed,
) =>
  call(
    userId,
    `${base}/e2b/connection`,
    "PUT",
    { credentials: { apiKey } },
    bindings,
  );

export const e2bOf = (data: {
  readonly providers: ReadonlyArray<{ readonly id: string }>;
}) =>
  // biome-ignore lint/suspicious/noExplicitAny: response shapes are asserted below.
  data.providers.find(({ id }) => id === "e2b") as any;

/**
 * Runs the connection's preparation object's steps until it stops, as its
 * alarms do, with the fake E2B team.
 */
export const prepare = async (key: OrbConnectionKey, bindings = deployed) => {
  for (let step = 0; step < 12; step += 1) {
    const outcome = await advanceConnection(bindings, env.DB, key, connectors);
    if (outcome.nextStepInMs === undefined) return;
  }
  throw new Error("Preparation never finished.");
};

export const thread = async (id: string, projectId: string, userId: UserId) => {
  await env.DB.prepare(
    "INSERT INTO threads (id, project_id, owner_user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
  )
    .bind(id, projectId, userId, timestamp, timestamp)
    .run();
  return id;
};

/** What the Thread repository writes beside a new Thread. */
export const pin = async (
  threadId: string,
  userId: UserId,
  projectId: string | null,
  bindings: Bindings = deployed,
) => {
  const resolved = await resolveThreadExecutionPin({
    db: env.DB,
    bindings,
    userId,
    projectId,
    runnerProfileId: undefined,
    connectors,
  });
  if (resolved === undefined) throw new Error("no pin");
  await env.DB.prepare(
    `UPDATE execution_workspace
        SET provider = ?, runner_profile_id = ?, account_scope = ?,
            account_owner_id = ?, provider_account = ?,
            provider_template = ?
      WHERE thread_id = ? AND state = 'uninitialized'
        AND account_scope IS NULL`,
  )
    .bind(
      resolved.provider,
      resolved.runnerProfileId,
      resolved.credentialScope,
      resolved.credentialOwnerId,
      resolved.credentialAccount,
      resolved.providerTemplate,
      threadId,
    )
    .run();
  return resolved;
};

export const target = (threadId: string, bindings: Bindings = deployed) =>
  Effect.runPromise(
    resolveExecutionTarget(bindings, threadId, { admission: false }),
  );

export const apiKeyOf = (
  credential: Awaited<ReturnType<typeof target>>["credential"],
) => {
  if (credential.scope !== "personal" && credential.scope !== "workspace")
    throw new Error(`no connection: ${credential.scope}`);
  return Redacted.value(credential.credentials).apiKey;
};

/** Resets the fake E2B teams and seeds the people, workspace, and Projects. */
export const seedOrbProviderRoutes = async () => {
  recipeOverride = undefined;
  teams.clear();
  revoked.clear();
  builds = 0;
  await env.DB.batch([
    ...[owner, member, solo].map((id) =>
      env.DB.prepare(
        'INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)',
      ).bind(id, id, `${id}@example.com`, 1, 1),
    ),
    env.DB.prepare(
      "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)",
    ).bind(workspaceId, "Orb Routes", workspaceSlug, 1),
    env.DB.prepare(
      "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)",
    ).bind("orb-owner-member", workspaceId, owner, "owner", 1),
    env.DB.prepare(
      "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)",
    ).bind("orb-member-member", workspaceId, member, "member", 1),
    ...[
      [personalProject, solo, null],
      [workspaceProject, member, workspaceId],
    ].map(([id, userId, workspace]) =>
      env.DB.prepare(
        `INSERT INTO projects (
           id, owner_user_id, workspace_id, name, runner_profile_id,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, 'a1.medium', ?, ?)`,
      ).bind(id, userId, workspace, `Project ${id}`, timestamp, timestamp),
    ),
  ]);
};
