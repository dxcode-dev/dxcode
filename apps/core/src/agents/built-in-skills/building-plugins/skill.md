---
name: building-plugins
description: "Use when the user asks you to build, change, or fix a dx plugin: a custom tool, event hook, webhook, palette command, or bundle of skills and MCP servers they describe. Load FIRST, before writing plugin.json or plugin code. Covers the package format, permissions, every event, webhook triggers, the code API, trying it in this Thread as a draft (dxd plugin load, logs, reload), and keeping it with manage_dx."
---

# Building dx plugins

A dx plugin is an [Agent Plugins](https://agent-plugins.org) package. It can hold skills, remote MCP servers, and code that dx runs in an isolated Dynamic Worker. Build and try it in this Thread first as a draft (`dxd plugin load <folder>`): its tools reach you from your next tool call, with no card. Keep it with the `manage_dx` tool. A new plugin, a workspace plugin, or an update that asks for a new permission waits until the owner applies it on a card above the composer that shows every file and permission; an update to a personal plugin that keeps its permissions applies at once. Once applied, the plugin works in this Thread from your next tool call and in other Threads from their next message; its skills load in new Threads.

## Workflow

1. Ask only what you cannot decide: what the plugin should do, and which secret or API it needs. Choose the names yourself.
2. If it needs a secret, call `manage_dx` with `topic: "secrets"`, `operation: "request"` first. Never ask for the value in chat.
3. Write the files (below) in a folder in the Orb, such as `~/plugins/release-notes/`. For anything this page does not settle (a type, a limit, an option), read the full reference first: `manage_dx` with `topic: "plugins"`, `operation: "docs"` (add `query`, such as `"registerPane"` or `"trigger"`, for just the matching parts), or this skill's `reference/README.md`, `reference/plugin-api.ts.txt` (the `@dxcode/plugin` types), and `reference/plugin-operations.ts.txt` (each `ctx` operation's types, doc comments, and limits, generated from dx's operation table).
4. Load it as a draft, call its tools, read its log, fix, and reload until it does the job (see [Try it as a draft](#try-it-as-a-draft)).
5. Keep it: call `manage_dx` with `topic: "plugins"`, `operation: "create"`, `scope: "personal"` (or `"workspace"` when asked), `name`, `files` (every file in the folder), and a one-sentence `reason`. When the owner applies the card, the kept plugin replaces the draft in this Thread from your next tool call. Call its tool once more to check, then tell the owner how to use it.
6. To change it later: `operation: "read"` returns its files as dx stores them. Edit those, keep the `name`, raise `version`, and call `operation: "update"` with every file. With the same permissions it applies at once and the result shows the diff; with new ones the card shows the diff and what it adds. For a plugin too large to send as `files`, move it as a ZIP: `operation: "read"` with `zip: "plugins/<name>.zip"` writes its ZIP into this workspace, and `operation: "create"` or `"update"` with `zip` (a ZIP path in this workspace) instead of `files` installs that ZIP at once, with no card, in a turn the owner started; in any other turn send `files`, which go on the owner's card.

## Files

```
plugin.json
dev.dxcode/index.js        # code: optional
skills/<name>/SKILL.md     # skills: optional
mcp.json                   # remote MCP servers: optional
```

`plugin.json`:

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
  "name": "release-notes",
  "displayName": "Release Notes",
  "version": "1.0.0",
  "description": "Drafts release notes from merged pull requests.",
  "extensions": {
    "dev.dxcode": {
      "apiVersion": 1,
      "entry": "dev.dxcode/index.js",
      "permissions": {
        "network": ["api.github.com"],
        "secrets": ["GITHUB_TOKEN"]
      }
    }
  }
}
```

- `name`: lowercase letters, digits, `.` and `-`, at most 64 characters. Pick one no installed plugin uses (`manage_dx` plugins list).
- Grant the least the code needs. `permissions` fields:
  - `network`: hostnames `ctx.fetch` may reach over HTTPS, such as `api.openai.com` or `*.example.org`.
  - `secrets`: secret names `ctx.secrets.get` may read. A plugin reads its own scope's secret (personal or workspace) first, then the Thread's Project secret.
    A credential the plugin should hold itself is an entry `{ "name": "BOT_TOKEN", "from": "install" }` (its code writes it with `ctx.secrets.set` and deletes it with `ctx.secrets.delete`, and whoever may change the install may also paste it) or `{ "name": "SIGNING_SECRET", "from": "admin" }` (only whoever may change the install enters it, write-only, on the plugin's details). dx keeps those apart from Secrets & Env Vars, so no Thread's commands receive them, and never reads such a name from another scope. Installing or updating to a version that marks a name moves an existing secret of that name at the install's scope into the plugin; the review says so. `from: "deployment"` is not served yet.
  - `secretSources`: not written by hand. dx records each `{ name, from }` entry of `secrets` here.
  - `ai`: `true` for `ctx.ai.generate`, which uses the owner's model connections with no key: the Thread's model, or one listed in `models`.
  - `models`: models the code may choose, as `provider/model` IDs from Model Routing (`cloudflare/@cf/moonshotai/kimi-k2.6`) or dx modes (`low`, `medium`, `high`, `ultra`).
  - `agents`: `true` for `dx.createAgent(...).run` and agent modes, which run as Threads.
  - `tools`: dx tools `ctx.tools.call` may call.
  - `threads`: a list of `create`, `read`, and `post`. `create` gives `ctx.threads.create({ prompt, projectId, title, type })` in calls that run outside any Thread: a webhook handler (see [Webhooks](#webhooks-triggerreceived)). `type` names one of the plugin's views whose `show` includes `app`. `read` gives `ctx.thread.info()` and `ctx.thread.messages({ limit })` (at most 20, latest first by page), and `ctx.threads.get(id)` for another Thread the owner can open. `post` gives `ctx.thread.note(text)`, shown to everyone with no model call, and `ctx.thread.appendUserMessage(text)`, which the agent answers. Posts show as the plugin's. `agent.start` events carry `event.author`; skip `author.kind === "plugin"` so a plugin never answers its own posts. For a personal or workspace install, `create` also gives `ctx.threads.open({ key, prompt, title, projectId })` from any call (see [Schedules, listeners, state, and Threads](#schedules-listeners-state-and-threads)).
  - `shell`: `true` for `ctx.$` and `ctx.exec`, shell commands (git, gh, scripts) in the Thread's Orb, in its checkout. Not in webhook handlers: they have no Thread.
  - `hooks`: the hooks the code handles with `dx.on`; dx sends no other. See [Events](#events). A manifest written before 2026-12-03 calls it `events`; dx still reads that, but write `hooks`.
  - `ui`: `prompt`, `notify`, `quick-action`.
  - `plugins`: other plugins' names `ctx.plugins.call(plugin, fn, args)` may call; see [plugin calls](#thread-types-and-plugin-calls).
  - `notifications`: `true` for `ctx.notifications.send`, an alert about a Thread to people; see [Notifying people and phone channels](#notifying-people-and-phone-channels).
  - `files`: `true` for `ctx.files`, the install's own folder of files; `{ "uploads": true }` also lets people upload to it from its screen. See [Schedules, listeners, state, and Threads](#schedules-listeners-state-and-threads).
- `schedules` and `listeners` (beside `permissions`): background runs of the code, with no Thread and no Orb; see [Schedules, listeners, state, and Threads](#schedules-listeners-state-and-threads).
- `tier`, `jobs`, `durableScope`, `host.durable`, `host.container`, and `permissions.wake` are gone: a plugin that names one does not load and must be rebuilt.
- In a shared Thread, anyone who can write in it uses its plugins as the owner does, personal and draft ones included: tools, hooks, commands, quick actions, and view buttons. `ctx.caller.userId` and the audit name the person who acted. View-only members cannot send messages or act. `ctx.caller.role` (`owner`, `admin`, or `member`) is the least a call can be trusted with: it is the person's own standing only when they alone asked (their click, or a response whose every word they wrote, no schedule delivering it), and `member` otherwise; in a call nobody asked for, `ctx.caller.userId` names the Thread's owner, who did not ask.
- Registering tools and palette commands needs no permission.
- An installed plugin's entry runs inside dx and must be JavaScript (`.js` or `.mjs`) under `dev.dxcode/`. Every `.js`/`.mjs` there is a module, so relative imports work. At most 16 modules, 64 KiB each. No npm packages: use `fetch` and the APIs below.
- TypeScript (`.ts`, `.mts`) runs wherever the code runs under Node in the Orb: a draft's entry, and an installed plugin's `host.orb` entry. Node strips the types, so use only erasable syntax (no `enum` or `namespace`) and write imports with the `.ts` extension (`import { x } from "./util.ts"`). To keep a draft whose entry is TypeScript, either bundle it to `dev.dxcode/index.js` first (`npx esbuild dev.dxcode/index.ts --bundle --format=esm --outfile=dev.dxcode/index.js`, then point `entry` at it) or move the code to a `host.orb` entry behind a small JavaScript `entry`.

## Code

```js
/** @param {import("@dxcode/plugin").PluginAPI} dx */
export default function (dx) {
  dx.registerTool({
    name: "release_notes",
    description: "Drafts release notes for a repository's merged pull requests. Use when asked for release notes.",
    inputSchema: {
      type: "object",
      properties: { repo: { type: "string", description: "owner/name" } },
      required: ["repo"],
    },
    async execute(input, ctx) {
      const token = await ctx.secrets.get("GITHUB_TOKEN");
      if (token === undefined) return "GITHUB_TOKEN is not set. Ask the owner to add it.";
      const response = await ctx.fetch(`https://api.github.com/repos/${input.repo}/pulls?state=closed`, {
        headers: { authorization: `Bearer ${token}`, "user-agent": "dx-plugin" },
      });
      if (!response.ok) return `GitHub answered ${response.status}.`;
      const pulls = await response.json();
      return pulls.slice(0, 20).map((pull) => `- ${pull.title}`).join("\n");
    },
  });
}
```

- A tool's `name` is what the agent calls: lowercase letters, digits, and `_`, at most 48 characters, not a name another tool has. Its `description` tells the agent when to use it.
- `execute` returns a string, or JSON-able data. Each call has 5 minutes (60 seconds for a plugin a repository carries). Throwing reports the error to the agent; prefer returning a plain message for expected failures such as a missing secret or a non-2xx response.
- `ctx.fetch(url, { method, headers, body })` takes a string `body`; send JSON with `JSON.stringify` and a `content-type` header. Only hosts in `network` are reachable.
- `` await ctx.$`git log -1 --format=%s -- ${path}` `` resolves `{ exitCode, stdout, stderr, timedOut, truncated }`, also when the command fails, so check `exitCode`. Each interpolated value is one quoted word; never build a command line from model or user text with `ctx.exec`. `ctx.$.with({ cwd, timeoutMs })` sets a folder inside the checkout or a limit (30 s by default, at most 60 s and the call's own limit). Other plugins' `tool.call` handlers may reject the command.
- `ctx.storage` keeps small values per install; `ctx.log.info(message, data)` writes to the plugin's log.
- Code split across hosts: when the manifest's `host` is an object naming an entry module per host (`{ "worker": "index.js", "orb": "orb/main.js" }`), each module calls `dx.expose({ name: async (args, ctx) => result })` while it starts, and another host calls it with `ctx.host("orb").call("name", args)`. Arguments and results are JSON; a host cannot call itself, and dx refuses a host the manifest does not name.
- Other registrations: `dx.on(event, handler)`, `dx.expose(...)`, `dx.registerCommand({ id, title, run })`, `dx.registerLinkPattern({ pattern, url })`; and `ctx.ui.confirm` / `input` / `select` / `notify` with the `ui` grants.
- Native tools, long-running work, or a local server: add an `orb` entry (`"host": { "worker": "dev.dxcode/index.js", "orb": "dev.dxcode/orb/main.js" }`). It needs `permissions.shell`: it runs as a Node process in the Thread's Orb with the Thread's files, environment, and secrets whatever `secrets` grants (the install review says so), Node's modules, and the manifest's `binaries` on its PATH: `{ "name": "adb", "apt": "adb" }`, `{ "name", "url", "sha256" }` for a checked download (`path` names the file inside a .zip, .tar.gz, .tgz, or .tar.xz), or `{ "name", "path" }` for a file in the plugin; the Worker calls it with `ctx.host("orb").call(...)`. There `ctx.$` streams (``for await (const { stream, text } of ctx.$`cmd`)``, 60 s by default, up to 5 minutes). The process stops about a minute after its last call. Plugin secrets stay with the Worker code; `ctx.secrets` is refused there. Read [The Orb host](#the-orb-host-a-worked-example) below before writing one.
- Build an MCP Apps card's HTML (from the plugin's MCP server) from the dx UI kit so it looks like dx in light and dark: put `<script type="module" src="dx:plugin-ui"></script>` in it and use `<dx-button>`, `<dx-card>`, `<dx-stat>`, `<dx-list>`/`<dx-list-item>`, `<dx-table>` (`.columns`, `.rows`), `<dx-input>`/`<dx-select>`/`<dx-textarea>`/`<dx-checkbox>`/`<dx-switch>` in a `<form>`, `<dx-tabs>`/`<dx-tab>`, `<dx-chip tone>`, `<dx-empty>`, `<dx-code>` and `<dx-player>`. Read `reference/plugin-ui.md` for their attributes before you write one. For a select with search or rich options, a menu, a dialog, a popover, a tooltip or a date picker, write UI SDK's `ui-*` tags in the same page (`<ui-select>`, `<ui-menu>`, `<ui-dialog>`, `<ui-date-picker>`, …): dx inlines them styled like the kit, with no extra tag. `reference/plugin-ui.md` shows their markup and events. The kit's `icon` attributes take only the 49 names its Icons section lists (`refresh-cw`, `circle-check`, `git-pull-request`, …); any other name draws nothing. The manifest's `icon` is different: any Lucide name as `lucide:<name>`. For your own CSS, use dx's theme variables, such as `var(--color-text-secondary)`, `var(--color-border-tertiary)` and `var(--font-sans)`, never fixed colors.

## The Orb host: a worked example

A tool that runs `jq` in the Thread's Orb. The manifest names both hosts and grants `shell`:

```json
"dev.dxcode": {
  "apiVersion": 1,
  "host": { "worker": "dev.dxcode/index.js", "orb": "dev.dxcode/orb/main.js" },
  "binaries": [{ "name": "jq", "apt": "jq" }],
  "permissions": { "shell": true }
}
```

```js
// dev.dxcode/orb/main.js: a Node process in the Orb.
import { execFileSync } from "node:child_process";
export default (dx) => dx.expose({
  pretty: ({ text }) => execFileSync("jq", ["."], { input: text, encoding: "utf8" }),
});
```

```js
// dev.dxcode/index.js: the Worker's tool calls the Orb process.
export default (dx) => dx.registerTool({
  name: "pretty_json",
  description: "Formats JSON with jq.",
  inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  execute: ({ text }, ctx) => ctx.host("orb").call("pretty", { text }),
});
```


## Programs that keep running: a service

Pick the lowest place that works. Function code (`entry`, JavaScript inside dx) fits a call to an API, a webhook, or a policy: it costs no Orb time and wakes in milliseconds. A **service** fits work that needs files, a binary or CLI, a long run, or a process that keeps a connection or a tail open, such as `tail -F` on a log or `gcloud` every 15 minutes. A service runs on a plugin Orb, in any language, and costs Orb time while awake; it sleeps after 5 idle minutes unless `keepRunning`. A plugin with no `service` never starts an Orb.

```json
"dev.dxcode": {
  "apiVersion": 1,
  "service": { "run": "node service.mjs", "setup": "npm ci", "orb": "shared", "keepRunning": false,
               "tools": [{ "name": "log_counts", "description": "Error counts", "input": { "type": "object" } }] },
  "schedules": [{ "name": "check", "every": "15m" }],
  "listeners": [{ "name": "errors", "run": "tail -F /var/log/app.log" }],
  "permissions": { "threads": ["create", "post"], "secrets": ["LOG_SOURCE_TOKEN"] }
}
```

- `schedules` take `every` (such as `15m`) or `cron` (`0 9 * * *`, UTC). A listener is a command whose every output line is one event.
- dx calls the program on `$PORT` (127.0.0.1): `POST /jobs/<schedule>` `{ scheduledAt }`, `POST /tools/<name>` `{ input, threadId, userId }` → `{ output }`, `POST /events/<listener>` `{ line, at }` (one per line), and `POST /calls/<fn>` `{ args }` → `{ value }`.
- The program calls dx at `$DX_API` with `Authorization: Bearer $DX_TOKEN`: `POST /<operation>` with the operation's input as JSON, answered `{ result }`, for each operation `reference/plugin-operations.ts.txt` lists in `PluginProgramOperation` (`POST /storage.set` `{ key, value }`, `POST /threads.open` `{ prompt, key }`); a body that does not match is 400 `bad-input`. The older paths still work: `GET`/`PUT`/`DELETE /state/<key>` (`{ value }`, at most 64 KiB and 1,000 keys), `GET /settings`, `POST /views/<id>/state` `{ path, value }`, `POST /threads` `{ key, title, prompt, projectId? }` → `{ threadId, url, created }` (the same `key` while that Thread is open returns it: one Thread per incident), `POST /threads/<id>/messages` `{ text, wake }`, and `POST /id-token` `{ audience }` (or `dxd id-token --audience X`). In Node, `import { serviceClient } from "@dxcode/plugin/service"` wraps these: `dx.call(name, input)` for any of them, and `dx.state`, `dx.threads`, `dx.views`, and `dx.idToken` for the common ones.
- Granted secrets arrive as environment variables of the same name. The program's output is the plugin's log.
- Where it runs: Settings → Orb Providers → Plugins, or the plugin's "Runs on". With none chosen, the plugin says so. The person who installed it pays for its Orb time on a dx-billed account; on their own provider key dx charges nothing.
- An address on the internet: `"http": true` in `service` gives the program `$DX_HTTP_URL` (`https://<dx>/api/plugin-services/<install id>/http`). dx answers it and refuses, before the Orb wakes, any request without a bearer token the program issued: store each token as the state key `http-token:<SHA-256 hex of the token>`, value `{ "path": "/mcp/grafana" }` to limit it to one path or `{}` for any; delete the key to revoke it. An accepted request reaches the program as `POST /http` `{ method, path, headers, body }` (no `Authorization`), and the program answers `{ status, headers, body }`. Replies are buffered, never streamed (at most 5 minutes and 8 MiB each), so an MCP server behind it answers each POST with one JSON reply and its GET stream with 405. The install review says the plugin has a URL reachable from the internet.
- MCP servers people configure in dx: add `"mcp": { "presets": [...] }` to a `service` with `"http": true` when the program runs MCP servers (stdio commands such as npx or uvx packages). People then add, edit, turn off, and delete them in Settings → Integrations & MCP at the install's scope; do not build a form or issue tokens for them. dx sends the program the whole list as `POST /mcp/servers` `{ servers: [{ id, name, enabled, command, args, env, secrets, install? }] }` after each change, the program reads it at start with `GET /mcp/servers` to `$DX_API`, and dx reaches each server at `$DX_HTTP_URL/mcp/<id>` with a token it issued. `secrets` maps a variable to a name in `permissions.secrets`. A preset is `{ id, name, description?, command, args?, env?, secrets?, install? }`. See `examples/plugins/local-mcp`.
- A draft does not run its service yet: keep the plugin to try one. `examples/plugins/log-watch` shows a whole plugin.

## Screens: views described as data

A plugin's screen is a JSON file that dx draws with its own parts, so it matches dx in light, dark, and on a phone. Prefer it to HTML. `examples/plugins/log-watch` shows a whole one.

1. Declare each view in `extensions["dev.dxcode"].views`, a list of at most 8: `{ "id": "dashboard", "title": "Log Watch", "file": "views/dashboard.json", "show": ["page", "panel", "card"], "icon": "lucide:chart-line" }`. Places: `page` is a tab of the plugin's app in Apps, at `/launcher/<install id>/<id>` (an old `/plugins/<plugin name>/<id>` link redirects there); `panel` is in a Thread's Views menu, beside Files and Changes; `card` shows in a message; `app` fills a Thread's main area with the chat beside it; `settings` is the install's setup (one view per plugin), the Settings tab of the plugin's app in Apps, and a card on Settings → Integrations & MCP.
2. Write the file: `{ "title": "…", "state": { …initial state }, "parts": [ … ] }`. Parts:
   - `heading`, `text`, `code`, `badge`: `text` or `bind` (a badge's `tones` maps a value to neutral, info, success, warning, or danger).
   - `stat`: `label`, `bind`, `format` (number, percent, bytes, duration in ms, money in USD, time), `change` (a path to a number), `rising` (`"bad"` when a rise is bad news), `hint` (at most 200 characters: a tooltip on the label that explains the number).
   - `table`: `bind` (a list of objects), `columns: [{ key, label, hint?, format?, tones?, secondary? }]` (`hint`, at most 200 characters, is a tooltip on the header), `rowKey`, `rowAction` (a click on the row runs it; so does the row's button).
   - `list`: `bind`, `primary`, `secondary`, `meta`, `badge`, `tones`, `itemAction`.
   - `chart`: `kind` (`line` or `bar`), `label`, `bind`, `x` (the x axis field), `series: [{ key, label }]`.
   - `log`: `bind` (strings, or `{ text, time, level }`).
   - `form`: `id`, `fields: [{ type: input|select|switch|textarea, name, label, options?, bind? }]`, `submit: { label, action }`.
   - `button`: `label`, `action`, `variant`. `tabs`: `tabs: [{ label, parts }]`. `empty`: `title`, `description`.
   - Parts dx draws from its own data, only in a view with `show: ["settings"]`: `address` with `kind` (a kind the plugin declares in `channels`), the viewer's own address for it: Connect and Remove for a kind on `account`, the number, test call, and confirm for `phone`; and `settings`, the install's settings form, shown only to people who may change the plugin. A plugin that declares channels and no `settings` view gets `{ "parts": [{ "type": "address", "kind": "<each kind>" }, { "type": "settings" }] }`.
   - Any part takes `when` or `unless` (a path): it shows only while that value is, or is not, empty. Paths are dot keys and list indexes: `stats.errors`, `rows.0.status`.
3. Actions: `{ "type": "start_thread", "prompt": "Investigate {{latest.message}}" }`; `open_thread` (`thread`); `call` (`fn`, listed in the manifest's `exports` and published with `dx.expose`, plus `args`, `result`: where its reply goes in state, and `confirm`); `open_link` (`url`; another site asks first); `copy` (`text`). Any action takes `label` (at most 40 characters), which names a table row's button and a list item's action, such as `"Filter"` or `"Open issue"`; without it they say Open, Investigate, Open Link, Copy, or Run by type. Templates read `{{path}}` from state, `{{row.field}}` in a table or list, and `{{form.name}}` in a form.
4. Keep the state current from code: `await ctx.views.set("dashboard", "stats.errors", 12)` (the path `""` replaces the whole state), and `await ctx.views.get("dashboard", "rows")`. A tool shows a view as a card under its call by returning, or spreading into its result, `ctx.views.card("dashboard")`: `return { ...summary, ...ctx.views.card("dashboard") }`. It works from any handler, tool, webhook trigger, or exposed function, and every open browser updates at once. A view's state is at most 512 KB: keep tables to the rows people look at.
5. dx checks each view file at install. A broken file is left out, and the install's skipped list names the part and field, such as `parts[0] (table "recent"): columns[0].key is missing.` Fix the file and install again.

State is drawn as text, never HTML. In a Thread shared with others, a personal plugin's buttons work only for its owner. A `call` runs as the person who clicked (`ctx.caller.userId`).

## Thread types and plugin calls

A view described as data with `show: ["app"]` is the only kind of Thread type: it draws a Thread's main area with the chat beside it. People pick it when they start a Thread, and code starts one with `ctx.threads.create({ prompt, title, type: "<plugin>/<view id>" })`.

To let other plugins call it, a plugin lists `exports: [{ name, description, input, output }]` and publishes them with `dx.expose({ name: async (args, ctx) => … })`. `input` and `output` are optional JSON Schemas in the subset events use (see [Events between plugins](#events-between-plugins)): dx refuses a call whose arguments do not fit `input` before the export runs, and an answer outside `output` still reaches the caller while dx audits it. An `input` outside the subset is refused at install; `inputSchema`, its name before 2026-12-03, is still read, and one outside the subset stays unchecked. A caller lists the callee under `permissions.plugins` and calls `await ctx.plugins.call("incident", "status", args)`. A refusal rejects with an error named `PluginCallRefused`, whose `code` is `bad-input` (the arguments do not fit `input`), `not-permitted`, `cycle` (a loop, or more than 3 deep), `not-installed`, or `not-exported`. The callee runs with its own grants and secrets, sees `ctx.calledBy.plugin`, and spends the caller's remaining time. Repository plugins neither call nor are called.

## Events between plugins

One plugin tells the others of the same workspace, or the same person, that something happened, and none imports the others. Example: Log Watch emits `alert.raised`; an on-call plugin and the Slack plugin each react.

- **Emit.** Declare each event in `extensions["dev.dxcode"].events`: `[{ "name": "alert.raised", "description": "An alert found a new issue.", "schema": { "type": "object", "required": ["alertId"], "properties": { "alertId": { "type": "string" } } } }]`. Then `await ctx.events.emit({ name: "alert.raised", data: { alertId }, key: "raised." + issueId })` answers `{ eventId, repeated }` at once. The same `key` again within 7 days is `repeated` and reaches no one. dx refuses an undeclared name (`not_granted`), data outside the schema (`bad_input`), data over 16 KB (`too_large`), and more than 600 emits an hour. A program emits with `POST $DX_API/events.emit`.
- **Schema.** A JSON Schema subset: `type`, `properties`, `required`, `items`, `enum`, `const`, `minimum`, `maximum`, `maxLength`, `maxItems`, `additionalProperties` (true or false), `description`. No `$ref` and no `pattern`; the manifest is refused otherwise.
- **Hear.** List `"subscribes": ["log-watch:alert.raised"]` and handle `dx.on("log-watch:alert.raised", async (event, ctx) => …)`. `event` is `{ id, emitter, name, key, emittedAt, data }`. A plugin with a program hears it there as `POST /events/log-watch:alert.raised`, which wakes its Orb. The emitter need not be installed yet: the subscription waits for it.
- **Who hears.** Only installs of the emitter's own principal. A workspace install's event reaches that workspace's installs, never a member's personal plugin; a personal install's reaches only its person's own plugins. A repository's plugin or a draft neither emits (`wrong_context`) nor hears.
- **Delivery.** At least once, in no set order, from dx's minute cron: within about a minute, retried with backoff up to 15 minutes apart until the handler returns, for an hour. Act once per `event.id`, such as `ctx.notifications.send({ …, key: event.id })`. A slow or failing handler costs the emitter nothing.
- **As whom.** The handler runs as its own plugin, with its own grants, no Thread, and no caller. Its `ctx.plugins.call` reaches only its own principal's installs.
- **Loops.** An emit inside a handler joins the event's chain: a plugin that already emitted in it, or a chain of 3, is refused `too_deep`.
- **dx's own events.** `thread.archived` and `thread.unarchived` are events, not hooks: list `"subscribes": ["dx:thread.archived"]` and handle `dx.on("dx:thread.archived", …)`. Each install in the Thread that subscribes hears it at least once, after the agent stopped and waiting prompts were cancelled, in the Thread as its owner, with no Orb: clean up, such as stopping a device. `event.data.threadId` names the Thread, and `event.threadId` too. A manifest that still lists them under `hooks`, and `dx.on("thread.archived", …)`, are read as the subscription.

## Icon and archived Threads

Give every plugin an icon in `extensions["dev.dxcode"]`; dx shows it on the Plugins page, view tabs, prompts, quick actions, palette rows, link chips, notices, agent modes, tool rows, and the tag on messages the plugin posts. Without one, dx draws a letter tile and the install review warns; catalogs need one.

```json
"icon": { "src": "assets/icon.svg", "dark": "assets/icon-dark.svg", "monochrome": "assets/icon-mono.svg", "background": "#0F766E" }
```

- SVG is best (dx rebuilds it from a safe allowlist); a PNG must be square and at least 128×128. Each file is at most 64 KB. `assets/icon.svg` or `assets/icon.png` alone still works as `src`.
- On dark themes dx uses `dark`, else `monochrome` (an SVG drawn in the text color with `currentColor`), else `src` on the `background` tile.
- Items take their own `icon`: `lucide:<name>` (such as `lucide:smartphone`) or a `.svg`/`.png` under `assets/`. Set it on `registerCommand`, `registerTool`, or a `views` entry.

`archivedThreads` says what the plugin shows in archived Threads:

- `"hide"` (default): nothing; its code never runs for the Thread.
- `"show"`: prompts, quick actions, commands, and link patterns stay hidden.
- `"live"`: the plugin keeps working for the archived Thread. Posts, prompts, agents, and Orb commands stay off: an archived Thread never wakes.

## Events

`dx.on(event, handler)` runs `handler(event, ctx)` for each hook the manifest lists in `permissions.hooks`. Each handler has 10 seconds (`trigger.received` 25, `job.run` and `listener.event` 5 minutes, `changes.prompt` 8 shared by all plugins); several run in order (workspace installs, then personal, then repository plugins, then by name).

| Event | When | Payload (`event`) | Handler may return |
| --- | --- | --- | --- |
| `session.start` | Once per Thread, before the agent first works in it | `{ threadId }` | nothing |
| `agent.start` | The agent starts on a delivered message | `{ threadId, message, author? }`; `author.kind` is `person`, `plugin`, `thread`, or `automation` | `{ context }`: a note the model reads before answering |
| `agent.end` | The agent answered and called no more tools | `{ threadId, toolCalls: [{ tool, isError }], continuations }` | `{ action: "continue", message }` keeps it going, at most 5 times in a row |
| `tool.call` | Before a tool call runs | `{ threadId, tool, callId, input, plugin? }`; `plugin` is set for another plugin's `ctx.$` | see below |
| `tool.result` | A tool call finished | `{ threadId, tool, callId, input, status: "done" \| "error", output?, error? }` | `{ action: "modify", output }` replaces the result |
| `trigger.received` | A webhook delivery to one of the plugin's triggers | `{ trigger: { id }, data, eventId, deliveryId, idempotencyKey, attempt }` | nothing; throwing fails the delivery |
| `trigger.request` | A request to one of the plugin's direct triggers (`triggers` in the manifest). No Thread, 25 seconds | `{ trigger: { id, name }, method, url, path, query, headers, body }` | `{ status, headers, body }`: the caller's response; nothing is a 404 |
| `notification.deliver` | One notification on a channel kind the plugin provides (`channels` in the manifest): urgent only on `phone`. No Thread, 25 seconds | `{ deliveryId, kind, to, urgent, test?, ask?: { choices }, message: { headline, title, body }, link }` | `{ accepted: true }`, or `{ accepted: false, error }` |
| `notification.withdraw` | The delivery's ask ended: stop asking on it. No Thread, 25 seconds | `{ deliveryId, kind, reason }` | nothing |
| `account.link` | A person pressed Connect for a kind it provides on `account`. No Thread, 20 seconds | `{ linkId, kind, person: { name }, returnUrl, expiresAt }` | `{ redirect }` (https), or `{ code, instructions }` |
| `account.unlinked` | A person removed the account this install linked. No Thread, 25 seconds | `{ kind, externalId }` | nothing |
| `conversation.reply` | A turn settled in a Thread bound to one of this install's conversations, or dx could not deliver a message from one (a kind with `receive: true` and `updates: ["reply"]`). No Thread, 25 seconds | `{ kind, conversation, threadId, replyId, outcome, text, excerpt, link }` | `{ accepted }`; anything but `true` is sent again later, for an hour |
| `conversation.places` | Settings lists the rows of a `list` setting whose `places` names a kind with `receive: true`, such as the channels the bot is in. No Thread, 25 seconds | `{ kind }` | `{ places: [{ id, name, private? }] }`: the places the plugin knows, at most 500 |
| `ask.answered` | Someone answered an ask the plugin opened (`permissions.notifications`). No Thread, 5 minutes | `{ ask, threadId, userId, choice, channel, at }` | nothing |
| `ask.deadline` | The deadline it set on one of its asks passed unanswered. No Thread, 5 minutes | `{ ask, threadId, deadline }` | nothing |
| `ask.expired` | One of its asks reached 24 hours unanswered. No Thread, 5 minutes | `{ ask, threadId, expiresAt }` | nothing |
| `notification.outcome` | A channel reported how a delivery of one of its asks ended. No Thread, 5 minutes | `{ ask, notificationId, userId, channel, outcome, at }` | nothing |
| `job.run` | A manifest schedule is due, for a plugin with no `service`. No Thread, 5 minutes | `{ name, scheduledAt }` | nothing |
| `listener.event` | A message arrived on a manifest listener's `url`. No Thread, one at a time, 5 minutes | `{ name, data }` | nothing |
| `timer.fired` | One of its own timers (`ctx.timers.set`) is due, for a plugin with no `service`. No Thread, 5 minutes; a throw tries it again later | `{ timer, data, dueAt, late, attempt }` | nothing |
| `changes.prompt` | The Changes pane builds its ship prompt | `{ threadId, action, baseBranch?, prompt }` | `{ prompt }` replaces it (at most 10,000 characters, 8 s for all plugins). Storage-only: its `ctx` has only storage, settings, and log, and any other operation is refused `wrong_context`, whatever the manifest grants |

`tool.call` decides whether a call runs. Return nothing or `{ action: "allow" }` to let it run; `{ action: "reject-and-continue", message }` to skip it and tell the agent why; `{ action: "modify", input }` to run it with a new input; `{ action: "synthesize", output }` to skip it and return `output` as its result. The first handler that does not allow wins, and a handler that throws or times out rejects the call. Tool names are what the model sees: `shell_command`, `edit_file`, `create_file`, and so on (`Bash`, `Edit`, `Write` in Claude Code mode), so match both when it matters.

In Claude Code mode, Claude Code's own tools (`Bash`, `Edit`, `Write`, …) reach `tool.call` and `tool.result` through Claude Code's hooks, with two differences. A `synthesize` cannot hand Claude a result for a call Claude Code did not run: the call is denied and Claude reads `output` as the reason. `tool.result` sees `Bash`'s output as text (stdout, then stderr), as `shell_command`'s; a `modify` becomes the text Claude reads as stdout.

```js
// Turns a force push into --force-with-lease, which refuses to overwrite
// commits it has not seen. -f, --force, and +branch all force a push.
dx.on("tool.call", (event) => {
  if (event.tool !== "shell_command" && event.tool !== "Bash") return;
  const command = String(event.input.command ?? "");
  if (!/\bgit\s+push\b/.test(command) || command.includes("--force-with-lease")) return;
  const forced = /\s(?:-f|--force)(?=\s|$)|\s\+\S/.test(command);
  if (!forced) return;
  const safer = command.replace(/\s(?:-f|--force)(?=\s|$)/g, " --force-with-lease");
  return /\s\+\S/.test(safer)
    ? { action: "reject-and-continue", message: "Force pushes with +branch are blocked; use --force-with-lease." }
    : { action: "modify", input: { ...event.input, command: safer } };
});
```

A pattern check like this catches mistakes, not someone set on getting around it: a command can reach the same effect another way (a script, an alias, `bash -c`). Never present such a hook as a security boundary.

## Schedules, listeners, state, and Threads

A plugin's background work runs its function code inside dx, with no Orb and no Thread, as the install's person (a workspace install's installer). The same contract reaches a `service` (a program on a plugin Orb) over `DX_API`, so code can move to a service and keep its state, its Threads, and its identity. A plugin with no `service` never starts an Orb.

```json
"dev.dxcode": {
  "apiVersion": 1,
  "entry": "dev.dxcode/index.js",
  "schedules": [{ "name": "check-ci", "every": "5m" }],
  "listeners": [{ "name": "deploys", "url": "wss://events.example.com/deploys" }],
  "permissions": { "network": ["api.github.com", "events.example.com"], "secrets": ["GITHUB_TOKEN"], "threads": ["create", "post"] }
}
```

```js
dx.on("job.run", async ({ name, scheduledAt }, ctx) => {
  const failing = await failingChecks(ctx);
  if (failing.length === 0) return;
  const { threadId, created } = await ctx.threads.open({ key: "ci-red", title: "CI is red", prompt: `These checks fail: ${failing.join(", ")}. Find out why.` });
  if (!created) await ctx.threads.post(threadId, `Still failing at ${scheduledAt}.`);
});
dx.on("listener.event", async ({ name, data }, ctx) => {
  await ctx.storage.set("last-deploy", data);
});
```

- `schedules`: `every` (1m to 30d) or five-field UTC `cron`. Each occurrence sends `job.run`; a missed one runs once. Each run has 5 minutes. Declaring schedules grants the event: no need to list `job.run` in `hooks`.
- `listeners` with `url`: dx keeps a `wss://` WebSocket or `https://` server-sent event stream open on a host `permissions.network` lists, refuses redirects, reconnects with a backoff, and sends each message as `listener.event` (JSON when it parses), one at a time, at most 100 waiting. A listener with `run` (a command) needs a `service`.
- `ctx.storage` is the install's state: the store a service reads with `/state`.
- `ctx.threads.open({ key, prompt, title, projectId })` opens a Thread as the install's person; with `key`, the Thread already open for it comes back (`created: false`), so a repeated alert opens one Thread. At most 20 new Threads an hour. `ctx.threads.post(threadId, text, { wake })` adds a note to a Thread it opened, or with `wake: true` and the `post` grant, a message the agent answers.
- `ctx.identity.token(audience, ttlSeconds)` returns an OIDC token whose subject names the install, for a cloud that trusts dx (see the using-workload-identity skill).
- These three exist for a personal or workspace install, never for a plugin a repository carries.
- Calling a public API from a schedule or listener: dx's servers share addresses, so APIs that rate-limit anonymous callers by address refuse them. GitHub's REST API answers 403 without a token, so a GitHub watcher must declare `"secrets": ["GITHUB_TOKEN"]` and send `authorization: Bearer <token>` from `ctx.secrets.get("GITHUB_TOKEN")`; tell the owner to add that secret if it's missing.
- `ctx.timers.set({ timer, at, data })` sets a timer of the install for one moment (`at` is milliseconds since 1970, `Date.now()` plus a delay); setting the same `timer` again replaces it, and `ctx.timers.cancel({ timer })` drops it. List `timer.fired` in `permissions.hooks` (a plugin whose only code is a program may too): without it there is no `ctx.timers`, and a program's `POST $DX_API/timers.set` is refused `not_granted`, since nothing would hear the timer. When it is due, dx sends `timer.fired` with its `data`, or `POST /timers/<timer>` to a service. At most 600 `timers.set` calls an hour per install (`rate_limited` past that). At least once: a handler that throws is tried again after 1, 2, 4, 8, then 15 minutes, and after the deployment's give-up time (60 minutes by default) the timer is kept as `failed`, never dropped; `ctx.timers.list({ state: "failed" })` reads it with its last error, and the plugin sets it again or cancels it. `late: true` means it fires well after `dueAt` (the install was off, or earlier tries failed): decide whether it still matters. Use a timer for one moment set at run time (escalate in 10 minutes), a schedule for a fixed rhythm.
- How many timers an install may hold (256), keep as failed (64), and how far ahead it may set one (30 days) are the deployment's guards, which an operator can raise; a refusal names the setting.
- Turning the plugin off stops its schedules and closes its listeners; turning it on starts them again within a minute. Timers survive off and on: one that came due while off fires within a minute of turning it on, with `late: true`. Removing the plugin deletes its timers.
- `ctx.files` keeps files in the install's own folder, for a manifest with `"permissions": { "files": true }`: `put({ key, name, mediaType, content })` (content a `Uint8Array`, `ArrayBuffer`, `Blob`, or string; the same key with the same bytes again answers `repeated: true`, other bytes `conflict`), `get({ id })` or `get({ key })` (then `await read.text()` or `read.bytes()`), `list({ prefix, cursor })`, `delete`, `putMany({ files })` (answered per entry, never all or nothing), and `deleteMany({ keys })` or `({ prefix, cursor })`. Each file has a `url` on dx's origin that anyone the install runs for opens signed in (`?download=1` downloads it), so post it in a Thread or show it on a screen. With `scope: "person"` a file goes to the own area of the person who asked for the call (their own message to the agent, a button they pressed, their upload with `scope=person`): only they open it, and it is deleted when they leave the workspace; a schedule, timer, webhook, hook, command, another plugin's call, or program gets `wrong_context` for it, and so does an install that does not run for that person (someone else's personal plugin in a shared Thread). `list({ scope: "person" })` lists only their own files; its `usage` is the whole install's. A file is at most 25 MiB from function code (6 MiB on OpenOrange) and 512 KiB from a program or QuickJS, which send `contentBase64`; an install holds 1 GiB and 10,000 files by default, guards an operator can raise. `"files": { "uploads": true }` also lets people upload from the plugin's screen: `POST /v1/plugins/<installId>/files?key=upload/<key>&name=<name>` with the bytes, `Content-Type`, and `X-Dx-Sha256`. Removing the plugin deletes its files; turning it off or updating it keeps them.

## A plugin's own objects and their timers

An object is a class the plugin exports that dx runs as a Durable Object, one instance per name, each with its own SQLite (`this.ctx.storage.sql`). Use one when state belongs to one thing (a room, an incident) and must change one call at a time. Only dx on Cloudflare runs objects; elsewhere an install that declares them is refused, saying why. A draft (`dxd plugin load`) runs its functions but no objects.

- Declare each in `extensions["dev.dxcode"].objects`: `{ name, export, access, methods: [{ name, web?, writes?, input? }] }`. `access` is `thread` (the instance name is a Thread id the install runs in), `install` (any name; only the plugin's own code creates one), or `server` (no person reaches it). A method a screen may call says `web: true` and whether it `writes`; a View-only viewer cannot call one that writes.
- The class extends `PluginObject` from `@dxcode/plugin`. Function code calls it with `ctx.objects.call({ object, name, method, args })`; the method gets `(args, call)`, where `call.via` is `server` or `screen` and a screen's `call.caller` is `{ ref, name, handle }`.
- An object never sets its own alarm: `this.ctx.storage.setAlarm` is refused `wrong_context`. It uses `this.dx.timers.set({ timer, at, data })`, `cancel({ timer })`, and `list({ state })`, which name this instance only. When a timer is due, dx calls the class's `onTimer({ timer, data, dueAt, late, attempt })` on the install's current code, with the instance's data. `onTimer` may set the next timer itself, such as a reminder that repeats.
- Function code sets an instance's timer with `ctx.timers.set({ object, name, timer, at, data })`; the first one creates the instance. `ctx.timers.list` and `cancel` with `object` and `name` also reach an instance whose class a later version dropped.
- `onTimer` runs at least once. One that throws is tried again on the install timers' backoff and, after the give-up time, kept as `failed` with its error for `this.dx.timers.list({ state: "failed" })`. While the plugin is off, or a version no longer declares the object, the timer waits with its data and fires once that changes, with `late: true` if it is well past due.
- An instance holds at most 64 pending timers (the deployment's `timers.perObject`), beside the install's own 256.
- `objects.delete({ object, name })` destroys an instance with its data and timers; removing the plugin destroys them all.

## Webhooks (`trigger.received`)

A webhook lets another service start work in dx: a deploy finished, a form was filled in, an alert fired. The handler runs before any Thread exists, as the person who created the trigger, so `ctx` has no `thread`, `ui`, or `$`; it starts Threads with `ctx.threads.create`.

`plugin.json` permissions: `"hooks": ["trigger.received"]` and `"threads": ["create"]`, plus any `network` and `secrets` the handler itself uses.

```js
/** @param {import("@dxcode/plugin").PluginAPI} dx */
export default function (dx) {
  dx.on("trigger.received", async (event, ctx) => {
    const data = /** @type {{ service?: string, status?: string, url?: string }} */ (event.data ?? {});
    if (typeof data.service !== "string") return; // not a payload this handles
    await ctx.threads.create({
      title: `Deploy ${data.status ?? "update"}: ${data.service ?? "unknown"}`,
      prompt: `A deploy webhook arrived.\n\nService: ${data.service}\nStatus: ${data.status}\nLogs: ${data.url}\n\nSummarize what happened and what to check next.`,
    });
  });
}
```

- `ctx.threads.create({ prompt, title?, projectId? })` starts at most five Threads per delivery, in the trigger owner's account; without `projectId` the Thread has no Project.
- Validate `event.data` yourself: it is whatever the sender posted. Never put its text into a shell command.
- Each delivery runs once: a handler that throws, or runs past 25 seconds, fails it for good, with no retry. Keep the handler short (start a Thread for the real work), and catch errors you can recover from. dx already drops a repeated event ID or idempotency key, so the handler needs no dedupe of its own.

The person connects it, since the URL is a credential: after install, Settings → Triggers → Create trigger, pick the plugin, choose a Signing secret (one of their secrets) or None, and copy the webhook URL. Tell them these steps; you cannot create the trigger. A sender then posts:

```
POST <webhook URL>
content-type: application/json
x-dx-timestamp: <unix seconds or milliseconds, within 5 minutes of now>
x-dx-event-id: <the sender's event ID: letters, digits, . _ : -, at most 128>
x-dx-idempotency-key: <the same kind of ID; a repeat is accepted once>
x-dx-signature: sha256=<hex>      # only when the trigger has a signing secret

{"event": "trigger.received", "data": { ... }}
```

- The body is JSON with exactly `event` and `data`, at most 64 KiB; at most 60 events a minute per trigger.
- The signature is HMAC-SHA256, keyed with the secret's value, over `<timestamp>.<event id>.<idempotency key>.` followed by the raw body, as lowercase hex. A trigger with a signing secret refuses an unsigned or wrongly signed request (403).
- To test without the sender, give the person this to run with their URL, and `SECRET` set to the signing secret's value (leave it empty for a trigger with None):

```sh
TS=$(date +%s); ID="test-$TS"
BODY='{"event":"trigger.received","data":{"service":"api","status":"succeeded","url":"https://example.com/logs/1"}}'
SIG=$([ -n "$SECRET" ] && printf '%s' "$TS.$ID.$ID.$BODY" | openssl dgst -sha256 -hmac "$SECRET" | sed 's/^.* //')
curl -sS -X POST "$URL" -H 'content-type: application/json' \
  -H "x-dx-timestamp: $TS" -H "x-dx-event-id: $ID" -H "x-dx-idempotency-key: $ID" \
  ${SIG:+-H "x-dx-signature: sha256=$SIG"} -d "$BODY"
```

Each delivery and its status shows under the trigger in Settings → Triggers.

## Direct triggers (`trigger.request`): a URL the plugin answers

A webhook above is queued: dx takes the sender's event in its own format, answers 202, and delivers it later. A direct trigger is for a sender that dictates its own format or needs the answer in the response, such as a phone provider that fetches what to say when someone picks up. Declare it beside `permissions`; dx makes it when the plugin is installed (never for a draft), and it shows in Settings → Triggers with pause, resume, and New URL:

```json
"triggers": [{ "name": "calls", "delivery": "direct", "headers": ["x-vobiz-signature-v3", "x-vobiz-signature-v3-nonce"] }]
```

```js
dx.on("trigger.request", async (event, ctx) => {
  // event: { trigger: { id, name }, method, url, path, query, headers, body }
  if (!(await validSignature(event, ctx))) return { status: 403, body: "bad signature" };
  return { status: 200, headers: { "content-type": "text/xml" }, body: "<Response>…</Response>" };
});
// Where the code hands its URL to the sender:
const base = await ctx.triggers.url("calls"); // add a sub-path: `${base}/answer/${id}`
```

- The first handler that returns `{ status, headers, body }` answers; none is a 404. 25 seconds, as the installer, with no Thread. GET and POST, bodies are text of at most 64 KiB, a burst of 60 requests then one a second (per dx isolate).
- `url` is the public URL without the query: what a sender's signature usually covers (for one that signs the whole URL, use `` `${url}?${query}` `` when `query` is not empty). Check the sender's signature on every request, and never put secrets or personal data in the URL or sub-path; a random ID is enough.
- `headers` holds `accept`, `content-type`, `user-agent`, and the ones declared; `authorization`, cookies, and `x-dx-*` can't be declared. Replies keep only `content-type`, `cache-control`, `allow`, and `retry-after`, and dx sandboxes every reply. The one redirect allowed is `{ status: 302, headers: { location: confirmUrl } }` (or 303) to a `confirmUrl` from `ctx.accounts.complete`; any other `location` makes the reply a 502.
- The URL is a credential and changes when someone presses New URL: read it with `ctx.triggers.url` when needed, keep it out of logs. Each request's method, path, and status shows under the trigger.
- A workspace install's triggers belong to the workspace and show to its admins; they run as the installer and stop if that person leaves the workspace.

## Notifying people and phone channels

A plugin never reaches people on its own: it asks dx, which applies each person's choices, addresses, and limits.

- `permissions.notifications: true` gives `ctx.notifications.send({ threadId, to, subject, message, urgent, key })`: an alert about a Thread. A workspace install reaches its workspace's members (user ids or `@handles`) about its workspace's Threads, a personal install only its person. `urgent: true` may ring a confirmed phone; the same `key` notifies nobody twice. The answer says per person which channels tried and which could not, and why: escalate on it.
- `send({ ..., ask: { id, deadline } })` also asks them to acknowledge on every channel; the first answer wins. Pass the same `id` on every page of one incident. Handle `ask.answered`, `ask.deadline` (page the next step: escalation is the plugin's), `ask.expired`, and `notification.outcome`; they can arrive late or twice, so keep handlers idempotent and read `ctx.asks.get(id)`. `ctx.asks.answer(id)` answers for the person who pressed the plugin's own button; `ctx.asks.close(id)` stops asking.
- `"channels": [{ "kind": "slack", "title": "Slack", "address": "account" }]` declares a kind on people's linked accounts. dx draws the plugin's card on Settings → Integrations & MCP (its `settings` view, else an address per kind and its settings form); Connect there sends `account.link`; answer `{ redirect }` to the service's sign-in, or, only for a kind without `receive: true`, `{ code, instructions }` for a code the person sends the bot. When the service says who they are (usually a direct trigger it calls back), call `ctx.accounts.complete({ linkId, externalId, label })`. After a sign-in it answers `{ linked: false, confirmUrl }`: nothing is linked until the person confirms on dx's screen in the browser that pressed Connect, so redirect the browser to `confirmUrl` (`{ status: 302, headers: { location: confirmUrl } }`) and never show it on a page; `returnUrl` is for a failed or cancelled sign-in. After a code it answers `{ linked: true, kind }`; the bot's message must name the dx account (`person.name`) before you call it. A plugin cannot bind the browser itself; dx's confirm step does. `externalId` (`"T1:U42"`) is unique per kind and is the `to` of each `notification.deliver`, urgent or not: people turn such a kind on per topic. `account.unlinked { kind, externalId }` means forget it.
- `"receive": true` on a kind on `account` brings messages in: call `ctx.conversations.receive({ kind, conversation, from, text, key, place, start, projectId, projectName })` for each message the service sends (usually on a direct trigger). `from` is the sender's identity as linked; `key` names the outside message, not the event, so retries repeat nothing; `start` (an @dx mention) opens a Thread the sender owns, and later messages in the conversation go into it as them. `place: "channel"` through a workspace install shares that Thread with the workspace for Contribute, so other linked members post as themselves; `"direct"` opens it shared with no one; either way, whoever holds Contribute on it, as its owner may share it in dx, writes into it. Answers `{ threadId, url, created, repeated }`, `{ accepted: "pending" }` (another person's message while the Thread is still opening), `{ ignored: "not_bound" }`, or `{ declined }` (`sender_not_linked` with `linkUrl` to show the sender, `thread_closed` with `url`, `sender_not_allowed`, `project_not_reachable`, `project_not_found` and `project_ambiguous` with `matches`). `projectName`, a Project the opening message names, wins over `projectId`; dx picks it among the Projects the install reaches that the sender may open (a `direct` message to a workspace install also among the sender's private Projects, which win a name both have), an equal name first, else names containing it, and a later message cannot change it. dx trusts `from`: verify the service's request signature before calling it.
- `"updates": ["reply"]`, required beside `"receive": true`, sends the agent's replies back: `conversation.reply` arrives with `{ kind, conversation, threadId, replyId, outcome, reason?, text, excerpt, link }` for each settled turn that a message from the conversation woke or joined (`outcome` `completed`, `failed`, or `aborted`; `failed` also when dx could not deliver a message it accepted, with a closed `reason` and a fixed sentence as `text`). Post it in the conversation and answer `{ accepted: true }` (to post nothing, accept and skip); otherwise dx retries for an hour. Post each `replyId` once.
- `"channels": [{ "kind": "phone" }]` (beside `permissions`) makes the plugin dx's phone-call provider. Each call reaches the code as `notification.deliver`; place it with the provider and answer `{ accepted: true }`. Report how it ended with `ctx.notifications.outcome({ deliveryId, outcome })` (`picked_up`, `voicemail`, `not_answered`, `failed`), usually from the provider's callback on a direct trigger. With `event.ask`, offer its choices ("press 1 to acknowledge") and report the pick with `ctx.notifications.respond({ deliveryId, choice })`; on `notification.withdraw`, hang up. A `test: true` delivery is the person's test call from Settings. The number is personal data: never log it.

```js
dx.on("notification.deliver", async (event, ctx) => {
  const placed = await placeCall(ctx, event.to, event.message.body, event.deliveryId);
  return placed ? { accepted: true } : { accepted: false, error: "provider_refused" };
});
```

## Calling a model API with a key

For an OpenAI-compatible chat API (OpenAI, OpenRouter, Groq, Together, Workers AI), grant its host and the key's secret, and send:

```js
const response = await ctx.fetch("https://api.openai.com/v1/chat/completions", {
  method: "POST",
  headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
  body: JSON.stringify({ model, messages: [{ role: "user", content: input.prompt }] }),
});
const data = await response.json();
return data.choices?.[0]?.message?.content ?? JSON.stringify(data).slice(0, 2000);
```

Workers AI's OpenAI-compatible endpoint is `https://api.cloudflare.com/client/v4/accounts/<account id>/ai/v1/chat/completions`; put the account ID in a plugin setting or ask for it.

## Agents and models

- `ctx.ai.generate({ prompt, system, maxTokens, model, reasoningEffort })` answers with text; `model` must be in `models`. A `claude-code/...` model is refused: a Claude plan serves only Claude Code.
- `dx.createAgent({ name, description, instructions, model, reasoningEffort, tools, display })` defines an agent while the plugin starts. It runs as a dx Thread: `instructions` join dx's prompt, `model` (in `models`) is the Thread's model, and `tools` is `"all"`, a list of tool names, or `{ include, exclude }` (a trailing `*` matches a prefix). List dx and Claude Code names both (`edit_file` and `Edit`) to cover both modes.
- `agent.run(message, { timeoutMs })`, inside a tool, command, or handler, starts a child Thread running the agent and resolves `{ threadId, text }` once it answers. The calling tool's time limit pauses while it waits. A Thread another Thread started as an agent cannot start more agent Threads.
- `dx.registerAgentMode({ key, agent: agent.definition })` lists the agent as a mode people and the main agent (`create_thread` with `agent_mode: "plugin:<plugin>/<key>"`) start Threads in. Declare each key beside `permissions`: `"agentModes": [{ "key": "reviewer", "label": "Reviewer", "description": "…", "color": "#7c3aed" }]`.
- `manage_dx` `plugins docs` with `query: "createAgent"` returns the full agent types.

## Skills and MCP servers in a plugin

- `skills/<name>/SKILL.md`: frontmatter `name` (kebab-case, matching the folder) and `description`, then Markdown instructions. See the building-skills skill.
- `mcp.json`: `{ "mcpServers": { "<name>": { "url": "https://…/mcp" } } }`. A server needing sign-in is signed into from Settings after install.

## Settings

Values the owner sets after install go in `"settings": [{ "key": "account", "label": "Account ID", "type": "string", "required": true }]` beside `permissions`; code reads them with `await ctx.settings.get()`. A type is `string`, `number`, `boolean`, or `project`: Settings offers a `project` setting the Projects the install reaches (a workspace install, its workspace's), and the code reads the Project's id, or nothing once that Project is deleted, so pass it on as `projectId` when opening a Thread. A `project` setting takes no default. A `list` setting holds a value per place of a kind the plugin receives, with typed columns: `{ "key": "channels", "label": "Channels", "type": "list", "places": "slack", "columns": [{ "key": "project", "label": "Project", "type": "project" }, { "key": "connect", "label": "Slack Connect", "type": "boolean" }] }`. Settings asks the plugin for the rows with `conversation.places` (dx grants it for a list setting) and the code reads `{ C0123: { project: "prj_…", connect: true } }`, each Project the install no longer reaches left out. Never put a secret in a setting: use `secrets`.

## Try it as a draft

A draft is a plugin folder loaded into this Thread only. It runs in this Thread's Orb with the powers the Orb already has, needs no card, and no other Thread sees it.

```sh
dxd plugin load ~/plugins/release-notes   # loaded release-notes (draft, this Thread): 1 tool: release_notes
dxd plugin logs release-notes             # what its code printed, and why it stopped
dxd plugin reload release-notes           # after an edit; prints what loaded
dxd plugin unload release-notes
dxd plugin list
```

- Its tools are yours from your next tool call: call `release_notes` directly, as a tool, the way you call `shell_command`. It is not a module, so code you run cannot import or call it. In Claude Code, a tool loaded during this turn may be missing from your tool list until Claude Code refreshes it; call it through `plugin_tool` with `plugin`, `tool`, and `args` meanwhile.
- When a call fails, read the error, then `dxd plugin logs <name>` (add `--follow` to watch). `console.log` and `ctx.log` both land there. Fix the files and `dxd plugin reload <name>`. A reload whose code fails to start keeps the version loaded before and says why.
- The draft's code runs under Node from its folder, so `node_modules` there works and TypeScript loads. Installed, the same `entry` runs inside dx with no Node modules or file system: keep only what the plugin API and `fetch` give it, or move Node-only work to a `host.orb` entry.
- What a draft cannot do: read a secret this Thread's commands do not receive (the load is refused and names the secret; request it with `manage_dx` `secrets request`, then load again), use `ctx.storage` (write a file in its folder), install `binaries` (install them in the Orb yourself), or run schedules, listeners, or a service. It acts in every turn in its Thread, a contributor's too, and loads nowhere the workspace keeps plugins out of Thread Orbs.
- Its `tool.call` handlers run before installed plugins' handlers, so an installed gate still decides last.
- A draft's views (see [Screens](#screens-views-described-as-data)) show as panels in this Thread only, under Views. `dxd plugin load` checks each view file and prints what is wrong in it, such as `note: … parts[0] (stat "Count"): bind is missing.`; `ctx.views.set` from the draft's code moves the panel, and a reload keeps its state.
- A draft whose code is a `host.orb` entry needs `permissions.shell: true`, as installed Orb code does; without it the load is refused.
- People in the Thread see a note each time a draft loads, reloads, or unloads, with what it adds.
- A draft with the same name as an installed plugin replaces it in this Thread, so you can rework an installed plugin as a draft and keep it with `update`.

## Verify after install

Check the kept plugin before you report it done:

1. `manage_dx` `plugins list` shows it `enabled`, with the permissions you meant.
2. Call its tool, command, or event in this Thread once more: the installed version runs now, inside dx, so a call that worked as a draft and fails here means it relied on Node or the Orb. Read the error, fix the files, and `update`.
3. For a webhook, the person creates the trigger and runs the `curl` above; then Settings → Triggers shows the delivery as Delivered and the Thread it started appears in their list. Failed shows only a short reason; the handler's own error is in the plugin's log (`ctx.log`), so log what the handler is about to do.
4. Tell the owner what you checked and how to use it.
