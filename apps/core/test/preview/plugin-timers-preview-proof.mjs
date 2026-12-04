#!/usr/bin/env node
// Proves an install's own timers (wiki/plugin-objects-design.md, "Timers
// without an object") on a deployed dx, a branch preview, with the real
// per-install Durable Object, its alarm, the minute cron, and Dynamic
// Workers:
//
// 1. `timers-proof` is installed for the workspace from a ZIP. Through its
//    direct trigger the script asks it to set timers.
// 2. A timer due in 10 seconds fires `timer.fired`; the script measures how
//    long after `dueAt` the handler ran.
// 3. A timer 30 years ahead (seconds read as milliseconds) is refused, and
//    the refusal names the guard to raise (timers.maxAheadDays).
// 4. A timer that comes due while the install is off does not fire while
//    off, is kept, and fires with `late: true` after the install is turned
//    on, woken by the minute sweep.
// 5. A handler that throws keeps its timer, with its error and one try.
// 6. Removed and installed again, the plugin starts with no timers.
// 7. The install review shows "Runs when its own timers are due" for a
//    plugin that lists timer.fired, function code or program, and not for
//    one that does not; that plugin gets no ctx.timers, so it cannot set a
//    timer nothing would hear.
// 8. A program on a plugin Orb that lists timer.fired hears its timer as
//    POST /timers/<timer>.
// 9. With DX_PREVIEW_D1_DATABASE_ID (and CLOUDFLARE_ACCOUNT_ID and
//    CLOUDFLARE_API_TOKEN for the preview's account): the park's one audit
//    row, and the object's row left unchanged by a second timers.set.
// 10. The timer-sets rate: the call past the hourly limit is refused.
//
//   node apps/core/test/preview/plugin-timers-preview-proof.mjs https://<preview>
//
// Run with tsx, which loads the review lines from @dx/domain:
//   packages/plugin-api/node_modules/.bin/tsx apps/core/test/preview/plugin-timers-preview-proof.mjs https://<preview>
//
// Signs in as the preview reviewer (DX_DEPLOYMENT_REVIEWER_EMAIL and
// _PASSWORD). Writes transcript.json to $PLUGIN_TIMERS_PROOF (default: a
// temp folder).

import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";

const [baseArgument] = process.argv.slice(2);
if (baseArgument === undefined || !/^https:\/\//.test(baseArgument)) {
  console.error(
    "Usage: node plugin-timers-preview-proof.mjs <https preview URL>",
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
  process.env.PLUGIN_TIMERS_PROOF ??
  join(tmpdir(), `plugin-timers-proof-${Date.now()}`);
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

const PLUGIN = "timers-proof";
const files = [
  {
    name: `${PLUGIN}/plugin.json`,
    data: JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
      name: PLUGIN,
      displayName: "Timers proof",
      version: "1.0.0",
      extensions: {
        "dev.dxcode": {
          apiVersion: 1,
          entry: "dev.dxcode/index.js",
          triggers: [{ name: "act", delivery: "direct", headers: [] }],
          permissions: { hooks: ["timer.fired"] },
        },
      },
    }),
  },
  {
    name: `${PLUGIN}/dev.dxcode/index.js`,
    data: `export default (dx) => {
  dx.on("timer.fired", async (event, ctx) => {
    const tries = ((await ctx.storage.get("tries:" + event.timer)) ?? 0) + 1;
    await ctx.storage.set("tries:" + event.timer, tries);
    if (event.data && event.data.throws) throw new Error("The pager is down.");
    await ctx.storage.set("fired:" + event.timer, { ...event, firedAt: Date.now() });
  });
  dx.on("trigger.request", async (request, ctx) => {
    const ask = JSON.parse(request.body || "{}");
    // A peek reads what fired and touches no timer, so it cannot re-arm the
    // object's alarm: what wakes a parked timer is then dx's sweep alone.
    if (ask.peek) {
      const tries = {};
      for (const key of await ctx.storage.list("tries:")) tries[key.slice(6)] = await ctx.storage.get(key);
      return { status: 200, body: { tries, now: Date.now() } };
    }
    if (ask.burst) {
      // One timer set again and again: replacing costs no slot, so only the
      // timer-sets rate can refuse.
      const answers = [];
      for (let index = 0; index < ask.burst; index += 1) {
        try { await ctx.timers.set({ timer: "burst", at: Date.now() + 3600000 }); answers.push("ok"); }
        catch (error) { answers.push(error.code ?? String(error.message)); }
      }
      return { status: 200, body: { burst: answers } };
    }
    const out = {};
    for (const set of ask.set ?? []) {
      try { out[set.timer] = await ctx.timers.set(set); }
      catch (error) { out[set.timer] = { refused: error.code, message: String(error.message) }; }
    }
    const fired = {};
    for (const key of await ctx.storage.list("fired:")) fired[key.slice(6)] = await ctx.storage.get(key);
    const tries = {};
    for (const key of await ctx.storage.list("tries:")) tries[key.slice(6)] = await ctx.storage.get(key);
    return { status: 200, body: { out, fired, tries, timers: (await ctx.timers.list({})).timers, now: Date.now() } };
  });
};`,
  },
];

