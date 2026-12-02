#!/usr/bin/env node
// Proves channel kinds declared by plugins and linked accounts
// (wiki/plugin-api-design.md, "`people` and `accounts`" and "Channels") on
// a deployed dx, a branch preview, with no outside service. It installs a
// small plugin for the reviewer that declares two kinds: `chat` on people's
// accounts, and `phone`. Its code keeps every event it hears, and its
// direct trigger lets this script act as the plugin's own code would. Then,
// against the real Worker, D1, and Dynamic Worker:
//
// A. The install review names both kinds. Settings lists `chat` with its
//    provider, its rows offered and off, unavailable until linked.
// B. Connect: dx asks the plugin (`account.link`) with a link id and no dx
//    user id; it answers a sign-in URL. The plugin completes the link
//    (`ctx.accounts.complete`); a retry changes nothing, a made-up link
//    completes nothing. Settings shows the account.
// C. An alert the person turned on for `chat` reaches the linked identity,
//    not urgent; an urgent one also rings the confirmed phone, as before.
// C2. A second install of the kind runs for the person: alerts still go
//    only through the install that linked the account (owner, 2026-12-02).
// D. Remove: the plugin hears `account.unlinked`, and the next alert does
//    not reach `chat`.
// D2. Linked again, then the linking install is uninstalled: the link is
//    listed inactive, delivers nothing, and the person removes it.
// E. In a browser, Settings → Notifications shows the kind's card; Connect
//    shows the code the plugin answered; the account appears once the bot
//    got it; with its plugin uninstalled it shows as inactive, and Remove
//    clears it. Screenshots, HAR, console, page errors.
//
//   node apps/core/test/preview/linked-accounts-preview-proof.mjs https://<preview>
//
// Signs in as the preview reviewer (DX_DEPLOYMENT_REVIEWER_EMAIL and
// _PASSWORD). Writes transcript.json to $LINKED_ACCOUNTS_PROOF (default: a
// temp folder).

import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";

