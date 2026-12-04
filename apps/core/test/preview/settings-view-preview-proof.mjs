#!/usr/bin/env node
// Proves the `settings` view place and the two parts dx draws (`address`,
// `settings`) on a deployed dx, a branch preview, against the real Worker,
// D1, and install path. Signs in as the preview reviewer and works in the
// workspace `slack-proof` (made if missing).
//
// Phase `baseline`, run on the preview before the change is pushed:
//   A. Installs examples/plugins/slack for the workspace (as an admin
//      installs it), unless an install named `slack` is there, and saves
//      its older text setting `channelProjects`.
//
// Phase `after`, run once the change is deployed:
//   B. The install made before the change is still listed, on, and its
//      settings still read, the saved text value included.
//   C. A channel plugin with a `settings` view holding a heading, an
//      `address` part for its kind, and a `settings` part installs, the
//      view stored with show ["settings"].
//   D. The same plugin with an address part naming a kind it does not
//      declare installs without the view, which is skipped with a reason
//      naming the kind; so is a view that holds a `settings` part and
//      shows on a page.
//   E. The stored view file is served by its install and sha256, and the
//      page list of views (which page and panel menus read) does not offer
//      the settings view.
//
//   node apps/core/test/preview/settings-view-preview-proof.mjs <phase> https://<preview>
//
// Writes <phase>.json to $SETTINGS_VIEW_PROOF (default: a temp folder).

import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { deflateRawSync } from "node:zlib";

const [phase, baseArgument] = process.argv.slice(2);
if (
  (phase !== "baseline" && phase !== "after") ||
  baseArgument === undefined ||
  !/^https:\/\//.test(baseArgument)
) {
  console.error(
    "Usage: node settings-view-preview-proof.mjs baseline|after <https preview URL>",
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
  process.env.SETTINGS_VIEW_PROOF ??
  join(tmpdir(), `settings-view-proof-${Date.now()}`);
await mkdir(out, { recursive: true });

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
    join(out, `${phase}.json`),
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
const upload = (body) => ({
  method: "POST",
  headers: { "content-type": "application/zip" },
  body,
});

// ─── Sign in and the workspace ───────────────────────────────────────────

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
const bundles = `/v1/settings/workspaces/${slug}/plugin-bundles`;
const list = async () => (await call(bundles)).body?.data?.items ?? [];
const install = async (files, label) => {
  const body = zip(files);
  const reviewed = await call(
    `${bundles}/preview?name=${label}.zip`,
    upload(body),
  );
  await expect(
    reviewed.status === 200,
    `Preview ${label}: ${reviewed.status} ${JSON.stringify(reviewed.body).slice(0, 300)}`,
  );
  const installed = await call(
    `${bundles}?name=${label}.zip&integrity=${reviewed.body.data.integrity}&acceptPermissions=1`,
    upload(body),
  );
  await expect(
    installed.status === 201,
    `Install ${label}: ${installed.status} ${JSON.stringify(installed.body).slice(0, 300)}`,
  );
  return installed.body.data;
};
const CHANNEL_PROJECTS = "C0PROOF01=prj_settings_view_proof";

// ─── Phase baseline: Slack installed before the change ───────────────────

if (phase === "baseline") {
  let slack = (await list()).find((item) => item.name === "slack");
  if (slack === undefined) {
    const root = resolve(
      import.meta.dirname,
      "../../../../examples/plugins/slack",
    );
    const files = [];
    const walk = async (dir) => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        const rel = relative(root, path);
        if (rel === "README.md" || rel === "test" || rel.startsWith("test/"))
          continue;
        if (entry.isDirectory()) await walk(path);
        else files.push({ name: `slack/${rel}`, data: await readFile(path) });
      }
    };
    await walk(root);
    slack = await install(files, "slack");
  }
  const saved = await call(
    `${bundles}/${slack.id}/settings`,
    json("PUT", { values: { channelProjects: CHANNEL_PROJECTS } }),
  );
  await expect(
    saved.status === 200,
    `Save channelProjects: ${saved.status} ${JSON.stringify(saved.body).slice(0, 300)}`,
  );
  step("A: Slack installed for the workspace before the change", {
    pluginId: slack.id,
    version: slack.version,
    settings: saved.body.data.settings.map(({ key, type, value }) => ({
      key,
      type,
      value,
    })),
  });
  await save();
  console.log(`Wrote ${join(out, `${phase}.json`)}`);
  process.exit(0);
}

// ─── Phase after: the install made before, and settings views ───────────

