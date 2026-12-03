import { env } from "cloudflare:test";
import { E2B_ORB_PROFILES, Principal, type UserId } from "@dx/domain";
import { Effect, Redacted, Schema } from "effect";
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import { makeE2BConnector } from "../../src/execution/e2b/connector.js";
import type {
  E2BTeamApi,
  ListedTeamTemplate,
} from "../../src/execution/e2b/team-templates.js";
import { resolveExecutionTarget } from "../../src/execution/runner-profiles/execution.js";
import { errorHandler } from "../../src/http/http-errors.js";
import { requestId } from "../../src/http/request-id.js";
import type { AppEnv, Bindings } from "../../src/http/types.js";
import {
  type OrbConnectionKey,
  recordFullSize,
} from "../../src/plugins/execution/connections-d1.js";
import type { OrbProviderConnectors } from "../../src/plugins/execution/connector.js";
import { makePersonalOrbProviderRoutes } from "../../src/plugins/execution/orb-provider-routes.js";
import { resolveThreadExecutionPin } from "../../src/plugins/execution/orb-providers.js";
import { advanceConnection } from "../../src/plugins/execution/preparation.js";
import { TEST_CONFIG_ENCRYPTION_KEYS } from "../../src/testing/bindings.js";

/**
 * Named Orb connections: one person connects E2B Cloud and a self-hosted
 * server that speaks E2B's API, each named and offering its own sizes, and
 * starts Threads on each, in workerd with real D1.
 */

const solo = "named-orbs-solo" as UserId;
const project = "prj_00000000-0000-4000-8000-0000000005b1";
const timestamp = "2026-12-02T00:00:00.000Z";
const server = "https://orbs.example.com";

const bindings: Bindings = {
  DB: env.DB,
  DX_RUNTIME_MODE: "deployed",
  DX_CONFIG_ENCRYPTION_KEYS: TEST_CONFIG_ENCRYPTION_KEYS,
  DX_RUNNER_PROFILE_CATALOG: JSON.stringify({
    version: 1,
    defaultProfileId: "a1.small",
    profiles: E2B_ORB_PROFILES.map((profile) => ({
      id: profile.id,
      label: profile.label,
      adapter: "e2b",
      template: `deployment-${profile.templateSuffix}`,
      resources: profile.resources,
      isolation: "sandbox",
      availability: "available",
      capabilities: [
        "git",
        "environment-variables",
        "internet-access",
        "persistent-workspace",
        "pause-resume",
      ],
    })),
  }),
};

/**
 * Two fake servers: E2B Cloud names templates `<team>/<name>`; the
 * self-hosted one (any `apiUrl`) names them without a team.
 */
const servers = new Map<string, Array<ListedTeamTemplate>>();
let builds = 0;
const built: Array<string> = [];
const serverOf = (apiUrl: string | undefined) => apiUrl ?? "cloud";
const start = (apiUrl: string | undefined, name: string) => {
  builds += 1;
  built.push(`${serverOf(apiUrl)} ${name}`);
  const listed = servers.get(serverOf(apiUrl)) ?? [];
  listed.push({
    templateID: `t${builds}`,
    buildID: `b${builds}`,
    buildStatus: "ready",
    names: [apiUrl === undefined ? `team-a/${name}` : name],
    aliases: [name],
  });
  servers.set(serverOf(apiUrl), listed);
  return { templateId: `t${builds}`, buildId: `b${builds}` };
};
/** Each server and the key it was sent, as `<server> <key>`. */
const reached: Array<string> = [];
const teamApi: E2BTeamApi = {
  listTemplates: async ({ apiKey, apiUrl }) => {
    reached.push(`${serverOf(apiUrl)} ${apiKey}`);
    return servers.get(serverOf(apiUrl)) ?? [];
  },
  buildBase: async ({ apiUrl }, name) => start(apiUrl, name),
  buildProfile: async ({ apiUrl }, name) => start(apiUrl, name),
  buildStatus: async () => "ready",
};
const connectors: OrbProviderConnectors = { e2b: makeE2BConnector(teamApi) };

const app = () => {
  const router = new Hono<AppEnv>();
  router.use("*", requestId);
  router.use("*", async (context, next) => {
    context.set(
      "principal",
      Schema.decodeUnknownSync(Principal)({
        userId: solo,
        credentialScopes: ["personal", "workspace"],
      }),
    );
    await next();
  });
  router.route(
    "/personal/orb-providers",
    makePersonalOrbProviderRoutes({ connectors }),
  );
  router.onError(errorHandler);
  return router;
};

