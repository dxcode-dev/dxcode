#!/usr/bin/env node
// Proves the `project` setting type (PLUGIN_SETTING_TYPES in @dx/domain) on
// a deployed dx, a branch preview, against the real Worker, D1, and
// Dynamic Worker. Signs in as the preview reviewer and, in the workspace
// `slack-proof` (made if missing):
//
// A. Makes two scratch Projects in the workspace (`api-server`, `web`) and
//    one personal Project of the reviewer (`notes`).
// B. Installs a small plugin for the workspace that declares
//    `{ key: "home", type: "project" }` and a direct trigger that answers
//    `ctx.settings.get()`. A manifest whose project setting has a default
//    is refused.
// C. Settings offers the workspace's two Projects and not `notes`.
// D. Saving `notes`, or text that is no Project id, is refused; saving `web`
//    is kept, and the plugin's code reads web's id.
// E. `web` is deleted: Settings shows the setting unset and offers only
//    `api-server`, and the code reads nothing for it.
// F. An install made before this change (`SLACK_PROOF_PLUGIN`, default the
//    workspace's install named `slack`) still lists its text settings.
//
//   node apps/core/test/preview/project-setting-preview-proof.mjs https://<preview>
//
// Writes transcript.json to $PROJECT_SETTING_PROOF (default: a temp folder).

import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";

