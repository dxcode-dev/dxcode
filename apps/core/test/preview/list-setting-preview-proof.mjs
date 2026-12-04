#!/usr/bin/env node
// Proves the `list` setting type and the `conversation.places` hook
// (PLUGIN_SETTING_TYPES in @dx/domain, PLUGIN_HOOKS in @dxcode/plugin-api)
// on a deployed dx, a branch preview, against the real Worker, D1, and
// Dynamic Worker. Signs in as the preview reviewer and, in the workspace
// `slack-proof` (made if missing):
//
// A. Makes two scratch Projects in the workspace and one personal Project.
// B. Installs a small channel plugin that declares a kind `chat` it
//    receives and a `channels` list (columns `project`, `shared`). Its
//    `conversation.places` handler answers three places, one private, one
//    with an id over the limit; a direct trigger answers ctx.settings.get()
//    and switches the handler off. A list naming a kind it does not
//    receive is refused.
// C. Settings shows one row per place the plugin listed, the private one
//    marked, the over-long id left out, and the column offers the
//    workspace's Projects only.
// D. A cell of another type, or the personal Project, is refused; rows
//    with a Project and a switch are kept, and the code reads them.
// E. A Project is deleted: its cell drops out in Settings and in the code.
// F. The handler stops answering: Settings shows the saved rows, marked as
//    no longer listed, with `placesUnavailable`.
// G. An install made before this change (the workspace's install named
//    `slack`) still reads its settings.
//
//   node apps/core/test/preview/list-setting-preview-proof.mjs https://<preview>
//
// Writes transcript.json to $LIST_SETTING_PROOF (default: a temp folder).

import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";

