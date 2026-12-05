#!/usr/bin/env node
// Proves a plugin's own objects (wiki/plugin-objects-design.md, build-order
// steps 2 to 4) on a deployed dx, such as a branch preview, with the real
// PluginObjectHost, facets mounted
// from a Dynamic Worker, the DX loopback, D1, and the minute sweep:
//
// 1. `objects-proof` 1.0.0, which declares a Room object, installs for the
//    workspace from a ZIP. Through its direct trigger the script runs plans
//    of objects.call, objects.list, and objects.delete in its function code.
// 2. Room keeps rows in its own SQLite per instance; a method the manifest
//    does not list, arguments outside its input, and an undeclared object
//    are refused; this.dx reaches dx as the install; setAlarm is refused
//    wrong_context.
// 3. The preview's D1: plugin_object rows, and audit rows for each instance
//    created and each refusal, none for a call that works.
// 4. Updated to 1.1.0 from a ZIP: the sweep refreshes the instance, which
//    then runs 1.1.0's code over the same rows.
// 4b. Object timers: room-1 sets a timer with this.dx.timers and the host's
//    alarm fires its onTimer; one set before the plugin is turned off waits,
//    with one audit row, and fires only after it is on again.
// 5. Turned off: the sweep closes the instances; turned on: reopened, and
//    the rows are still there.
// 6. objects.delete destroys one instance; removing the plugin destroys the
//    rest; installed again, it starts empty.
//
//   packages/plugin-api/node_modules/.bin/tsx apps/core/test/preview/plugin-objects-preview-proof.mjs https://<preview>
//
// Signs in as the preview reviewer (DX_DEPLOYMENT_REVIEWER_EMAIL and
// _PASSWORD). D1 reads need DX_PREVIEW_D1_DATABASE_ID, CLOUDFLARE_ACCOUNT_ID,
// and CLOUDFLARE_API_TOKEN for the preview's account. Writes transcript.json
// to $PLUGIN_OBJECTS_PROOF (default: a temp folder).

import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";

const [baseArgument] = process.argv.slice(2);
if (baseArgument === undefined || !/^https:\/\//.test(baseArgument)) {
  console.error(
    "Usage: node plugin-objects-preview-proof.mjs <https preview URL>",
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
  process.env.PLUGIN_OBJECTS_PROOF ??
  join(tmpdir(), `plugin-objects-proof-${Date.now()}`);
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

// ─── The plugin ──────────────────────────────────────────────────────────

const PLUGIN = "objects-proof";
const filesOf = (version) => [
  {
    name: `${PLUGIN}/plugin.json`,
    data: JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
      name: PLUGIN,
      displayName: "Objects proof",
      version,
      extensions: {
        "dev.dxcode": {
          apiVersion: 1,
          entry: "dev.dxcode/index.js",
          triggers: [{ name: "act", delivery: "direct", headers: [] }],
          objects: [
            {
              name: "Room",
              export: "Room",
              access: "install",
              methods: [
                {
                  name: "join",
                  web: true,
                  writes: true,
                  input: {
                    type: "object",
                    required: ["who"],
                    properties: { who: { type: "string" } },
                  },
                },
                { name: "count", web: true, writes: false },
                { name: "version" },
                { name: "settings" },
                { name: "wakeLater" },
                { name: "schedule" },
                { name: "fired" },
              ],
            },
          ],
          permissions: {},
        },
      },
    }),
  },
  {
    name: `${PLUGIN}/dev.dxcode/index.js`,
    data: `import { PluginObject } from "@dxcode/plugin";
export class Room extends PluginObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS member (who TEXT)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS fired (timer TEXT, due_at INTEGER, late INTEGER, attempt INTEGER, fired_at INTEGER, version TEXT)");
  }
  async schedule({ timer, inMs }) { return await this.dx.timers.set({ timer, at: Date.now() + inMs, data: { inMs } }); }
  async fired() { return { fired: this.ctx.storage.sql.exec("SELECT * FROM fired ORDER BY rowid").toArray(), timers: await this.dx.timers.list({}) }; }
  onTimer({ timer, dueAt, late, attempt }) {
    this.ctx.storage.sql.exec("INSERT INTO fired VALUES (?, ?, ?, ?, ?, ?)", timer, dueAt, late ? 1 : 0, attempt, Date.now(), ${JSON.stringify(version)});
  }
  join({ who }, call) {
    this.ctx.storage.sql.exec("INSERT INTO member VALUES (?)", who);
    return { members: this.#count(), call };
  }
  count() { return { members: this.#count() }; }
  version() { return { version: ${JSON.stringify(version)} }; }
  async settings() { return { settings: await this.dx.settings.get({}) }; }
  async wakeLater() { await this.ctx.storage.setAlarm(Date.now() + 60000); return {}; }
  #count() { return this.ctx.storage.sql.exec("SELECT count(*) AS n FROM member").one().n; }
}
export default (dx) => {
  dx.on("trigger.request", async (request, ctx) => {
    const ask = JSON.parse(request.body || "{}");
    const out = [];
    for (const step of ask.plan ?? []) {
      try {
        if (step.list) out.push(await ctx.objects.list(step.list));
        else if (step.delete) out.push(await ctx.objects.delete(step.delete));
        else out.push(await ctx.objects.call(step));
      } catch (error) {
        out.push({ refused: error.code ?? "none", message: String(error.message) });
      }
    }
    return { status: 200, body: { out, objects: typeof ctx.objects } };
  });
};`,
  },
];

