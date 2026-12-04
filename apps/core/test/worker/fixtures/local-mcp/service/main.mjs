// Local MCP: runs MCP servers that only speak stdio on this plugin's Orb.
//
// People add, edit, turn off, and delete the servers in dx's Settings →
// Integrations & MCP; dx keeps their configuration and tokens. This program
// runs them. dxd starts it and restarts it when it exits. dx calls it on
// $PORT:
//   POST /mcp/servers   the whole server list, after every change
//   POST /http          a request to its address ($DX_HTTP_URL), which dx
//                       relays only with a token dx issued for that server
//   POST /calls/select  a row picked on its status page
// It calls dx at $DX_API: GET /mcp/servers at start, and the status page's
// state. Plain Node 18+, no dependencies.

import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { McpProcess } from "./mcp-process.mjs";

const DX_API = process.env.DX_API;
const DX_TOKEN = process.env.DX_TOKEN;
const VIEW = "servers";
const DATA = join(homedir(), ".local", "share", "local-mcp");
const BIN = join(DATA, "bin");
mkdirSync(BIN, { recursive: true });

/** Secret names the manifest grants; each arrives as an environment variable. */
const SECRET_NAMES = [
  "GRAFANA_SERVICE_ACCOUNT_TOKEN",
  ...Array.from({ length: 8 }, (_, index) => `LOCAL_MCP_SECRET_${index + 1}`),
];

const log = (...parts) => console.log(new Date().toISOString(), ...parts);

// ─── dx ───────────────────────────────────────────────────────────────────

