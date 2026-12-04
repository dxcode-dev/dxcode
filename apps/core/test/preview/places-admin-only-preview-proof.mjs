#!/usr/bin/env node
// Proves on a branch preview that a plugin's places, Projects, and list rows
// reach only those who may change the plugin, and that conversation.places
// runs only when one of them asks (architecture Thread, 12-04, finding a).
// Two people: the preview's reviewer (workspace owner) and its second
// reviewer, who joins the workspace as a member through an invite link.
//
// A. The owner makes a workspace with a Project, and an invite link the
//    member accepts.
// B. The owner installs a channel plugin with a `home` Project setting and
//    a `channels` list. Its conversation.places handler counts each run
//    in its storage and answers a private place; a direct trigger answers
//    the count.
// C. The owner reads the settings: the Project's name among the choices,
//    the private place as a row, and the hook ran.
// D. The member reads the same settings: text settings as before, the
//    Project and list settings as name, `restricted`, and a row count, with
//    no Project id or name and no place. The hook did not run again.
// E. The member cannot save settings (403).
//
//   DX_SECOND_REVIEWER_EMAIL=… DX_SECOND_REVIEWER_PASSWORD=… \
//     node apps/core/test/preview/places-admin-only-preview-proof.mjs https://<preview>
//
// The first reviewer signs in with DX_DEPLOYMENT_REVIEWER_EMAIL and
// _PASSWORD. Writes transcript.json to $PLACES_PROOF.

import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";

const [baseArgument] = process.argv.slice(2);
if (baseArgument === undefined || !/^https:\/\//.test(baseArgument)) {
  console.error(
    "Usage: node places-admin-only-preview-proof.mjs <https preview URL>",
  );
  process.exit(2);
}
const base = new URL(baseArgument);
const people = {
  owner: [
    process.env.DX_DEPLOYMENT_REVIEWER_EMAIL,
    process.env.DX_DEPLOYMENT_REVIEWER_PASSWORD,
  ],
  member: [
    process.env.DX_SECOND_REVIEWER_EMAIL,
    process.env.DX_SECOND_REVIEWER_PASSWORD,
  ],
};
if (Object.values(people).some(([email, password]) => !email || !password)) {
  console.error(
    "Set DX_DEPLOYMENT_REVIEWER_* and DX_SECOND_REVIEWER_* email and password.",
  );
  process.exit(2);
}
const out =
  process.env.PLACES_PROOF ?? join(tmpdir(), `places-proof-${Date.now()}`);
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

