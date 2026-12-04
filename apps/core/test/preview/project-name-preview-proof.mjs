#!/usr/bin/env node
// Proves `projectName` on `ctx.conversations.receive` (wiki/plugin-api-
// design.md, "Channels: notify and conversations"; the owner's decision of
// 2026-12-04 in wiki/architecture-direction.md) on a deployed dx, a branch
// preview, with no outside service. It installs a small plugin for the
// reviewer's workspace that declares a kind with `receive: true`; its
// direct trigger hands each request's body to `ctx.conversations.receive`,
// as a chat plugin hands each message. Then, against the real Worker, D1,
// and Dynamic Worker:
//
// A. The reviewer links an identity through the install: Connect, the
//    plugin completes, and the reviewer confirms on dx's screen.
// B. A unique match: `projectName` equal to a Project's name ignoring
//    case opens the Thread there, and wins over `projectId`.
// C. None: a name no Project has or contains is `project_not_found` with
//    no matches, and nothing opens.
// D. Several: a name two Projects contain is `project_ambiguous`, listing
//    both, and nothing opens.
// E. Another workspace: a Project the second reviewer made in their own
//    workspace, named exactly, is `project_not_found`.
// F. A later message in the conversation naming another Project goes into
//    the same Thread, which keeps its Project.
//
//   node apps/core/test/preview/project-name-preview-proof.mjs https://<preview>
//
// Signs in as the preview reviewer (DX_DEPLOYMENT_REVIEWER_EMAIL and
// _PASSWORD), and as the second reviewer the branch preview bootstraps
// (DX_SECOND_REVIEWER_EMAIL and _PASSWORD, which the private second-reviewer
// script derives from the first reviewer's and the stage). Writes
// transcript.json to $PROJECT_NAME_PROOF (default: a temp folder).

import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";

