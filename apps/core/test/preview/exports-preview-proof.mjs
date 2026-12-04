#!/usr/bin/env node
// Proves checked exports (wiki/plugin-events-design.md, "Typed exports"
// and "Installed plugins survive each breaking change") on one branch
// preview, across a deploy:
//
//   before  While the preview still runs main's code: installs a callee
//           whose export declares the old `inputSchema`, and a caller that
//           calls it through `ctx.plugins.call`. A good call answers; a call
//           missing a required field reaches the callee unchecked.
//   after   After checked exports are deployed to the same preview: the
//           same installs, never reinstalled, still answer the good call,
//           and the bad call is refused `bad-input` before the callee runs.
//           A new callee written with `input` and `output` is checked the
//           same way; an answer outside `output` still reaches the caller;
//           an `input` dx cannot check is refused at install, while an
//           old `inputSchema` it cannot check stays unchecked.
//
//   node apps/core/test/preview/exports-preview-proof.mjs https://<preview> before|after
//
// Signs in as the preview reviewer (DX_DEPLOYMENT_REVIEWER_EMAIL and
// _PASSWORD). Keeps state between phases and writes transcripts to
// $EXPORTS_PROOF (default: a temp folder named after the preview).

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
    "Usage: node exports-preview-proof.mjs <https preview URL> before|after",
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
  process.env.EXPORTS_PROOF ?? join(tmpdir(), `exports-proof-${base.hostname}`);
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

const OLD_CALLEE = "dx-exports-proof-callee";
const NEW_CALLEE = "dx-exports-proof-typed";
const UNCHECKABLE = "dx-exports-proof-pattern";
const CALLER = "dx-exports-proof-caller";

const WORD = {
  type: "object",
  required: ["word"],
  properties: { word: { type: "string" } },
};

const callee = (name, exportsList) => ({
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
        exports: exportsList,
        permissions: {},
      },
    },
  },
  code: `export default (dx) => {
  dx.expose({
    echo: async (args) => ({ echoed: args.word, ranWith: Object.keys(args ?? {}) }),
    wrong: async () => ({ echoed: 42 }),
  });
};`,
});

const caller = {
  name: CALLER,
  manifest: {
    $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
    name: CALLER,
    displayName: CALLER,
    version: "1.0.0",
    extensions: {
      "dev.dxcode": {
        apiVersion: 1,
        entry: "dev.dxcode/index.js",
        triggers: [{ name: "act", delivery: "direct", headers: [] }],
        permissions: { plugins: [OLD_CALLEE, NEW_CALLEE, UNCHECKABLE] },
      },
    },
  },
  code: `export default (dx) => {
  dx.on("trigger.request", async (event, ctx) => {
    const input = JSON.parse(event.body || "{}");
    try {
      return { status: 200, body: { value: await ctx.plugins.call(input.plugin, input.fn, input.args) } };
    } catch (error) {
      return { status: 200, body: { refused: String(error.code ?? ""), message: String(error.message).slice(0, 300) } };
    }
  });
};`,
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
  if (reviewed.status !== 200) return { reviewed };
  const installed = await call(
    `${bundles}?name=${name}.zip&integrity=${reviewed.body.data.integrity}&acceptPermissions=1`,
    upload,
  );
  return { reviewed, installed, pluginId: installed.body?.data?.id };
};

const storedExports = async (pluginId) =>
  ((await call(bundles)).body?.data?.items ?? []).find(
    (item) => item.id === pluginId,
  )?.code?.exports;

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

const callThrough = async (url, plugin, fn, args) => {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ plugin, fn, args }),
  });
  return response.json();
};

