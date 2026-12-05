#!/usr/bin/env node
// Proves a person's WebSocket to a plugin object (wiki/plugin-objects-design.md,
// "How calls, HTTP, and WebSockets reach a facet") on a deployed dx, a branch
// preview, in the form the first runs of
// this proof decided: the instance's host (PluginObjectHost) holds the
// socket with acceptWebSocket, so it hibernates, and hands each event to the
// class's onSocketMessage and onSocketClose. (A class that accepted the
// socket itself with this.ctx.acceptWebSocket, inside its facet, lost it
// while idle in 4 of 8 runs; one that kept it with server.accept() kept it in
// 3 of 3; see the host's `socket` in plugins/objects/host.ts.)
//
// 1. `sockets-proof` installs for the workspace from a ZIP. Its Room
//    (`access: "install"`) is created by its function code, through its
//    direct trigger; a person's socket creates no `install` object.
// 2. A socket from another site, one to a `server` object, and one to an
//    instance never created are refused before any plugin code runs.
// 3. The reviewer opens a socket to Room "lobby"; the class echoes in
//    onSocketMessage, answering how many times its constructor ran. The
//    socket then sits idle for each wait in $SOCKET_IDLE_WAITS (seconds;
//    default 15,30,75). The socket must answer after every wait; a new copy
//    of the class answering is the instance having been evicted while the
//    host's socket hibernated.
// 4. The person closes the socket; the class's onSocketClose records it,
//    read back through a method call.
//
//   node apps/core/test/preview/plugin-object-sockets-preview-proof.mjs https://<preview>
//
// Signs in as the preview reviewer (DX_DEPLOYMENT_REVIEWER_EMAIL and
// _PASSWORD). Writes transcript.json to $PLUGIN_SOCKETS_PROOF (default: a
// temp folder) and prints the hibernation verdict.

import { mkdir, writeFile } from "node:fs/promises";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";

const [baseArgument] = process.argv.slice(2);
if (baseArgument === undefined || !/^https:\/\//.test(baseArgument)) {
  console.error(
    "Usage: node plugin-object-sockets-preview-proof.mjs <https preview URL>",
  );
  process.exit(2);
}
const base = new URL(baseArgument);
const email = process.env.DX_DEPLOYMENT_REVIEWER_EMAIL;
const password = process.env.DX_DEPLOYMENT_REVIEWER_PASSWORD;
if (!email || !password) {
  console.error(
    "Set DX_DEPLOYMENT_REVIEWER_EMAIL and DX_DEPLOYMENT_REVIEWER_PASSWORD.",
  );
  process.exit(2);
}
const waits = (process.env.SOCKET_IDLE_WAITS ?? "15,30,75")
  .split(",")
  .map((value) => Number(value.trim()))
  .filter((value) => Number.isFinite(value) && value > 0);
const out =
  process.env.PLUGIN_SOCKETS_PROOF ??
  join(tmpdir(), `plugin-sockets-proof-${Date.now()}`);
await mkdir(out, { recursive: true });

const transcript = {
  preview: base.origin,
  at: new Date().toISOString(),
  steps: [],
};
const step = (name, detail = {}) => {
  transcript.steps.push({ name, at: new Date().toISOString(), ...detail });
  console.log(
    `- ${name}${Object.keys(detail).length > 0 ? ` ${JSON.stringify(detail)}` : ""}`,
  );
};
const save = () =>
  writeFile(
    join(out, "transcript.json"),
    `${JSON.stringify(transcript, null, 2)}\n`,
  );
const fail = async (message) => {
  transcript.failed = message;
  await save();
  console.error(message);
  process.exit(1);
};
const expect = (ok, message) => (ok ? undefined : fail(message));
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

