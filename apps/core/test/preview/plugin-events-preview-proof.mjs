#!/usr/bin/env node
// Proves events between plugins (wiki/plugin-events-design.md, "The proof
// to build later") on a deployed dx, a branch preview:
//
// 1. Log Watch (examples/plugins/log-watch-alerts, unchanged but for its
//    `alert.raised`) is installed for a workspace, with a second small
//    plugin, `alert-notes`, that subscribes to it. A personal plugin of the
//    same person, `alert-personal`, subscribes too.
// 2. Log Watch emits `alert.raised` (its dashboard's "send a test alert",
//    the same `ctx.events.emit` its check calls). alert-notes hears it from
//    dx's minute cron; the same key again is `repeated`; the personal plugin
//    hears nothing, since the event is the workspace's.
// 3. A third plugin, `alert-count`, is installed while the same Worker runs:
//    no push, no deploy. The next alert reaches alert-notes and alert-count.
//
// It reports, for each delivery, the time from the emit to the handler.
//
//   node apps/core/test/preview/plugin-events-preview-proof.mjs https://<preview>
//
// Signs in as the preview reviewer (DX_DEPLOYMENT_REVIEWER_EMAIL and
// _PASSWORD). Writes transcript.json to $PLUGIN_EVENTS_PROOF (default: a
// temp folder).

import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { deflateRawSync } from "node:zlib";

const [baseArgument] = process.argv.slice(2);
if (baseArgument === undefined || !/^https:\/\//.test(baseArgument)) {
  console.error(
    "Usage: node plugin-events-preview-proof.mjs <https preview URL>",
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
  process.env.PLUGIN_EVENTS_PROOF ??
  join(tmpdir(), `plugin-events-proof-${Date.now()}`);
await mkdir(out, { recursive: true });

const transcript = {
  preview: base.origin,
  at: new Date().toISOString(),
  steps: [],
};
const step = (name, detail = {}) => {
  transcript.steps.push({ name, at: new Date().toISOString(), ...detail });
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

/** Log Watch's files, as manage_dx installs them: all but README and tests. */
const logWatchFiles = async () => {
  const root = resolve(
    import.meta.dirname,
    "../../../../examples/plugins/log-watch-alerts",
  );
  const files = [];
  const walk = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const rel = relative(root, path);
      if (rel === "README.md" || rel === "test" || rel.startsWith("test/"))
        continue;
      if (entry.isDirectory()) await walk(path);
      else files.push({ name: `log-watch/${rel}`, data: await readFile(path) });
    }
  };
  await walk(root);
  return files;
};

/** A listener: keeps each alert it hears, and answers what it heard. */
const listener = (name) => ({
  files: [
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
            subscribes: ["log-watch:alert.raised"],
            triggers: [{ name: "act", delivery: "direct", headers: [] }],
            permissions: {},
          },
        },
      }),
    },
    {
      name: `${name}/dev.dxcode/index.js`,
      data: `export default (dx) => {
  dx.on("log-watch:alert.raised", async (event, ctx) => {
    await ctx.storage.set("heard:" + event.key, { id: event.id, emittedAt: event.emittedAt, heardAt: new Date().toISOString(), test: event.data.test, alertId: event.data.alertId });
  });
  dx.on("trigger.request", async (event, ctx) => {
    const heard = {};
    for (const key of await ctx.storage.list("heard:")) heard[key.slice(6)] = await ctx.storage.get(key);
    return { status: 200, body: { heard } };
  });
};`,
    },
  ],
});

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

const workspaceSlug = async () =>
  (await call("/v1/settings/personal")).body?.data?.workspace?.shortName;
let slug = await workspaceSlug();
if (slug === undefined) {
  const created = await call(
    "/v1/settings/workspaces",
    json("POST", { displayName: "Events Proof", shortName: "events-proof" }),
  );
  await expect(
    created.status === 201,
    `Workspace: ${JSON.stringify(created.body)}`,
  );
  slug = await workspaceSlug();
}
step("the reviewer's workspace", { slug });

const personal = "/v1/settings/personal/plugin-bundles";
const workspace = `/v1/settings/workspaces/${slug}/plugin-bundles`;
const triggers = {
  personal: "/v1/settings/personal/triggers",
  workspace: `/v1/settings/workspaces/${slug}/triggers`,
};

const remove = async (bundles, name) => {
  for (const item of (await call(bundles)).body?.data?.items ?? [])
    if (item.name === name)
      await call(`${bundles}/${item.id}`, { method: "DELETE" });
};

const install = async (bundles, name, files) => {
  await remove(bundles, name);
  const upload = {
    method: "POST",
    headers: { "content-type": "application/zip" },
    body: zip(files),
  };
  const reviewed = await call(`${bundles}/preview?name=${name}.zip`, upload);
  await expect(
    reviewed.status === 200,
    `${name} review: ${JSON.stringify(reviewed.body).slice(0, 600)}`,
  );
  const installed = await call(
    `${bundles}?name=${name}.zip&integrity=${reviewed.body.data.integrity}&acceptPermissions=1`,
    upload,
  );
  await expect(
    installed.status === 201,
    `${name} install: ${JSON.stringify(installed.body).slice(0, 600)}`,
  );
  const capabilities = (
    reviewed.body.data.manifest?.capabilities ??
    reviewed.body.data.capabilities ??
    []
  ).map((line) => line.text ?? line.label ?? line);
  return {
    pluginId: installed.body.data.id,
    review: capabilities,
    code: reviewed.body.data.manifest?.code,
  };
};

