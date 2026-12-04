#!/usr/bin/env node
// Proves a plugin's `storage.list` on a deployed dx, a branch preview, after
// the list became a key range on the primary key (L5b in
// wiki/research/d1-query-cost-2026-12.md):
//
// 1. A personal plugin, `store-list-proof`, is installed with a direct
//    trigger. Each request stores the keys the script sends and answers
//    `ctx.storage.list(prefix)` for each prefix it sends.
// 2. The script compares every list with the keys it stored that start with
//    the prefix, sorted by UTF-8 bytes as SQLite's BINARY collation sorts
//    them: the empty prefix, a key equal to its prefix, U+10FFFF after the
//    prefix and as the prefix, characters above the BMP, `%` and `_`.
//
//   node apps/core/test/preview/plugin-store-list-preview-proof.mjs https://<preview>
//
// Signs in as the preview reviewer (DX_DEPLOYMENT_REVIEWER_EMAIL and
// _PASSWORD). Writes transcript.json to $PLUGIN_STORE_LIST_PROOF (default: a
// temp folder) and removes the plugin when done.

import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";

const [baseArgument] = process.argv.slice(2);
if (baseArgument === undefined || !/^https:\/\//.test(baseArgument)) {
  console.error(
    "Usage: node plugin-store-list-preview-proof.mjs <https preview URL>",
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
  process.env.PLUGIN_STORE_LIST_PROOF ??
  join(tmpdir(), `plugin-store-list-proof-${Date.now()}`);
await mkdir(out, { recursive: true });

const transcript = { preview: base.origin, at: new Date().toISOString() };
const save = () =>
  writeFile(
    join(out, "transcript.json"),
    `${JSON.stringify(transcript, null, 2)}\n`,
  );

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
const fail = async (message) => {
  transcript.failed = message;
  await save();
  console.error(message);
  process.exit(1);
};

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

const name = "store-list-proof";
const files = [
  {
    name: `${name}/plugin.json`,
    data: JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
      name,
      displayName: name,
      version: "1.0.0",
      extensions: {
        "dev.dxcode": {
          apiVersion: 1,
          entry: "dev.dxcode/index.js",
          triggers: [{ name: "act", delivery: "direct", headers: [] }],
          permissions: {},
        },
      },
    }),
  },
  {
    name: `${name}/dev.dxcode/index.js`,
    data: `export default (dx) => {
  dx.on("trigger.request", async (event, ctx) => {
    const { keys, prefixes } = JSON.parse(event.body);
    for (const key of keys) await ctx.storage.set(key, 1);
    const lists = [];
    for (const prefix of prefixes) lists.push(await ctx.storage.list(prefix));
    return { status: 200, body: { lists } };
  });
};`,
  },
];

const KEYS = [
  ...Array.from({ length: 40 }, (_, i) => `a/${String(i).padStart(2, "0")}`),
  "m/0",
  "m/1",
  "m/2",
  "m/3",
  "m/4",
  ...Array.from({ length: 40 }, (_, i) => `z/${String(i).padStart(2, "0")}`),
  "ab",
  "ab\u{10FFFF}",
  "ab\u{10FFFF}x",
  "ab\u{10FFFF}\u{10FFFF}",
  "ab\u{FFFF}",
  "ab\u{E000}",
  "ab\u{1F600}",
  "ab\u{1F600}z",
  "abc",
  "ac",
  "%",
  "_x",
  "\u{1F600}",
  "\u{10FFFF}",
  "\u{10FFFF}a",
  "\u{10FFFF}\u{10FFFF}",
];
const PREFIXES = [
  "",
  "m/",
  "a",
  "ab",
  "ab\u{10FFFF}",
  "ab\u{1F600}",
  "abc",
  "abcd",
  "\u{10FFFF}",
  "\u{1F600}",
  "%",
  "_",
];
const bytes = (key) => Buffer.from(key, "utf8");
const expected = (prefix) =>
  KEYS.filter((key) => key.startsWith(prefix)).sort((a, b) =>
    Buffer.compare(bytes(a), bytes(b)),
  );

const personal = "/v1/settings/personal/plugin-bundles";
const remove = async () => {
  for (const item of (await call(personal)).body?.data?.items ?? [])
    if (item.name === name)
      await call(`${personal}/${item.id}`, { method: "DELETE" });
};

const signedIn = await call(
  "/api/auth/sign-in/email",
  json("POST", { email, password }),
);
if (signedIn.status !== 200) await fail(`Sign-in failed (${signedIn.status}).`);
cookie = (signedIn.response.headers.getSetCookie?.() ?? [])
  .map((value) => value.split(";", 1)[0])
  .join("; ");

try {
  await remove();
  const upload = {
    method: "POST",
    headers: { "content-type": "application/zip" },
    body: zip(files),
  };
  const reviewed = await call(`${personal}/preview?name=${name}.zip`, upload);
  if (reviewed.status !== 200)
    await fail(`Review: ${JSON.stringify(reviewed.body).slice(0, 600)}`);
  const installed = await call(
    `${personal}?name=${name}.zip&integrity=${reviewed.body.data.integrity}&acceptPermissions=1`,
    upload,
  );
  if (installed.status !== 201)
    await fail(`Install: ${JSON.stringify(installed.body).slice(0, 600)}`);
  const pluginId = installed.body.data.id;
  const triggers = "/v1/settings/personal/triggers";
  const trigger = ((await call(triggers)).body?.data?.items ?? []).find(
    (item) => item.pluginId === pluginId && item.deliveryMode === "direct",
  );
  if (trigger === undefined) await fail("No direct trigger for the plugin.");
  const rotated = await call(
    `${triggers}/${trigger.id}/rotate`,
    json("POST", {}),
  );
  const url = rotated.body?.data?.capability?.capabilityUrl;
  const response = await fetch(url, {
    method: "POST",
    body: JSON.stringify({ keys: KEYS, prefixes: PREFIXES }),
  });
  const answer = await response.json();
  transcript.status = response.status;
  transcript.lists = PREFIXES.map((prefix, at) => ({
    prefix,
    listed: answer.lists?.[at],
    expected: expected(prefix),
    same:
      JSON.stringify(answer.lists?.[at]) === JSON.stringify(expected(prefix)),
  }));
  transcript.passed = transcript.lists.every(({ same }) => same);
} finally {
  await remove();
}
await save();
for (const { prefix, listed, same } of transcript.lists ?? [])
  console.log(
    `${same ? "ok  " : "FAIL"} ${JSON.stringify(prefix)} → ${listed?.length} keys`,
  );
console.log(`transcript: ${join(out, "transcript.json")}`);
process.exit(transcript.passed ? 0 : 1);
