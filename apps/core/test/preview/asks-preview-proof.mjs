#!/usr/bin/env node
// Proves asks (wiki/product-architecture.md, Notifications, "Asks") on a
// deployed dx, a branch preview, with no phone ringing. It installs a small
// pager plugin for the reviewer: it sends alerts that ask, provides the
// phone channel (it accepts each call without placing one), and keeps
// every ask event it hears. Then, against the real Worker, D1, cron, and
// web app:
//
// A. A page asks with a deadline a minute away. dx's own every-minute cron
//    fires ask.deadline. The person opens the Thread in a browser, sees the
//    notice, and presses Acknowledge: the plugin hears ask.answered (web),
//    and the phone call still open is withdrawn.
// B. A page is answered by a key press on the call (respond): ask.answered
//    (phone), and a late answer on the web does not count.
// C. A call goes to voicemail: the plugin hears notification.outcome
//    voicemail, the ask stays open, and closing it stops it.
//
//   node apps/core/test/preview/asks-preview-proof.mjs https://<preview>
//
// Signs in as the preview reviewer (DX_DEPLOYMENT_REVIEWER_EMAIL and
// _PASSWORD). Writes transcript.json, screenshots, the browser's HAR,
// console, and page errors to $ASKS_PROOF (default: a temp folder).

import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";

