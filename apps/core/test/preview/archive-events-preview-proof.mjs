#!/usr/bin/env node
// Proves that dx's own events keep a plugin installed before them working
// (wiki/plugin-events-design.md, "dx's own events" and "Installed plugins
// survive each breaking change") on one branch preview, across a deploy:
//
//   before  While the preview still runs main's code: installs a plugin
//           whose manifest lists `thread.archived` and `thread.unarchived`
//           as hooks, archives a Thread, and reads that the hook ran with
//           `{ threadId }`.
//   after   After the two move to dx's events: the same install, never
//           reinstalled, still hears an archive and a restore, with the
//           `threadId` its code reads, now from the minute cron. A plugin
//           written with `subscribes: ["dx:thread.archived"]` hears it too,
//           in the event's form, and a handler that throws once hears it
//           again.
//
//   node apps/core/test/preview/archive-events-preview-proof.mjs https://<preview> before|after
//
// Signs in as the preview reviewer (DX_DEPLOYMENT_REVIEWER_EMAIL and
// _PASSWORD). Keeps state between phases and writes transcripts to
// $ARCHIVE_PROOF (default: a temp folder named after the preview).

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";

const [baseArgument, phase] = process.argv.slice(2);
if (
  baseArgument === undefined ||
  !/^https:\/\//.test(baseArgument) ||
  (phase !== "before" && phase !== "after")
) {
  console.error(
    "Usage: node archive-events-preview-proof.mjs <https preview URL> before|after",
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
const out =
  process.env.ARCHIVE_PROOF ?? join(tmpdir(), `archive-proof-${base.hostname}`);
await mkdir(out, { recursive: true });
const statePath = join(out, "state.json");

const transcript = { preview: base.origin, phase, steps: [] };
const step = (name, detail = {}) => {
  transcript.steps.push({ name, at: new Date().toISOString(), ...detail });
  console.log(`- ${name}`);
};
const save = () =>
  writeFile(
    join(out, `transcript-${phase}.json`),
    `${JSON.stringify(transcript, null, 2)}\n`,
  );
const fail = async (message) => {
  transcript.failed = message;
  await save();
  console.error(message);
  process.exit(1);
};
const expect = (ok, message) => (ok ? undefined : fail(message));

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

// ─── The plugins ─────────────────────────────────────────────────────────

const OLD = "dx-archive-proof-old";
const NEW = "dx-archive-proof-new";

const plugin = (name, block, handlers) => ({
  name,
  manifest: {
    $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
    name,
    displayName: name,
    version: "1.0.0",
    extensions: {
      "dev.dxcode": {
        apiVersion: 1,
        entry: "dev.dxcode/index.js",
        triggers: [{ name: "act", delivery: "direct", headers: [] }],
        ...block,
      },
    },
  },
  code: `export default (dx) => {
${handlers}
  dx.on("trigger.request", async (event, ctx) => {
    const heard = {};
    for (const key of await ctx.storage.list("heard:")) heard[key.slice(6)] = await ctx.storage.get(key);
    return { status: 200, body: { heard } };
  });
};`,
});

// Written as a plugin was before the move: hooks, and `event.threadId`.
const old = plugin(
  OLD,
  { permissions: { hooks: ["thread.archived", "thread.unarchived"] } },
  `  dx.on("thread.archived", async (event, ctx) => ctx.storage.set("heard:archived:" + event.threadId, { keys: Object.keys(event).sort(), at: new Date().toISOString() }));
  dx.on("thread.unarchived", async (event, ctx) => ctx.storage.set("heard:unarchived:" + event.threadId, { keys: Object.keys(event).sort(), at: new Date().toISOString() }));`,
);

// Written as dx's event: subscribes, and a first try that throws.
const fresh = plugin(
  NEW,
  { subscribes: ["dx:thread.archived"], permissions: {} },
  `  dx.on("dx:thread.archived", async (event, ctx) => {
    const tries = ((await ctx.storage.get("tries:" + event.id)) ?? 0) + 1;
    await ctx.storage.set("tries:" + event.id, tries);
    if (tries === 1) throw new Error("The device did not stop yet.");
    await ctx.storage.set("heard:archived:" + event.data.threadId, { id: event.id, emitter: event.emitter, name: event.name, tries, emittedAt: event.emittedAt, at: new Date().toISOString() });
  });`,
);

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

const bundles = "/v1/settings/personal/plugin-bundles";
const triggers = "/v1/settings/personal/triggers";
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

const remove = async (name) => {
  for (const item of (await call(bundles)).body?.data?.items ?? [])
    if (item.name === name)
      await call(`${bundles}/${item.id}`, { method: "DELETE" });
};

const install = async ({ name, manifest, code }) => {
  await remove(name);
  const upload = {
    method: "POST",
    headers: { "content-type": "application/zip" },
    body: zip([
      { name: `${name}/plugin.json`, data: JSON.stringify(manifest) },
      { name: `${name}/dev.dxcode/index.js`, data: code },
    ]),
  };
  const reviewed = await call(`${bundles}/preview?name=${name}.zip`, upload);
  await expect(
    reviewed.status === 200,
    `${name}: ${JSON.stringify(reviewed.body).slice(0, 400)}`,
  );
  const installed = await call(
    `${bundles}?name=${name}.zip&integrity=${reviewed.body.data.integrity}&acceptPermissions=1`,
    upload,
  );
  await expect(
    installed.status === 201,
    `${name}: ${JSON.stringify(installed.body).slice(0, 400)}`,
  );
  return installed.body.data.id;
};

const storedCode = async (pluginId) =>
  ((await call(bundles)).body?.data?.items ?? []).find(
    (item) => item.id === pluginId,
  )?.code;

const directUrl = async (pluginId) => {
  const trigger = ((await call(triggers)).body?.data?.items ?? []).find(
    (item) => item.pluginId === pluginId && item.deliveryMode === "direct",
  );
  const rotated = await call(
    `${triggers}/${trigger.id}/rotate`,
    json("POST", {}),
  );
  return rotated.body?.data?.capability?.capabilityUrl;
};

const heardBy = async (url) => {
  const response = await fetch(url, { method: "POST", body: "{}" });
  return response.ok ? ((await response.json()).heard ?? {}) : {};
};

const waitFor = async (url, key, ms) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const heard = await heardBy(url);
    if (heard[key] !== undefined) return heard[key];
    await sleep(5_000);
  }
  return undefined;
};

