#!/usr/bin/env node
// Proves that a direct message may name the sender's private Project, and a
// channel message may not (`ctx.conversations.receive`'s `projectName`;
// apps/core/src/conversations/receive.ts), on a deployed dx, a branch
// preview, with no outside service. It installs a small plugin for the
// reviewer's workspace whose direct trigger hands each request's body to
// `ctx.conversations.receive`, as a chat plugin hands each message. Then,
// against the real Worker, D1, and Dynamic Worker:
//
// A. The reviewer links an identity through the install.
// G. A direct message naming the reviewer's private Project opens the
//    Thread there.
// H. A channel message naming that private Project is
//    `project_not_found`.
// I. One name in both sets (a private and a workspace Project): a direct
//    message opens the sender's own (the architecture Thread's decision of
//    12-04); a channel message opens the workspace's.
// J. A name several Projects contain, in a direct message: ambiguous,
//    names only, a name both sets have listed once.
// K. A deleted private Project, named from a direct message: not found.
// G also reads the Thread: private, shared with no workspace.
//
// Run against a deployment without the change, G fails with
// `project_not_found`.
//
//   node apps/core/test/preview/dm-private-project-preview-proof.mjs https://<preview>
//
// Signs in as the preview reviewer (DX_DEPLOYMENT_REVIEWER_EMAIL and
// _PASSWORD). Writes transcript.json to $DM_PROJECT_PROOF (default: a temp
// folder).

import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";