const [baseArgument] = process.argv.slice(2);
if (baseArgument === undefined || !/^https:\/\//.test(baseArgument)) {
  console.error(
    "Usage: node linked-accounts-preview-proof.mjs <https preview URL>",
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
  process.env.LINKED_ACCOUNTS_PROOF ??
  join(tmpdir(), `linked-accounts-proof-${Date.now()}`);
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

// ─── The plugin ──────────────────────────────────────────────────────────

const NAME = "dx-linked-accounts-proof";
const manifest = {
  $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
  name: NAME,
  displayName: "Linked accounts proof",
  version: "1.0.0",
  extensions: {
    "dev.dxcode": {
      apiVersion: 1,
      entry: "dev.dxcode/index.js",
      channels: [
        { kind: "chat", title: "Proof Chat", address: "account" },
        { kind: "phone" },
      ],
      triggers: [{ name: "act", delivery: "direct", headers: [] }],
      permissions: { notifications: true },
    },
  },
};
const code = `export default (dx) => {
  const keep = (name, event, ctx) =>
    ctx.storage.set("heard:" + Date.now() + ":" + Math.random(), { name, event, at: new Date().toISOString() });
  dx.on("account.link", async (event, ctx) => {
    await keep("account.link", event, ctx);
    // "code" mode: the person sends a code to the bot instead of signing in.
    if ((await ctx.storage.get("mode")) === "code") {
      await ctx.storage.set("pending", event.linkId);
      return { code: "4821", instructions: "Send 4821 to the Proof Chat bot." };
    }
    return { redirect: "https://chat.example/signin?link=" + event.linkId };
  });
  dx.on("account.unlinked", async (event, ctx) => keep("account.unlinked", event, ctx));
  // Places nothing: it keeps what dx handed it.
  dx.on("notification.deliver", async (event, ctx) => {
    await keep("notification.deliver", { deliveryId: event.deliveryId, kind: event.kind, to: event.kind === "phone" ? "(number)" : event.to, urgent: event.urgent, test: event.test === true }, ctx);
    return { accepted: true };
  });
  dx.on("trigger.request", async (event, ctx) => {
    const input = JSON.parse(event.body || "{}");
    try {
      if (input.op === "complete") return { status: 200, body: await ctx.accounts.complete(input.args) };
      if (input.op === "send") return { status: 200, body: await ctx.notifications.send(input.args) };
      if (input.op === "mode") return { status: 200, body: { mode: await ctx.storage.set("mode", input.mode) } };
      // The bot got the code: complete the link that is waiting on it.
      if (input.op === "code") return { status: 200, body: await ctx.accounts.complete({ linkId: await ctx.storage.get("pending"), externalId: "TPROOF:U9", label: "@reviewer (code)" }) };
      if (input.op === "heard") {
        const heard = [];
        for (const key of await ctx.storage.list("heard:")) heard.push(await ctx.storage.get(key));
        return { status: 200, body: { heard } };
      }
      return { status: 404, body: { error: "no such op" } };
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

// ─── Sign in and install ─────────────────────────────────────────────────

const signedIn = await call(
  "/api/auth/sign-in/email",
  json("POST", { email, password }),
);
if (signedIn.status !== 200) await fail(`Sign-in failed (${signedIn.status}).`);
cookie = (signedIn.response.headers.getSetCookie?.() ?? [])
  .map((value) => value.split(";", 1)[0])
  .join("; ");
const me = (await call("/api/auth/get-session")).body?.user?.id;
step("signed in as the preview reviewer");

// A fresh start: no link left from an earlier run.
await call("/v1/notifications/channels/chat/link", { method: "DELETE" });
const bundles = "/v1/settings/personal/plugin-bundles";
const triggers = "/v1/settings/personal/triggers";
/** Installs the plugin under `name`, and acts as its code through its trigger. */
const install = async (name, declares) => {
  for (const item of (await call(bundles)).body?.data?.items ?? [])
    if (item.name === name)
      await call(`${bundles}/${item.id}`, { method: "DELETE" });
  const body = zip([
    {
      name: `${name}/plugin.json`,
      data: JSON.stringify({
        ...manifest,
        name,
        extensions: {
          "dev.dxcode": {
            ...manifest.extensions["dev.dxcode"],
            channels: declares,
          },
        },
      }),
    },
    { name: `${name}/dev.dxcode/index.js`, data: code },
  ]);
  const upload = {
    method: "POST",
    headers: { "content-type": "application/zip" },
    body,
  };
  const reviewed = await call(`${bundles}/preview?name=${name}.zip`, upload);
  await expect(
    reviewed.status === 200,
    `Preview refused: ${JSON.stringify(reviewed.body)}`,
  );
  const installed = await call(
    `${bundles}?name=${name}.zip&integrity=${reviewed.body.data.integrity}&acceptPermissions=1`,
    upload,
  );
  await expect(
    installed.status === 201,
    `Install refused: ${JSON.stringify(installed.body)}`,
  );
  const pluginId = installed.body.data.id;
  const trigger = ((await call(triggers)).body?.data?.items ?? []).find(
    (item) => item.pluginId === pluginId && item.deliveryMode === "direct",
  );
  await expect(trigger !== undefined, "No direct trigger was made.");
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
  return { pluginId, reviewed, act, heard };
};
for (const item of (await call(bundles)).body?.data?.items ?? [])
  if (item.name === `${NAME}-b`)
    await call(`${bundles}/${item.id}`, { method: "DELETE" });
const first = await install(NAME, manifest.extensions["dev.dxcode"].channels);
const { pluginId, reviewed, act, heard } = first;
const review = JSON.stringify(reviewed.body.data);
// The install review's sentences are drawn from these declarations.
const declared = reviewed.body.data.manifest?.code?.channels;
await expect(
  JSON.stringify(declared) ===
    JSON.stringify([
      { kind: "chat", title: "Proof Chat", address: "account" },
      { kind: "phone", title: "Phone", address: "phone" },
    ]) &&
    reviewed.body.data.manifest.code.permissions.events.includes(
      "account.link",
    ),
  `The manifest did not read as declared: ${review}`,
);
step("A: installed the plugin; dx read both kinds and granted account.link", {
  channels: declared,
  events: reviewed.body.data.manifest.code.permissions.events,
});

const channels = await call("/v1/notifications/channels");
const chat = channels.body?.data?.channels?.find(({ kind }) => kind === "chat");
await expect(
  chat?.address === "account" &&
    chat.title === "Proof Chat" &&
    chat.providers?.[0]?.pluginId === pluginId &&
    chat.account === undefined,
  `Channels: ${JSON.stringify(channels.body)}`,
);
// A fresh start: the choice an earlier run left on is turned off again.
await call(
  "/v1/settings/personal/notifications",
  json("PUT", { topic: "alert", channel: "chat", enabled: false }),
);
const rows = async () =>
  (
    (await call("/v1/settings/personal/notifications")).body?.data
      ?.subscriptions ?? []
  ).filter(({ channel }) => channel === "chat");
const before = await rows();
await expect(
  before.length === 5 &&
    before.every(({ enabled, available }) => !enabled && !available),
  `Rows before linking: ${JSON.stringify(before)}`,
);
step(
  "A: Settings lists the kind with its provider; its rows are off and wait for an account",
  {
    channel: chat,
    rows: before.map(({ topic, title, enabled, available }) => ({
      topic,
      title,
      enabled,
      available,
    })),
  },
);
const turnedOn = await call(
  "/v1/settings/personal/notifications",
  json("PUT", { topic: "alert", channel: "chat", enabled: true }),
);
await expect(turnedOn.status === 200, `Turn on: ${turnedOn.status}`);
const unknownKind = await call(
  "/v1/settings/personal/notifications",
  json("PUT", { topic: "alert", channel: "nobody-declares", enabled: true }),
);
await expect(
  unknownKind.status === 400,
  `A kind nobody declares was stored: ${unknownKind.status}`,
);
step("A: alerts on Proof Chat turned on; a kind nobody declares is refused", {
  unknownKind: unknownKind.status,
});

// ─── B: Connect, and the plugin completes the link ───────────────────────

const started = await call("/v1/notifications/channels/chat/link", {
  method: "POST",
});
await expect(
  started.status === 200 && typeof started.body?.data?.redirect === "string",
  `Connect: ${JSON.stringify(started.body)}`,
);
const asked = (await heard()).find(({ name }) => name === "account.link");
await expect(asked !== undefined, "The plugin never heard account.link.");
const { linkId } = asked.event;
await expect(
  started.body.data.redirect === `https://chat.example/signin?link=${linkId}` &&
    !JSON.stringify(asked).includes(me ?? "no-user-id"),
  `account.link: ${JSON.stringify(asked)}`,
);
step(
  "B: Connect asked the plugin; it answered a sign-in page, and never got a dx user id",
  {
    answer: started.body.data,
    event: asked.event,
  },
);

const completed = await act({
  op: "complete",
  args: { linkId, externalId: "TPROOF:U1", label: "@reviewer in Proof" },
});
const retried = await act({
  op: "complete",
  args: { linkId, externalId: "TPROOF:U1" },
});
const otherIdentity = await act({
  op: "complete",
  args: { linkId, externalId: "TPROOF:U2" },
});
const madeUp = await act({
  op: "complete",
  args: { linkId: `lnk_${"0".repeat(32)}`, externalId: "TPROOF:U3" },
});
await expect(
  completed.body.linked === true &&
    retried.body.linked === true &&
    otherIdentity.body.refused === "link_not_found" &&
    madeUp.body.refused === "link_not_found",
  `Complete: ${JSON.stringify({ completed, retried, otherIdentity, madeUp })}`,
);
const linked = (
  await call("/v1/notifications/channels")
).body?.data?.channels?.find(({ kind }) => kind === "chat");
await expect(
  linked?.account?.label === "@reviewer in Proof",
  `After linking: ${JSON.stringify(linked)}`,
);
const after = await rows();
step(
  "B: the plugin completed the link; a retry changes nothing; another identity or a made-up link completes nothing",
  {
    completed: completed.body,
    retried: retried.body,
    otherIdentity: otherIdentity.body,
    madeUp: madeUp.body,
    account: linked.account,
    alertRow: after.find(({ topic }) => topic === "alert"),
  },
);

// ─── C: alerts reach the linked account, and the phone still rings ───────

const phone = "/v1/notifications/phone";
await call(phone, json("PUT", { number: "+15550100001" }));
await call(`${phone}/test`, { method: "POST" });
const confirmed = await call(`${phone}/confirm`, { method: "POST" });
await expect(confirmed.status === 200, `Confirm: ${confirmed.status}`);

const created = await call(
  "/v1/threads",
  json("POST", {
    title: "Linked accounts proof: checkout-db",
    generateTitle: false,
  }),
);
const threadId = created.body?.data?.thread?.id ?? created.body?.data?.id;
await expect(typeof threadId === "string", `Thread: ${created.status}`);
const run = Date.now().toString(36);
const send = (key, urgent) =>
  act({
    op: "send",
    args: {
      threadId,
      subject: "Database timeouts jumped",
      message: "p95 over 5 s on checkout-db for 10 minutes.",
      urgent,
      key: `${run}-${key}`,
    },
  });
const reachOf = (sent, channel) => {
  const recipient = sent.body.recipients?.[0];
  return {
    attempted: recipient?.attempted?.find((item) => item.channel === channel),
    notReached: recipient?.notReached?.find((item) => item.channel === channel),
  };
};
const plain = await send("plain", false);
const urgent = await send("urgent", true);
await sleep(1_000);
const delivered = (await heard()).filter(
  ({ name, event }) => name === "notification.deliver" && !event.test,
);
await expect(
  reachOf(plain, "chat").attempted?.status === "sent" &&
    reachOf(plain, "phone").attempted === undefined &&
    reachOf(urgent, "chat").attempted?.status === "sent" &&
    reachOf(urgent, "phone").attempted?.status === "sent" &&
    delivered.some(
      ({ event }) =>
        event.kind === "chat" && event.to === "TPROOF:U1" && !event.urgent,
    ) &&
    delivered.some(
      ({ event }) =>
        event.kind === "chat" && event.to === "TPROOF:U1" && event.urgent,
    ) &&
    delivered.some(({ event }) => event.kind === "phone" && event.urgent),
  `Deliveries: ${JSON.stringify({ plain: plain.body, urgent: urgent.body, delivered })}`,
);
step(
  "C: an alert reaches the linked account, not urgent; an urgent one reaches it and rings the confirmed phone",
  {
    plain: plain.body.recipients?.[0],
    urgent: urgent.body.recipients?.[0],
    delivered: delivered.map(({ event }) => event),
  },
);

// ─── C2: only the install that linked the account delivers to it ────────

const second = await install(`${NAME}-b`, [
  { kind: "chat", title: "Proof Chat", address: "account" },
]);
const both = await send("both-installed", false);
await sleep(1_000);
const firstGot = (await heard()).filter(
  ({ name, event }) =>
    name === "notification.deliver" && event.kind === "chat" && !event.test,
);
const secondGot = (await second.heard()).filter(
  ({ name }) => name === "notification.deliver",
);
await expect(
  reachOf(both, "chat").attempted?.status === "sent" &&
    firstGot.length ===
      delivered.filter(({ event }) => event.kind === "chat").length + 1 &&
    secondGot.length === 0,
  `Two installs: ${JSON.stringify({ both: both.body, firstGot, secondGot })}`,
);
step(
  "C2: with a second install of the kind, the alert still goes only through the install that linked the account",
  {
    attempted: reachOf(both, "chat").attempted,
    deliveriesToFirst: firstGot.length,
    deliveriesToSecond: secondGot.length,
  },
);

// ─── D: remove the link ──────────────────────────────────────────────────

const removed = await call("/v1/notifications/channels/chat/link", {
  method: "DELETE",
});
await sleep(2_000);
const unlinked = (await heard()).find(
  ({ name }) => name === "account.unlinked",
);
const afterRemove = await send("after-remove", false);
await expect(
  removed.status === 200 &&
    removed.body.data.channels.find(({ kind }) => kind === "chat")?.account ===
      undefined &&
    unlinked?.event?.externalId === "TPROOF:U1" &&
    reachOf(afterRemove, "chat").notReached?.reason ===
      "no chat account linked",
  `Remove: ${JSON.stringify({ removed: removed.body, unlinked, afterRemove: afterRemove.body })}`,
);
step(
  "D: removed; the plugin heard which identity, and the next alert does not reach chat",
  {
    unlinked: unlinked.event,
    afterRemove: afterRemove.body.recipients?.[0],
  },
);

// ─── D2: a link whose install is gone stays listed, to remove ───────────

const again = await call("/v1/notifications/channels/chat/link", {
  method: "POST",
});
await expect(again.status === 200, `Connect again: ${again.status}`);
// Whichever install provides the kind first for the reviewer was asked.
const askedBy = [];
for (const plugin of [first, second])
  for (const item of await plugin.heard())
    if (item.name === "account.link" && item.event.linkId !== linkId)
      askedBy.push({ plugin, linkId: item.event.linkId });
await expect(askedBy.length === 1, `Asked: ${askedBy.length}`);
const linker = askedBy[0];
const relinked = await linker.plugin.act({
  op: "complete",
  args: { linkId: linker.linkId, externalId: "TPROOF:U1", label: "@again" },
});
await expect(relinked.body.linked === true, JSON.stringify(relinked.body));
await call(`${bundles}/${linker.plugin.pluginId}`, { method: "DELETE" });
const stale = (
  await call("/v1/notifications/channels")
).body?.data?.channels?.find(({ kind }) => kind === "chat");
const afterUninstall = await send("after-uninstall", false);
await expect(
  stale?.account?.active === false &&
    stale.account.label === "@again" &&
    reachOf(afterUninstall, "chat").notReached?.reason ===
      "the plugin that linked their chat account no longer runs for them",
  `After uninstall: ${JSON.stringify({ stale, afterUninstall: afterUninstall.body })}`,
);
const cleared = await call("/v1/notifications/channels/chat/link", {
  method: "DELETE",
});
await expect(
  cleared.body?.data?.channels?.find(({ kind }) => kind === "chat")?.account ===
    undefined,
  `Clear: ${JSON.stringify(cleared.body)}`,
);
step(
  "D2: the linking install was uninstalled; the link stays listed as inactive, delivers nothing, and the person removed it",
  {
    stale,
    afterUninstall: afterUninstall.body.recipients?.[0],
  },
);

// ─── E: Settings → Notifications in a browser ───────────────────────────

// Only the first install provides the kind now, in code mode.
await call(`${bundles}/${second.pluginId}`, { method: "DELETE" });
const browserPlugin = await install(
  NAME,
  manifest.extensions["dev.dxcode"].channels,
);
await browserPlugin.act({ op: "mode", mode: "code" });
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
  viewport: { width: 1280, height: 1000 },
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
await tab.goto(new URL("/settings/notifications", base).toString());
const card = tab.getByText("Proof Chat account", { exact: true });
await card.waitFor({ timeout: 60_000 });
await expect(
  (await tab.getByText("Connect Proof Chat first").count()) > 0,
  "The chat rows do not say they wait for an account.",
);
await card.scrollIntoViewIfNeeded();
await tab.screenshot({ path: join(out, "e-not-linked.png"), fullPage: true });
await tab.getByRole("button", { name: "Connect", exact: true }).click();
await tab.getByText("4821", { exact: true }).waitFor({ timeout: 30_000 });
await tab.screenshot({ path: join(out, "e-code.png"), fullPage: true });
// The person sends the code to the bot; the plugin completes the link.
const byCode = await browserPlugin.act({ op: "code" });
await expect(byCode.body.linked === true, `Code: ${JSON.stringify(byCode)}`);
await tab
  .getByText("@reviewer (code)", { exact: false })
  .waitFor({ timeout: 30_000 });
await tab.screenshot({ path: join(out, "e-linked.png"), fullPage: true });
// The plugin is uninstalled: the link stays, marked, to remove.
await call(`${bundles}/${browserPlugin.pluginId}`, { method: "DELETE" });
await tab.reload();
await tab
  .getByText("no longer runs for you", { exact: false })
  .waitFor({ timeout: 30_000 });
await tab.screenshot({ path: join(out, "e-inactive.png"), fullPage: true });
await tab.getByRole("button", { name: "Remove" }).last().click();
await tab
  .getByText("no longer runs for you", { exact: false })
  .waitFor({ state: "detached", timeout: 30_000 });
await tab.screenshot({ path: join(out, "e-removed.png"), fullPage: true });
await context.close();
await browser.close();
await writeFile(join(out, "browser-console.txt"), `${console_.join("\n")}\n`);
await writeFile(join(out, "page-errors.txt"), `${errors.join("\n")}\n`);
step(
  "E: Settings showed the kind; Connect showed the code; the account appeared once the bot got it; once its plugin was uninstalled it showed as inactive, and Remove cleared it",
  {
    screenshots: [
      "e-not-linked.png",
      "e-code.png",
      "e-linked.png",
      "e-inactive.png",
      "e-removed.png",
    ],
    consoleErrors: console_.filter((line) => line.startsWith("error")),
    pageErrors: errors,
  },
);

for (const plugin of [first, second])
  await call(`${bundles}/${plugin.pluginId}`, { method: "DELETE" });
await call(phone, { method: "DELETE" });
transcript.passed = true;
await save();
console.log(`Passed. Transcript: ${join(out, "transcript.json")}`);