const newThread = async (title) => {
  const created = await call("/v1/threads", json("POST", { title }));
  const id = created.body?.data?.thread?.id ?? created.body?.data?.id;
  await expect(
    typeof id === "string",
    `Thread: ${JSON.stringify(created.body).slice(0, 400)}`,
  );
  return id;
};
const setArchived = async (threadId, archived) => {
  const changed = await call(
    `/v1/threads/${threadId}/archive`,
    json("PATCH", { archived }),
  );
  await expect(
    changed.status < 300,
    `Archive: ${JSON.stringify(changed.body).slice(0, 300)}`,
  );
  return new Date().toISOString();
};

if (phase === "before") {
  const pluginId = await install(old);
  const url = await directUrl(pluginId);
  step("installed with thread.archived as a hook, as main stores it", {
    permissions: (await storedCode(pluginId))?.permissions,
  });
  const threadId = await newThread("Archive proof, before");
  const archivedAt = await setArchived(threadId, true);
  const heard = await waitFor(url, `archived:${threadId}`, 60_000);
  step("the hook ran on archive with { threadId }", {
    threadId,
    archivedAt,
    heard,
  });
  await expect(heard !== undefined, "The hook did not run before the move.");
  await writeFile(statePath, `${JSON.stringify({ pluginId, url }, null, 2)}\n`);
} else {
  const state = JSON.parse(await readFile(statePath, "utf8"));
  step("the install made before the move reads back", {
    code: (({ permissions, subscribes }) => ({ permissions, subscribes }))(
      (await storedCode(state.pluginId)) ?? {},
    ),
  });
  const newId = await install(fresh);
  const newUrl = await directUrl(newId);
  const threadId = await newThread("Archive proof, after");
  const archivedAt = await setArchived(threadId, true);
  const [oldHeard, newHeard] = await Promise.all([
    waitFor(state.url, `archived:${threadId}`, 420_000),
    waitFor(newUrl, `archived:${threadId}`, 420_000),
  ]);
  step(
    "both hear the archive from the minute cron; the new one after a retry",
    {
      threadId,
      archivedAt,
      old: oldHeard,
      fresh: newHeard,
    },
  );
  await expect(
    oldHeard !== undefined,
    "The old install stopped hearing archives.",
  );
  await expect(
    newHeard?.tries === 2,
    `The new plugin: ${JSON.stringify(newHeard)}`,
  );
  await expect(
    oldHeard.keys.includes("threadId"),
    "The old handler did not get threadId.",
  );
  const restoredAt = await setArchived(threadId, false);
  const restored = await waitFor(state.url, `unarchived:${threadId}`, 240_000);
  step("the old install hears the restore", { restoredAt, restored });
  await expect(restored !== undefined, "The old install missed the restore.");
  await setArchived(threadId, true);
  await remove(NEW);
  await remove(OLD);
}
transcript.passed = true;
await save();
console.log(`Proof written to ${out}`);
