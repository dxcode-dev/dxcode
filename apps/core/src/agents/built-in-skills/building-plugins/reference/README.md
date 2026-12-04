# @dxcode/plugin

Types for dx plugin code. A dx plugin is an [Agent Plugins](https://agent-plugins.org)
package whose `plugin.json` names a JavaScript entry module under
`extensions["dev.dxcode"]`. dx runs that module in an isolated Cloudflare
Dynamic Worker and hands it the `PluginAPI` these types describe. Code can
also run as a process in the Thread's Orb, and a plugin can declare
schedules and listeners that run its code in the background (see the
sections below).

```js
/** @param {import("@dxcode/plugin").PluginAPI} dx */
export default function (dx) {
  dx.on("tool.call", (event) => {
    if (event.tool === "shell_command" && /push\s+--force/.test(String(event.input.command)))
      return { action: "reject-and-continue", message: "Force pushes are blocked." };
  });
  dx.registerTool({
    name: "release_notes",
    description: "Drafts release notes from a list of changes.",
    inputSchema: { type: "object", properties: { changes: { type: "string" } }, required: ["changes"] },
    execute: (input, ctx) => ctx.ai.generate({ prompt: `Release notes for:\n${input.changes}` }),
  });
}
```

## Asking a person, and other Thread UI

With `permissions.ui`, plugin code can draw dx's own UI in the Thread. dx
draws it from plain data, so no plugin HTML runs.

```js
export default function (dx) {
  dx.on("tool.call", async (event, ctx) => {
    if (event.tool !== "shell_command" || !/push\s+--force/.test(String(event.input.command))) return;
    // Shows above the composer; the handler's 10 seconds stop while it waits.
    const ok = await ctx.ui.confirm({ title: "Force push?", message: String(event.input.command), destructive: true });
    if (ok === null) return { action: "reject-and-continue", message: "Nobody answered, so the force push did not run." };
    return ok ? { action: "allow" } : { action: "reject-and-continue", message: "The person declined the force push." };
  });
  dx.registerCommand({
    id: "pick-env",
    title: "Pick a deploy target",
    run: async (ctx) => {
      const env = await ctx.ui.select({
        title: "Deploy to",
        options: [{ value: "staging", label: "Staging" }, { value: "prod", label: "Production" }],
      });
      if (env !== null) await ctx.ui.notify(`Deploying to ${env}`, { level: "success" });
    },
  });
  dx.registerLinkPattern({ pattern: /\bACME-(\d+)\b/, url: "https://acme.example/issues/$1" });
  dx.on("session.start", (_event, ctx) =>
    ctx.thread.createQuickAction?.({ label: "Run checks", action: "send-message", args: { text: "Run the checks." } }));
}
```

- `ctx.ui.confirm`, `input`, and `select` (`ui: ["prompt"]`) show one at a
  time above the composer to the owner and Contribute members, and resolve
  `null` when nobody answers within `timeoutSeconds` (300 by default, at most
  1,800). `input({ secret: true })` takes only the owner's answer.
- `ctx.ui.notify` (`ui: ["notify"]`) shows a toast.
- `ctx.thread.createQuickAction` (`ui: ["quick-action"]`) adds up to 5
  buttons above the composer: `send-message`, `copy`, `open-url`, or
  `run-command`.
- `registerCommand` adds command palette entries in Threads where the plugin
  runs; `registerLinkPattern` links matching transcript text. Neither needs
  a permission.

## Views: screens dx draws from data

A plugin's screen is a JSON file in its package. dx draws it with its own
parts, in light, dark, and on a phone, and runs no plugin code in the
browser. List each view in the manifest's `views`:

```json
"views": [
  { "id": "dashboard", "title": "Log Watch", "icon": "lucide:chart-line",
    "file": "views/dashboard.json", "show": ["page", "panel", "card", "app"] }
]
```

- `show` says where it appears: `page` (a tab of the plugin's app in Apps,
  at `/launcher/<install id>/<id>`; an old `/plugins/<name>/<id>` link
  redirects there), `panel` (a Thread tab from the Views menu), `card`
  (under a tool call),
  and `app` (a kind of Thread whose main area it draws, with the chat
  beside it).
- The code sets the view's state with `ctx.views.set(viewId, path, value)`,
  and every open copy updates live. A `call` action runs a function from
  the manifest's `exports` as the person who clicked.
- A tool shows the view as a card with
  `return { ...summary, ...ctx.views.card("dashboard") }`.
- `ctx.threads.create({ prompt, type: "dashboard" })` starts a Thread of an
  `app` view (needs `permissions.threads` `create`, outside any Thread).

[`examples/plugins/log-watch`](../../examples/plugins/log-watch/) is a
complete one.

### Looking like dx in MCP Apps cards

An MCP Apps card from the plugin's MCP server gets dx's theme as the MCP
Apps style variables (`var(--color-text-secondary)`, `var(--font-sans)`,
`var(--border-radius-md)` and the rest). Add
`<script type="module" src="dx:plugin-ui"></script>` to its HTML, and dx
inlines `@dxcode/plugin-ui`: web components in dx's look that follow the
person's palette and light or dark mode.

```html
<script type="module" src="dx:plugin-ui"></script>
<dx-card heading="Release board" description="What ships next.">
  <dx-button slot="actions" size="xs" icon="upload">Ship</dx-button>
</dx-card>
```

The kit has buttons, chips, icons, cards, stats, lists, tables, form fields,
tabs, empty states, and code blocks; the building-plugins skill's
`reference/plugin-ui.md` describes each one.

`import { definePlugin } from "@dxcode/plugin"` also works inside dx: the
host provides the module.

## Calling other plugins

A plugin publishes functions with `dx.expose({ status: async (args, ctx) => … })`
and lists them in the manifest's `exports`. Another plugin that names it in
`permissions.plugins` calls it through dx:

```js
const status = await ctx.plugins.call("incident", "status", { service: "api" });
```

dx checks, in order: the callee is in `permissions.plugins`
(`not-permitted`), the chain does not loop and is at most 3 deep (`cycle`),
the callee is installed and on for the call's owner (`not-installed`), and
its `exports` lists the function (`not-exported`). A refusal rejects with an error named
`PluginCallRefused` with that `code`. The callee runs with its own
permissions, settings, and secrets, never the caller's, and learns who
called it from `ctx.calledBy.plugin`. Its time counts against the caller's
own limit. Repository plugins neither call nor are called. dx audits every
call, allowed or refused.

## Commands in the Thread's Orb

With `"shell": true`, `ctx.$` runs shell commands in the Thread's Orb, in its
checkout:

```js
dx.registerTool({
  name: "pr_checks",
  description: "The pull request's CI checks.",
  inputSchema: { type: "object", properties: { pr: { type: "string" } }, required: ["pr"] },
  async execute({ pr }, ctx) {
    const { exitCode, stdout, stderr } = await ctx.$.with({ timeoutMs: 20_000 })`gh pr checks ${pr} --json name,state`;
    return exitCode === 0 ? JSON.parse(stdout) : `gh failed: ${stderr}`;
  },
});
```

- It resolves `{ exitCode, stdout, stderr, timedOut, truncated }`, also when
  the command exits non-zero. Each interpolated value is one quoted word.
- 30 seconds by default, at most 60 and within the call's own limit; the
  first 128 KB of stdout and of stderr; 32 commands per call, 4 at once.
- Other plugins' `tool.call` handlers see it as `shell_command` with
  `plugin` set, and may block it. dx audits every command.
- Webhook handlers have no `ctx.$`: there is no Thread, so no Orb. Start a
  Thread with `ctx.threads.create` and run the commands there.

## The Orb host: native tools and local servers

With `"host": { "worker": "dev.dxcode/index.js", "orb": "dev.dxcode/orb/main.js" }`,
the `orb` module runs as a Node process that dx starts in the Thread's own
Orb, with the Thread's files, environment, and secrets there, whatever
`secrets` grants; so it needs `"shell": true`, and the review says so. It has Node's modules and the
manifest's `binaries` on its PATH, and it registers what the other host
calls:

```js
// dev.dxcode/orb/main.js
import { definePlugin } from "@dxcode/plugin";
import { createServer } from "node:http";

export default definePlugin((dx) => {
  dx.expose({
    async start() {
      createServer((request, response) => response.end("hello")).listen(8411, "127.0.0.1");
      return { port: 8411 };
    },
  });
});

// dev.dxcode/index.js, in a tool's execute:
//   await ctx.host("orb").call("start");
```

- `binaries`: `{ "name": "adb", "apt": "adb" }` installs a Debian package;
  `{ "name": "tool", "url": "https://…", "sha256": "…" }` downloads and checks
  a file (`path` names the file inside a .zip, .tar.gz, .tgz, or .tar.xz); `{ "name": "tool",
  "path": "bin/tool" }` uses a file in the plugin. Each new tool is reviewed.
- The process lives while a call runs, and about a minute after; the Orb
  sleeps on its usual schedule and the process wakes with it.
- `ctx.$` there streams: ``for await (const { stream, text } of ctx.$`adb logcat -d`)``.
  Awaiting it still gives `{ exitCode, stdout, stderr }`; 60 seconds by
  default, up to 5 minutes with `timeoutMs`, keeping the first 1 MiB of each
  stream.
- Plugin secrets stay with the Worker code: `ctx.secrets` is refused in the
  Orb host, where anything with the Thread's rights could read them.
- A secret the plugin holds itself is a `permissions.secrets` entry
  `{ "name": "BOT_TOKEN", "from": "install" }`, which the code writes with
  `ctx.secrets.set(name, value)` and removes with `ctx.secrets.delete(name)`
  (an admin may also paste it), or `{ "name": "SIGNING_SECRET", "from":
  "admin" }`, which only an admin enters on the plugin's details, write-only. dx keeps both encrypted with the
  install, apart from Secrets & Env Vars: no Thread's commands receive them,
  and `ctx.secrets.get` never reads such a name from another scope.

## Icons and archived Threads

`"icon"` in the manifest block sets the plugin's icon: a path, or
`{ "src", "dark", "monochrome", "background" }`. Tools, commands, and views
take their own `icon`: `lucide:<name>`, or an .svg or .png under `assets/`.

`archivedThreads` is `hide` by default; `live` keeps the plugin's code
working in archived Threads, but only at a trusted tier (otherwise it acts
as `hide`). With
`"subscribes": ["dx:thread.archived"]`, a plugin hears, at least once and
with no Orb, that its Thread was archived.

## Schedules, listeners, state, and Threads

These work the same in function code as in a plugin's `service` (a program
on a plugin Orb, called over `DX_API`), so code can move between the two and
keep its state, its Threads, and its identity. A plugin without a `service`
never starts an Orb.