let cookie = "";
const call = async (path, init = {}) => {
  const response = await fetch(new URL(path, base), {
    ...init,
    headers: {
      origin: base.origin,
      ...(cookie === "" ? {} : { cookie }),
      ...(init.headers ?? {}),
    },
  });
  const text = await response.text();
  let body = text;
  try {
    body = JSON.parse(text);
  } catch {}
  return { status: response.status, body, response };
};
const json = (method, body) => ({
  method,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});
const zip = (entries) => {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const item of entries) {
    const name = Buffer.from(item.name);
    const raw = Buffer.from(item.data);
    const data = deflateRawSync(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, data);
    centrals.push(central, name);
    offset += 30 + name.length + data.length;
  }
  const size = centrals.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(size, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
};

// ─── The plugin ──────────────────────────────────────────────────────────

const PLUGIN = "sockets-proof";
const files = [
  {
    name: `${PLUGIN}/plugin.json`,
    data: JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
      name: PLUGIN,
      displayName: "Sockets proof",
      version: "1.0.0",
      extensions: {
        "dev.dxcode": {
          apiVersion: 1,
          entry: "dev.dxcode/index.js",
          triggers: [{ name: "act", delivery: "direct", headers: [] }],
          objects: [
            {
              name: "Room",
              export: "Room",
              access: "install",
              methods: [{ name: "open" }, { name: "closes" }],
            },
            {
              name: "Vault",
              export: "Room",
              access: "server",
              methods: [{ name: "open" }],
            },
          ],
          permissions: {},
        },
      },
    }),
  },
  {
    name: `${PLUGIN}/dev.dxcode/index.js`,
    data: `import { PluginObject } from "@dxcode/plugin";
export class Room extends PluginObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.built = Date.now();
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS built (at INTEGER)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS closed (code INTEGER, reason TEXT, clean INTEGER, at INTEGER)");
    ctx.storage.sql.exec("INSERT INTO built VALUES (?)", this.built);
  }
  open() { return { built: this.built }; }
  closes() { return this.ctx.storage.sql.exec("SELECT code, reason, clean, at FROM closed").toArray(); }
  async onSocketMessage(socket, data) {
    await socket.send(JSON.stringify({
      echo: String(data),
      built: this.built,
      constructed: this.ctx.storage.sql.exec("SELECT count(*) AS n FROM built").one().n,
      sockets: (await this.dx.sockets.list()).length,
      caller: socket.caller,
    }));
  }
  onSocketClose(socket, code, reason, clean) {
    this.ctx.storage.sql.exec("INSERT INTO closed VALUES (?, ?, ?, ?)", code, reason, clean ? 1 : 0, Date.now());
  }
}
export default (dx) => {
  dx.on("trigger.request", async (request, ctx) => {
    const ask = JSON.parse(request.body || "{}");
    const out = [];
    for (const step of ask.plan ?? []) {
      try { out.push(await ctx.objects.call(step)); }
      catch (error) { out.push({ refused: error.code ?? "none", message: String(error.message) }); }
    }
    return { status: 200, body: { out } };
  });
};`,
  },
];

// ─── dx ──────────────────────────────────────────────────────────────────

const signedIn = await call(
  "/api/auth/sign-in/email",
  json("POST", { email, password }),
);
if (signedIn.status !== 200) await fail(`Sign-in failed (${signedIn.status}).`);
cookie = (signedIn.response.headers.getSetCookie?.() ?? [])
  .map((value) => value.split(";", 1)[0])
  .join("; ");
step("signed in as the preview reviewer");

const workspaceSlug = async () =>
  (await call("/v1/settings/personal")).body?.data?.workspace?.shortName;
let slug = await workspaceSlug();
if (slug === undefined) {
  const created = await call(
    "/v1/settings/workspaces",
    json("POST", { displayName: "Sockets Proof", shortName: "sockets-proof" }),
  );
  await expect(
    created.status === 201,
    `Workspace: ${JSON.stringify(created.body)}`,
  );
  slug = await workspaceSlug();
}
const bundles = `/v1/settings/workspaces/${slug}/plugin-bundles`;
const triggers = `/v1/settings/workspaces/${slug}/triggers`;