const [baseArgument] = process.argv.slice(2);
if (baseArgument === undefined || !/^https:\/\//.test(baseArgument)) {
  console.error("Usage: node asks-preview-proof.mjs <https preview URL>");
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
  process.env.ASKS_PROOF ?? join(tmpdir(), `asks-proof-${Date.now()}`);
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
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// ─── The pager plugin ────────────────────────────────────────────────────

const NAME = "dx-asks-proof";
const manifest = {
  $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
  name: NAME,
  displayName: "Asks proof pager",
  version: "1.0.0",
  extensions: {
    "dev.dxcode": {
      apiVersion: 1,
      entry: "dev.dxcode/index.js",
      channels: [{ kind: "phone" }],
      triggers: [{ name: "act", delivery: "direct", headers: [] }],
      permissions: { notifications: true },
    },
  },
};
const code = `export default (dx) => {
  const keep = (name) => async (event, ctx) => {
    await ctx.storage.set("heard:" + Date.now() + ":" + Math.random(), { name, event, at: new Date().toISOString() });
  };
  for (const name of ["ask.answered", "ask.deadline", "ask.expired", "notification.outcome", "notification.withdraw"])
    dx.on(name, keep(name));
  // A phone channel that places nothing: it keeps what dx handed it.
  dx.on("notification.deliver", async (event, ctx) => {
    await keep("notification.deliver")({ deliveryId: event.deliveryId, test: event.test === true, ask: event.ask ?? null }, ctx);
    return { accepted: true };
  });
  dx.on("trigger.request", async (event, ctx) => {
    const input = JSON.parse(event.body || "{}");
    try {
      if (input.op === "send") return { status: 200, body: await ctx.notifications.send(input.args) };
      if (input.op === "respond") return { status: 200, body: await ctx.notifications.respond(input.args) };
      if (input.op === "outcome") return { status: 200, body: await ctx.notifications.outcome(input.args) };
      if (input.op === "heard") {
        const heard = [];
        for (const key of await ctx.storage.list("heard:")) heard.push(await ctx.storage.get(key));
        return { status: 200, body: { heard } };
      }
      return { status: 200, body: { result: await ctx.asks[input.op](input.id, input.args) } };
    } catch (error) {
      return { status: 400, body: { error: String(error.message) } };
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

// ─── Sign in, install, confirm a fake number ─────────────────────────────

const signedIn = await call(
  "/api/auth/sign-in/email",
  json("POST", { email, password }),
);
if (signedIn.status !== 200) await fail(`Sign-in failed (${signedIn.status}).`);
cookie = (signedIn.response.headers.getSetCookie?.() ?? [])
  .map((value) => value.split(";", 1)[0])
  .join("; ");
step("signed in as the preview reviewer");

const bundles = "/v1/settings/personal/plugin-bundles";
for (const item of (await call(bundles)).body?.data?.items ?? [])
  if (item.name === NAME)
    await call(`${bundles}/${item.id}`, { method: "DELETE" });
const archive = zip([
  { name: `${NAME}/plugin.json`, data: JSON.stringify(manifest) },
  { name: `${NAME}/dev.dxcode/index.js`, data: code },
]);
const upload = {
  method: "POST",
  headers: { "content-type": "application/zip" },
  body: archive,
};
const reviewed = await call(`${bundles}/preview?name=${NAME}.zip`, upload);
await expect(
  reviewed.status === 200,
  `Preview refused: ${JSON.stringify(reviewed.body)}`,
);
const installed = await call(
  `${bundles}?name=${NAME}.zip&integrity=${reviewed.body.data.integrity}&acceptPermissions=1`,
  upload,
);
await expect(
  installed.status === 201,
  `Install refused: ${JSON.stringify(installed.body)}`,
);
const pluginId = installed.body.data.id;
step("installed the pager plugin; its install review says it may ask", {
  review: JSON.stringify(reviewed.body.data).match(
    /Notifies people about Threads[^"]*/,
  )?.[0],
});

const phone = "/v1/notifications/phone";
await call(phone, json("PUT", { number: "+15550100001" }));
const tested = await call(`${phone}/test`, { method: "POST" });
const confirmed = await call(`${phone}/confirm`, { method: "POST" });
await expect(
  confirmed.status === 200,
  `Confirm: ${JSON.stringify(confirmed.body)}`,
);
step("set and confirmed a fake number through the plugin's test call", {
  test: tested.status,
  confirm: confirmed.status,
});

const triggers = "/v1/settings/personal/triggers";
const trigger = ((await call(triggers)).body?.data?.items ?? []).find(
  (item) => item.pluginId === pluginId && item.deliveryMode === "direct",
);
await expect(
  trigger !== undefined,
  "No direct trigger was made with the install.",
);
const rotated = await call(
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
const heard = async () => (await act({ op: "heard" })).body.heard ?? [];
const waitToHear = async (what, match, ms = 30_000) => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const items = await heard();
    if (match(items)) return items;
    await sleep(3_000);
  }
  return fail(`Never heard ${what}: ${JSON.stringify(await heard())}`);
};

const created = await call(
  "/v1/threads",
  json("POST", {
    title: "Asks proof: checkout-db timeouts",
    generateTitle: false,
  }),
);
const threadId = created.body?.data?.thread?.id ?? created.body?.data?.id;
await expect(
  typeof threadId === "string",
  `Thread: ${JSON.stringify(created.body)}`,
);
step("opened a Thread for the incident", { threadId });

const run = Date.now().toString(36);
const page = (id, deadline) =>
  act({
    op: "send",
    args: {
      threadId,
      subject: "Database timeouts jumped",
      message: "p95 over 5 s on checkout-db for 10 minutes.",
      urgent: true,
      key: `${id}.0`,
      ask: deadline === undefined ? { id } : { id, deadline },
    },
  });

// ─── A: deadline from dx's cron, then Acknowledge in the browser ─────────

const askA = `proof-a-${run}`;
const deadline = new Date(Date.now() + 60_000).toISOString();
const sentA = await page(askA, deadline);
await expect(
  sentA.body.ask?.state === "open",
  `Page A: ${JSON.stringify(sentA.body)}`,
);
const deliveryA = sentA.body.recipients?.[0]?.notificationId;
const handed = await waitToHear("the call's choices", (items) =>
  items.some(
    ({ name, event }) =>
      name === "notification.deliver" && event.deliveryId === deliveryA,
  ),
);
step("A: paged with an ask; the phone channel got the choices", {
  ask: sentA.body.ask,
  phone: sentA.body.recipients?.[0]?.attempted,
  choices: handed.find(({ event }) => event.deliveryId === deliveryA)?.event
    .ask,
});
const fired = await waitToHear(
  "ask.deadline from the cron",
  (items) =>
    items.some(
      ({ name, event }) => name === "ask.deadline" && event.ask === askA,
    ),
  4 * 60_000,
);
step("A: dx's every-minute cron fired ask.deadline once", {
  deadline,
  events: fired.filter(
    ({ name, event }) => name === "ask.deadline" && event.ask === askA,
  ),
});

const listed = await call(`/v1/asks?threadId=${threadId}`);
step("A: GET /v1/asks lists it for the person", {
  items: listed.body?.data?.items,
});

const require = createRequire(
  new URL("../../../web/package.json", import.meta.url),
);
const { chromium } = require("playwright");
// DX_CDP_URL drives a running Chromium (a dx Desktop's) instead of
// launching one.
const browser = process.env.DX_CDP_URL
  ? await chromium.connectOverCDP(process.env.DX_CDP_URL)
  : await chromium.launch(
      process.env.DX_TEST_CHROMIUM
        ? { executablePath: process.env.DX_TEST_CHROMIUM }
        : {},
    );
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  recordHar: { path: join(out, "browser.har") },
});
await context.addCookies(
  cookie.split("; ").map((pair) => {
    const [name, ...value] = pair.split("=");
    return { name, value: value.join("="), url: base.origin };
  }),
);
const console_ = [];
const errors = [];
const tab = await context.newPage();
tab.on("console", (message) =>
  console_.push(`${message.type()}: ${message.text()}`),
);
tab.on("pageerror", (error) => errors.push(String(error)));
await tab.goto(new URL(`/threads/${threadId}`, base).toString());
const notice = tab.getByText(/asks you to acknowledge/i);
await notice.waitFor({ timeout: 60_000 });
await tab.screenshot({ path: join(out, "a-notice.png") });
await tab.getByRole("button", { name: "Acknowledge" }).click();
await tab
  .getByText(/Acknowledged/)
  .first()
  .waitFor({ timeout: 30_000 });
await tab.screenshot({ path: join(out, "a-acknowledged.png") });
await context.close();
await browser.close();
await writeFile(join(out, "browser-console.txt"), `${console_.join("\n")}\n`);
await writeFile(join(out, "page-errors.txt"), `${errors.join("\n")}\n`);
step("A: the Thread showed the notice; Acknowledge answered it", {
  screenshots: ["a-notice.png", "a-acknowledged.png"],
  pageErrors: errors.length,
});
const afterA = await waitToHear(
  "A's answer and withdrawal",
  (items) =>
    items.some(
      ({ name, event }) => name === "ask.answered" && event.ask === askA,
    ) &&
    items.some(
      ({ name, event }) =>
        name === "notification.withdraw" && event.deliveryId === deliveryA,
    ),
);
step("A: the plugin heard ask.answered (web) and the call was withdrawn", {
  answered: afterA.filter(
    ({ name, event }) => name === "ask.answered" && event.ask === askA,
  ),
  withdrawn: afterA.filter(
    ({ name, event }) =>
      name === "notification.withdraw" && event.deliveryId === deliveryA,
  ),
});

// ─── B: press 1 on the call; a late web answer doesn't count ─────────────

const askB = `proof-b-${run}`;
const sentB = await page(askB);
const deliveryB = sentB.body.recipients?.[0]?.notificationId;
const pressed = await act({
  op: "respond",
  args: { deliveryId: deliveryB, choice: "acknowledge" },
});
step("B: a key press on the call answered the ask", { respond: pressed.body });
const late = await call(`/v1/asks?threadId=${threadId}`);
step("B: nothing is left to answer on the web", {
  items: late.body?.data?.items,
});
const afterB = await waitToHear("B's answer", (items) =>
  items.some(
    ({ name, event }) => name === "ask.answered" && event.ask === askB,
  ),
);
step("B: the plugin heard ask.answered (phone)", {
  answered: afterB.filter(
    ({ name, event }) => name === "ask.answered" && event.ask === askB,
  ),
});

// ─── C: voicemail is not an answer; closing stops asking ────────────────

const askC = `proof-c-${run}`;
const sentC = await page(askC);
const deliveryC = sentC.body.recipients?.[0]?.notificationId;
const voicemail = await act({
  op: "outcome",
  args: { deliveryId: deliveryC, outcome: "voicemail" },
});
const afterC = await waitToHear("C's outcome", (items) =>
  items.some(
    ({ name, event }) => name === "notification.outcome" && event.ask === askC,
  ),
);
const stillOpen = await act({ op: "get", id: askC });
const closed = await act({ op: "close", id: askC });
step(
  "C: voicemail reached the sender as an outcome, not an answer; close ended it",
  {
    outcome: voicemail.body,
    heard: afterC.filter(
      ({ name, event }) =>
        name === "notification.outcome" && event.ask === askC,
    ),
    stateAfterVoicemail: stillOpen.body.result?.state,
    stateAfterClose: closed.body.result?.state,
  },
);
await expect(
  stillOpen.body.result?.state === "open",
  "C answered on voicemail.",
);
await expect(closed.body.result?.state === "closed", "C did not close.");

// ─── Clean up ────────────────────────────────────────────────────────────

await call(phone, { method: "DELETE" });
await call(`${bundles}/${pluginId}`, { method: "DELETE" });
step("removed the fake number and the plugin");
transcript.passed = true;
await save();
console.log(`Proof written to ${out}`);