if (phase === "before") {
  const old = await install(
    callee(OLD_CALLEE, [
      { name: "echo", description: "Echoes a word.", inputSchema: WORD },
    ]),
  );
  await expect(
    old.installed?.status === 201,
    `Callee: ${JSON.stringify(old.reviewed.body)}`,
  );
  const from = await install(caller);
  await expect(
    from.installed?.status === 201,
    `Caller: ${JSON.stringify(from.reviewed.body)}`,
  );
  step("installed a callee with inputSchema, as main stores it", {
    exports: await storedExports(old.pluginId),
  });
  const url = await directUrl(from.pluginId);
  const good = await callThrough(url, OLD_CALLEE, "echo", { word: "hi" });
  const bad = await callThrough(url, OLD_CALLEE, "echo", {});
  step("a good call answers; a call without word reaches the callee", {
    good,
    bad,
  });
  await expect(good.value?.echoed === "hi", "The good call did not answer.");
  await writeFile(
    statePath,
    `${JSON.stringify({ callee: old.pluginId, caller: from.pluginId, url }, null, 2)}\n`,
  );
} else {
  const state = JSON.parse(await readFile(statePath, "utf8"));
  step("the callee installed before reads back with input", {
    exports: await storedExports(state.callee),
  });
  const good = await callThrough(state.url, OLD_CALLEE, "echo", { word: "hi" });
  const bad = await callThrough(state.url, OLD_CALLEE, "echo", {});
  step("the old install answers a good call and refuses a bad one", {
    good,
    bad,
  });
  await expect(good.value?.echoed === "hi", "The old export stopped.");
  await expect(
    bad.refused === "bad-input",
    `The bad call was not refused: ${JSON.stringify(bad)}`,
  );

  const typed = await install(
    callee(NEW_CALLEE, [
      {
        name: "echo",
        description: "Echoes a word.",
        input: WORD,
        output: { type: "object", properties: { echoed: { type: "string" } } },
      },
      {
        name: "wrong",
        description: "Answers outside its output.",
        input: { type: "object" },
        output: { type: "object", properties: { echoed: { type: "string" } } },
      },
    ]),
  );
  await expect(
    typed.installed?.status === 201,
    `Typed callee: ${JSON.stringify(typed.reviewed.body)}`,
  );
  const typedGood = await callThrough(state.url, NEW_CALLEE, "echo", {
    word: "yo",
  });
  const typedBad = await callThrough(state.url, NEW_CALLEE, "echo", {
    word: 7,
  });
  const mismatch = await callThrough(state.url, NEW_CALLEE, "wrong", {});
  step("a callee written with input and output is checked", {
    exports: await storedExports(typed.pluginId),
    typedGood,
    typedBad,
    mismatch,
  });
  await expect(typedGood.value?.echoed === "yo", "The typed call failed.");
  await expect(typedBad.refused === "bad-input", "A wrong type passed.");
  await expect(
    mismatch.value?.echoed === 42,
    "An answer outside output did not reach the caller.",
  );

  const newPattern = await install(
    callee(UNCHECKABLE, [
      {
        name: "echo",
        description: "Echoes a word.",
        input: { type: "string", pattern: "^a" },
      },
    ]),
  );
  const oldPattern = await install(
    callee(UNCHECKABLE, [
      {
        name: "echo",
        description: "Echoes a word.",
        inputSchema: {
          type: "object",
          properties: { word: { pattern: "^a" } },
        },
      },
    ]),
  );
  const unchecked =
    oldPattern.pluginId === undefined
      ? undefined
      : await callThrough(state.url, UNCHECKABLE, "echo", { word: "b" });
  step(
    "an input dx cannot check is refused; an old inputSchema stays unchecked",
    {
      newInput: {
        status: newPattern.reviewed.status,
        installStatus: newPattern.installed?.status,
        message: JSON.stringify(newPattern.reviewed.body).slice(0, 300),
      },
      oldInputSchema: {
        installStatus: oldPattern.installed?.status,
        exports: oldPattern.pluginId
          ? await storedExports(oldPattern.pluginId)
          : undefined,
        call: unchecked,
      },
    },
  );
  await expect(
    newPattern.installed?.status !== 201 ||
      /does not check/.test(JSON.stringify(newPattern.reviewed.body)),
    "An input dx cannot check was installed checked.",
  );
  await expect(
    unchecked?.value?.echoed === "b",
    "An old inputSchema dx cannot check stopped the export.",
  );
  for (const name of [NEW_CALLEE, UNCHECKABLE, CALLER, OLD_CALLEE])
    await remove(name);
}
transcript.passed = true;
await save();
console.log(`Proof written to ${out}`);