for (const item of (await call(bundles)).body?.data?.items ?? [])
  if (item.name === PLUGIN)
    await call(`${bundles}/${item.id}`, { method: "DELETE" });
const upload = {
  method: "POST",
  headers: { "content-type": "application/zip" },
  body: zip(files),
};
const reviewed = await call(`${bundles}/preview?name=${PLUGIN}.zip`, upload);
await expect(
  reviewed.status === 200,
  `review: ${JSON.stringify(reviewed.body).slice(0, 600)}`,
);
const installed = await call(
  `${bundles}?name=${PLUGIN}.zip&integrity=${reviewed.body.data.integrity}&acceptPermissions=1`,
  upload,
);
await expect(
  installed.status === 201,
  `install: ${JSON.stringify(installed.body).slice(0, 600)}`,
);
const pluginId = installed.body.data.id;
step("sockets-proof installed for the workspace from a ZIP", { pluginId });

const trigger = ((await call(triggers)).body?.data?.items ?? []).find(
  (item) => item.pluginId === pluginId && item.deliveryMode === "direct",
);
await expect(trigger !== undefined, "The plugin's trigger is missing.");
const rotated = await call(
  `${triggers}/${trigger.id}/rotate`,
  json("POST", {}),
);
const triggerUrl = rotated.body?.data?.capability?.capabilityUrl;
const run = async (plan) => {
  const response = await fetch(triggerUrl, {
    method: "POST",
    body: JSON.stringify({ plan }),
  });
  const body = response.ok ? await response.json() : await response.text();
  await expect(response.ok, `act: ${response.status} ${JSON.stringify(body)}`);
  return body.out;
};

const socketUrl = (object, name) => {
  const url = new URL(
    `/v1/plugins/${pluginId}/objects/${object}/${name}/socket`,
    base,
  );
  url.protocol = "wss:";
  return url.toString();
};

/** An upgrade's refusal, read with node:https (fetch sends no upgrade). */
const refusalOf = (url, origin) =>
  new Promise((resolve) => {
    const target = new URL(url.replace(/^wss:/, "https:"));
    const request = https.request(target, {
      headers: {
        cookie,
        origin,
        upgrade: "websocket",
        connection: "Upgrade",
        "sec-websocket-version": "13",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      },
    });
    request.on("upgrade", (response, socket) => {
      socket.destroy();
      resolve({ status: response.statusCode, body: "upgraded" });
    });
    request.on("response", (response) => {
      let text = "";
      response.on("data", (chunk) => {
        text += chunk;
      });
      response.on("end", () => {
        let body = text;
        try {
          body = JSON.parse(text);
        } catch {}
        resolve({ status: response.statusCode, body });
      });
    });
    request.on("error", (error) => resolve({ status: 0, body: error.message }));
    request.end();
  });

/** Opens a socket; answers it open, or the refusal's status and body. */
const openSocket = (url, origin = base.origin) =>
  new Promise((resolve) => {
    const socket = new WebSocket(url, { headers: { cookie, origin } });
    const messages = [];
    const waiting = [];
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      const next = waiting.shift();
      if (next) next(message);
      else messages.push(message);
    });
    const closed = new Promise((done) =>
      socket.addEventListener("close", (event) =>
        done({ code: event.code, reason: event.reason, at: Date.now() }),
      ),
    );
    socket.addEventListener("open", () =>
      resolve({
        open: true,
        socket,
        closed,
        send: (text, ms = 15_000) =>
          new Promise((done, reject) => {
            const timer = setTimeout(
              () => reject(new Error(`No answer to ${text} in ${ms} ms.`)),
              ms,
            );
            waiting.push((message) => {
              clearTimeout(timer);
              done(message);
            });
            socket.send(text);
          }),
      }),
    );
    socket.addEventListener("error", async () => {
      // The upgrade's refusal: read it again over HTTP for its body.
      const answer = await refusalOf(url, origin);
      resolve({ open: false, status: answer.status, body: answer.body });
    });
  });

