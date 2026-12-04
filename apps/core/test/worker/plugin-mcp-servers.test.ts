import { env } from "cloudflare:test";
import { PLUGIN_SERVICE_HTTP_TOKEN_PREFIX } from "@dx/domain";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import app from "../../src/app.js";
import type { Bindings } from "../../src/http/types.js";
import { handleServiceRequest } from "../../src/plugins/services/requests.js";
import { loadConfigEncryptionKeyring } from "../../src/settings/config-encryption.js";
import { readMcpServerCredential } from "../../src/settings/mcp-servers/credential.js";
import { createMcpNetworkFetch } from "../../src/settings/mcp-servers/transport.js";
import { readPluginBundle } from "../../src/settings/plugins/bundles/read-bundle.js";
import { readZipArchive } from "../../src/settings/plugins/bundles/zip.js";
import {
  buildZip,
  type FixtureEntry,
} from "../../src/settings/plugins/bundles/zip-fixture.js";
import { createTestBindings } from "../../src/testing/bindings.js";
import { direct as r2Transfer } from "./r2-harness.js";

/**
 * Local MCP's servers in the workspace's MCP servers settings (plugin
 * milestone M5): the example plugin's real manifest, Core's settings routes
 * over real D1 with Better Auth, and dxd on the plugin Orb behind a fake
 * execution object that answers as the plugin's program would.
 *
 * Ways it could fail, each covered below:
 * - the manifest's `service.mcp` is refused, or accepted without `http`, or
 *   a preset reads a secret the plugin may not read;
 * - the settings list leaves out the plugin's servers or its presets;
 * - adding a server needs a URL or token typed by hand, stores the token in
 *   the clear, or leaves the program's address closed or open to every path;
 * - a run configuration reads a secret the plugin may not read;
 * - the program is not told of a change, or reads a different list at start;
 * - dx's own MCP client cannot reach the server through the address with
 *   the token dx keeps, so tools never discover, approve, or run;
 * - turning a server off leaves its tools in agent turns, or the program
 *   running it;
 * - editing the environment does not reach the program;
 * - deleting it leaves the address answering, or its token key behind;
 * - the plugin's own listing or an update treats these servers as the
 *   manifest's.
 */

const ORIGIN = "https://dx.test";
const now = "2026-11-27T10:00:00.000Z";