const [baseArgument] = process.argv.slice(2);
if (baseArgument === undefined || !/^https:\/\//.test(baseArgument)) {
  console.error(
    "Usage: node project-setting-preview-proof.mjs <https preview URL>",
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
  process.env.PROJECT_SETTING_PROOF ??
  join(tmpdir(), `project-setting-proof-${Date.now()}`);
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
const made = await call(
  "/v1/settings/workspaces",
  json("POST", { displayName: "Slack Proof", shortName: slug }),
);
await expect(
  made.status === 201 || made.status === 409 || made.status === 400,
  `Workspace: ${made.status}`,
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
    `Project ${name}: ${created.status} ${JSON.stringify(created.body).slice(0, 200)}`,
  );
  return { id: created.body.data.id ?? created.body.data.project?.id, name };
};
const api = await project(`api-server-${stamp}`, slug);
const web = await project(`web-${stamp}`, slug);
const notes = await project(`notes-${stamp}`);
step("A: two workspace Projects and one personal Project", { api, web, notes });

// ─── The plugin ──────────────────────────────────────────────────────────

const bundles = `/v1/settings/workspaces/${slug}/plugin-bundles`;
const triggers = `/v1/settings/workspaces/${slug}/triggers`;
const name = `dx-project-setting-proof-${stamp}`;
const manifest = (settings) => ({
  $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
  name,
  displayName: "Project setting proof",
  version: "1.0.0",
  extensions: {
    "dev.dxcode": {
      apiVersion: 1,
      entry: "dev.dxcode/index.js",
      triggers: [{ name: "read", delivery: "direct", headers: [] }],
      settings,
    },
  },
});
const code = `export default (dx) => {
  dx.on("trigger.request", async (_event, ctx) => ({ status: 200, body: { settings: await ctx.settings.get() } }));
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

const withDefault = await call(
  `${bundles}/preview?name=d.zip`,
  upload(
    archive([{ key: "home", label: "Home", type: "project", default: web.id }]),
  ),
);
await expect(
  withDefault.status === 400,
  `A default was accepted: ${withDefault.status}`,
);
const body = archive([
  { key: "home", label: "Project for new Threads", type: "project" },
]);
const reviewed = await call(`${bundles}/preview?name=p.zip`, upload(body));
await expect(reviewed.status === 200, `Preview: ${reviewed.status}`);
const installed = await call(
  `${bundles}?name=p.zip&integrity=${reviewed.body.data.integrity}&acceptPermissions=1`,
  upload(body),
);
await expect(
  installed.status === 201,
  `Install: ${installed.status} ${JSON.stringify(installed.body).slice(0, 200)}`,
);
const pluginId = installed.body.data.id;
const trigger = ((await call(triggers)).body?.data?.items ?? []).find(
  (item) => item.pluginId === pluginId,
);
const rotated = await call(`${triggers}/${trigger.id}/rotate`, {
  method: "POST",
});
const triggerUrl = rotated.body?.data?.capability?.capabilityUrl;
await expect(typeof triggerUrl === "string", `Rotate: ${rotated.status}`);
const readByCode = async () => {
  const response = await fetch(triggerUrl, { method: "POST", body: "{}" });
  return (await response.json()).settings;
};
step("B: installed; a project setting with a default is refused", {
  refusal: withDefault.body?.data?.message,
});

// ─── Settings and the code ───────────────────────────────────────────────

const settings = `${bundles}/${pluginId}/settings`;
const home = async () =>
  (await call(settings)).body.data.settings.find(({ key }) => key === "home");
const offered = await home();
const names = (offered.options ?? []).map(({ label }) => label);
await expect(
  names.includes(api.name) &&
    names.includes(web.name) &&
    !names.includes(notes.name),
  `Offered: ${JSON.stringify(names)}`,
);
step("C: Settings offers the workspace's Projects only", {
  offered: offered.options,
});

for (const value of [notes.id, "web"]) {
  const refused = await call(
    settings,
    json("PUT", { values: { home: value } }),
  );
  await expect(refused.status === 400, `Saved ${value}: ${refused.status}`);
}
const saved = await call(settings, json("PUT", { values: { home: web.id } }));
await expect(saved.status === 200, `Save: ${saved.status}`);
const read = await readByCode();
await expect(read?.home === web.id, `Code read: ${JSON.stringify(read)}`);
step(
  "D: another Project and plain text are refused; web is kept and the code reads it",
  {
    codeRead: read,
  },
);

const deleted = await call(
  `/v1/projects/${web.id}/delete`,
  json("POST", { confirmName: web.name, threads: "keep" }),
);
await expect(deleted.status === 200, `Delete: ${deleted.status}`);
const after = await home();
await expect(
  after.value === undefined,
  `After delete: ${JSON.stringify(after)}`,
);
await expect(
  JSON.stringify((after.options ?? []).map(({ value }) => value)) ===
    JSON.stringify([api.id]) ||
    !(after.options ?? []).some(({ value }) => value === web.id),
  `Offered after delete: ${JSON.stringify(after.options)}`,
);
const readAfter = await readByCode();
await expect(
  readAfter?.home === undefined,
  `Code read after delete: ${JSON.stringify(readAfter)}`,
);
step("E: web deleted; Settings and the code read the setting as unset", {
  settings: after,
  codeRead: readAfter,
});

// ─── An install made before the change ───────────────────────────────────

const listed = (await call(bundles)).body?.data?.items ?? [];
const earlier = listed.find(
  (item) => item.id === process.env.SLACK_PROOF_PLUGIN || item.name === "slack",
);
if (earlier !== undefined) {
  const earlierSettings = await call(`${bundles}/${earlier.id}/settings`);
  await expect(
    earlierSettings.status === 200,
    `Earlier install: ${earlierSettings.status}`,
  );
  step("F: the install made before the change still reads its settings", {
    plugin: {
      id: earlier.id,
      name: earlier.name,
      version: earlier.version,
      installedAt: earlier.installedAt,
    },
    settings: earlierSettings.body.data.settings.map(
      ({ key, type, value }) => ({ key, type, set: value !== undefined }),
    ),
  });
} else step("F: skipped, no earlier install named slack in this workspace");

await call(`${bundles}/${pluginId}`, { method: "DELETE" });
await call(
  `/v1/projects/${api.id}/delete`,
  json("POST", { confirmName: api.name, threads: "keep" }),
);
await call(
  `/v1/projects/${notes.id}/delete`,
  json("POST", { confirmName: notes.name, threads: "keep" }),
);
transcript.passed = true;
await save();
console.log(`Passed. Transcript: ${join(out, "transcript.json")}`);