const call = async (
  path: string,
  method: "GET" | "PUT" | "POST" | "DELETE" = "GET",
  body?: unknown,
) => {
  const response = await app().request(
    `/personal/orb-providers${path}`,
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

const prepare = async (connectionId: string) => {
  const key: OrbConnectionKey = {
    scope: "personal",
    targetId: solo,
    providerId: "e2b",
    connectionId,
  };
  for (let step = 0; step < 12; step += 1) {
    const outcome = await advanceConnection(bindings, env.DB, key, connectors);
    if (outcome.nextStepInMs === undefined) return;
  }
  throw new Error("Preparation never finished.");
};

const e2b = (data: {
  readonly providers: ReadonlyArray<{ readonly id: string }>;
}) =>
  // biome-ignore lint/suspicious/noExplicitAny: shapes are asserted below.
  data.providers.find(({ id }) => id === "e2b") as any;

let threads = 0;
/** A new Thread pinned as Thread creation pins it. */
const startThread = async (
  runnerProfileId: string,
  orbConnectionId?: string,
) => {
  threads += 1;
  const id = `thr_00000000-0000-4000-8000-${String(threads).padStart(12, "0")}`;
  const pin = await resolveThreadExecutionPin({
    db: env.DB,
    bindings,
    userId: solo,
    projectId: project,
    runnerProfileId,
    ...(orbConnectionId === undefined ? {} : { orbConnectionId }),
    connectors,
  });
  if (pin === undefined) throw new Error("no pin");
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO threads (id, project_id, owner_user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    ).bind(id, project, solo, timestamp, timestamp),
    env.DB.prepare(
      `UPDATE execution_workspace
          SET provider = ?, runner_profile_id = ?, account_scope = ?,
              account_owner_id = ?, provider_account = ?,
              provider_template = ?, account_connection_id = ?
        WHERE thread_id = ? AND state = 'uninitialized'
          AND account_scope IS NULL`,
    ).bind(
      pin.provider,
      pin.runnerProfileId,
      pin.credentialScope,
      pin.credentialOwnerId,
      pin.credentialAccount,
      pin.providerTemplate,
      pin.credentialConnectionId ?? null,
      id,
    ),
  ]);
  return { id, pin };
};

/** The credentials a Thread's next Orb operation runs with. */
const credentialsOf = async (threadId: string) => {
  const { credential } = await Effect.runPromise(
    resolveExecutionTarget(bindings, threadId, { admission: false }),
  );
  if (credential.scope !== "personal")
    return { unavailable: "reason" in credential ? credential.reason : "" };
  return Redacted.value(credential.credentials);
};

beforeEach(async () => {
  servers.clear();
  built.length = 0;
  reached.length = 0;
  builds = 0;
  await env.DB.batch([
    env.DB.prepare(
      'INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)',
    ).bind(solo, solo, `${solo}@example.com`, 1, 1),
    env.DB.prepare(
      `INSERT INTO projects (
         id, owner_user_id, workspace_id, name, runner_profile_id,
         created_at, updated_at
       ) VALUES (?, ?, NULL, 'Named Orbs', 'a1.small', ?, ?)`,
    ).bind(project, solo, timestamp, timestamp),
  ]);
});