try {
  // 1. The instance, created by the plugin's own code.
  const created = await run([
    { object: "Room", name: "lobby", method: "open", args: {} },
  ]);
  step("Room lobby created by the plugin's function code", { out: created });

  // 2. Refusals before any plugin code runs.
  const otherSite = await openSocket(
    socketUrl("Room", "lobby"),
    "https://evil.example",
  );
  const server = await openSocket(socketUrl("Vault", "v1"));
  const missing = await openSocket(socketUrl("Room", "never-created"));
  step("refused sockets", {
    otherSite: { status: otherSite.status, code: otherSite.body?.data?.code },
    server: { status: server.status, code: server.body?.data?.code },
    missing: { status: missing.status, code: missing.body?.data?.code },
  });
  await expect(
    !otherSite.open && otherSite.status === 403,
    "A socket from another site was not refused.",
  );
  await expect(
    !server.open && server.body?.data?.code === "not_granted",
    "A socket to a server object was not refused.",
  );
  await expect(
    !missing.open && missing.body?.data?.code === "not_found",
    "A person's socket created an install object.",
  );

  // 3. The socket: echo, then idle past hibernation, then echo again.
  const lobby = await openSocket(socketUrl("Room", "lobby"));
  await expect(
    lobby.open,
    `The socket did not open: ${lobby.status} ${JSON.stringify(lobby.body)}`,
  );
  const first = await lobby.send("hello");
  step("socket open; the class echoed", { answer: first });
  await expect(first.echo === "hello", "The class did not echo.");
  const answers = [{ idleSeconds: 0, ...first }];
  let closedEarly;
  lobby.closed.then((event) => {
    closedEarly = event;
  });
  for (const seconds of waits) {
    await sleep(seconds * 1000);
    if (closedEarly !== undefined) {
      step("the socket closed while idle", {
        afterSeconds: seconds,
        closedEarly,
      });
      break;
    }
    const answer = await lobby
      .send(`after ${seconds}s idle`)
      .catch((error) => ({
        error: error.message,
      }));
    answers.push({ idleSeconds: seconds, ...answer });
    step(`after ${seconds} s idle`, { answer });
  }
  const echoed = answers.every((answer) => typeof answer.echo === "string");
  const rebuilt = answers.some(
    (answer, index) => index > 0 && answer.built !== first.built,
  );
  transcript.hibernation = {
    echoedAfterEveryWait: echoed && closedEarly === undefined,
    classRebuiltWhileSocketOpen: rebuilt,
    constructorRuns: answers.map(({ idleSeconds, constructed, built }) => ({
      idleSeconds,
      constructed,
      built,
    })),
    verdict:
      echoed && closedEarly === undefined
        ? rebuilt
          ? "kept through eviction: the class was evicted while idle and a new copy answered on the same socket, which the host held hibernated"
          : "kept: the socket survived every wait; the same copy of the class answered"
        : "lost: the socket did not survive the instance going idle",
  };
  step("hibernation", transcript.hibernation);

  // 4. The person closes; the class's webSocketClose records it.
  lobby.socket.close(1000, "bye");
  let closes;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    await sleep(1_000);
    closes = (
      await run([{ object: "Room", name: "lobby", method: "closes", args: {} }])
    )[0];
    if (Array.isArray(closes) && closes.length > 0) break;
  }
  step("closed by the person; onSocketClose ran", { closes });
  await expect(
    Array.isArray(closes) && closes.some((row) => row.code === 1000),
    "onSocketClose did not run.",
  );
  await call(`${bundles}/${pluginId}`, { method: "DELETE" });
  step("removed the plugin");
  transcript.passed = echoed && closedEarly === undefined;
} finally {
  await save();
  console.log(`Transcript: ${join(out, "transcript.json")}`);
}