const [baseArgument] = process.argv.slice(2);
if (baseArgument === undefined || !/^https:\/\//.test(baseArgument)) {
  console.error(
    "Usage: node project-name-preview-proof.mjs <https preview URL>",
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
  process.env.PROJECT_NAME_PROOF ??
  join(tmpdir(), `project-name-proof-${Date.now()}`);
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

const NAME = "dx-project-name-proof";
const KIND = "pnchat";
const manifest = {
  $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
  name: NAME,
  displayName: "Project name proof",
  version: "1.0.0",
  extensions: {
    "dev.dxcode": {
      apiVersion: 1,
      entry: "dev.dxcode/index.js",
      channels: [
        {
          kind: KIND,
          title: "Project Name Chat",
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

/**
 * The session's Project by name in its workspace `slug`: made from scratch
 * there when it is missing, moved there when an earlier run left it
 * private.
 */
const projectNamed = async ({ call }, slug, name) => {
  const listed = await call("/v1/projects?limit=100");
  const found = (listed.body?.data?.items ?? []).find(
    (project) => project.name === name,
  );
  if (found !== undefined && found.workspaceId !== undefined) return found;
  const made =
    found === undefined
      ? await call(
          "/v1/projects",
          json("POST", {
            name,
            source: { kind: "scratch" },
            workspaceSlug: slug,
          }),
        )
      : await call(
          `/v1/projects/${found.id}/move`,
          json("POST", { workspaceSlug: slug, revision: found.revision }),
        );
  await expect(
    made.status === 201 || made.status === 200,
    `Project ${name}: ${made.status} ${JSON.stringify(made.body)}`,
  );
  return made.body.data.project ?? made.body.data;
};

const api = await projectNamed(reviewer, slug, "pnp-api");
const web = await projectNamed(reviewer, slug, "pnp-web");
const webSite = await projectNamed(reviewer, slug, "pnp-web-site");
await expect(
  [api, web, webSite].every(
    (project) =>
      typeof project.id === "string" && project.workspaceId !== undefined,
  ),
  `Projects: ${JSON.stringify([api, web, webSite])}`,
);
step("the reviewer's workspace and its Projects", {
  slug,
  projects: [api, web, webSite].map(({ id, name, workspaceId }) => ({
    id,
    name,
    workspaceId,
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
const SENDER = `TPN:U${Date.now()}`;
const completed = await act({
  op: "complete",
  args: {
    linkId,
    externalId: SENDER,
    label: "@reviewer in Project Name Proof",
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

const run = Date.now().toString(36);
const receive = (conversation, fields) =>
  act({
    op: "receive",
    args: {
      kind: KIND,
      conversation: `TPN:C1:${run}.${conversation}`,
      from: SENDER,
      key: `TPN:C1:${run}.${conversation}:${crypto.randomUUID().slice(0, 8)}`,
      text: "Reply with the single word ok.",
      start: true,
      place: "channel",
      ...fields,
    },
  });
const projectOf = async (threadId) =>
  (await reviewer.call(`/v1/threads/${threadId}`)).body?.data?.projectId;

// B. An equal name, ignoring case, wins over the channel's Project.
const unique = await receive("b", {
  projectName: "PNP-API",
  projectId: web.id,
});
await expect(
  unique.status === 200 && unique.body.created === true,
  `B: ${JSON.stringify(unique.body)}`,
);
let opened;
for (let attempt = 0; attempt < 20 && opened === undefined; attempt += 1) {
  opened = await projectOf(unique.body.threadId);
  if (opened === undefined) await new Promise((done) => setTimeout(done, 1500));
}
await expect(opened === api.id, `B: the Thread's Project is ${opened}`);
step(
  "B: projectName PNP-API opened the Thread in pnp-api, over the channel's pnp-web",
  {
    answer: unique.body,
    projectId: opened,
  },
);

// C. None.
const none = await receive("c", { projectName: "pnp-nothing" });
await expect(
  JSON.stringify(none.body) ===
    JSON.stringify({ declined: "project_not_found", matches: [] }),
  `C: ${JSON.stringify(none.body)}`,
);
step("C: a name no Project has or contains is project_not_found", {
  answer: none.body,
});

// D. Several.
const several = await receive("d", { projectName: "pnp-we" });
await expect(
  several.body?.declined === "project_ambiguous" &&
    JSON.stringify(several.body.matches) ===
      JSON.stringify(["pnp-web", "pnp-web-site"]),
  `D: ${JSON.stringify(several.body)}`,
);
step("D: a name two Projects contain is project_ambiguous, listing both", {
  answer: several.body,
});

// E. Another workspace: the branch preview's second reviewer, in a
// workspace of their own, has a Project; the reviewer names it exactly.
const second = {
  email: process.env.DX_SECOND_REVIEWER_EMAIL,
  password: process.env.DX_SECOND_REVIEWER_PASSWORD,
};
await expect(
  Boolean(second.email && second.password),
  "E: set DX_SECOND_REVIEWER_EMAIL and DX_SECOND_REVIEWER_PASSWORD.",
);
const other = session();
const otherIn = await other.call(
  "/api/auth/sign-in/email",
  json("POST", { email: second.email, password: second.password }),
);
await expect(
  otherIn.status === 200,
  `E: the second reviewer's sign-in: ${otherIn.status}`,
);
const otherSlug = await workspaceOf(other, "Other Proof", "pn-other-proof");
const otherProject = await projectNamed(other, otherSlug, "pnp-other");
await expect(
  otherProject.workspaceId !== undefined &&
    otherProject.workspaceId !== api.workspaceId,
  `E: ${JSON.stringify(otherProject)}`,
);
const elsewhere = await receive("e", { projectName: otherProject.name });
await expect(
  JSON.stringify(elsewhere.body) ===
    JSON.stringify({ declined: "project_not_found", matches: [] }),
  `E: ${JSON.stringify(elsewhere.body)}`,
);
step("E: a Project of another workspace, named exactly, is project_not_found", {
  otherWorkspace: otherSlug,
  otherProject: {
    name: otherProject.name,
    workspaceId: otherProject.workspaceId,
  },
  answer: elsewhere.body,
});

// F. A later message naming another Project.
const later = await receive("b", { projectName: "pnp-web-site" });
await expect(
  later.body?.threadId === unique.body.threadId && later.body.created === false,
  `F: ${JSON.stringify(later.body)}`,
);
const kept = await projectOf(unique.body.threadId);
await expect(kept === api.id, `F: the Thread's Project is ${kept}`);
step(
  "F: a later message naming pnp-web-site went into the same Thread, still in pnp-api",
  {
    answer: later.body,
    projectId: kept,
  },
);

transcript.passed = true;
await save();
console.log(`All steps passed. Transcript: ${join(out, "transcript.json")}`);