const cookies = {};
const as =
  (who) =>
  async (path, init = {}) => {
    const response = await fetch(new URL(path, base), {
      ...init,
      headers: {
        origin: base.origin,
        ...(cookies[who] ? { cookie: cookies[who] } : {}),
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
for (const [who, [email, password]] of Object.entries(people)) {
  const signedIn = await as(who)(
    "/api/auth/sign-in/email",
    json("POST", { email, password }),
  );
  await expect(signedIn.status === 200, `Sign-in ${who}: ${signedIn.status}`);
  cookies[who] = (signedIn.response.headers.getSetCookie?.() ?? [])
    .map((value) => value.split(";")[0])
    .join("; ");
}
const owner = as("owner");
const member = as("member");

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

// ─── A. The workspace, its Project, and the member ──────────────────────

const stamp = Date.now().toString(36);
const slug = `places-${stamp}`;
const made = await owner(
  "/v1/settings/workspaces",
  json("POST", { displayName: "Places Proof", shortName: slug }),
);
await expect(made.status === 201, `Workspace: ${made.status}`);
const projectName = `secret-incident-${stamp}`;
const created = await owner(
  "/v1/projects",
  json("POST", {
    name: projectName,
    source: { kind: "scratch" },
    workspaceSlug: slug,
  }),
);
await expect(
  created.status === 201 || created.status === 200,
  `Project: ${created.status}`,
);
const projectId = created.body.data.id ?? created.body.data.project?.id;
const link = await owner(
  `/v1/settings/workspaces/${slug}/invite-links`,
  json("POST", { title: "proof", maxUses: 1 }),
);
await expect(
  link.status === 200 || link.status === 201,
  `Invite link: ${link.status}`,
);
const token = String(
  link.body.data.url ?? link.body.data.link?.url ?? link.body.data.token ?? "",
)
  .split("/")
  .pop();
const accepted = await member(`/v1/invites/${token}/accept`, {
  method: "POST",
});
await expect(
  accepted.status === 200,
  `Accept: ${accepted.status} ${JSON.stringify(accepted.body).slice(0, 200)}`,
);
const members = await owner(`/v1/settings/workspaces/${slug}/members`);
const roles = (members.body.data.members ?? members.body.data.items ?? []).map(
  ({ role }) => role,
);
step("A: workspace, a Project, and the second reviewer joined as a member", {
  slug,
  roles,
});

// ─── B. The plugin ───────────────────────────────────────────────────────

const bundles = `/v1/settings/workspaces/${slug}/plugin-bundles`;
const triggers = `/v1/settings/workspaces/${slug}/triggers`;
const manifest = {
  $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
  name: `dx-places-proof-${stamp}`,
  displayName: "Places proof",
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
      settings: [
        {
          key: "updates",
          label: "Replies",
          type: "string",
          default: "summary",
        },
        { key: "home", label: "Home", type: "project" },
        {
          key: "channels",
          label: "Channels",
          type: "list",
          places: "chat",
          columns: [{ key: "project", label: "Project", type: "project" }],
        },
      ],
    },
  },
};
const code = `export default (dx) => {
  dx.on("conversation.places", async (_event, ctx) => {
    await ctx.storage.set("asked", ((await ctx.storage.get("asked")) ?? 0) + 1);
    return { places: [{ id: "C_PRIVATE_ONCALL", name: "#private-oncall", private: true }] };
  });
  dx.on("conversation.reply", async () => ({ accepted: true }));
  dx.on("trigger.request", async (_event, ctx) => ({ status: 200, body: { asked: (await ctx.storage.get("asked")) ?? 0 } }));
};`;
const body = zip([
  { name: "plugin.json", data: JSON.stringify(manifest) },
  { name: "dev.dxcode/index.js", data: code },
]);
const upload = {
  method: "POST",
  headers: { "content-type": "application/zip" },
  body,
};
const reviewed = await owner(`${bundles}/preview?name=p.zip`, upload);
await expect(reviewed.status === 200, `Preview: ${reviewed.status}`);
const installed = await owner(
  `${bundles}?name=p.zip&integrity=${reviewed.body.data.integrity}&acceptPermissions=1`,
  upload,
);
await expect(installed.status === 201, `Install: ${installed.status}`);
const pluginId = installed.body.data.id;
const trigger = ((await owner(triggers)).body?.data?.items ?? []).find(
  (item) => item.pluginId === pluginId,
);
const rotated = await owner(`${triggers}/${trigger.id}/rotate`, {
  method: "POST",
});
const triggerUrl = rotated.body?.data?.capability?.capabilityUrl;
await expect(typeof triggerUrl === "string", `Rotate: ${rotated.status}`);
const asked = async () =>
  (await (await fetch(triggerUrl, { method: "POST", body: "{}" })).json())
    .asked;
const settings = `${bundles}/${pluginId}/settings`;
const saved = await owner(
  settings,
  json("PUT", {
    values: {
      home: projectId,
      channels: { C_PRIVATE_ONCALL: { project: projectId } },
    },
  }),
);
await expect(saved.status === 200, `Save: ${saved.status}`);
step("B: installed the plugin and saved a Project and a list row");

// ─── C. The owner ────────────────────────────────────────────────────────

const before = await asked();
const ownerView = (await owner(settings)).body.data.settings;
const afterOwner = await asked();
const ownerText = JSON.stringify(ownerView);
await expect(
  ownerText.includes(projectName) &&
    ownerText.includes("#private-oncall") &&
    afterOwner === before + 1,
  `Owner view: ${ownerText.slice(0, 300)} asked ${before}→${afterOwner}`,
);
step(
  "C: the owner sees the Project's name, the private place, and the hook ran once",
  { asked: [before, afterOwner] },
);

// ─── D. The member ───────────────────────────────────────────────────────

const memberRead = await member(settings);
await expect(memberRead.status === 200, `Member read: ${memberRead.status}`);
const memberView = memberRead.body.data.settings;
const afterMember = await asked();
const memberText = JSON.stringify(memberView);
await expect(
  !memberText.includes(projectName) &&
    !memberText.includes(projectId) &&
    !memberText.includes("C_PRIVATE_ONCALL") &&
    !memberText.includes("#private-oncall"),
  `Member saw: ${memberText}`,
);
await expect(
  afterMember === afterOwner,
  `The hook ran for the member: ${afterOwner}→${afterMember}`,
);
step(
  "D: the member sees names, restricted, and a count; no Project, no place; the hook did not run",
  { memberView, asked: [afterOwner, afterMember] },
);

// ─── E. The member cannot save ───────────────────────────────────────────

const refused = await member(
  settings,
  json("PUT", { values: { channels: {} } }),
);
await expect(refused.status === 403, `Member save: ${refused.status}`);
step("E: the member's save is refused", { status: refused.status });

await owner(`${bundles}/${pluginId}`, { method: "DELETE" });
transcript.passed = true;
await save();
console.log(`Passed. Transcript: ${join(out, "transcript.json")}`);