- **Schedules.** `"schedules": [{ "name": "check", "every": "15m" }, { "name": "daily", "cron": "0 9 * * *" }]`
  (`every` 1m to 30d, five-field UTC `cron`). Without a service, each
  occurrence sends the function code `job.run` with `{ name, scheduledAt }`;
  with one, the service gets `POST /jobs/<name>`. A missed occurrence runs
  once. Each run has 5 minutes, as the install's person, with no Thread.
- **Listeners.** `"listeners": [{ "name": "alerts", "url": "wss://alerts.example.com/stream" }]`:
  dx keeps a `wss://` WebSocket or an `https://` server-sent event stream
  open (the host must be in `permissions.network`), reconnects it with a
  backoff, refuses redirects, and sends each message to the function code as
  `listener.event` with `{ name, data }`, one at a time. A listener with
  `run` instead (a command whose output lines are events) needs a service.
- **State.** `ctx.storage` is the install's key-value store, the same one a
  service reads with `/state`: 1,000 keys, 64 KiB of JSON each.
- **Threads.** `ctx.threads.open({ key, title, prompt, projectId })` opens
  a Thread as the install's person (with `key`, the open one comes back
  instead, `created: false`); `ctx.threads.post(threadId, text, { wake })`
  posts a note, or a message the agent answers, into a Thread it opened.
  `open` needs `permissions.threads` `create`; `post` needs `create` or
  `post` (and `post` to wake).