/** A plugin that lists no timer.fired: nothing would hear its timers. */
const DEAF = "timers-deaf";
const deafFiles = [
  {
    name: `${DEAF}/plugin.json`,
    data: JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
      name: DEAF,
      displayName: "Timers deaf",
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
    name: `${DEAF}/dev.dxcode/index.js`,
    data: `export default (dx) => {
  dx.on("trigger.request", async (request, ctx) => ({ status: 200, body: { timers: typeof ctx.timers } }));
};`,
  },
];

/** A program on a plugin Orb that hears its timers as POST /timers/<timer>. */
const PROGRAM = "timers-program";
const programFiles = [
  {
    name: `${PROGRAM}/plugin.json`,
    data: JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
      name: PROGRAM,
      displayName: "Timers program",
      version: "1.0.0",
      extensions: {
        "dev.dxcode": {
          apiVersion: 1,
          entry: "dev.dxcode/index.js",
          service: {
            run: "node service/timers.mjs",
            orb: "shared",
            keepRunning: false,
          },
          triggers: [{ name: "act", delivery: "direct", headers: [] }],
          permissions: { hooks: ["timer.fired"] },
        },
      },
    }),
  },
  {
    name: `${PROGRAM}/dev.dxcode/index.js`,
    data: `export default (dx) => {
  dx.on("trigger.request", async (request, ctx) => {
    const ask = JSON.parse(request.body || "{}");
    const out = {};
    for (const set of ask.set ?? []) out[set.timer] = await ctx.timers.set(set);
    const heard = {};
    for (const key of await ctx.storage.list("program-fired:")) heard[key.slice(14)] = await ctx.storage.get(key);
    return { status: 200, body: { out, heard } };
  });
};`,
  },
  {
    name: `${PROGRAM}/service/timers.mjs`,
    data: `import { createServer } from "node:http";
const dx = (operation, input) =>
  fetch(process.env.DX_API + "/" + operation, {
    method: "POST",
    headers: { authorization: "Bearer " + process.env.DX_TOKEN, "content-type": "application/json" },
    body: JSON.stringify(input),
  });
createServer(async (request, response) => {
  let body = "";
  for await (const chunk of request) body += chunk;
  const timer = /^\\/timers\\/(.+)$/.exec(request.url ?? "");
  if (request.method === "POST" && timer) {
    await dx("storage.set", { key: "program-fired:" + decodeURIComponent(timer[1]), value: { ...JSON.parse(body || "{}"), heardAt: Date.now(), by: "program" } });
    response.writeHead(200, { "content-type": "application/json" });
    response.end("{}");
    return;
  }
  response.writeHead(404);
  response.end();
}).listen(Number(process.env.PORT));
`,
  },
];

/** What the install review lists for a manifest, from @dx/domain. */
const reviewLines = async (manifest) => {
  const { pluginCapabilities } = await import(
    "../../../../packages/domain/src/settings/plugin-capabilities.ts"
  );
  return pluginCapabilities({
    skills: manifest?.skills ?? [],
    remoteServers: manifest?.remoteServers ?? [],
    localServers: manifest?.localServers ?? [],
    code: manifest?.code,
  }).map(({ text }) => text);
};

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
    json("POST", { displayName: "Timers Proof", shortName: "timers-proof" }),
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

/** The plugin's direct trigger: sets timers, answers what fired. */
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