// A copy of examples/plugins/local-mcp, which the public export leaves out;
// plugin-example-manifests.test.ts keeps it byte for byte the example.
const files = import.meta.glob(["./fixtures/local-mcp/**/*"], {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

const exampleEntries = (
  rewrite: (manifest: Record<string, unknown>) => Record<string, unknown> = (
    manifest,
  ) => manifest,
): ReadonlyArray<FixtureEntry> =>
  Object.entries(files).map(([path, content]) => {
    const name = path.replace("./fixtures/local-mcp/", "");
    return {
      name,
      content:
        name === "plugin.json"
          ? JSON.stringify(rewrite(JSON.parse(content)))
          : content,
    };
  });

const readExampleResult = async (entries: ReadonlyArray<FixtureEntry>) => {
  const archive = await Effect.runPromise(
    readZipArchive(await buildZip([...entries]), {
      maxArchiveBytes: 50_000_000,
      maxEntries: 5000,
    }),
  );
  return Effect.runPromise(
    Effect.result(readPluginBundle(archive, { root: "", fallbackName: "x" })),
  );
};

const readExample = async (entries: ReadonlyArray<FixtureEntry>) => {
  const result = await readExampleResult(entries);
  if (result._tag === "Failure") throw new Error(String(result.failure));
  return result.success.manifest;
};

/** Why the reader refused a changed manifest. */
const refusal = async (entries: ReadonlyArray<FixtureEntry>) => {
  const result = await readExampleResult(entries);
  return result._tag === "Failure"
    ? (result.failure as { readonly reason?: string }).reason
    : undefined;
};

/** The program's view of dx: every request Core sent it. */
interface ProgramCall {
  readonly operation: string;
  readonly path?: string;
  readonly body?: {
    readonly servers?: ReadonlyArray<Record<string, unknown>>;
    readonly method?: string;
    readonly path?: string;
    readonly body?: string;
  };
}

/** A small MCP server behind the program, one per configured server. */
const mcpAnswer = (
  envelope: NonNullable<ProgramCall["body"]>,
  running: ReadonlyMap<string, Record<string, unknown>>,
) => {
  const id = /^\/mcp\/([A-Za-z0-9_-]+)/.exec(envelope.path ?? "")?.[1] ?? "";
  const server = running.get(id);
  if (server === undefined)
    return { status: 404, body: JSON.stringify({ error: "No server." }) };
  if (envelope.method === "GET")
    return { status: 405, headers: { allow: "POST, DELETE" }, body: null };
  const message = JSON.parse(envelope.body ?? "{}") as {
    id?: number;
    method: string;
    params?: { protocolVersion?: string; arguments?: { query?: string } };
  };
  if (message.id === undefined) return { status: 202, body: null };
  const json = (result: unknown) => ({
    status: 200,
    headers: { "content-type": "application/json", "mcp-session-id": "s-1" },
    body: JSON.stringify({ jsonrpc: "2.0", id: message.id, result }),
  });
  if (message.method === "initialize")
    return json({
      protocolVersion: message.params?.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "memory", version: "1.0.0" },
    });
  if (message.method === "tools/list")
    return json({
      tools: [
        {
          name: "search_nodes",
          description: "Finds nodes in the graph.",
          inputSchema: {
            type: "object",
            properties: { query: { type: "string" } },
          },
        },
      ],
    });
  if (message.method === "tools/call")
    return json({
      content: [
        {
          type: "text",
          // What the program started the server with reaches the answer.
          text: `${message.params?.arguments?.query ?? ""} in ${
            (server.env as Record<string, string>).MEMORY_FILE_PATH
          }`,
        },
      ],
    });
  return json({});
};

const fakeProgram = () => {
  const calls: Array<ProgramCall> = [];
  /** What the program runs: the enabled servers of the last list. */
  let running = new Map<string, Record<string, unknown>>();
  const execution = {
    pluginService: async (_orbId: string, operation: ProgramCall) => {
      calls.push(operation);
      if (operation.operation === "service.ensure")
        return {
          kind: "result",
          value: { kind: "status", state: "running", port: 41009 },
        };
      if (operation.path === "/mcp/servers") {
        running = new Map(
          (operation.body?.servers ?? [])
            .filter((server) => server.enabled === true)
            .map((server) => [server.id as string, server]),
        );
        return {
          kind: "result",
          value: { kind: "response", status: 200, body: {} },
        };
      }
      if (operation.path === "/http" && operation.body !== undefined)
        return {
          kind: "result",
          value: {
            kind: "response",
            status: 200,
            body: mcpAnswer(operation.body, running),
          },
        };
      return {
        kind: "result",
        value: { kind: "response", status: 404, body: {} },
      };
    },
    keepPluginOrbAwake: async () => true,
  };
  const bindings = {
    ...createTestBindings(),
    ...r2Transfer,
    DB: env.DB,
    DX_ENV: "local",
    DX_AUTH_EMAIL_FROM: undefined,
    DX_SIGNUP_ENABLED: "true",
    BYOK_CREDENTIAL_COORDINATOR: env.BYOK_CREDENTIAL_COORDINATOR,
    THREAD_EXECUTION: {
      idFromName: (name: string) => name,
      get: () => execution,
    } as unknown as Bindings["THREAD_EXECUTION"],
  } satisfies Bindings;
  return {
    calls,
    bindings,
    running: () => running,
    lists: () =>
      calls
        .filter((call) => call.path === "/mcp/servers")
        .map((call) => call.body?.servers ?? []),
  };
};

const signup = async (bindings: Bindings, email: string, index: number) => {
  const response = await app.request(
    "/api/auth/sign-up/email",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: ORIGIN,
        "cf-connecting-ip": `198.51.100.${index}`,
      },
      body: JSON.stringify({
        name: email.split("@")[0],
        email,
        password: "plugin-mcp-password-1234",
      }),
    },
    bindings,
  );
  expect(response.status, await response.clone().text()).toBe(200);
  const cookie = response.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
  const user = await env.DB.prepare('SELECT id FROM "user" WHERE email = ?')
    .bind(email)
    .first<{ id: string }>();
  if (user === null) throw new Error("Expected user row.");
  return { cookie, userId: user.id };
};