/** The listener's direct trigger, through which the script reads what it heard. */
const heardBy = async (scope, pluginId) => {
  const list = (await call(triggers[scope])).body?.data?.items ?? [];
  const trigger = list.find(
    (item) => item.pluginId === pluginId && item.deliveryMode === "direct",
  );
  if (trigger === undefined) return undefined;
  const rotated = await call(
    `${triggers[scope]}/${trigger.id}/rotate`,
    json("POST", {}),
  );
  const url = rotated.body?.data?.capability?.capabilityUrl;
  return async () => {
    const response = await fetch(url, { method: "POST", body: "{}" });
    return response.ok ? ((await response.json()).heard ?? {}) : {};
  };
};

/** Presses Log Watch's "send a test alert" as a person on its dashboard. */
const sendTestAlert = async (key) =>
  call(
    "/v1/plugins/views/log-watch/data/dashboard/call",
    json("POST", { fn: "send_test_alert", args: { key } }),
  );

const waitFor = async (read, key, ms = 540_000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const heard = await read();
    if (heard[`test.${key}`] !== undefined) return heard[`test.${key}`];
    await sleep(5_000);
  }
  return undefined;
};

const lagOf = (heard) =>
  heard === undefined
    ? undefined
    : Date.parse(heard.heardAt) - Date.parse(heard.emittedAt);

try {
  const logWatch = await install(workspace, "log-watch", await logWatchFiles());
  step("Log Watch installed for the workspace", {
    events: logWatch.code?.events?.map(({ name }) => name),
    review: logWatch.review.filter((line) => /plugins/i.test(String(line))),
  });
  const notes = await install(
    workspace,
    "alert-notes",
    listener("alert-notes").files,
  );
  step("alert-notes installed for the workspace", {
    subscribes: notes.code?.subscribes,
    review: notes.review.filter((line) => /Acts when/.test(String(line))),
  });
  const mine = await install(
    personal,
    "alert-personal",
    listener("alert-personal").files,
  );
  step("alert-personal installed for the reviewer alone", {
    subscribes: mine.code?.subscribes,
  });
  const readNotes = await heardBy("workspace", notes.pluginId);
  const readMine = await heardBy("personal", mine.pluginId);
  await expect(
    readNotes !== undefined && readMine !== undefined,
    "No direct trigger for a listener.",
  );

  const first = `p1-${Date.now()}`;
  const sent = await sendTestAlert(first);
  const again = await sendTestAlert(first);
  step("Log Watch emitted alert.raised, then the same key again", {
    first: sent.body?.data?.value ?? sent.body,
    again: again.body?.data?.value ?? again.body,
  });
  await expect(
    sent.body?.data?.value?.sent === true &&
      sent.body.data.value.repeated === false &&
      sent.body.data.value.subscribers === 1,
    `The emit: ${JSON.stringify(sent.body)}`,
  );
  await expect(
    again.body?.data?.value?.repeated === true,
    `The repeat: ${JSON.stringify(again.body)}`,
  );
  const heardFirst = await waitFor(readNotes, first);
  step("alert-notes heard it from the minute cron", {
    heard: heardFirst,
    emitToHandlerMs: lagOf(heardFirst),
  });
  await expect(heardFirst !== undefined, "alert-notes did not hear the alert.");

  // The third plugin: installed while the same Worker runs.
  const count = await install(
    workspace,
    "alert-count",
    listener("alert-count").files,
  );
  const readCount = await heardBy("workspace", count.pluginId);
  step("alert-count installed with no push and no deploy", {
    subscribes: count.code?.subscribes,
  });
  const second = `p2-${Date.now()}`;
  const sentSecond = await sendTestAlert(second);
  await expect(
    sentSecond.body?.data?.value?.sent === true &&
      sentSecond.body.data.value.subscribers === 2,
    `The second emit: ${JSON.stringify(sentSecond.body)}`,
  );
  const [notesSecond, countSecond] = await Promise.all([
    waitFor(readNotes, second),
    waitFor(readCount, second),
  ]);
  step("the next alert reached alert-notes and alert-count", {
    alertNotes: { heard: notesSecond, emitToHandlerMs: lagOf(notesSecond) },
    alertCount: { heard: countSecond, emitToHandlerMs: lagOf(countSecond) },
  });
  await expect(
    notesSecond !== undefined && countSecond !== undefined,
    "A listener missed the second alert.",
  );

  // The workspace's events never reached the reviewer's own plugin.
  const personalHeard = await readMine();
  step("alert-personal heard nothing of the workspace's", {
    heard: personalHeard,
  });
  await expect(
    Object.keys(personalHeard).length === 0,
    "A personal plugin heard the workspace's event.",
  );
  transcript.passed = true;
} finally {
  for (const name of ["alert-notes", "alert-count", "log-watch"])
    await remove(workspace, name).catch(() => undefined);
  await remove(personal, "alert-personal").catch(() => undefined);
  await save();
  console.log(`Proof written to ${out}`);
}
