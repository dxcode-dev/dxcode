#!/usr/bin/env node
// Proves that renaming the manifest's hook list from `permissions.events`
// to `permissions.hooks` leaves a plugin installed before the rename working
// (wiki/plugin-events-design.md, "Installed plugins survive each breaking
// change"), on one branch preview, across a deploy:
//
//   before  Run while the preview still runs main's code. Installs
//           `dx-hooks-proof-old`, whose manifest lists `trigger.received`
//           under `permissions.events`, creates its webhook trigger, and
//           sends one delivery; the plugin's code keeps what it heard.
//           Records that dx stored the list as `events`.
//   after   Run after the rename is deployed to the same preview. The same
//           install, never reinstalled, reads back with `hooks`, and a new
//           delivery to the same trigger reaches it. A new install written
//           with `hooks` works too, and a manifest with both keys is refused.
//
//   node apps/core/test/preview/hooks-rename-preview-proof.mjs https://<preview> before|after
//
// Signs in as the preview reviewer (DX_DEPLOYMENT_REVIEWER_EMAIL and
// _PASSWORD). Keeps state between the phases and writes the transcript to
// $HOOKS_RENAME_PROOF (default: a temp folder named after the preview).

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
    "Usage: node hooks-rename-preview-proof.mjs <https preview URL> before|after",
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
  process.env.HOOKS_RENAME_PROOF ??
  join(tmpdir(), `hooks-rename-proof-${base.hostname}`);
await mkdir(out, { recursive: true });
const statePath = join(out, "state.json");

const transcript = {
  preview: base.origin,
  phase,
  at: new Date().toISOString(),
  steps: [],
};
const step = (name, detail = {}) => {
  transcript.steps.push({ name, ...detail });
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

// ─── The plugin ──────────────────────────────────────────────────────────

const OLD = "dx-hooks-proof-old";
const NEW = "dx-hooks-proof-new";
const BOTH = "dx-hooks-proof-both";
const manifestOf = (name, permissions) => ({
  $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
  name,
  displayName: `Hooks rename proof (${name})`,
  version: "1.0.0",
  extensions: {
    "dev.dxcode": {
      apiVersion: 1,
      entry: "dev.dxcode/index.js",
      triggers: [{ name: "act", delivery: "direct", headers: [] }],
      permissions,
    },
  },
});
const code = `export default (dx) => {
  dx.on("trigger.received", async (event, ctx) => {
    await ctx.storage.set("heard:" + String(event.data?.word ?? "none"), { at: new Date().toISOString() });
  });
  dx.on("trigger.request", async (event, ctx) => {
    const heard = [];
    for (const key of await ctx.storage.list("heard:")) heard.push(key.slice(6));
    return { status: 200, body: { heard } };
  });
};`;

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

const remove = async (name) => {
  for (const item of (await call(bundles)).body?.data?.items ?? [])
    if (item.name === name)
      await call(`${bundles}/${item.id}`, { method: "DELETE" });
};

/** Reviews and installs a plugin; answers the review's or install's refusal. */
const install = async (name, permissions) => {
  await remove(name);
  const upload = {
    method: "POST",
    headers: { "content-type": "application/zip" },
    body: zip([
      {
        name: `${name}/plugin.json`,
        data: JSON.stringify(manifestOf(name, permissions)),
      },
      { name: `${name}/dev.dxcode/index.js`, data: code },
    ]),
  };
  const reviewed = await call(`${bundles}/preview?name=${name}.zip`, upload);
  if (reviewed.status !== 200) return { reviewed };
  const installed = await call(
    `${bundles}?name=${name}.zip&integrity=${reviewed.body.data.integrity}&acceptPermissions=1`,
    upload,
  );
  return { reviewed, installed, pluginId: installed.body?.data?.id };
};

/** The install's stored code layer, as dx decodes it and lists it. */
const storedCode = async (pluginId) =>
  ((await call(bundles)).body?.data?.items ?? []).find(
    (item) => item.id === pluginId,
  )?.code;

/** The direct trigger's URL, through which the script reads what it heard. */
const directUrl = async (pluginId) => {
  const trigger = ((await call(triggers)).body?.data?.items ?? []).find(
    (item) => item.pluginId === pluginId && item.deliveryMode === "direct",
  );
  if (trigger === undefined) return undefined;
  const rotated = await call(
    `${triggers}/${trigger.id}/rotate`,
    json("POST", {}),
  );
  return rotated.body?.data?.capability?.capabilityUrl;
};

/** Creates the plugin's webhook trigger, which delivers `trigger.received`. */
const webhook = async (pluginId) => {
  const capability = (
    (await call(triggers)).body?.data?.availableCapabilities ?? []
  ).find(
    (item) => item.pluginId === pluginId && item.event === "trigger.received",
  );
  if (capability === undefined) return undefined;
  const created = await call(
    triggers,
    json("POST", {
      pluginId: capability.pluginId,
      pluginVersion: capability.version,
      capabilityName: capability.capabilityName,
    }),
  );
  return created.body?.data?.capability?.capabilityUrl;
};

const deliver = async (url, word) => {
  const sent = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-dx-timestamp": String(Math.floor(Date.now() / 1000)),
      "x-dx-event-id": `evt-${word}`,
      "x-dx-idempotency-key": `evt-${word}`,
    },
    body: JSON.stringify({ event: "trigger.received", data: { word } }),
  });
  return sent.status;
};