- **Cloud identity.** `ctx.identity.token(audience, ttlSeconds?)` returns an
  OIDC token whose subject names the install, for a cloud that trusts dx.

`ctx.threads.open`, `ctx.threads.post`, and `ctx.identity` exist for a
personal or workspace install, never for a plugin a repository carries.

## Triggers: URLs that reach the plugin

A trigger is a URL on dx that someone outside dx calls, listed in Settings →
Triggers with pause, resume, New URL, and its recent history. It delivers in
one of two ways:

- **Queued.** A person creates it in Settings → Triggers for code that
  handles `trigger.received`, and copies its URL once. The sender posts dx's
  envelope (`{ "event": "trigger.received", "data": … }` with `x-dx-*`
  headers and an optional signature), gets a 202 at once, and dx delivers
  it to the code with retries. Use it for a sender that can speak dx's
  format and needs no answer.
- **Direct.** The manifest declares it, and dx creates it with the install:
  `"triggers": [{ "name": "calls", "delivery": "direct", "headers": ["x-vobiz-signature-v3"] }]`.
  Each request reaches the code as it arrived, as `trigger.request` with
  `{ trigger, method, url, path, query, headers, body }`, and the handler's
  `{ status, headers, body }` is the response: no queue, no retry, since the
  sender retries. `url` is the public URL without the query, which a
  sender's signature usually covers, so check the sender's signature on every
  request; for a sender that signs the whole URL, rebuild it as
  `` `${url}?${query}` `` when `query` is not empty. The code reads the URL with `await ctx.triggers.url("calls")`; a
  sub-path after it reaches the code as `path`. Use it for a sender that
  dictates its own format or needs the answer in the response, such as a
  phone provider fetching what to say.