const [baseArgument] = process.argv.slice(2);
if (baseArgument === undefined || !/^https:\/\//.test(baseArgument)) {
  console.error(
    "Usage: node list-setting-preview-proof.mjs <https preview URL>",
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
  process.env.LIST_SETTING_PROOF ??
  join(tmpdir(), `list-setting-proof-${Date.now()}`);
await mkdir(out, { recursive: true });

const transcript = {
  preview: base.origin,
  at: new Date().toISOString(),
  steps: [],
};
const step = (name, detail = {}) => {
  transcript.steps.push({ name, ...detail });
  console.log(`- ${name}`);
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

// ─── Sign in, the workspace, and its Projects ────────────────────────────

const signedIn = await call(
  "/api/auth/sign-in/email",
  json("POST", { email, password }),
);
await expect(signedIn.status === 200, `Sign-in: ${signedIn.status}`);
cookie = (signedIn.response.headers.getSetCookie?.() ?? [])
  .map((value) => value.split(";")[0])
  .join("; ");

const slug = "slack-proof";
await call(
  "/v1/settings/workspaces",
  json("POST", { displayName: "Slack Proof", shortName: slug }),
);
const stamp = Date.now().toString(36);
const project = async (name, workspaceSlug) => {
  const created = await call(
    "/v1/projects",
    json("POST", {
      name,
      source: { kind: "scratch" },
      ...(workspaceSlug === undefined ? {} : { workspaceSlug }),
    }),
  );
  await expect(
    created.status === 201 || created.status === 200,
    `Project ${name}: ${created.status}`,
  );
  return { id: created.body.data.id ?? created.body.data.project?.id, name };
};
const api = await project(`list-api-${stamp}`, slug);
const web = await project(`list-web-${stamp}`, slug);
const notes = await project(`list-notes-${stamp}`);
step("A: two workspace Projects and one personal Project", { api, web, notes });

// ─── The plugin ──────────────────────────────────────────────────────────

const bundles = `/v1/settings/workspaces/${slug}/plugin-bundles`;
const triggers = `/v1/settings/workspaces/${slug}/triggers`;
const name = `dx-list-setting-proof-${stamp}`;
const list = {
  key: "channels",
  label: "Channels",
  type: "list",
  places: "chat",
  columns: [
    { key: "project", label: "Project", type: "project" },
    { key: "shared", label: "Shared", type: "boolean" },
  ],
};
const manifest = (settings) => ({
  $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
  name,
  displayName: "List setting proof",
  version: "1.0.0",
  extensions: {
    "dev.dxcode": {
      apiVersion: 1,
      entry: "dev.dxcode/index.js",
      channels: [
        {
          kind: "chat",
          title: "Proof Chat",
          address: "account",
          receive: true,
          updates: ["reply"],
        },
      ],
      triggers: [{ name: "act", delivery: "direct", headers: [] }],
      settings,
    },
  },
});
const code = `export default (dx) => {
  dx.on("conversation.places", async (_event, ctx) => {
    if (await ctx.storage.get("silent")) throw new Error("not now");
    return { places: [
      { id: "C_INFRA", name: "#infra" },
      { id: "C_ONCALL", name: "#oncall", private: true },
      { id: "C_" + "X".repeat(200), name: "#too-long" },
      { id: "C_INFRA", name: "#infra again" },
    ] };
  });
  dx.on("conversation.reply", async () => ({ accepted: true }));
  dx.on("trigger.request", async (event, ctx) => {
    const input = JSON.parse(event.body || "{}");
    if (input.op === "silent") await ctx.storage.set("silent", true);
    return { status: 200, body: { settings: await ctx.settings.get() } };
  });
};`;
const archive = (settings) =>
  zip([
    { name: "plugin.json", data: JSON.stringify(manifest(settings)) },
    { name: "dev.dxcode/index.js", data: code },
  ]);
const upload = (body) => ({
  method: "POST",
  headers: { "content-type": "application/zip" },
  body,
});

const wrongKind = await call(
  `${bundles}/preview?name=w.zip`,
  upload(archive([{ ...list, places: "mail" }])),
);
await expect(
  wrongKind.status === 400,
  `A wrong kind was accepted: ${wrongKind.status}`,
);
const body = archive([list]);
const reviewed = await call(`${bundles}/preview?name=l.zip`, upload(body));
await expect(reviewed.status === 200, `Preview: ${reviewed.status}`);
await expect(
  reviewed.body.data.manifest.code.permissions.hooks.includes(
    "conversation.places",
  ),
  "dx did not grant conversation.places for the list",
);
const installed = await call(
  `${bundles}?name=l.zip&integrity=${reviewed.body.data.integrity}&acceptPermissions=1`,
  upload(body),
);
await expect(installed.status === 201, `Install: ${installed.status}`);
const pluginId = installed.body.data.id;
const trigger = ((await call(triggers)).body?.data?.items ?? []).find(
  (item) => item.pluginId === pluginId,
);
const rotated = await call(`${triggers}/${trigger.id}/rotate`, {
  method: "POST",
});
const triggerUrl = rotated.body?.data?.capability?.capabilityUrl;
await expect(typeof triggerUrl === "string", `Rotate: ${rotated.status}`);
const act = async (input = {}) => {
  const response = await fetch(triggerUrl, {
    method: "POST",
    body: JSON.stringify(input),
  });
  return (await response.json()).settings;
};
step(
  "B: installed; dx granted conversation.places; a list of a kind it does not receive is refused",
  {
    refusal: wrongKind.body?.data?.message,
  },
);

// ─── Settings, the plugin's places, and the code ─────────────────────────

const settings = `${bundles}/${pluginId}/settings`;
const channels = async () =>
  (await call(settings)).body.data.settings.find(
    ({ key }) => key === "channels",
  );
const first = await channels();
const rows = (first.rows ?? []).map(
  ({ id, name, private: hidden, listed }) => ({
    id,
    name,
    private: hidden,
    listed,
  }),
);
await expect(
  JSON.stringify(rows) ===
    JSON.stringify([
      { id: "C_INFRA", name: "#infra", private: false, listed: true },
      { id: "C_ONCALL", name: "#oncall", private: true, listed: true },
    ]),
  `Rows: ${JSON.stringify(rows)}`,
);
const offered = (first.columns?.[0]?.options ?? []).map(({ label }) => label);
await expect(
  offered.includes(api.name) &&
    offered.includes(web.name) &&
    !offered.includes(notes.name),
  `Offered: ${JSON.stringify(offered)}`,
);
step(
  "C: one row per listed place, private marked, an over-long id and a repeat left out; the column offers the workspace's Projects",
  {
    rows,
    offered,
  },
);

for (const value of [
  { C_INFRA: { shared: "yes" } },
  { C_INFRA: { project: notes.id } },
]) {
  const refused = await call(
    settings,
    json("PUT", { values: { channels: value } }),
  );
  await expect(
    refused.status === 400,
    `Saved ${JSON.stringify(value)}: ${refused.status}`,
  );
}
const kept = {
  C_INFRA: { project: api.id, shared: true },
  C_ONCALL: { project: web.id },
};
const saved = await call(settings, json("PUT", { values: { channels: kept } }));
await expect(saved.status === 200, `Save: ${saved.status}`);
const read = await act();
await expect(
  JSON.stringify(read?.channels) === JSON.stringify(kept),
  `Code read: ${JSON.stringify(read)}`,
);
step(
  "D: a wrong cell and the personal Project are refused; the rows are kept and the code reads them",
  {
    codeRead: read,
  },
);

const deleted = await call(
  `/v1/projects/${web.id}/delete`,
  json("POST", { confirmName: web.name, threads: "keep" }),
);
await expect(deleted.status === 200, `Delete: ${deleted.status}`);
const afterDelete = await channels();
const readAfter = await act();
await expect(
  afterDelete.value?.C_ONCALL?.project === undefined &&
    readAfter?.channels?.C_ONCALL?.project === undefined &&
    readAfter?.channels?.C_INFRA?.project === api.id,
  `After delete: ${JSON.stringify({ settings: afterDelete.value, code: readAfter })}`,
);
step("E: a deleted Project's cell drops out in Settings and in the code", {
  settings: afterDelete.value,
  codeRead: readAfter,
});

await act({ op: "silent" });
const silent = await channels();
await expect(
  silent.placesUnavailable === true &&
    (silent.rows ?? []).every(({ listed }) => listed === false) &&
    (silent.rows ?? []).length === 2,
  `Silent: ${JSON.stringify(silent)}`,
);
step(
  "F: with no answer from the plugin, Settings shows the saved rows as no longer listed",
  {
    rows: silent.rows,
    placesUnavailable: silent.placesUnavailable,
  },
);

// ─── An install made before the change ───────────────────────────────────

const listed = (await call(bundles)).body?.data?.items ?? [];
const earlier = listed.find((item) => item.name === "slack");
if (earlier !== undefined) {
  const earlierSettings = await call(`${bundles}/${earlier.id}/settings`);
  await expect(
    earlierSettings.status === 200,
    `Earlier install: ${earlierSettings.status}`,
  );
  step("G: the install made before the change still reads its settings", {
    plugin: {
      id: earlier.id,
      version: earlier.version,
      installedAt: earlier.installedAt,
    },
    settings: earlierSettings.body.data.settings.map(
      ({ key, type, value }) => ({ key, type, set: value !== undefined }),
    ),
  });
} else step("G: skipped, no earlier install named slack in this workspace");

await call(`${bundles}/${pluginId}`, { method: "DELETE" });
for (const p of [api, notes])
  await call(
    `/v1/projects/${p.id}/delete`,
    json("POST", { confirmName: p.name, threads: "keep" }),
  );
transcript.passed = true;
await save();
console.log(`Passed. Transcript: ${join(out, "transcript.json")}`);