const heardWord = async (direct, word) => {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const response = await fetch(direct, { method: "POST", body: "{}" });
    const heard = response.ok ? ((await response.json()).heard ?? []) : [];
    if (heard.includes(word)) return heard;
    await sleep(3_000);
  }
  return undefined;
};

if (phase === "before") {
  const old = await install(OLD, { events: ["trigger.received"] });
  await expect(
    old.installed?.status === 201,
    `Install refused: ${JSON.stringify(old.reviewed.body)} ${JSON.stringify(old.installed?.body)}`,
  );
  const stored = await storedCode(old.pluginId);
  step("installed with permissions.events, as main writes it", {
    pluginId: old.pluginId,
    storedPermissions: stored?.permissions,
  });
  await expect(
    stored?.permissions?.events?.includes("trigger.received") === true,
    `main did not store the list as events: ${JSON.stringify(stored)}`,
  );
  const hook = await webhook(old.pluginId);
  const direct = await directUrl(old.pluginId);
  await expect(
    hook !== undefined && direct !== undefined,
    "No webhook or direct trigger.",
  );
  const word = `before-${Date.now()}`;
  const status = await deliver(hook, word);
  const heard = await heardWord(direct, word);
  step("a delivery reached trigger.received", { status, heard });
  await expect(heard !== undefined, "The hook did not fire before the rename.");
  await writeFile(
    statePath,
    `${JSON.stringify({ pluginId: old.pluginId, hook, direct }, null, 2)}\n`,
  );
} else {
  const state = JSON.parse(await readFile(statePath, "utf8"));
  const stored = await storedCode(state.pluginId);
  step("the install made before the rename reads back with hooks", {
    pluginId: state.pluginId,
    storedPermissions: stored?.permissions,
  });
  await expect(
    stored?.permissions?.hooks?.includes("trigger.received") === true &&
      stored.permissions.events === undefined,
    `The old install does not read as hooks: ${JSON.stringify(stored)}`,
  );
  const word = `after-${Date.now()}`;
  const status = await deliver(state.hook, word);
  const heard = await heardWord(state.direct, word);
  step("the same trigger still reaches the old install's hook", {
    status,
    heard,
  });
  await expect(heard !== undefined, "The old install's hook stopped.");

  const fresh = await install(NEW, { hooks: ["trigger.received"] });
  await expect(
    fresh.installed?.status === 201,
    `New install refused: ${JSON.stringify(fresh.reviewed.body)}`,
  );
  const review = fresh.reviewed.body.data;
  step("a manifest written with hooks installs", {
    storedPermissions: (await storedCode(fresh.pluginId))?.permissions,
    reviewLines: (review.capabilities ?? review.manifest?.capabilities ?? [])
      .map((line) => line.id ?? line)
      .slice(0, 20),
  });
  const freshHook = await webhook(fresh.pluginId);
  const freshDirect = await directUrl(fresh.pluginId);
  const freshWord = `new-${Date.now()}`;
  await deliver(freshHook, freshWord);
  const freshHeard = await heardWord(freshDirect, freshWord);
  step("the new install's hook fires", { heard: freshHeard });
  await expect(
    freshHeard !== undefined,
    "The new install's hook did not fire.",
  );

  const both = await install(BOTH, {
    hooks: ["trigger.received"],
    events: ["trigger.received"],
  });
  const refusal = JSON.stringify(both.reviewed.body);
  step("a manifest with both keys is refused", {
    status: both.reviewed.status,
    installStatus: both.installed?.status,
    refusal: refusal.slice(0, 400),
  });
  await expect(
    both.installed?.status !== 201 || /lists hooks twice/.test(refusal),
    "A manifest with both keys was installed.",
  );
  await remove(NEW);
  await remove(BOTH);
}
transcript.passed = true;
await save();
console.log(`Proof written to ${out}`);