A direct trigger takes GET and POST, bodies of at most 64 KiB as text, and
a burst of 60 requests then one a second (in each dx isolate, so not an
exact global rate). Its code sees `accept`, `content-type`, `user-agent`,
and the headers the manifest lists; never `authorization`, cookies, or
dx's own headers, which the manifest may not list. Every reply carries
`content-security-policy: default-src 'none'; sandbox`, `nosniff`, and
`no-referrer`, since the URL opens in a browser on dx's origin. A reply
keeps only `content-type`, `cache-control`, `allow`, and `retry-after`,
plus one redirect: `{ status: 302, headers: { location: confirmUrl } }`
(or 303), where `location` is exactly a `confirmUrl` from
`ctx.accounts.complete`. Any other `location`, or that one with another
status, makes the reply a bad one: the caller gets a 502 and no redirect. A workspace
install's triggers are the workspace's, shown to its admins; they run as the
person who installed the plugin and stop if that person leaves the
workspace. A draft has none. Its URL changes when an admin presses New
URL (or after the deployment's secret changes, when `ctx.triggers.url`
throws until they do), so read it when it is needed.

## Notifying people, and channels

A plugin reaches people outside dx through dx's notifications, so each
person's choices, addresses, and limits apply.

- **Send an alert.** With `"permissions": { "notifications": true }`, the
  code calls `ctx.notifications.send({ threadId, to, subject, message,
  urgent, key })`. A workspace install reaches its workspace's members (by
  user id or `@handle`) about its workspace's Threads; a personal install
  only its person. `urgent: true` may ring a phone the person confirmed.
  The same `key` again notifies nobody twice. The answer lists, for each
  person, the channels that tried and those that could not, with why
  (`"no phone number"`, `"turned off"`), and whom it refused:

  ```js
  const { recipients } = await ctx.notifications.send({
    threadId, to: ["@ada"], subject: "Database timeouts jumped",
    message: "p95 over 5 s on checkout-db.", urgent: true, key: incidentId,
  });
  const rang = recipients[0]?.attempted.some(({ channel }) => channel === "phone");
  ```
- **Ask them to acknowledge.** Add `ask: { id, deadline }` to `send`. dx
  asks on every channel (press 1 on a call, a push button, an email
  button, the Thread on the web), the first answer wins, and the rest stop
  asking. Pass the same `id` on every page of one incident: each adds its
  people. Your code hears `ask.answered` (`{ ask, userId, choice, channel,
  at }`), `ask.deadline` once each deadline you set passes unanswered,
  `ask.expired` 24 hours after it opened, and `notification.outcome`
  (`picked_up`, `voicemail`, `not_answered`, `failed`) for each delivery,
  under the `notificationId` the send returned per person. Events can come
  late or twice: keep handlers idempotent, and read `ctx.asks.get(id)`
  when it matters. `ctx.asks.update(id, { deadline })` moves the deadline,
  `ctx.asks.answer(id)` answers for the person who pressed your own button
  (or `{ userId }` among those it named), and `ctx.asks.close(id)` stops
  asking. Escalation is yours: page the next step from `ask.deadline`.

  ```js
  await ctx.notifications.send({ threadId, to, subject, message, urgent: true,
    key: `${incident.id}.${step}`,
    ask: { id: incident.id, deadline: new Date(Date.now() + 10 * 60_000).toISOString() } });
  dx.on("ask.answered", async ({ ask, userId, channel }, ctx) => acknowledge(ctx, ask, userId, channel));
  dx.on("ask.deadline", async ({ ask }, ctx) => pageNextStep(ctx, ask));
  ```