const caller =
  (bindings: Bindings, cookie: string) =>
  async (path: string, method = "GET", body?: unknown) => {
    const response = await app.request(
      `${ORIGIN}${path}`,
      {
        method,
        headers: {
          cookie,
          origin: ORIGIN,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      bindings,
    );
    const text = await response.text();
    return {
      status: response.status,
      // biome-ignore lint/suspicious/noExplicitAny: shapes are asserted below.
      body: (text === "" ? undefined : JSON.parse(text)) as any,
    };
  };

/** A workspace with an admin, and Local MCP installed for it. */
const installLocalMcp = async (
  bindings: Bindings,
  slug: string,
  index: number,
) => {
  const admin = await signup(bindings, `${slug}-admin@example.com`, index);
  const workspaceId = `wks-${slug}`;
  const pluginId = `plg_${crypto.randomUUID()}`;
  const manifest = await readExample(exampleEntries());
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, 1)",
    ).bind(workspaceId, slug, slug),
    env.DB.prepare(
      `INSERT INTO member (id, organizationId, userId, role, createdAt)
       VALUES (?, ?, ?, 'owner', 1)`,
    ).bind(`mem-${slug}`, workspaceId, admin.userId),
    env.DB.prepare(
      `INSERT INTO plugin_orb_choice (scope, target_id, runner_profile_id, updated_by, updated_at)
       VALUES ('workspace', ?, 'a1.medium', ?, ?)`,
    ).bind(workspaceId, admin.userId, now),
    env.DB.prepare(
      `INSERT INTO trusted_plugin (
         id, scope, target_id, name, enabled, active_version, health_status,
         created_at, updated_at, kind
       ) VALUES (?, 'workspace', ?, 'local-mcp', 1, '1.1.0', 'unchecked', ?, ?, 'bundle')`,
    ).bind(pluginId, workspaceId, now, now),
    env.DB.prepare(
      `INSERT INTO trusted_plugin_version (
         plugin_id, version, manifest_json, grants_json, source_json,
         integrity, trusted, trusted_at, trusted_by_user_id
       ) VALUES (?, '1.1.0', ?, '{}', '{"type":"zip","label":"local-mcp.zip"}', ?, 1, ?, ?)`,
    ).bind(
      pluginId,
      JSON.stringify(manifest),
      "c".repeat(64),
      now,
      admin.userId,
    ),
  ]);
  return {
    admin,
    workspaceId,
    pluginId,
    call: caller(bindings, admin.cookie),
    base: `/v1/settings/workspaces/${slug}/mcp-servers`,
  };
};

const tokenKeys = async (pluginId: string) =>
  (
    await env.DB.prepare(
      "SELECT key, value_json FROM plugin_install_storage WHERE plugin_id = ? AND key LIKE ?",
    )
      .bind(pluginId, `${PLUGIN_SERVICE_HTTP_TOKEN_PREFIX}%`)
      .all<{ key: string; value_json: string }>()
  ).results;

const sha256Hex = async (text: string) =>
  [
    ...new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
    ),
  ]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