try {
  const installed = await install(workspace, PLUGIN, files);
  const timersLine = "Runs when its own timers are due";
  const installedReview = await reviewLines(installed.manifest);
  step("timers-proof installed for the workspace from a ZIP", {
    pluginId: installed.pluginId,
    hooks: installed.code?.permissions?.hooks,
    review: installedReview,
  });
  await expect(
    installedReview.includes(timersLine),
    `The review lacks "${timersLine}": ${JSON.stringify(installedReview)}`,
  );
  const act = await actOf(installed.pluginId);

  // 2. A timer 10 seconds out fires.
  const set = await act({
    set: [
      { timer: "soon", at: Date.now() + 10_000, data: { step: 2 } },
      { timer: "decades", at: Date.now() + 30 * 365 * 86_400_000 },
    ],
  });
  await expect(set.status === 200, `act: ${JSON.stringify(set.body)}`);
  step("set: soon in 10 s, and one 30 years ahead", { out: set.body.out });
  await expect(
    set.body.out.decades?.refused === "limit_reached" &&
      /timers\.maxAheadDays/.test(set.body.out.decades?.message ?? ""),
    `The far timer was not refused naming the guard: ${JSON.stringify(set.body.out.decades)}`,
  );
  step("the far timer was refused, naming timers.maxAheadDays", {
    message: set.body.out.decades.message,
  });
  const soon = await until(
    act,
    (value) => value.body?.fired?.soon !== undefined,
    120_000,
  );
  await expect(soon !== undefined, "soon never fired.");
  const fired = soon.body.fired.soon;
  step("soon fired through timer.fired", {
    fired,
    msAfterDue: fired.firedAt - fired.dueAt,
    left: soon.body.timers,
  });

  // 4 and 5. Due while off; fired after on, late; its first try throws.
  await act({
    set: [
      { timer: "while-off", at: Date.now() + 15_000, data: { throws: true } },
    ],
  });
  const off = await setEnabled(installed.pluginId, false);
  await expect(off.status === 200, `off: ${JSON.stringify(off.body)}`);
  step("set while-off due in 15 s, then turned the plugin off");
  const offAt = Date.now();
  await sleep(90_000);
  const refusedWhileOff = await act({});
  step("90 s off: the trigger answers as an off plugin does", {
    status: refusedWhileOff.status,
  });
  const on = await setEnabled(installed.pluginId, true);
  await expect(on.status === 200, `on: ${JSON.stringify(on.body)}`);
  const onAt = Date.now();
  step("turned the plugin on again");
  // Peeks only, so nothing the plugin does re-arms its alarm: the minute
  // sweep must notice the install runs again and wake the parked object.
  const woke = await until(
    () => act({ peek: true }),
    (value) => value.body?.tries?.["while-off"] === 1,
    150_000,
  );
  await expect(woke !== undefined, "while-off never ran after on.");
  const wokeAfterMs = Date.now() - onAt;
  const afterOn = await act({});
  await expect(afterOn !== undefined, "while-off never ran after on.");
  const kept = afterOn.body.timers.find((timer) => timer.timer === "while-off");
  step("while-off ran after on, not while off, and its throw kept it", {
    msFromOnToFirstTry: wokeAfterMs,
    wokenBy: "the minute sweep (the script only peeked at storage until then)",
    offForMs: onAt - offAt,
    tries: afterOn.body.tries,
    kept,
  });
  await expect(
    kept?.state === "pending" &&
      kept?.attempts === 1 &&
      /pager is down/.test(kept?.lastError ?? ""),
    `while-off was not kept with its error: ${JSON.stringify(kept)}`,
  );

  // 9. The object's row and the park's audit row, from the preview's D1.
  const row = async () =>
    (
      await d1(
        `SELECT name, created_at, purged_at, destroyed_at, parked_at FROM plugin_durable_object WHERE name = '${installed.pluginId}'`,
      )
    )?.[0];
  const audits = await d1(
    `SELECT created_at, action, target, outcome, detail_json FROM plugin_audit WHERE plugin_id = '${installed.pluginId}' AND action = 'timer.fire' ORDER BY created_at`,
  );
  if (audits !== undefined) {
    step("the preview's D1: the park's audit rows for this install", {
      audits,
    });
    await expect(
      audits.length === 1 &&
        audits[0].outcome === "rejected" &&
        JSON.parse(audits[0].detail_json).reason === "off",
      `Expected one park row with reason off: ${JSON.stringify(audits)}`,
    );
    const before = await row();
    await act({ set: [{ timer: "again", at: Date.now() + 3_600_000 }] });
    await act({ set: [{ timer: "again", at: Date.now() + 3_600_000 }] });
    const after = await row();
    step("two more timers.set calls left the object's D1 row as it was", {
      before,
      after,
    });
    await expect(
      JSON.stringify(before) === JSON.stringify(after),
      "The object's row changed on a live timers.set.",
    );
  } else step("no D1 access given: the park row and upsert steps are skipped");

  // 10. The timer-sets rate refuses the call past its hourly limit.
  // In batches: one trigger request has a trigger's short time limit.
  const answers = [];
  while (answers.length < 700 && !answers.includes("rate_limited")) {
    const batch = await act({ burst: 20 });
    await expect(
      Array.isArray(batch.body?.burst),
      `The burst failed: ${JSON.stringify(batch.body).slice(0, 300)}`,
    );
    answers.push(...batch.body.burst);
  }
  const firstRefused = answers.findIndex((answer) => answer !== "ok");
  step("timers.set again and again within one hour, in batches of 20", {
    calls: answers.length,
    ok: answers.filter((answer) => answer === "ok").length,
    firstRefusedAt: firstRefused,
    refusal: answers[firstRefused],
  });
  await expect(
    answers[firstRefused] === "rate_limited",
    `The rate did not refuse: ${JSON.stringify(answers.slice(-3))}`,
  );

  // 7. A plugin that lists no timer.fired: no review line, no ctx.timers.
  const deaf = await install(workspace, DEAF, deafFiles);
  const deafReview = await reviewLines(deaf.manifest);
  const deafAct = await actOf(deaf.pluginId);
  const deafAnswer = await deafAct({});
  step("timers-deaf (no timer.fired) installed", {
    review: deafReview,
    ctxTimers: deafAnswer.body?.timers,
  });
  await expect(
    !deafReview.includes(timersLine) && deafAnswer.body?.timers === "undefined",
    "A plugin without timer.fired got the review line or ctx.timers.",
  );
  await remove(workspace, DEAF);

  // 8. A program on a plugin Orb hears its timer as POST /timers/<timer>.
  // The workspace's plugins need an Orb to run programs on: the stage's
  // ready provider's smallest size, unless one is chosen already.
  const providers = (await call("/v1/settings/personal/orb-providers")).body
    ?.data;
  const ready = new Set(
    (providers?.resolved ?? [])
      .filter(({ status }) => status === "ready")
      .map(({ providerId }) => providerId),
  );
  const sizes = (providers?.providers ?? [])
    .filter(({ id }) => ready.has(id))
    .flatMap(({ sizes }) => sizes.map(({ id }) => id));
  await expect(sizes.length > 0, "The preview has no Orb provider ready.");
  const chosen = (await call(`/v1/settings/workspaces/${slug}/plugin-orb`)).body
    ?.data?.runnerProfileId;
  if (chosen === null || chosen === undefined || !sizes.includes(chosen)) {
    const put = await call(
      `/v1/settings/workspaces/${slug}/plugin-orb`,
      json("PUT", { runnerProfileId: sizes[0] }),
    );
    await expect(put.status === 200, `Plugin Orb: ${JSON.stringify(put.body)}`);
  }
  step("the workspace's plugin Orb", { runnerProfileId: chosen ?? sizes[0] });
  const program = await install(workspace, PROGRAM, programFiles);
  const programReview = await reviewLines(program.manifest);
  const programAct = await actOf(program.pluginId);
  const programSet = await programAct({
    set: [{ timer: "to-program", at: Date.now() + 5_000, data: { step: 8 } }],
  });
  step("timers-program installed; its function code set a timer", {
    review: programReview,
    set: programSet.body?.out,
  });
  await expect(
    programReview.includes(timersLine),
    `The program's review lacks "${timersLine}".`,
  );
  const heard = await until(
    () => programAct({}),
    (value) => value.body?.heard?.["to-program"] !== undefined,
    300_000,
  );
  await expect(heard !== undefined, "The program never heard its timer.");
  step("the program on its plugin Orb heard POST /timers/to-program", {
    heard: heard.body.heard["to-program"],
  });
  await remove(workspace, PROGRAM);

  // 6. Removed and installed again: no timers.
  await act({ set: [{ timer: "next-week", at: Date.now() + 7 * 86_400_000 }] });
  const again = await install(workspace, PLUGIN, files);
  const actAgain = await actOf(again.pluginId);
  const fresh = await actAgain({});
  step("removed and installed again: a new install with no timers", {
    oldId: installed.pluginId,
    newId: again.pluginId,
    timers: fresh.body.timers,
  });
  await expect(
    again.pluginId !== installed.pluginId && fresh.body.timers.length === 0,
    `The new install has timers: ${JSON.stringify(fresh.body.timers)}`,
  );
  await remove(workspace, PLUGIN);
  step("removed the plugin");
  transcript.passed = true;
} catch (error) {
  await fail(String(error?.stack ?? error));
}
await save();
console.log(`Transcript: ${join(out, "transcript.json")}`);