- **Provide a channel.** `"channels": [{ "kind": "phone" }]` makes the plugin
  a provider of phone calls for dx. dx keeps people's numbers and decides
  who is called: only urgent notifications, only a number its owner
  confirmed with a test call, through the install that runs for that
  person (the workspace's, or their own copy where it replaces it). Each call reaches the code as
  `notification.deliver` with `{ deliveryId, kind, to, message: { headline,
  title, body }, link }`; answer `{ accepted: true }` once the provider took
  it, or `{ accepted: false, error: "invalid_number" }`. A `test: true`
  delivery is the person's test call. Report how a call ended, usually from
  a direct trigger, with `ctx.notifications.outcome({ deliveryId, outcome })`:
  `"picked_up"` (a person), `"voicemail"` (a machine), `"not_answered"`, or
  `"failed"`. When the delivery carries `ask: { choices }`, offer the
  choices in order ("press 1 to acknowledge") and report the one picked
  with `ctx.notifications.respond({ deliveryId, choice })`; dx decides
  whether it answers the ask. `notification.withdraw { deliveryId, reason }`
  means the ask ended: stop asking, such as hanging up a call still
  ringing. The number is personal data: never log it.
- **Provide a channel on people's accounts.** A kind on `account` reaches
  people at an identity they link on an outside service, such as Slack:
  `"channels": [{ "kind": "slack", "title": "Slack", "address": "account" }]`.
  The kind is dx's noun: people's choices belong to it, and another plugin
  can provide it later without anyone choosing again. A person presses
  Connect on the plugin's card in Settings → Integrations & MCP; the code
  hears `account.link` `{ linkId, kind, person: { name }, returnUrl,
  expiresAt }` and answers
  `{ redirect }` (an https sign-in page) or `{ code, instructions }` ("Send
  4821 to @dx in Slack"; only for a kind without `"receive": true`, since
  a bot can name the dx account only by a display name). Once the service says who they are, usually on a
  direct trigger it calls back, call
  `ctx.accounts.complete({ linkId, externalId, label })`: `externalId` is
  their identity, unique per kind (`"T1:U42"`), and becomes the `to` of
  each delivery. dx made `linkId` in that person's signed-in session for
  this install only, so the plugin cannot link anyone who did not ask, and
  never learns their dx id. After a sign-in page the answer is
  `{ linked: false, confirmUrl }`: nothing is linked yet. Redirect the
  browser there from the trigger: `{ status: 302, headers: { location:
  confirmUrl } }`, the one redirect a trigger's reply may carry, so no
  link is left on a page for someone to copy. dx links only if that is the
  browser that pressed Connect, signed in as the person who did, and they
  press Confirm on a screen naming both accounts; it shows the screen
  once. After a code the answer is `{ linked: true, kind }`: there is no
  browser round trip, so before you call, the bot's message to the sender
  must name the dx account the code links (`person.name`), such as "This
  links your Slack to Cara Diaz in dx. Reply yes to link it." Refusals are
  `{ linked: false, refused }` (`link_not_found`, `link_expired` after 15
  minutes, `account_taken` by another person, `code_not_allowed` for a
  code on a kind with `"receive": true`); send the browser to `returnUrl`
  then. Such a kind carries any topic a person turns on for it, each off by default,
  so `notification.deliver` comes with `urgent` true or false. When the
  person removes the link, the install that made it hears
  `account.unlinked { kind, externalId }`. A plugin cannot bind its
  sign-in to the browser that pressed Connect by itself (a trigger's reply
  sets no cookie, and requests carry none), which is why dx confirms the
  link: otherwise Cara could press Connect, get Arjun to open her sign-in
  URL, and have Arjun's identity linked to her account. Never skip the
  confirm URL, and never show `confirmUrl` on a page: redirect to it.
- **Bring conversations in.** Add `"receive": true` to a kind on `account`
  and the install gets `ctx.conversations.receive`. Hand it each message
  from the service: `{ kind, conversation, from, text, key, place, start,
  projectId }`. `from` is the sender's identity as they linked it
  (`"T1:U42"`); dx finds the person who linked it through this install.
  `key` names the outside message, not the event that carried it, so a
  retried event or a second event for the same message repeats nothing.
  `start` (an @dx mention) opens a Thread that person owns; later messages
  in the same `conversation` go into it as their sender. `place` is
  `"direct"` (a message to the bot: the Thread opens shared with no one) or
  `"channel"` (a workspace install shares the Thread with its workspace for
  Contribute, so other members who linked write into it as themselves; a
  personal install's opens shared with no one). Either way, whoever holds
  Contribute on the Thread, as its owner may share it in dx, writes into
  it. The answer is `{ threadId, url, created, repeated }`, `{ accepted: "pending" }` (another person's message while
  the Thread a mention started is still opening: dx posts it once it is
  open, if they may), `{ ignored: "not_bound" }` (no `start` and no Thread yet),
  or `{ declined }`: `"sender_not_linked"` with a `linkUrl` to show the
  sender, `"thread_closed"` with the Thread's `url`,
  `"sender_not_allowed"`, or `"project_not_reachable"` when `projectId` is
  not in the install's workspace (or, for a personal install, the
  sender's own). dx answers before the message reaches the Thread, so
  answer the service at once. dx takes your word for `from` and posts as
  the person who linked it: verify the service's signature on every
  request (Slack's `x-slack-signature` over the raw body and timestamp)
  before you call `receive`, or anyone who finds your trigger's URL can
  write as your users.

- **Send the agent's replies back.** A kind with `"receive": true` also
  declares `"updates": ["reply"]`, and the install hears
  `conversation.reply` each time a turn that a message from one of its
  conversations woke or joined settles, also while the owner watches it in
  dx (a turn woken only in dx sends nothing): `{ kind, conversation,
  threadId, replyId, outcome, reason?, text, excerpt, link }`. `outcome` is
  `completed`, `failed` (the turn failed, or dx could not deliver a message
  it accepted from the conversation; `reason` says which, and `text` is a
  fixed sentence for it), or `aborted` (someone stopped it). `text` is the
  whole reply as Markdown; `excerpt` its plain short form (at most 280
  characters); `link` the Thread in dx. To post nothing, accept it and skip. Post what suits the
  service, such as the excerpt and the link, and answer `{ accepted: true }`.
  Anything else, or no answer, and dx sends it again later, less often, for
  an hour. `replyId` names the reply: the same id again is the same reply,
  so post it once.
## Manifest

```json
"extensions": {
  "dev.dxcode": {
    "apiVersion": 1,
    "entry": "dev.dxcode/index.js",
    "host": "worker",
    "permissions": {
      "hooks": ["tool.call", "tool.result", "agent.start", "agent.end", "session.start"],
      "network": ["api.example.com", "*.example.org"],
      "secrets": ["EXAMPLE_TOKEN", { "name": "EXAMPLE_BOT_TOKEN", "from": "install" }],
      "tools": ["read_web_page"],
      "ai": true,
      "ui": ["prompt", "notify", "quick-action"],
      "shell": true,
      "plugins": ["incident"],
      "threads": ["create", "post"]
    },
    "icon": "assets/icon.svg",
    "archivedThreads": "show",
    "settings": [{ "key": "team", "label": "Team", "type": "string", "required": true }],
    "views": [{ "id": "board", "title": "Board", "file": "views/board.json", "show": ["panel"] }],
    "exports": [{ "name": "status", "description": "The open incident, if any." }],
    "schedules": [{ "name": "sync", "every": "5m" }],
    "listeners": [{ "name": "alerts", "url": "wss://api.example.com/alerts" }],
    "triggers": [{ "name": "calls", "delivery": "direct", "headers": ["x-example-signature"] }]
  }
}
```

Every `.js` and `.mjs` file under `dev.dxcode/` is loaded as a module, so
relative imports work; at most 16 modules, 64 KiB each, 512 KiB in all.
Build TypeScript and npm dependencies into JavaScript before packaging.

Licensed under the Apache License, Version 2.0.