const [baseArgument] = process.argv.slice(2);
if (baseArgument === undefined || !/^https:\/\//.test(baseArgument)) {
  console.error(
    "Usage: node dm-private-project-preview-proof.mjs <https preview URL>",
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
  process.env.DM_PROJECT_PROOF ??
  join(tmpdir(), `dm-project-proof-${Date.now()}`);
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

/** A signed-in session: its cookies, and calls made with them. */
const session = () => {
  const jar = new Map();
  const keep = (response) => {
    for (const line of response.headers.getSetCookie?.() ?? []) {
      const [pair] = line.split(";", 1);
      const at = pair.indexOf("=");
      jar.set(pair.slice(0, at), pair.slice(at + 1));
    }
  };
  const call = async (path, init = {}) => {
    const response = await fetch(new URL(path, base), {
      ...init,
      headers: {
        origin: base.origin,
        ...(jar.size === 0
          ? {}
          : {
              cookie: [...jar]
                .map(([name, value]) => `${name}=${value}`)
                .join("; "),
            }),
        ...(init.headers ?? {}),
      },
    });
    keep(response);
    const text = await response.text();
    let body = text;
    try {
      body = JSON.parse(text);
    } catch {}
    return { status: response.status, body };
  };
  return { call };
};
const json = (method, body) => ({
  method,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

// ─── The plugin ──────────────────────────────────────────────────────────

const NAME = "dx-dm-project-proof";
const KIND = "dmpchat";
const manifest = {
  $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
  name: NAME,
  displayName: "DM Project proof",
  version: "1.0.0",
  extensions: {
    "dev.dxcode": {
      apiVersion: 1,
      entry: "dev.dxcode/index.js",
      channels: [
        {
          kind: KIND,
          title: "DM Project Chat",
          address: "account",
          receive: true,
          updates: ["reply"],
        },
      ],
      triggers: [{ name: "act", delivery: "direct", headers: [] }],
      permissions: {},
    },
  },
};
const code = `export default (dx) => {
  dx.on("account.link", async (event) => ({ redirect: "https://chat.example/signin?link=" + event.linkId }));
  dx.on("notification.deliver", async () => ({ accepted: true }));
  dx.on("conversation.reply", async () => ({ accepted: true }));
  dx.on("trigger.request", async (event, ctx) => {
    const input = JSON.parse(event.body || "{}");
    try {
      if (input.op === "complete") return { status: 200, body: await ctx.accounts.complete(input.args) };
      if (input.op === "receive") return { status: 200, body: await ctx.conversations.receive(input.args) };
      return { status: 404, body: { error: "no such op" } };
    } catch (error) {
      return { status: 400, body: { refused: error.code, error: String(error.message) } };
    }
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

// ─── Sign in, the workspace, and its Projects ───────────────────────────

const reviewer = session();
const signedIn = await reviewer.call(
  "/api/auth/sign-in/email",
  json("POST", { email, password }),
);
if (signedIn.status !== 200) await fail(`Sign-in failed (${signedIn.status}).`);
step("signed in as the preview reviewer");

/** The workspace a session's person belongs to, made when they have none. */
const workspaceOf = async ({ call }, displayName, shortName) => {
  const slug = async () =>
    (await call("/v1/settings/personal")).body?.data?.workspace?.shortName;
  if ((await slug()) === undefined) {
    const created = await call(
      "/v1/settings/workspaces",
      json("POST", { displayName, shortName }),
    );
    await expect(
      created.status === 201,
      `Workspace: ${JSON.stringify(created.body)}`,
    );
  }
  return slug();
};
const slug = await workspaceOf(reviewer, "Project Name Proof", "pn-proof");

const run = Date.now().toString(36);
/** A private Project of the session's person, made from scratch. */
const privateProject = async ({ call }, name) => {
  const made = await call(
    "/v1/projects",
    json("POST", { name, source: { kind: "scratch" } }),
  );
  await expect(
    made.status === 201 && made.body?.data?.workspaceId === undefined,
    `Private Project ${name}: ${made.status} ${JSON.stringify(made.body)}`,
  );
  return made.body.data;
};
// Made in the workspace, before a private Project of the same name.
const workspaceProject = async ({ call }, name) => {
  const made = await call(
    "/v1/projects",
    json("POST", { name, source: { kind: "scratch" }, workspaceSlug: slug }),
  );
  await expect(
    made.status === 201 && typeof made.body?.data?.workspaceId === "string",
    `Workspace Project ${name}: ${made.status} ${JSON.stringify(made.body)}`,
  );
  return made.body.data;
};
const mine = await privateProject(reviewer, `dmp-mine-${run}`);
const bothTeam = await workspaceProject(reviewer, `dmp-both-${run}`);
const bothPrivate = await privateProject(reviewer, `dmp-both-${run}`);
const notesTeam = await workspaceProject(reviewer, `dmp-notes-${run}-x`);
const notesPrivate = await privateProject(reviewer, `dmp-notes-${run}-x`);
const notesOther = await privateProject(reviewer, `dmp-notes-${run}-a`);
const gone = await privateProject(reviewer, `dmp-gone-${run}`);
await expect(
  bothTeam.id !== bothPrivate.id,
  `Two Projects named dmp-both: ${JSON.stringify([bothTeam, bothPrivate])}`,
);
step("the reviewer's private Projects and a workspace Project", {
  slug,
  projects: [
    mine,
    bothPrivate,
    bothTeam,
    notesPrivate,
    notesTeam,
    notesOther,
    gone,
  ].map(({ id, name, workspaceId }) => ({
    id,
    name,
    workspaceId: workspaceId ?? null,
  })),
});

// ─── Install, and link the reviewer's identity ──────────────────────────

const bundles = `/v1/settings/workspaces/${slug}/plugin-bundles`;
const triggers = `/v1/settings/workspaces/${slug}/triggers`;
for (const item of (await reviewer.call(bundles)).body?.data?.items ?? [])
  if (item.name === NAME)
    await reviewer.call(`${bundles}/${item.id}`, { method: "DELETE" });
const body = zip([
  { name: `${NAME}/plugin.json`, data: JSON.stringify(manifest) },
  { name: `${NAME}/dev.dxcode/index.js`, data: code },
]);
const upload = {
  method: "POST",
  headers: { "content-type": "application/zip" },
  body,
};
const reviewed = await reviewer.call(
  `${bundles}/preview?name=${NAME}.zip`,
  upload,
);
await expect(
  reviewed.status === 200,
  `Preview refused: ${JSON.stringify(reviewed.body)}`,
);
const installed = await reviewer.call(
  `${bundles}?name=${NAME}.zip&integrity=${reviewed.body.data.integrity}&acceptPermissions=1`,
  upload,
);
await expect(
  installed.status === 201,
  `Install refused: ${JSON.stringify(installed.body)}`,
);
const pluginId = installed.body.data.id;
const trigger = ((await reviewer.call(triggers)).body?.data?.items ?? []).find(
  (item) => item.pluginId === pluginId && item.deliveryMode === "direct",
);
await expect(trigger !== undefined, "No direct trigger was made.");
const rotated = await reviewer.call(
  `${triggers}/${trigger.id}/rotate`,
  json("POST", {}),
);
const triggerUrl = rotated.body?.data?.capability?.capabilityUrl;
await expect(typeof triggerUrl === "string", `Rotate: ${rotated.status}`);
const act = async (input) => {
  const response = await fetch(triggerUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  return { status: response.status, body: await response.json() };
};
step("installed the plugin for the workspace", { pluginId });

await reviewer.call(`/v1/notifications/channels/${KIND}/links/${pluginId}`, {
  method: "DELETE",
});
const connect = await reviewer.call(
  `/v1/notifications/channels/${KIND}/links/${pluginId}`,
  {
    method: "POST",
  },
);
const linkId = new URL(
  connect.body?.data?.redirect ?? "https://x/",
).searchParams.get("link");
await expect(linkId !== null, `Connect: ${JSON.stringify(connect.body)}`);
const SENDER = `TDM:U${Date.now()}`;
const completed = await act({
  op: "complete",
  args: {
    linkId,
    externalId: SENDER,
    label: "@reviewer in DM Project Proof",
  },
});
const token = completed.body?.confirmUrl?.split("/").at(-1);
await expect(
  completed.body?.linked === false && token !== undefined,
  `Complete: ${JSON.stringify(completed.body)}`,
);
const shown = await reviewer.call(`/v1/notifications/account-links/${token}`);
const confirmed = await reviewer.call(
  `/v1/notifications/account-links/${token}/confirm`,
  { method: "POST" },
);
await expect(
  shown.body?.data?.state === "confirm" &&
    confirmed.body?.data?.state === "linked",
  `Confirm: ${JSON.stringify({ shown: shown.body, confirmed: confirmed.body })}`,
);
step(
  "A: the reviewer linked an identity through the install and confirmed it in dx",
  {
    shown: shown.body.data,
    confirmed: confirmed.body.data,
  },
);

// ─── The cases ───────────────────────────────────────────────────────────

const receive = (place, conversation, projectName) =>
  act({
    op: "receive",
    args: {
      kind: KIND,
      conversation: `TDM:${place === "direct" ? "D1" : "C1"}:${run}.${conversation}`,
      from: SENDER,
      key: `TDM:${run}.${conversation}:${crypto.randomUUID().slice(0, 8)}`,
      text: "Reply with the single word ok.",
      start: true,
      place,
      projectName,
    },
  });
const projectOf = async (threadId) => {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const projectId = (await reviewer.call(`/v1/threads/${threadId}`)).body
      ?.data?.projectId;
    if (projectId !== undefined) return projectId;
    await new Promise((done) => setTimeout(done, 1500));
  }
  return undefined;
};

// G. A direct message names the private Project.
const direct = await receive("direct", "g", mine.name);
const gProject =
  direct.body?.created === true
    ? await projectOf(direct.body.threadId)
    : undefined;
const gThread =
  direct.body?.created === true
    ? (await reviewer.call(`/v1/threads/${direct.body.threadId}`)).body?.data
    : undefined;
step(`G: a direct message naming ${mine.name} (private)`, {
  answer: direct.body,
  projectId: gProject ?? null,
  expectedProjectId: mine.id,
  visibility: gThread?.visibility ?? null,
});
await expect(
  direct.status === 200 && gProject === mine.id,
  `G: ${JSON.stringify(direct.body)}`,
);
await expect(
  gThread?.visibility === "private",
  `G: the Thread's visibility is ${gThread?.visibility}`,
);

// H. A channel message names it: not found.
const channel = await receive("channel", "h", mine.name);
step(`H: a channel message naming ${mine.name} (private)`, {
  answer: channel.body,
});
await expect(
  JSON.stringify(channel.body) ===
    JSON.stringify({ declined: "project_not_found", matches: [] }),
  `H: ${JSON.stringify(channel.body)}`,
);

// I. One name in both sets: the sender's own in a DM, the workspace's in a
// channel.
const both = bothTeam.name;
const directBoth = await receive("direct", "i1", both);
const iDirect =
  directBoth.body?.created === true
    ? await projectOf(directBoth.body.threadId)
    : undefined;
step(`I: a direct message naming ${both} (private and workspace)`, {
  answer: directBoth.body,
  projectId: iDirect ?? null,
  expectedProjectId: bothPrivate.id,
});
await expect(
  iDirect === bothPrivate.id,
  `I (direct): ${JSON.stringify(directBoth.body)}`,
);
const channelBoth = await receive("channel", "i2", both);
const iProject =
  channelBoth.body?.created === true
    ? await projectOf(channelBoth.body.threadId)
    : undefined;
step(`I: a channel message naming ${both}`, {
  answer: channelBoth.body,
  projectId: iProject ?? null,
  expectedProjectId: bothTeam.id,
});
await expect(
  iProject === bothTeam.id,
  `I (channel): ${JSON.stringify(channelBoth.body)}`,
);

// J. Ambiguous in a DM: names only, a name both sets have listed once.
const part = `dmp-notes-${run}`;
const listed = await receive("direct", "j", part);
step(`J: a direct message naming ${part}, which three Projects contain`, {
  answer: listed.body,
});
await expect(
  listed.body?.declined === "project_ambiguous" &&
    JSON.stringify(listed.body.matches) ===
      JSON.stringify([notesOther.name, notesPrivate.name]),
  `J: ${JSON.stringify(listed.body)}`,
);

// K. A deleted private Project, named from a DM.
const deleted = await reviewer.call(
  `/v1/projects/${gone.id}/delete`,
  json("POST", { confirmName: gone.name, threads: "delete" }),
);
await expect(
  deleted.status === 200,
  `K: delete ${deleted.status} ${JSON.stringify(deleted.body)}`,
);
const goneAnswer = await receive("direct", "k", gone.name);
step(`K: a direct message naming the deleted ${gone.name}`, {
  answer: goneAnswer.body,
});
await expect(
  JSON.stringify(goneAnswer.body) ===
    JSON.stringify({ declined: "project_not_found", matches: [] }),
  `K: ${JSON.stringify(goneAnswer.body)}`,
);

transcript.passed = true;
await save();
console.log(`All steps passed. Transcript: ${join(out, "transcript.json")}`);