/** The preview's D1, read-only, when its id and an API token are given. */
const d1 = async (sql) => {
  const database = process.env.DX_PREVIEW_D1_DATABASE_ID;
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!database || !account || !token) return undefined;
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${database}/query`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ sql }),
    },
  );
  const body = await response.json();
  return body.result?.[0]?.results;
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

const workspaceSlug = async () =>
  (await call("/v1/settings/personal")).body?.data?.workspace?.shortName;
let slug = await workspaceSlug();
if (slug === undefined) {
  const created = await call(
    "/v1/settings/workspaces",
    json("POST", { displayName: "Objects Proof", shortName: "objects-proof" }),
  );
  await expect(
    created.status === 201,
    `Workspace: ${JSON.stringify(created.body)}`,
  );
  slug = await workspaceSlug();
}
step("the reviewer's workspace", { slug });

const workspace = `/v1/settings/workspaces/${slug}/plugin-bundles`;
const triggers = {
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
    manifest: reviewed.body.data.manifest,
    code: reviewed.body.data.manifest?.code,
  };
};

/** The plugin's direct trigger: runs a plan of object calls. */
const actOf = async (pluginId) => {
  const list = (await call(triggers.workspace)).body?.data?.items ?? [];
  const trigger = list.find(
    (item) => item.pluginId === pluginId && item.deliveryMode === "direct",
  );
  await expect(trigger !== undefined, "The plugin's trigger is missing.");
  const rotated = await call(
    `${triggers.workspace}/${trigger.id}/rotate`,
    json("POST", {}),
  );
  const url = rotated.body?.data?.capability?.capabilityUrl;
  return async (ask = {}) => {
    const response = await fetch(url, {
      method: "POST",
      body: JSON.stringify(ask),
    });
    return {
      status: response.status,
      body: response.ok ? await response.json() : await response.text(),
    };
  };
};

const setEnabled = (pluginId, enabled) =>
  call(`${workspace}/${pluginId}`, json("PATCH", { enabled }));

const until = async (read, done, ms) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await read();
    if (done(value)) return value;
    await sleep(3_000);
  }
  return undefined;
};

/** Updates the install from a ZIP: the update review, then the update. */
const update = async (pluginId, files) => {
  const upload = {
    method: "POST",
    headers: { "content-type": "application/zip" },
    body: zip(files),
  };
  const reviewed = await call(
    `${workspace}/${pluginId}/update/preview?name=${PLUGIN}.zip`,
    upload,
  );
  await expect(
    reviewed.status === 200,
    `update review: ${JSON.stringify(reviewed.body).slice(0, 600)}`,
  );
  const updated = await call(
    `${workspace}/${pluginId}/update?name=${PLUGIN}.zip&integrity=${reviewed.body.data.integrity}&acceptPermissions=1`,
    upload,
  );
  await expect(
    updated.status === 200,
    `update: ${JSON.stringify(updated.body).slice(0, 600)}`,
  );
  return updated.body.data;
};

const room = (name, method, args = {}) => ({
  object: "Room",
  name,
  method,
  args,
});
const rows = (pluginId) =>
  d1(
    `SELECT object, name, activation, closed_at IS NOT NULL AS closed FROM plugin_object WHERE plugin_id = '${pluginId}' ORDER BY name`,
  );
const activationOf = async (pluginId) =>
  (
    await d1(`SELECT activation FROM trusted_plugin WHERE id = '${pluginId}'`)
  )?.[0]?.activation;
const audits = (pluginId) =>
  d1(
    `SELECT action, target, outcome, json_extract(detail_json, '$.refused') AS refused, json_extract(detail_json, '$.reason') AS reason, json_extract(detail_json, '$.activation') AS activation FROM plugin_audit WHERE plugin_id = '${pluginId}' AND action LIKE 'object.%' ORDER BY created_at, action`,
  );

try {
  await expect(
    process.env.DX_PREVIEW_D1_DATABASE_ID !== undefined,
    "Set DX_PREVIEW_D1_DATABASE_ID and the preview account's API token: the proof reads D1.",
  );
  const installed = await install(workspace, PLUGIN, filesOf("1.0.0"));
  const pluginId = installed.pluginId;
  step("objects-proof 1.0.0 installed for the workspace from a ZIP", {
    pluginId,
    objects: installed.code?.objects,
  });
  const act = await actOf(pluginId);
  const run = async (plan) => {
    const answer = await act({ plan });
    await expect(
      answer.status === 200,
      `act: ${answer.status} ${JSON.stringify(answer.body).slice(0, 400)}`,
    );
    return answer.body.out;
  };

  // 2. Instances, their own SQLite, refusals, this.dx, setAlarm.
  const first = await run([
    room("room-1", "join", { who: "ada" }),
    room("room-1", "join", { who: "ben" }),
    room("room-2", "join", { who: "cara" }),
    room("room-1", "count"),
    room("room-1", "version"),
    room("room-1", "drop"),
    room("room-1", "join", { who: 7 }),
    { object: "Hall", name: "x", method: "count", args: {} },
    room("room-1", "settings"),
    room("room-1", "wakeLater"),
    { list: { object: "Room" } },
  ]);
  step("calls into Room 1.0.0", { out: first });
  await expect(
    first[0].members === 1 &&
      first[1].members === 2 &&
      first[2].members === 1 &&
      first[3].members === 2,
    "Each instance keeps its own rows.",
  );
  await expect(
    JSON.stringify(first[0].call) ===
      JSON.stringify({ object: "Room", name: "room-1", via: "server" }),
    `A method hears its call: ${JSON.stringify(first[0].call)}`,
  );
  await expect(first[4].version === "1.0.0", "Runs 1.0.0.");
  await expect(
    first[5].refused === "not_found",
    "An unlisted method is refused.",
  );
  await expect(
    first[6].refused === "bad_input",
    "Arguments outside the input are refused.",
  );
  await expect(
    first[7].refused === "not_found",
    "An undeclared object is refused.",
  );
  await expect(
    typeof first[8].settings === "object",
    "this.dx.settings.get answers inside the object.",
  );
  await expect(first[9].refused === "wrong_context", "setAlarm is refused.");
  await expect(
    JSON.stringify(first[10].instances.map(({ name }) => name)) ===
      JSON.stringify(["room-1", "room-2"]),
    "objects.list lists both instances.",
  );

  // 3. D1.
  const activation = await activationOf(pluginId);
  const afterFirst = await rows(pluginId);
  step("the preview's D1: plugin_object rows", {
    activation,
    rows: afterFirst,
  });
  await expect(afterFirst?.length === 2, "Two plugin_object rows.");
  const firstAudits = await audits(pluginId);
  step("the preview's D1: audit rows", { audits: firstAudits });
  const actions = (firstAudits ?? []).map(({ action, target, refused }) =>
    `${action} ${target} ${refused ?? ""}`.trim(),
  );
  await expect(
    JSON.stringify([...actions].sort()) ===
      JSON.stringify(
        [
          "object.create Room:room-1",
          "object.create Room:room-2",
          "object.call Room:room-1 not_found",
          "object.call Room:room-1 bad_input",
          "object.call Room:room-1 wrong_context",
          // Refused before any host answered, and audited all the same.
          "object.call Hall:x not_found",
        ].sort(),
      ),
    `Audit rows: ${JSON.stringify(actions)}`,
  );

  // 4. An update: the sweep refreshes the instance onto 1.1.0's code.
  await update(pluginId, filesOf("1.1.0"));
  const moved = await activationOf(pluginId);
  step("updated to 1.1.0 from a ZIP", { activation: moved });
  await expect(moved > activation, "The update raised the activation.");
  const refreshed = await until(
    () => rows(pluginId),
    (list) => list?.every((row) => row.activation === moved),
    180_000,
  );
  await expect(
    refreshed !== undefined,
    "The sweep did not refresh the instances.",
  );
  step("the minute sweep refreshed both instances", { rows: refreshed });
  const second = await run([
    room("room-1", "version"),
    room("room-1", "count"),
    room("room-2", "count"),
  ]);
  step("calls into Room 1.1.0", { out: second });
  await expect(second[0].version === "1.1.0", "Runs 1.1.0.");
  await expect(
    second[1].members === 2 && second[2].members === 1,
    "The update kept each instance's rows.",
  );

  // 4b. Object timers: set inside the class, fired through onTimer.
  const scheduled = await run([
    room("room-1", "schedule", { timer: "soon", inMs: 5_000 }),
    room("room-1", "fired"),
  ]);
  step("room-1 set the timer soon, 5 s ahead, with this.dx.timers", {
    out: scheduled,
  });
  await expect(
    scheduled[0].replaced === false &&
      scheduled[1].timers.timers.some(({ timer }) => timer === "soon"),
    "The timer is not pending.",
  );
  const firedSoon = await until(
    async () => (await run([room("room-1", "fired")]))[0],
    (out) => out?.fired?.some(({ timer }) => timer === "soon"),
    120_000,
  );
  await expect(firedSoon !== undefined, "soon never fired.");
  const soon = firedSoon.fired.find(({ timer }) => timer === "soon");
  step("the host's alarm fired room-1's onTimer for soon", {
    soon,
    msAfterDue: soon.fired_at - soon.due_at,
    pending: firedSoon.timers,
  });
  await expect(
    soon.attempt === 1 && soon.version === "1.1.0",
    "soon fired on the wrong try or code.",
  );
  const offSet = await run([
    room("room-1", "schedule", { timer: "while-off", inMs: 15_000 }),
  ]);
  step("room-1 set while-off, 15 s ahead, then the plugin is turned off", {
    out: offSet,
  });

  // 5. Off and on.
  await setEnabled(pluginId, false);
  const closed = await until(
    () => rows(pluginId),
    (list) => list?.every((row) => row.closed === 1),
    180_000,
  );
  await expect(closed !== undefined, "The sweep did not close the instances.");
  step("turned off: the minute sweep closed both instances", { rows: closed });
  const whileOff = await act({ plan: [room("room-1", "count")] });
  step("the trigger while off", {
    status: whileOff.status,
    body: String(JSON.stringify(whileOff.body)).slice(0, 200),
  });
  await expect(
    whileOff.status !== 200,
    "An off plugin's trigger answered 200.",
  );
  const onRequested = Date.now();
  await setEnabled(pluginId, true);
  const reopened = await until(
    () => rows(pluginId),
    (list) => list?.every((row) => row.closed === 0),
    180_000,
  );
  await expect(
    reopened !== undefined,
    "The sweep did not reopen the instances.",
  );
  const third = await run([room("room-1", "count"), room("room-2", "count")]);
  step("turned on: reopened, and the rows are still there", {
    rows: reopened,
    out: third,
  });
  const offWaits = await d1(
    `SELECT target, outcome, json_extract(detail_json, '$.reason') AS reason, created_at FROM plugin_audit WHERE plugin_id = '${pluginId}' AND action = 'timer.fire'`,
  );
  step("the preview's D1: the wait while off, one audit row", {
    waits: offWaits,
  });
  await expect(
    offWaits?.length === 1 &&
      offWaits[0].outcome === "rejected" &&
      offWaits[0].reason === "off",
    `The wait while off: ${JSON.stringify(offWaits)}`,
  );
  const firedLate = await until(
    async () => (await run([room("room-1", "fired")]))[0],
    (out) => out?.fired?.some(({ timer }) => timer === "while-off"),
    180_000,
  );
  await expect(firedLate !== undefined, "while-off never fired after on.");
  const late = firedLate.fired.find(({ timer }) => timer === "while-off");
  step("while-off fired after the plugin was on again, not while off", {
    late,
    dueBeforeOnMs: onRequested - late.due_at,
    firedAfterOnMs: late.fired_at - onRequested,
  });
  await expect(
    late.due_at < onRequested && late.fired_at >= onRequested,
    "while-off fired while the plugin was off, or was not due while off.",
  );
  await expect(
    third[0].members === 2 && third[1].members === 1,
    "Off and on kept each instance's rows.",
  );

  // 6. objects.delete, removal, reinstall.
  const deleted = await run([
    { delete: { object: "Room", name: "room-2" } },
    room("room-2", "count"),
    { list: { object: "Room" } },
    // No row, no host: a name never created, and text that is not a class.
    { delete: { object: "Room", name: "never" } },
    { delete: { object: "Room:room", name: "1" } },
    room("room-1", "count"),
  ]);
  step("objects.delete room-2, then called again", { out: deleted });
  await expect(deleted[0].deleted === true, "objects.delete answered deleted.");
  await expect(deleted[1].members === 0, "A deleted instance starts empty.");
  await expect(
    deleted[3].deleted === false &&
      deleted[4].deleted === false &&
      deleted[5].members === 2,
    "A delete without a row touched a host.",
  );
  await call(`${workspace}/${pluginId}`, { method: "DELETE" });
  const gone = await until(
    () => rows(pluginId),
    (list) => list?.length === 0,
    180_000,
  );
  await expect(gone !== undefined, "The sweep did not destroy the instances.");
  const lastAudits = await audits(pluginId);
  step("removed: the minute sweep destroyed every instance", {
    audits: lastAudits?.filter(({ action }) =>
      ["object.destroy", "object.refresh"].includes(action),
    ),
  });
  await expect(
    lastAudits?.some(
      ({ action, reason }) =>
        action === "object.destroy" && reason === "install-removed",
    ),
    "No destroy audit row for the removed install.",
  );
  const again = await install(workspace, PLUGIN, filesOf("1.1.0"));
  const actAgain = await actOf(again.pluginId);
  const fresh = await actAgain({ plan: [room("room-1", "count")] });
  step("installed again: a new install whose Room starts empty", {
    pluginId: again.pluginId,
    out: fresh.body?.out,
  });
  await expect(
    again.pluginId !== pluginId && fresh.body?.out?.[0]?.members === 0,
    "A reinstall reached the old rows.",
  );
  await call(`${workspace}/${again.pluginId}`, { method: "DELETE" });
  step("removed the plugin");
  transcript.passed = true;
} finally {
  await save();
  console.log(`Transcript: ${join(out, "transcript.json")}`);
}