const slack = (await list()).find((item) => item.name === "slack");
await expect(slack !== undefined, "The Slack install made before is gone.");
const slackSettings = await call(`${bundles}/${slack.id}/settings`);
const older = slackSettings.body?.data?.settings?.find(
  ({ key }) => key === "channelProjects",
);
await expect(
  slackSettings.status === 200 && older?.value === CHANNEL_PROJECTS,
  `Slack settings: ${slackSettings.status} ${JSON.stringify(slackSettings.body).slice(0, 300)}`,
);
step("B: the Slack install made before the change still reads its settings", {
  pluginId: slack.id,
  enabled: slack.enabled,
  version: slack.version,
  channelProjects: older.value,
  keys: slackSettings.body.data.settings.map(({ key }) => key),
});

const stamp = Date.now().toString(36);
const settingsView = (kind) => ({
  title: "Setup",
  parts: [
    { type: "heading", text: "Proof chat" },
    { type: "address", kind },
    { type: "settings" },
  ],
});
const plugin = (name, views, viewFiles) => [
  {
    name: `${name}/plugin.json`,
    data: JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
      name,
      displayName: "Settings view proof",
      version: "1.0.0",
      extensions: {
        "dev.dxcode": {
          apiVersion: 1,
          entry: "dev.dxcode/index.js",
          channels: [
            { kind: `proofchat`, title: "Proof chat", address: "account" },
          ],
          settings: [{ key: "greeting", label: "Greeting", type: "string" }],
          views,
        },
      },
    }),
  },
  {
    name: `${name}/dev.dxcode/index.js`,
    data: "export default (dx) => { dx.on('notification.deliver', async () => ({ delivered: true })); };",
  },
  ...viewFiles.map(([path, view]) => ({
    name: `${name}/${path}`,
    data: JSON.stringify(view),
  })),
];

const good = await install(
  plugin(
    `dx-settings-view-${stamp}`,
    [
      {
        id: "setup",
        title: "Setup",
        file: "views/setup.json",
        show: ["settings"],
      },
    ],
    [["views/setup.json", settingsView("proofchat")]],
  ),
  "good",
);
const listed = async (id) => (await list()).find((item) => item.id === id);
const goodViews = (await listed(good.id))?.code?.dataViews ?? [];
await expect(
  goodViews.length === 1 &&
    goodViews[0].id === "setup" &&
    JSON.stringify(goodViews[0].show) === '["settings"]',
  `Good views: ${JSON.stringify(goodViews)}`,
);
step("C: a settings view with address and settings parts installs", {
  pluginId: good.id,
  view: goodViews[0],
});

const bad = await install(
  plugin(
    `dx-settings-view-bad-${stamp}`,
    [
      {
        id: "setup",
        title: "Setup",
        file: "views/setup.json",
        show: ["settings"],
      },
      { id: "page", title: "Page", file: "views/page.json", show: ["page"] },
      {
        id: "again",
        title: "Again",
        file: "views/again.json",
        show: ["settings"],
      },
    ],
    [
      ["views/setup.json", settingsView("telegraph")],
      ["views/page.json", { title: "Page", parts: [{ type: "settings" }] }],
      ["views/again.json", settingsView("proofchat")],
    ],
  ),
  "bad",
);
const badListed = await listed(bad.id);
const skipped = (badListed?.skipped ?? []).map(({ path, reason }) => ({
  path,
  reason,
}));
const views = badListed?.code?.dataViews ?? [];
const reasons = skipped.map(({ reason }) => reason).join("\n");
await expect(
  views.length === 1 &&
    views[0].id === "again" &&
    reasons.includes("telegraph, which the plugin does not declare") &&
    reasons.includes('its show must be ["settings"]'),
  `Bad install: views ${JSON.stringify(views)} skipped ${JSON.stringify(skipped)}`,
);
step(
  "D: an address naming an undeclared kind, and a settings part on a page, are left out with reasons",
  { kept: views.map(({ id }) => id), skipped },
);

const file = await call(
  `/v1/plugins/views/definitions/${good.id}/${goodViews[0].integrity}`,
);
await expect(
  file.status === 200 &&
    JSON.stringify(file.body.parts) ===
      JSON.stringify(settingsView("proofchat").parts),
  `Definition: ${file.status} ${JSON.stringify(file.body).slice(0, 200)}`,
);
const pageViews = await call("/v1/plugins/views");
const offered = JSON.stringify(pageViews.body?.data ?? pageViews.body);
await expect(
  !offered.includes(good.id),
  `The settings view is offered as a page: ${offered.slice(0, 300)}`,
);
step(
  "E: the view file is served by install and sha256; pages do not offer it",
  {
    definition: file.body,
    pageListStatus: pageViews.status,
  },
);

for (const item of [good, bad])
  await call(`${bundles}/${item.id}`, { method: "DELETE" });
await save();
console.log(`Wrote ${join(out, `${phase}.json`)}`);