const dx = async (method, path, body) => {
  const response = await fetch(`${DX_API}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${DX_TOKEN}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  const parsed = text === "" ? {} : JSON.parse(text);
  if (!response.ok)
    throw new Error(parsed.error?.message ?? `dx answered ${response.status}`);
  return parsed;
};

// ─── Servers ──────────────────────────────────────────────────────────────

/** @type {Map<string, { config: object, process: McpProcess | null }>} */
const servers = new Map();
let selectedId = null;

const environmentOf = (config) => {
  const env = { ...config.env };
  for (const [name, secret] of Object.entries(config.secrets ?? {})) {
    const value = process.env[secret];
    if (value !== undefined && value !== "") env[name] = value;
  }
  return env;
};

const missingSecrets = (config) =>
  Object.values(config.secrets ?? {}).filter(
    (secret) => (process.env[secret] ?? "") === "",
  );

/** What changes how the process runs; a rename does not restart it. */
const runKey = (config) =>
  JSON.stringify([
    config.command,
    config.args,
    config.env,
    config.secrets,
    config.install ?? "",
  ]);

const startProcess = (config) =>
  new McpProcess({
    id: config.id,
    name: config.name,
    command: config.command,
    args: config.args ?? [],
    env: environmentOf(config),
    install: config.install ?? "",
    secretNames: SECRET_NAMES,
    dataDir: join(DATA, "servers", config.id),
    binDir: BIN,
    onChange: () => schedulePublish(),
    log,
  });

/** Runs exactly the enabled servers of `list`, restarting changed ones. */
const reconcile = (list) => {
  const wanted = new Map(list.map((config) => [config.id, config]));
  for (const [id, entry] of servers)
    if (!wanted.has(id)) {
      entry.process?.stop();
      servers.delete(id);
      log(`removed ${entry.config.name}`);
    }
  for (const config of list) {
    const entry = servers.get(config.id);
    const changed =
      entry === undefined || runKey(entry.config) !== runKey(config);
    if (!config.enabled) {
      if (entry?.process) {
        entry.process.stop();
        log(`stopped ${config.name}`);
      }
      servers.set(config.id, { config, process: null });
      continue;
    }
    if (entry?.process && !changed) {
      servers.set(config.id, { config, process: entry.process });
      continue;
    }
    entry?.process?.stop();
    const started = startProcess(config);
    servers.set(config.id, { config, process: started });
    started.start();
    log(`${entry?.process ? "restarted" : "started"} ${config.name}`);
  }
  schedulePublish();
};

let lastRefresh = 0;
/** Reads the list from dx; at most once every 5 s on request misses. */
const refresh = async (force = false) => {
  if (!force && Date.now() - lastRefresh < 5_000) return;
  lastRefresh = Date.now();
  const { servers: list } = await dx("GET", "/mcp/servers");
  reconcile(Array.isArray(list) ? list : []);
};

// ─── The status page ──────────────────────────────────────────────────────

const STATUS_WORDS = {
  installing: "Installing",
  starting: "Starting",
  running: "Running",
  restarting: "Restarting",
  failed: "Failed",
  stopped: "Stopped",
};

const statusOf = ({ config, process: running }) =>
  !config.enabled || running === null
    ? "Off"
    : (STATUS_WORDS[running.state] ?? "Stopped");

const viewState = () => {
  const rows = [...servers.values()].map((entry) => ({
    id: entry.config.id,
    name: entry.config.name,
    status: statusOf(entry),
    tools: entry.process?.tools.length ?? 0,
    command: [entry.config.command, ...(entry.config.args ?? [])].join(" "),
  }));
  const entry = selectedId === null ? undefined : servers.get(selectedId);
  const missing = entry === undefined ? [] : missingSecrets(entry.config);
  return {
    rows,
    count: rows.length,
    running: rows.filter((row) => row.status === "Running").length,
    selected:
      entry === undefined
        ? null
        : {
            name: entry.config.name,
            status: statusOf(entry),
            message: entry.process?.message ?? "",
            missing:
              missing.length === 0
                ? ""
                : `Not set in Secrets & Env Vars: ${missing.join(", ")}. Add ${missing.length === 1 ? "it" : "them"} at the scope this plugin is installed in.`,
            logs: (entry.process?.logs ?? []).slice(-80),
            tools: (entry.process?.tools ?? []).map((tool) => ({
              name: tool.name,
              description: (tool.description ?? "")
                .split("\n")[0]
                .slice(0, 160),
            })),
          },
  };
};

let publishTimer = null;
const publish = async () => {
  publishTimer = null;
  try {
    await dx("POST", `/views/${VIEW}/state`, { path: "", value: viewState() });
  } catch (error) {
    log("could not draw the page:", error.message);
  }
};
const schedulePublish = () => {
  if (publishTimer === null) publishTimer = setTimeout(publish, 400);
};

// ─── The internet address (POST /http) ────────────────────────────────────

const SUPPORTED_VERSIONS = new Set([
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
]);

const reply = (status, body, headers = {}) => ({
  status,
  headers: {
    ...(body === null ? {} : { "content-type": "application/json" }),
    ...headers,
  },
  body: body === null ? null : JSON.stringify(body),
});

const rpcError = (id, code, message) => ({
  jsonrpc: "2.0",
  id: id ?? null,
  error: { code, message },
});

/** One JSON-RPC message from the client: a reply, or null for a notification. */
const handleMessage = async (server, message) => {
  const isRequest = message.id !== undefined && message.id !== null;
  if (typeof message.method !== "string")
    return isRequest ? rpcError(message.id, -32600, "Not a request.") : null;
  if (!isRequest) {
    if (
      message.method !== "notifications/initialized" &&
      message.method !== "notifications/cancelled"
    )
      server.notify(message);
    return null;
  }
  if (message.method === "ping")
    return { jsonrpc: "2.0", id: message.id, result: {} };
  if (message.method === "initialize") {
    const asked = message.params?.protocolVersion;
    const result = await server.initializeResult();
    const capabilities = { ...result.capabilities };
    // Nothing streams back, so no subscriptions or list-change pushes.
    if (capabilities.tools !== undefined)
      capabilities.tools = { ...capabilities.tools, listChanged: false };
    if (capabilities.prompts !== undefined)
      capabilities.prompts = { ...capabilities.prompts, listChanged: false };
    if (capabilities.resources !== undefined)
      capabilities.resources = {
        ...capabilities.resources,
        subscribe: false,
        listChanged: false,
      };
    return {
      jsonrpc: "2.0",
      id: message.id,
      result: {
        ...result,
        protocolVersion: SUPPORTED_VERSIONS.has(asked)
          ? asked
          : result.protocolVersion,
        capabilities,
      },
    };
  }
  return server.request(message);
};

const handleHttp = async ({ method, path, body }) => {
  const match = /^\/mcp\/([A-Za-z0-9_-]+)\/?(?:\?.*)?$/.exec(path ?? "");
  if (match === null) return reply(404, { error: "No MCP server here." });
  const id = match[1];
  // A server dx added a moment ago, before its list reached this program.
  if (!servers.has(id)) await refresh().catch(() => undefined);
  const entry = servers.get(id);
  if (entry === undefined)
    return reply(404, { error: "No MCP server at this address." });
  if (method === "GET") return reply(405, null, { allow: "POST, DELETE" });
  if (method === "DELETE") return reply(200, null);
  if (method !== "POST") return reply(405, null, { allow: "POST, DELETE" });
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return reply(400, rpcError(null, -32700, "The body is not JSON."));
  }
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  if (entry.process === null) {
    const first = messages.find((message) => message?.id !== undefined);
    return reply(
      503,
      rpcError(first?.id, -32000, `${entry.config.name} is turned off.`),
    );
  }
  const answers = (
    await Promise.all(
      messages.map((message) =>
        handleMessage(entry.process, message ?? {}).catch((error) =>
          rpcError(message?.id, -32603, error.message),
        ),
      ),
    )
  ).filter((answer) => answer !== null);
  if (answers.length === 0) return reply(202, null);
  const isInitialize = messages.some(
    (message) => message?.method === "initialize",
  );
  return reply(200, Array.isArray(parsed) ? answers : answers[0], {
    ...(isInitialize
      ? { "mcp-session-id": randomBytes(16).toString("hex") }
      : {}),
  });
};

// ─── HTTP server for dx ───────────────────────────────────────────────────

const readBody = (request) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });

const send = (response, status, value) => {
  const text = JSON.stringify(value);
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
  });
  response.end(text);
};

let ready;
const loaded = new Promise((resolve) => {
  ready = resolve;
});

createServer(async (request, response) => {
  try {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const text = await readBody(request);
    const input = text === "" ? {} : JSON.parse(text);
    if (request.method === "POST" && url.pathname === "/mcp/servers") {
      // dx's list is the whole truth: it replaces what boot read.
      lastRefresh = Date.now();
      reconcile(Array.isArray(input.servers) ? input.servers : []);
      ready();
      send(response, 200, {});
      return;
    }
    await loaded;
    if (request.method === "POST" && url.pathname === "/http") {
      send(response, 200, await handleHttp(input));
      return;
    }
    if (request.method === "POST" && url.pathname === "/calls/select") {
      const id = input.args?.id;
      selectedId = servers.has(id) ? id : null;
      await publish();
      send(response, 200, { value: { selected: selectedId } });
      return;
    }
    send(response, 404, { error: { message: "Not found." } });
  } catch (error) {
    log("request failed:", error.message);
    send(response, 500, { error: { message: error.message } });
  }
}).listen(Number(process.env.PORT), "127.0.0.1", () =>
  log(`Local MCP listening on ${process.env.PORT}`),
);

// ─── Start: dx's list, then every enabled server ──────────────────────────

const boot = async () => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await refresh(true);
      break;
    } catch (error) {
      log(`reading the server list failed (try ${attempt}):`, error.message);
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(30_000, 1_000 * 2 ** attempt)),
      );
    }
  }
  log(
    `running ${[...servers.values()].filter((entry) => entry.process).length} of ${servers.size} servers`,
  );
  ready();
  await publish();
};

const shutdown = () => {
  for (const entry of servers.values()) entry.process?.stop();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

void boot();