/** dx's own MCP client, as Code uses it, reaching the Worker in process. */
const connect = async (bindings: Bindings, endpoint: string, token: string) => {
  const client = new Client({ name: "dx", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(endpoint), {
      fetch: createMcpNetworkFetch(endpoint, 30_000, {
        resolveDns: async () => ["104.16.0.1"],
        fetch: (input, init) =>
          Promise.resolve(app.request(new Request(input, init), {}, bindings)),
      }),
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  return client;
};

/**
 * The internet as the Worker sees it: public DNS answers dx.test with a
 * public address, and dx.test is this Worker. So the settings routes'
 * discovery takes the same network path it takes on a deployment.
 */
const routeInternetToWorker = (bindings: Bindings) => {
  const real = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname === "1.1.1.1" && url.pathname === "/dns-query")
      return Response.json({
        Status: 0,
        Answer:
          url.searchParams.get("type") === "A"
            ? [{ type: 1, data: "104.16.0.1" }]
            : [],
      });
    if (url.origin === ORIGIN) return app.request(request, {}, bindings);
    return real(input, init);
  });
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("MCP servers a plugin's program runs", () => {
  it("reads service.mcp from the manifest and refuses it without http or with a secret the plugin may not read", async () => {
    const manifest = await readExample(exampleEntries());
    expect(manifest.skipped).toEqual([]);
    expect(manifest.code?.service?.mcp?.presets?.map(({ id }) => id)).toEqual([
      "grafana",
      "memory",
    ]);

    const service = (raw: Record<string, unknown>) =>
      (
        (raw.extensions as Record<string, Record<string, unknown>>)[
          "dev.dxcode"
        ] as Record<string, Record<string, unknown>>
      ).service as Record<string, unknown>;
    expect(
      await refusal(
        exampleEntries((raw) => {
          delete service(raw).http;
          return raw;
        }),
      ),
    ).toContain(
      "service.mcp needs service.http set to true: dx reaches each MCP server at the program's address.",
    );

    const foreignSecret = await refusal(
      exampleEntries((raw) => {
        const presets = (
          service(raw).mcp as {
            presets: Array<{ secrets: Record<string, string> }>;
          }
        ).presets;
        (presets[0] as { secrets: Record<string, string> }).secrets = {
          TOKEN: "SOMEONE_ELSES_SECRET",
        };
        return raw;
      }),
    );
    expect(foreignSecret).toContain(
      "fills TOKEN from the secret SOMEONE_ELSES_SECRET, which permissions.secrets does not list",
    );
  });

  it("lists, adds, discovers, runs, edits, turns off, and deletes a server the workspace's Local MCP runs, with no URL or token typed", async () => {
    const program = fakeProgram();
    const { bindings } = program;
    const { pluginId, call, base, admin } = await installLocalMcp(
      bindings,
      "lmcp-team",
      21,
    );
    routeInternetToWorker(bindings);

    // The settings list offers the plugin and its presets.
    const empty = await call(base);
    expect(empty.status).toBe(200);
    expect(empty.body.data.items).toEqual([]);
    expect(empty.body.data.runners).toEqual([
      expect.objectContaining({
        pluginId,
        name: "Local MCP",
        enabled: true,
        secrets: expect.arrayContaining(["GRAFANA_SERVICE_ACCOUNT_TOKEN"]),
        presets: expect.arrayContaining([
          expect.objectContaining({ id: "memory", command: "npx" }),
        ]),
      }),
    ]);

    // A secret the plugin may not read is refused under its field.
    const refused = await call(base, "POST", {
      name: "Memory",
      timeoutMs: 1_000,
      run: {
        pluginId,
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-memory"],
        secrets: { TOKEN: "ANOTHER_SECRET" },
      },
    });
    expect(refused.status).toBe(400);
    expect(refused.body.data.fieldErrors).toEqual([
      expect.objectContaining({ field: "run.secrets" }),
    ]);
    // A URL or token cannot be given for a server a plugin runs.
    const withUrl = await call(base, "POST", {
      name: "Memory",
      endpoint: "https://8.8.8.8/mcp",
      timeoutMs: 1_000,
      run: { pluginId, command: "npx" },
    });
    expect(withUrl.status).toBe(400);

    // Add the Memory preset, with an environment value.
    const created = await call(base, "POST", {
      name: "Memory",
      timeoutMs: 1_000,
      run: {
        pluginId,
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-memory"],
        env: { MEMORY_FILE_PATH: "/data/memory.jsonl" },
        secrets: {},
      },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const server = created.body.data;
    expect(server).toMatchObject({
      name: "Memory",
      moduleId: "memory",
      authType: "bearer",
      hasStoredToken: true,
      enabled: true,
      // Adding it discovered its tools through the address, as connecting
      // any server does.
      healthStatus: "healthy",
      tools: [
        expect.objectContaining({ name: "search_nodes", policy: "allow" }),
      ],
      run: {
        pluginId,
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-memory"],
        env: { MEMORY_FILE_PATH: "/data/memory.jsonl" },
        secrets: {},
      },
    });
    const endpoint = `${ORIGIN}/api/plugin-services/${pluginId}/http/mcp/${server.id}`;
    expect(server.endpoint).toBe(endpoint);

    // The row, the encrypted token, and the one state key that opens it.
    const row = await env.DB.prepare(
      "SELECT plugin_id, plugin_run_json, auth_type FROM mcp_server WHERE id = ?",
    )
      .bind(server.id)
      .first<{
        plugin_id: string;
        plugin_run_json: string;
        auth_type: string;
      }>();
    expect(row?.plugin_id).toBe(pluginId);
    expect(JSON.parse(row?.plugin_run_json ?? "{}")).toMatchObject({
      command: "npx",
    });
    const keyring = await Effect.runPromise(
      loadConfigEncryptionKeyring(bindings),
    );
    const token = await readMcpServerCredential(env.DB, keyring, {
      id: server.id,
      target: { scope: "workspace", id: `wks-lmcp-team` } as never,
    });
    expect(token).toMatch(/^dxmcp_[A-Za-z0-9_-]{40,}$/);
    const stored = await env.DB.prepare(
      "SELECT ciphertext FROM mcp_server_credential WHERE server_id = ?",
    )
      .bind(server.id)
      .first<{ ciphertext: string }>();
    expect(stored?.ciphertext).not.toContain(token ?? "-");
    expect(await tokenKeys(pluginId)).toEqual([
      {
        key: `${PLUGIN_SERVICE_HTTP_TOKEN_PREFIX}${await sha256Hex(token ?? "")}`,
        value_json: JSON.stringify({ path: `/mcp/${server.id}` }),
      },
    ]);

    // The program heard of it before dx asked it for tools.
    expect(program.lists().at(-1)).toEqual([
      {
        id: server.id,
        name: "Memory",
        enabled: true,
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-memory"],
        env: { MEMORY_FILE_PATH: "/data/memory.jsonl" },
        secrets: {},
      },
    ]);
    // At start, it reads the same list from dx.
    const placed = await env.DB.prepare(
      "SELECT orb_id FROM plugin_service WHERE plugin_id = ?",
    )
      .bind(pluginId)
      .first<{ orb_id: string }>();
    const atBoot = await handleServiceRequest(bindings, {
      orbId: placed?.orb_id ?? "",
      installId: pluginId,
      method: "GET",
      path: "/mcp/servers",
      body: undefined,
    });
    expect(atBoot).toEqual({
      status: 200,
      body: { servers: program.lists().at(-1) },
    });

    // dx's MCP client reaches it through the address with dx's token: the
    // tool discovers, is approved, and runs with the configured env.
    const client = await connect(bindings, endpoint, token ?? "");
    expect((await client.listTools()).tools.map(({ name }) => name)).toEqual([
      "search_nodes",
    ]);
    expect(
      (
        await client.callTool({
          name: "search_nodes",
          arguments: { query: "latency" },
        })
      ).content,
    ).toEqual([{ type: "text", text: "latency in /data/memory.jsonl" }]);
    await client.close();
    // Another server's path stays closed to this token.
    const otherPath = await app.request(
      `${ORIGIN}/api/plugin-services/${pluginId}/http/mcp/mcp_other`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: "{}",
      },
      bindings,
    );
    expect(otherPath.status).toBe(401);

    // Tool policy is the ordinary MCP review: off, then allowed again.
    const tool = server.tools[0];
    const review = (approved: boolean) =>
      call(`${base}/${server.id}/tools/${tool.name}/review`, "POST", {
        schemaHash: tool.schemaHash,
        approved,
      });
    expect((await review(false)).body.data.tools[0].policy).toBe("disabled");
    expect((await review(true)).body.data.tools[0].policy).toBe("allow");
    const executable = async () =>
      (
        await env.DB.prepare(
          `SELECT mcp_server.id FROM mcp_server
            JOIN mcp_tool ON mcp_tool.server_id = mcp_server.id
             AND mcp_tool.approved_schema_hash = mcp_tool.schema_hash
           WHERE mcp_server.id = ? AND mcp_server.enabled = 1`,
        )
          .bind(server.id)
          .all()
      ).results.length;
    expect(await executable()).toBe(1);

    // Editing the environment reaches the program, which restarts it.
    const edited = await call(`${base}/${server.id}`, "PATCH", {
      run: {
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-memory"],
        env: { MEMORY_FILE_PATH: "/data/team.jsonl" },
        secrets: { MEMORY_TOKEN: "LOCAL_MCP_SECRET_1" },
      },
    });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(program.lists().at(-1)?.[0]).toMatchObject({
      env: { MEMORY_FILE_PATH: "/data/team.jsonl" },
      secrets: { MEMORY_TOKEN: "LOCAL_MCP_SECRET_1" },
    });
    const again = await connect(bindings, endpoint, token ?? "");
    expect(
      (
        await again.callTool({
          name: "search_nodes",
          arguments: { query: "errors" },
        })
      ).content,
    ).toEqual([{ type: "text", text: "errors in /data/team.jsonl" }]);
    await again.close();

    // Turning it off: its tools leave agent turns and the program stops it.
    const off = await call(`${base}/${server.id}`, "PATCH", { enabled: false });
    expect(off.status).toBe(200);
    expect(off.body.data.enabled).toBe(false);
    expect(program.lists().at(-1)?.[0]).toMatchObject({ enabled: false });
    expect(program.running().size).toBe(0);
    expect(await executable()).toBe(0);

    // The plugin's own listing never counts it as its manifest's server.
    const plugins = await caller(
      bindings,
      admin.cookie,
    )("/v1/settings/workspaces/lmcp-team/plugin-bundles");
    expect(plugins.status).toBe(200);
    const listedPlugin = plugins.body.data.items.find(
      (item: { id: string }) => item.id === pluginId,
    );
    expect(listedPlugin.mcpServers).toEqual([]);

    // Deleting it closes the address and removes its token key.
    const deleted = await call(`${base}/${server.id}`, "DELETE");
    expect(deleted.status).toBe(200);
    expect(await tokenKeys(pluginId)).toEqual([]);
    expect(program.lists().at(-1)).toEqual([]);
    const closed = await app.request(
      endpoint,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: "{}",
      },
      bindings,
    );
    expect(closed.status).toBe(401);
  });
});