describe("Named Orb connections in workerd with real D1", () => {
  it("connects E2B Cloud and a self-hosted server side by side and starts a Thread on each", async () => {
    const cloud = await call("/e2b/connections", "POST", {
      name: "E2B Cloud",
      credentials: { apiKey: "key-cloud" },
    });
    expect(cloud.status).toBe(200);
    const selfHosted = await call("/e2b/connections", "POST", {
      name: "Self-hosted Mumbai",
      credentials: { apiKey: "key-server", apiUrl: server },
      sizes: ["a1.small", "a1.medium"],
    });
    expect(selfHosted.status).toBe(200);
    const connections = e2b(selfHosted.body.data).connections;
    // The scope's first connection keeps the provider's ID, as before names.
    expect(connections.map(({ id }: { id: string }) => id)[0]).toBe("e2b");
    const serverId: string = connections[1].id;
    expect(serverId).toMatch(/^oc_/);
    await prepare("e2b");
    await prepare(serverId);

    // Templates are built only for the sizes each connection offers.
    expect(built.filter((name) => name.startsWith(server))).toHaveLength(3);
    expect(built.some((name) => name === `${server} a1-tiny`)).toBe(false);
    expect(built.filter((name) => name.startsWith("cloud"))).toHaveLength(4);

    const listed = (await call("")).body.data;
    expect(e2b(listed).connections).toMatchObject([
      {
        id: "e2b",
        name: "E2B Cloud",
        sizes: ["a1.tiny", "a1.small", "a1.medium"],
        values: {},
        account: "team-a",
        status: "ready",
        unavailableSizes: [],
      },
      {
        id: serverId,
        name: "Self-hosted Mumbai",
        sizes: ["a1.small", "a1.medium"],
        // The server's URL shows in the edit form; the key never does.
        values: { apiUrl: server },
        account: "orbs.example.com",
        status: "ready",
        unavailableSizes: [],
      },
    ]);
    expect(JSON.stringify(listed)).not.toContain("key-server");
    // The Orb picker offers both, each named, each with its own sizes.
    expect(listed.resolved).toEqual([
      {
        providerId: "e2b",
        scope: "personal",
        account: "team-a",
        status: "ready",
        connectionId: "e2b",
        connectionName: "E2B Cloud",
        unavailableSizes: [],
      },
      {
        providerId: "e2b",
        scope: "personal",
        account: "orbs.example.com",
        status: "ready",
        connectionId: serverId,
        connectionName: "Self-hosted Mumbai",
        unavailableSizes: [
          { id: "a1.tiny", reason: "Not offered on this connection." },
        ],
      },
    ]);

    // "E2B Cloud · a1.small" and "Self-hosted Mumbai · a1.medium".
    const onCloud = await startThread("a1.small", "e2b");
    const onServer = await startThread("a1.medium", serverId);
    expect(onCloud.pin).toMatchObject({
      credentialAccount: "team-a",
      providerTemplate: expect.stringMatching(/^dx-orb-.*-a1-small$/),
    });
    expect(onCloud.pin.credentialConnectionId).toBeUndefined();
    expect(onServer.pin).toMatchObject({
      credentialAccount: "orbs.example.com",
      credentialConnectionId: serverId,
      providerTemplate: expect.stringMatching(/^dx-orb-.*-a1-medium$/),
    });
    expect(await credentialsOf(onCloud.id)).toEqual({ apiKey: "key-cloud" });
    expect(await credentialsOf(onServer.id)).toEqual({
      apiKey: "key-server",
      apiUrl: server,
    });

    // A size the named connection does not offer is refused, never moved
    // to another account; an unknown connection is refused too.
    await expect(startThread("a1.tiny", serverId)).rejects.toMatchObject({
      _tag: "OrbUnavailable",
      reason: "size-unavailable",
    });
    await expect(startThread("a1.small", "oc_unknown")).rejects.toMatchObject({
      _tag: "OrbUnavailable",
      reason: "no-provider",
    });
    // Without a name, the first connection that offers the size runs it.
    expect((await startThread("a1.tiny")).pin.credentialAccount).toBe("team-a");
    // The project's connection is preferred when it offers the size.
    await env.DB.prepare(
      "UPDATE projects SET orb_connection_id = ? WHERE id = ?",
    )
      .bind(serverId, project)
      .run();
    expect((await startThread("a1.small")).pin.credentialAccount).toBe(
      "orbs.example.com",
    );
    expect((await startThread("a1.tiny")).pin.credentialAccount).toBe("team-a");

    // A full server: its size shows as full, and the connection stays ready.
    await recordFullSize(
      env.DB,
      {
        scope: "personal",
        targetId: solo,
        providerId: "e2b",
        connectionId: serverId,
      },
      "a1.medium",
      new Date().toISOString(),
    ).run();
    const full = (await call("")).body.data;
    expect(full.resolved[1]).toMatchObject({
      connectionId: serverId,
      status: "ready",
      fullSizes: ["a1.medium"],
    });
    expect(e2b(full).connections[1]).toMatchObject({
      status: "ready",
      fullSizes: ["a1.medium"],
    });
    expect(
      (await startThread("a1.medium", serverId)).pin.credentialAccount,
    ).toBe("orbs.example.com");

    // Renaming builds nothing; two connections never share a name.
    const before = builds;
    const renamed = await call(`/e2b/connections/${serverId}`, "PUT", {
      name: "Self-hosted Pune",
    });
    expect(renamed.status).toBe(200);
    expect(e2b(renamed.body.data).connections[1].name).toBe("Self-hosted Pune");
    expect(builds).toBe(before);
    expect(
      (
        await call(`/e2b/connections/${serverId}`, "PUT", {
          name: "e2b cloud",
        })
      ).status,
    ).toBe(400);

    // Removing a connection stops its Threads only.
    const removed = await call(`/e2b/connections/${serverId}`, "DELETE");
    expect(removed.status).toBe(200);
    expect(e2b(removed.body.data).connections).toHaveLength(1);
    expect(await credentialsOf(onServer.id)).toEqual({
      unavailable: "removed",
    });
    expect(await credentialsOf(onCloud.id)).toEqual({ apiKey: "key-cloud" });
  });

  it("changes a connection's sizes with its saved key, keeping its Threads", async () => {
    const created = await call("/e2b/connections", "POST", {
      credentials: { apiKey: "key-server", apiUrl: server },
      sizes: ["a1.small"],
    });
    // Without a name it takes the server's host.
    const [connection] = e2b(created.body.data).connections;
    expect(connection).toMatchObject({
      id: "e2b",
      name: "orbs.example.com",
      sizes: ["a1.small"],
    });
    await prepare("e2b");
    const pinned = await startThread("a1.small");

    const widened = await call("/e2b/connections/e2b", "PUT", {
      sizes: ["a1.small", "a1.medium"],
    });
    expect(widened.status).toBe(200);
    // The new size builds while the ready version keeps serving.
    expect(e2b(widened.body.data).connections[0]).toMatchObject({
      sizes: ["a1.small", "a1.medium"],
    });
    await prepare("e2b");
    expect(built.some((name) => name.endsWith("a1-medium"))).toBe(true);
    expect((await startThread("a1.medium")).pin.credentialAccount).toBe(
      "orbs.example.com",
    );
    // The saved key stayed, and the earlier Thread still runs.
    expect(await credentialsOf(pinned.id)).toEqual({
      apiKey: "key-server",
      apiUrl: server,
    });
  });

  it("never sends a saved key to a server other than the one it was saved for", async () => {
    await call("/e2b/connections", "POST", {
      name: "E2B Cloud",
      credentials: { apiKey: "key-cloud" },
    });
    await call("/e2b/connections", "POST", {
      name: "Self-hosted",
      credentials: { apiKey: "key-server", apiUrl: server },
    });
    const [cloud, selfHosted] = e2b((await call("")).body.data).connections;
    reached.length = 0;

    // E2B Cloud's key is not sent to a URL someone types in later.
    const moved = await call(`/e2b/connections/${cloud.id}`, "PUT", {
      credentials: { apiUrl: "https://elsewhere.example" },
    });
    expect(moved.status).toBe(400);
    // Nor is a self-hosted server's key sent to E2B Cloud when its URL is
    // cleared.
    const cleared = await call(`/e2b/connections/${selfHosted.id}`, "PUT", {
      credentials: {},
    });
    expect(cleared.status).toBe(400);
    expect(reached).toEqual([]);
    expect(e2b((await call("")).body.data).connections).toMatchObject([
      { id: cloud.id, values: {} },
      { id: selfHosted.id, values: { apiUrl: server } },
    ]);

    // With the key sent again, the URL changes.
    const rekeyed = await call(`/e2b/connections/${cloud.id}`, "PUT", {
      credentials: {
        apiKey: "key-elsewhere",
        apiUrl: "https://elsewhere.example",
      },
    });
    expect(rekeyed.status).toBe(200);
    expect(reached).toEqual(["https://elsewhere.example key-elsewhere"]);
    // The same server keeps its saved key: a new size set needs none.
    reached.length = 0;
    const resized = await call(`/e2b/connections/${selfHosted.id}`, "PUT", {
      credentials: { apiUrl: server },
      sizes: ["a1.small"],
    });
    expect(resized.status).toBe(200);
    expect(reached).toEqual([`${server} key-server`]);
  });

  it("keeps both connections when two first Adds race", async () => {
    const [first, second] = await Promise.all([
      call("/e2b/connections", "POST", {
        name: "E2B Cloud",
        credentials: { apiKey: "key-cloud" },
      }),
      call("/e2b/connections", "POST", {
        name: "Self-hosted",
        credentials: { apiKey: "key-server", apiUrl: server },
      }),
    ]);
    expect([first.status, second.status]).toEqual([200, 200]);
    const connections = e2b((await call("")).body.data).connections;
    expect(
      connections.map(({ name }: { name: string }) => name).sort(),
    ).toEqual(["E2B Cloud", "Self-hosted"]);
    expect(
      connections.filter(({ id }: { id: string }) => id === "e2b"),
    ).toHaveLength(1);
    // Each kept its own key.
    for (const connection of connections) {
      const found = await env.DB.prepare(
        "SELECT connection_id FROM orb_connection WHERE target_id = ? AND connection_id = ?",
      )
        .bind(solo, connection.id)
        .first();
      expect(found).not.toBeNull();
    }
  });
});
