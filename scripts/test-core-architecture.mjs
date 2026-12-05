import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const script = join(
  dirname(fileURLToPath(import.meta.url)),
  "check-core-architecture.mjs",
);
const root = mkdtempSync(join(tmpdir(), "dx-core-architecture-"));
const baseline = join(root, "baseline.json");

const write = (path, source) => {
  const target = join(root, "apps/core/src", path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, source);
};
const remove = (path) => rmSync(join(root, "apps/core/src", path));
const writeMigration = (name, sql) => {
  const target = join(root, "apps/core/migrations", name);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, sql);
};
const check = (...flags) => {
  const result = spawnSync(
    process.execPath,
    [script, "--root", root, "--baseline", baseline, ...flags],
    { encoding: "utf8" },
  );
  return { status: result.status, output: result.stdout + result.stderr };
};
const counts = () => JSON.parse(readFileSync(baseline, "utf8"));
/** The baseline's counts without its list of modules. */
const countsOnly = () => {
  const { "entry-modules": _, "folders-without-entry": __, ...only } = counts();
  return only;
};

// One violation of each count, written to a fixture Core: its file, its
// source, and the baseline entry it raises when that is not the file.
const violations = {
  "route-calls": [
    "automations/wake.ts",
    `import { ownerRequest } from "../threads/owner-request.js";
export const wake = (context) => ownerRequest(context, "POST", "/v1/threads");`,
  ],
  "harness-by-model-id": [
    "spaces/agent-model.ts",
    `import { isClaudeCodeModel } from "@dx/domain";
export const harness = (model) => (isClaudeCodeModel(model) ? "claude" : "dx");`,
  ],
  "provider-names": [
    "automations/subscriptions.ts",
    `export const subscribe = (repository) => ({ provider: "github", repository });`,
  ],
  "channel-names": ["notifications/kinds.ts", `export const kind = "slack";`],
  "plugin-names": [
    "spaces/plugin-check.ts",
    `export const isLogWatch = (install) => install.name === "log-watch";`,
  ],
  "entry-bypass": [
    "mail/send.ts",
    `import { template } from "../email/templates.js";
export const send = () => template;`,
    "apps/core/src/mail/send.ts > apps/core/src/email",
  ],
  // threads/agent-tools.ts already imports email/sender.ts.
  "import-cycle": [
    "email/thread-link.ts",
    `import { ownerRequest } from "../threads/owner-request.js";
export const request = ownerRequest;`,
    "apps/core/src/email",
  ],
  // threads/store.ts already writes threads.
  "table-writes-outside-owner": [
    "projects/deletion.ts",
    `export const removeThreads = (db, id) =>
  db.prepare("DELETE FROM threads WHERE project_id = ?").bind(id).run();`,
    "threads",
  ],
  "bindings-parameter": [
    "orb-metrics/sweep.ts",
    `import type { Bindings as Env } from "../http/types.js";
export const sweep = async ({ DB }: Readonly<Env>) => DB;`,
  ],
  "service-built-outside-entry": [
    "mail/deliver.ts",
    `import { Threads } from "../threads/threads.js";
export const deliver = (env) => Threads.fromEnv(env);`,
  ],
  "unread-plugin-limits": [
    "../../../packages/plugin-api/src/limits.ts",
    `export const PLUGIN_LIMITS = { "storage.list": { keys: 1_000 } } as const;`,
    "storage.list.keys",
  ],
  "plugin-limit-literals": [
    "plugins/worker-host/shell.ts",
    `import { PLUGIN_OPERATIONS } from "@dxcode/plugin-api";
export const exec = PLUGIN_OPERATIONS.exec;
export const cwdOf = (cwd) => (cwd.length > 512 ? undefined : cwd);`,
  ],
  "folders-without-entry": [
    "billing-export/start.ts",
    `export const start = 1;`,
    "apps/core/src/billing-export",
  ],
  "limit-text-literals": [
    "../../../packages/plugin-api/src/hooks.ts",
    `const LIMIT = 300;
export const read = \`Up to \${LIMIT} characters.\`;
export const connect = "Answer within 20 seconds.";`,
    "packages/plugin-api/src/hooks.ts",
  ],
  "worker-env-imports": [
    "spaces/worker-env.ts",
    `import * as workers from "cloudflare:workers";
export const db = () => workers.env.DB;`,
  ],
  "tool-name-literals": [
    "spaces/kept-tools.ts",
    `export const kept = new Set(["create_thread", "post"]);`,
  ],
  // settings/members/membership-sql.ts exports activeMemberSql.
  "sql-exports-outside-owner": [
    "mail/members.ts",
    `import { activeMemberSql } from "../settings/members/membership-sql.js";
export const members = activeMemberSql("m.workspace_id", "?1");`,
  ],
  "worker-platform-imports": [
    "mail/later.ts",
    `import { waitUntil } from "cloudflare:workers";
export const later = (work) => waitUntil(work);`,
  ],
};
const named = (path, entry) => entry ?? `apps/core/src/${path}`;

try {
  // plugin-names reads each example plugin's name.
  const example = join(root, "examples", "plugins", "log-watch", "plugin.json");
  mkdirSync(dirname(example), { recursive: true });
  writeFileSync(example, JSON.stringify({ name: "com.example.log-watch" }));
  const catalog = join(root, "packages/domain/src/agent-tools/catalog.ts");
  mkdirSync(dirname(catalog), { recursive: true });
  writeFileSync(
    catalog,
    `export const AGENT_TOOLS = {
  create_thread: { space: "kept" },
  post: { space: "own" },
} as const satisfies Record<string, object>;`,
  );
  // A tool's own name, an agentTool() argument, and a name with no
  // underscore do not count.
  write(
    "threads/thread-tools.ts",
    `import { agentTool } from "@dx/domain";
export const tool = { name: "create_thread", post: "post" };
export const named = agentTool("create_thread");`,
  );
  write(
    "threads/owner-request.ts",
    `export const ownerRequest = async () => ({});`,
  );
  write(
    "settings/members/membership-sql.ts",
    `export const activeMemberSql = (workspace, user) => \`EXISTS (SELECT 1 FROM member WHERE member.organizationId = \${workspace} AND member.userId = \${user})\`;`,
  );
  // Every folder a later fixture writes into exists from the start, so
  // folders-without-entry measures the same folders throughout.
  for (const folder of [
    "app-tools",
    "automations",
    "billing",
    "claude-code",
    "dev",
    "execution",
    "mail",
    "notifications",
    "plugins",
    "projects",
    "search",
    "source-control",
    "spaces",
    "threads",
  ])
    write(`${folder}/fixture-folder.ts`, `export {};`);
  // The contracts CONTRACTS lists, taking values only.
  const contracts = () => {
    write(
      "source-control/provider.ts",
      `export interface SourceControlProvider { readonly threadId: string }`,
    );
    write(
      "source-control/token-renewal.ts",
      `export interface ProviderTokenRenewal {
  readonly due: (scheduledTime: number) => Promise<readonly string[]>;
}`,
    );
  };
  contracts();
  write("email/sender.ts", `export { template } from "./templates.js";`);
  write("email/templates.ts", `export const template = "";`);
  // Code the counts must not see.
  write(
    "plugins/code/bundled.ts",
    `// log-watch in a comment, and dx's own bundled plugins, do not count.
export const bundled = ["log-watch", "huddles"];`,
  );
  write(
    "source-control/github/app.ts",
    `export const githubApp = "github"; // The owner names its providers.`,
  );
  write("claude-code/provider.ts", `export const id = "claude-code";`);
  write(
    "threads/agent-tools.ts",
    `import { ownerRequest as requestAsOwner } from "./owner-request.js";
import { send } from "../email/sender.js";
// GitHub, E2B, and Slack named in a comment do not count.
export const copilot = "github-copilot";
export const logger = ["dx", "claude-code"];
const ownerRequest = (context, path) => requestAsOwner(context, "GET", path);
export const tools = { send, list: (context) => ownerRequest(context, "/v1/threads") };`,
  );
  write(
    "shell/routes.ts",
    `import { Hono } from "hono";
import { inheritRequestServices } from "../http/request-services.js";
import { threadRoutes } from "../threads/routes.js";
const parts = new Hono();
parts.use((context, next) => { inheritRequestServices(parent, context); return next(); });
parts.route("/v1/threads", threadRoutes);
export const read = (path) => parts.fetch(new Request(path));`,
  );
  writeMigration(
    "0001_initial.sql",
    `CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT, project_id TEXT);
CREATE TABLE IF NOT EXISTS "thread_draft" (thread_id TEXT);`,
  );
  write(
    "threads/store.ts",
    `export const rename = (db, id, title) =>
  db.prepare("UPDATE threads SET title = ? WHERE id = ?").bind(title, id).run();
export const saveDraft = (sql, id) =>
  sql\`insert or replace into "thread_draft" (thread_id) values (\${id})\`;`,
  );
  write(
    "spaces/drafts.ts",
    `// Comments and type-only imports do not count: DELETE FROM thread_draft.
import type { rename } from "../threads/store.js";
import { type saveDraft } from "../threads/store.js";
export type Draft = typeof rename | typeof saveDraft;
export const note = "Update status set to done, and delete from history.";
export const clear = (db) => db.prepare("DELETE FROM space_draft").run();`,
  );
  write(
    "threads/space-link.ts",
    `import { note } from "../spaces/drafts.js";
export const spaceNote = note;`,
  );
  write(
    "execution/read.ts",
    `import type { Bindings } from "../http/types.js";
// A type, a record field, and a Pick are not a function taking Bindings.
export type Sweep = (env: Bindings) => void;
export interface Host { readonly env: Bindings }
export const read = (env: Pick<Bindings, "DB">) => env.DB;`,
  );
  write(
    "threads/agent-tools.test.ts",
    `import { ownerRequest } from "./owner-request.js"; ownerRequest({}, "GET", "/v1/github");`,
  );

  assert.equal(check("--update").status, 0, "--update writes the baseline");
  assert.deepEqual(
    countsOnly(),
    {
      "route-calls": {
        "apps/core/src/shell/routes.ts": 1,
        "apps/core/src/threads/agent-tools.ts": 1,
      },
      "harness-by-model-id": {},
      "provider-names": {},
      "plugin-names": {},
      "channel-names": {},
      "entry-bypass": {},
      "import-cycle": {},
      "table-writes-outside-owner": {},
      "bindings-parameter": {},
      "tool-name-literals": {},
      "contract-handles": {},
      "inner-app-services": {},
      "owned-table-writes": {},
      "limit-text-literals": {},
      "worker-env-imports": {},
      "service-built-outside-entry": {},
      "unread-plugin-limits": {},
      "plugin-limit-literals": {},
      "sql-exports-outside-owner": {},
      "install-secret-reach": {},
      "audit-action-literals": {},
      "source-control-thread-reads": {},
      "agent-newest-requester": {},
      "queued-drops-outside-owner": {},
      "worker-platform-imports": {},
      "plugin-guard-readers": {},
      "install-timer-deletes": {},
      "plugin-files-prefix": {},
      "object-facets": {},
    },
    "A mounted Hono app's fetch and a wrapper's callers count; its forwarding call, comments (Slack in one), owners, tests, Copilot, logger names, type-only cycles, one folder's writes, SQL-like prose, and Bindings in types or a Pick do not",
  );
  assert.equal(check().status, 0, "An unchanged tree passes");

  for (const [key, [path, source, entry]] of Object.entries(violations)) {
    write(path, source);
    const risen = check();
    assert.equal(risen.status, 1, `A new ${key} violation fails`);
    assert.match(risen.output, new RegExp(`- ${key}: \\d+, baseline allows`));
    assert.match(
      risen.output,
      new RegExp(`${named(path, entry)}: 1 \\(baseline 0\\)`),
      `${key} names the file, folder, or table that rose`,
    );
    assert.equal(
      check("--update").status,
      1,
      `--update refuses to raise ${key}`,
    );
    remove(path);
  }

  // Start from a baseline that holds one of each, then remove them.
  const modules = counts()["entry-modules"];
  for (const [path, source] of Object.values(violations)) write(path, source);
  // The folders the violations' files bring, measured as they stand.
  rmSync(baseline);
  check("--update");
  const withoutEntry = counts()["folders-without-entry"];
  writeFileSync(
    baseline,
    JSON.stringify({
      "route-calls": {
        "apps/core/src/automations/wake.ts": 1,
        "apps/core/src/shell/routes.ts": 1,
        "apps/core/src/threads/agent-tools.ts": 1,
      },
      "harness-by-model-id": { "apps/core/src/spaces/agent-model.ts": 1 },
      "provider-names": { "apps/core/src/automations/subscriptions.ts": 1 },
      "plugin-names": { "apps/core/src/spaces/plugin-check.ts": 1 },
      "channel-names": { "apps/core/src/notifications/kinds.ts": 1 },
      "entry-bypass": {
        "apps/core/src/mail/send.ts > apps/core/src/email": 1,
      },
      "import-cycle": {
        "apps/core/src/email": 1,
        "apps/core/src/threads": 1,
      },
      "table-writes-outside-owner": { threads: 1 },
      "bindings-parameter": { "apps/core/src/orb-metrics/sweep.ts": 1 },
      "tool-name-literals": { "apps/core/src/spaces/kept-tools.ts": 1 },
      "service-built-outside-entry": { "apps/core/src/mail/deliver.ts": 1 },
      "entry-modules": modules,
      "folders-without-entry": withoutEntry,
      "limit-text-literals": { "packages/plugin-api/src/hooks.ts": 1 },
      "worker-env-imports": { "apps/core/src/spaces/worker-env.ts": 1 },
      "unread-plugin-limits": { "storage.list.keys": 1 },
      "plugin-limit-literals": {
        "apps/core/src/plugins/worker-host/shell.ts": 1,
      },
      "sql-exports-outside-owner": { "apps/core/src/mail/members.ts": 1 },
      "install-secret-reach": {},
      "audit-action-literals": {},
      "source-control-thread-reads": {},
      "agent-newest-requester": {},
      "queued-drops-outside-owner": {},
      "worker-platform-imports": { "apps/core/src/mail/later.ts": 1 },
    }),
  );
  assert.equal(check().status, 0, "The baseline allows today's violations");
  for (const [key, [path, , entry]] of Object.entries(violations)) {
    remove(path);
    const lowered = check();
    assert.equal(lowered.status, 1, `A removed ${key} violation fails`);
    assert.match(lowered.output, /Lower the baseline/);
    assert.match(lowered.output, /check-core-architecture\.mjs --update/);
    assert.equal(check("--update").status, 0, `--update lowers ${key}`);
    assert.equal(
      counts()[key][named(path, entry)],
      undefined,
      `${key} baseline is lowered`,
    );
    assert.equal(check().status, 0, `The lowered ${key} baseline passes`);
  }

  // The public export ships no examples/: plugin-names is not measured
  // there, so a name neither fails nor lowers its baseline, and --update
  // keeps what the baseline holds.
  write(...violations["plugin-names"]);
  rmSync(baseline);
  assert.equal(check("--update").status, 0, "plugin-names is recorded");
  rmSync(join(root, "examples"), { recursive: true });
  write("spaces/plugin-other.ts", `export const name = "logWatch";`);
  assert.equal(check().status, 0, "Without examples/ nothing is measured");
  assert.equal(check("--update").status, 0, "--update without examples/");
  assert.deepEqual(
    counts()["plugin-names"],
    { "apps/core/src/spaces/plugin-check.ts": 1 },
    "--update keeps the baseline's plugin-names without examples/",
  );
  mkdirSync(dirname(example), { recursive: true });
  writeFileSync(example, JSON.stringify({ name: "com.example.log-watch" }));
  const measuredAgain = check();
  assert.equal(
    measuredAgain.status,
    1,
    "With examples/ the new name fails again",
  );
  assert.match(
    measuredAgain.output,
    /spaces\/plugin-other\.ts: 1 \(baseline 0\)/,
  );
  remove("spaces/plugin-other.ts");
  remove(violations["plugin-names"][0]);
  rmSync(baseline);
  check("--update");

  // Each writer beyond a table's first counts: a third folder writing a
  // shared table fails, and removing a writer lowers the count.
  const [writerPath, writerSource] = violations["table-writes-outside-owner"];
  write(writerPath, writerSource);
  rmSync(baseline);
  assert.equal(check("--update").status, 0, "A second writer is recorded");
  assert.equal(counts()["table-writes-outside-owner"].threads, 1);
  write(
    "spaces/archive.ts",
    `export const archive = (db, id) =>
  db.prepare("UPDATE threads SET title = '' WHERE id = ?").bind(id).run();`,
  );
  const third = check();
  assert.equal(third.status, 1, "A third writer of a shared table fails");
  assert.match(
    third.output,
    /- table-writes-outside-owner: 2, baseline allows 1/,
  );
  assert.match(third.output, /threads: 2 \(baseline 1\)/);
  assert.equal(check("--update").status, 1, "--update refuses a third writer");
  remove("spaces/archive.ts");
  assert.equal(check().status, 0, "Back to two writers passes");
  remove(writerPath);
  const fewer = check();
  assert.equal(fewer.status, 1, "A removed writer asks for a lower baseline");
  assert.match(fewer.output, /table-writes-outside-owner: 0, baseline 1/);
  assert.equal(check("--update").status, 0, "--update lowers the writers");
  assert.equal(counts()["table-writes-outside-owner"].threads, undefined);

  // The same total moved to another file fails: that file rose.
  write(...violations["provider-names"]);
  rmSync(baseline);
  assert.equal(check("--update").status, 0, "A first --update records");
  remove(violations["provider-names"][0]);
  write("projects/routes.ts", `export const repositoryHost = "bitbucket";`);
  const moved = check();
  assert.equal(moved.status, 1, "A moved violation fails");
  assert.match(
    moved.output,
    /- provider-names: 1 \(baseline 1\), but an entry rose/,
  );
  assert.match(moved.output, /projects\/routes\.ts: 1 \(baseline 0\)/);
  assert.equal(check("--update").status, 1, "--update refuses a moved one");
  remove("projects/routes.ts");
  assert.equal(check().status, 1, "Only the drop is left");
  assert.equal(check("--update").status, 0, "--update lowers it");

  // For folders and tables, one entry rising fails even when the total holds.
  const [cyclePath, cycleSource] = violations["import-cycle"];
  write(cyclePath, cycleSource);
  write(writerPath, writerSource);
  rmSync(baseline);
  assert.equal(check("--update").status, 0, "A cycle and a writer recorded");
  const recorded = counts();
  assert.deepEqual(recorded["import-cycle"], {
    "apps/core/src/email": 1,
    "apps/core/src/threads": 1,
  });
  assert.deepEqual(recorded["table-writes-outside-owner"], { threads: 1 });

  // thread_draft gains a writer as threads loses one: total 1 both times.
  remove(writerPath);
  write(
    "projects/drafts.ts",
    `export const clear = (db) => db.prepare("DELETE FROM thread_draft").run();`,
  );
  const tableMoved = check();
  assert.equal(tableMoved.status, 1, "A table gaining a writer fails");
  assert.match(
    tableMoved.output,
    /- table-writes-outside-owner: 1 \(baseline 1\), but an entry rose/,
  );
  assert.match(tableMoved.output, /thread_draft: 1 \(baseline 0\)/);
  assert.equal(check("--update").status, 1, "--update refuses it");
  remove("projects/drafts.ts");
  write(writerPath, writerSource);

  // mail joins the cycle as email leaves it: 2 folders both times.
  remove(cyclePath);
  write(
    "mail/thread-link.ts",
    `import { ownerRequest } from "../threads/owner-request.js";
export const request = ownerRequest;`,
  );
  write(
    "threads/mail-link.ts",
    `import { request } from "../mail/thread-link.js";
export const mailRequest = request;`,
  );
  const folderMoved = check();
  assert.equal(folderMoved.status, 1, "A folder joining the cycle fails");
  assert.match(
    folderMoved.output,
    /- import-cycle: 2 \(baseline 2\), but an entry rose/,
  );
  assert.match(folderMoved.output, /apps\/core\/src\/mail: 1 \(baseline 0\)/);
  assert.equal(check("--update").status, 1, "--update refuses it");
  remove("mail/thread-link.ts");
  remove("threads/mail-link.ts");
  const left = check();
  assert.equal(left.status, 1, "A folder leaving the cycle asks for --update");
  assert.match(left.output, /Lower the baseline/);
  assert.equal(check("--update").status, 0, "--update lowers it");

  // A plugin binding, and the Threads functions it calls, never call a
  // route: not even a baseline or --update lets them (plugin-api-design.md).
  for (const [path, from] of [
    ["plugins/services/requests.ts", "../../threads/owner-request.js"],
    ["threads/post.ts", "./owner-request.js"],
  ]) {
    write(
      path,
      `import { ownerRequest } from "${from}";
export const open = (context) => ownerRequest(context, "POST", "/v1/threads");`,
    );
    rmSync(baseline);
    const refused = check("--update");
    assert.equal(refused.status, 1, `--update refuses a route call in ${path}`);
    assert.match(
      refused.output,
      new RegExp(`apps/core/src/${path} calls a route`),
      `${path} is named`,
    );
    writeFileSync(
      baseline,
      JSON.stringify({ "route-calls": { [`apps/core/src/${path}`]: 1 } }),
    );
    assert.equal(
      check().status,
      1,
      `A baseline does not allow a route call in ${path}`,
    );
    remove(path);
  }

  // ownerRequest reached through import() or a namespace is a route call.
  const lazyCalls = {
    "mail/lazy.ts": `export const open = async (context) => {
  const { ownerRequest } = await import("../threads/owner-request.js");
  return ownerRequest(context, "POST", "/v1/threads");
};`,
    "mail/renamed.ts": `export const open = async (context) => {
  const { ownerRequest: request } = await import("../threads/owner-request.js");
  return request(context, "POST", "/v1/threads");
};`,
    "mail/inline.ts": `export const open = async (context) =>
  (await import("../threads/owner-request.js")).ownerRequest(context, "POST", "/v1/threads");`,
    "mail/module.ts": `export const open = async (context) => {
  const routes = await import("../threads/owner-request.js");
  return routes.ownerRequest(context, "POST", "/v1/threads");
};`,
    "mail/namespace.ts": `import * as routes from "../threads/owner-request.js";
export const open = (context) => routes.ownerRequest(context, "POST", "/v1/threads");`,
  };
  for (const [path, source] of Object.entries(lazyCalls)) {
    write(path, source);
    const risen = check();
    assert.equal(risen.status, 1, `${path}'s route call fails`);
    assert.match(
      risen.output,
      new RegExp(`apps/core/src/${path}: 1 \\(baseline 0\\)`),
      `${path} is named`,
    );
    remove(path);
  }
  write(
    "plugins/agents/threads.ts",
    lazyCalls["mail/lazy.ts"].replace("../threads/", "../../threads/"),
  );
  rmSync(baseline);
  const lazyBinding = check("--update");
  assert.equal(lazyBinding.status, 1, "A binding's lazy route call fails");
  assert.match(
    lazyBinding.output,
    /plugins\/agents\/threads\.ts calls a route/,
  );
  remove("plugins/agents/threads.ts");
  assert.equal(check("--update").status, 0, "The tree is clean again");

  // The agent route helpers live in an inner file of threads/: threads/
  // and the composition root may import them; any other import, lazy or
  // static, fails as a new import past the Threads entry. threadFlueClient
  // stays in threads/ whatever the path: app.ts may not hand it on, even
  // when the entry re-exports it.
  write("threads/threads.ts", `export const Threads = {};`);
  write(
    "threads/agent-routes.ts",
    `export const sendThreadAgent = () => {};
export const readThreadAgent = () => {};
export const threadFlueClient = () => ({ observe: () => {} });`,
  );
  write(
    "threads/post.ts",
    `export const post = async () => {
  const { sendThreadAgent } = await import("./agent-routes.js");
  return sendThreadAgent();
};`,
  );
  write(
    "app.ts",
    `import { sendThreadAgent } from "./threads/agent-routes.js";
export const routes = { send: sendThreadAgent };`,
  );
  rmSync(baseline);
  assert.equal(check("--update").status, 0, "threads/ and app.ts may use them");
  for (const path of [
    "spaces/deliver.ts",
    "mail/history.ts",
    "transcript/routes.ts",
  ]) {
    write(
      path,
      path === "mail/history.ts"
        ? `export const history = async () =>
  (await import("../threads/agent-routes.js")).readThreadAgent();`
        : `import { sendThreadAgent } from "../threads/agent-routes.js";
export const deliver = () => sendThreadAgent();`,
    );
    const refused = check("--update");
    assert.equal(refused.status, 1, `${path} may not use them`);
    assert.match(
      refused.output,
      new RegExp(
        `apps/core/src/${path} > apps/core/src/threads: 1 \\(baseline 0\\)`,
      ),
    );
    remove(path);
  }
  write(
    "threads/threads.ts",
    `export const Threads = {};
export { threadFlueClient } from "./agent-routes.js";`,
  );
  assert.equal(check().status, 0, "threads/ may re-export it");
  write(
    "app.ts",
    `import { threadFlueClient } from "./threads/threads.js";
export const routes = { observe: (id) => threadFlueClient(id).observe() };`,
  );
  const handedOn = check("--update");
  assert.equal(handedOn.status, 1, "app.ts may not hand on threadFlueClient");
  assert.match(handedOn.output, /apps\/core\/src\/app\.ts holds a Flue client/);
  for (const path of [
    "threads/threads.ts",
    "threads/agent-routes.ts",
    "threads/post.ts",
    "app.ts",
  ])
    remove(path);
  rmSync(baseline);
  assert.equal(check("--update").status, 0, "Without them the tree passes");

  // A folder that gains X/X.ts becomes a module. --update records the
  // imports that already reached past its entry; a new one then fails, and
  // so does one into a nested module from its parent folder.
  write("billing/meter.ts", `export const meter = 1;`);
  write("billing/plans.ts", `export const plans = [];`);
  write(
    "spaces/meter.ts",
    `import { meter } from "../billing/meter.js";
export const read = () => meter;`,
  );
  rmSync(baseline);
  assert.equal(check("--update").status, 0);
  write("billing/billing.ts", `export { meter } from "./meter.js";`);
  assert.equal(check().status, 1, "A new module asks for --update");
  assert.equal(check("--update").status, 0, "--update records a new module");
  assert.deepEqual(counts()["entry-bypass"], {
    "apps/core/src/spaces/meter.ts > apps/core/src/billing": 1,
  });
  assert.ok(counts()["entry-modules"].includes("apps/core/src/billing"));
  // Renaming the entry away loses the module's protection: a rise.
  remove("billing/billing.ts");
  write("billing/index.ts", `export { meter } from "./meter.js";`);
  for (const flags of [[], ["--update"]]) {
    const lost = check(...flags);
    assert.equal(lost.status, 1, "A module that loses its entry fails");
    assert.match(lost.output, /apps\/core\/src\/billing: 0 \(baseline 1\)/);
  }
  remove("billing/index.ts");
  write("billing/billing.ts", `export { meter } from "./meter.js";`);
  assert.equal(check().status, 0, "Restoring the entry passes");
  for (const [path, source] of [
    [
      "mail/plans.ts",
      `import type { plans } from "../billing/plans.js";
export type Plans = typeof plans;`,
    ],
    [
      "app-tools/plans.ts",
      `export const load = () => import("../billing/plans.js");`,
    ],
  ]) {
    write(path, source);
    assert.equal(check().status, 1, `${path} reaches past the entry`);
    assert.equal(check("--update").status, 1, "--update refuses it");
    remove(path);
  }
  write("spaces/progress/progress.ts", `export const progress = 1;`);
  write("spaces/progress/bar.ts", `export const bar = 1;`);
  assert.equal(check("--update").status, 0);
  write(
    "spaces/digest.ts",
    `import { bar } from "./progress/bar.js";
export const digest = bar;`,
  );
  assert.equal(
    check().status,
    1,
    "A parent folder reaches past a nested entry",
  );
  for (const path of [
    "spaces/digest.ts",
    "spaces/progress/progress.ts",
    "spaces/progress/bar.ts",
    "spaces/meter.ts",
    "billing/meter.ts",
    "billing/plans.ts",
    "billing/billing.ts",
  ])
    remove(path);
  rmSync(baseline);
  assert.equal(check("--update").status, 0, "The tree is clean again");

  // A folder added to MODULE_ENTRIES is listed once it complies: an import
  // past its entry fails, and --update refuses it (where a new X/X.ts
  // records them).
  rmSync(baseline);
  assert.equal(check("--update").status, 0);
  write("workers-ai/clef.ts", `export const clef = 1;`);
  write("workers-ai/enabled.ts", `export const enabled = true;`);
  write(
    "spaces/ai.ts",
    `import { enabled } from "../workers-ai/enabled.js";
export const on = () => enabled;`,
  );
  for (const flags of [[], ["--update"]]) {
    const listed = check(...flags);
    assert.equal(listed.status, 1, "A newly listed module with a bypass fails");
    assert.match(
      listed.output,
      /apps\/core\/src\/spaces\/ai\.ts > apps\/core\/src\/workers-ai: 1 \(baseline 0\)/,
    );
  }
  remove("spaces/ai.ts");
  assert.equal(check("--update").status, 0, "Without the bypass it is listed");
  for (const path of ["workers-ai/clef.ts", "workers-ai/enabled.ts"])
    remove(path);
  rmSync(baseline);
  assert.equal(check("--update").status, 0, "The tree is clean again");

  // A module with an entry at any depth is its own node in import-cycle: a
  // nested module and its parent folder that import each other at runtime
  // are a cycle, though both sit in one top-level folder.
  write(
    "app-tools/host.ts",
    `import { speak } from "./voice/voice.js";
export const host = () => speak;`,
  );
  write(
    "app-tools/voice/voice.ts",
    `import { host } from "../host.js";
export const speak = () => host;`,
  );
  rmSync(baseline);
  assert.equal(check("--update").status, 0);
  assert.deepEqual(
    Object.keys(counts()["import-cycle"]).filter((path) =>
      path.startsWith("apps/core/src/app-tools"),
    ),
    ["apps/core/src/app-tools", "apps/core/src/app-tools/voice"],
    "A nested module and its parent folder in a cycle both count",
  );
  remove("app-tools/host.ts");
  remove("app-tools/voice/voice.ts");
  rmSync(baseline);
  assert.equal(check("--update").status, 0, "The tree is clean again");

  // GitLab is a source-control provider like GitHub and Bitbucket.
  write("automations/gitlab.ts", `export const host = "gitlab.com";`);
  rmSync(baseline);
  assert.equal(check("--update").status, 0);
  assert.equal(
    counts()["provider-names"]["apps/core/src/automations/gitlab.ts"],
    1,
    "GitLab named outside source-control/ counts",
  );
  remove("automations/gitlab.ts");
  rmSync(baseline);
  assert.equal(check("--update").status, 0, "The tree is clean again");

  // A provider named in a string constant or in SQL text counts.
  write(
    "automations/default-provider.ts",
    `export const DEFAULT_PROVIDER = "github";
export const linked = \`SELECT 1 FROM thread_github_link AS link WHERE link.provider = 'bitbucket'\`;`,
  );
  rmSync(baseline);
  assert.equal(check("--update").status, 0);
  assert.equal(
    counts()["provider-names"]["apps/core/src/automations/default-provider.ts"],
    2,
    "A string constant and SQL text each name their provider",
  );
  remove("automations/default-provider.ts");

  // A local holding context.env is the whole record, like a Bindings
  // parameter: plain, cast, or with a fallback.
  write(
    "mail/env-alias.ts",
    `export const a = (context) => { const bindings = context.env; return bindings.DB; };
export const b = (context) => { const env = context.env as Bindings; return env.DB; };
export const c = (context) => { const bindings = context.env ?? {}; return bindings.DB; };
export const d = (context) => { const db = context.env.DB; return db; };`,
  );
  rmSync(baseline);
  assert.equal(check("--update").status, 0);
  assert.equal(
    counts()["bindings-parameter"]["apps/core/src/mail/env-alias.ts"],
    3,
    "Each local named bindings or env from context.env counts; one binding does not",
  );
  remove("mail/env-alias.ts");

  // An export that hands out SQL text, imported from another folder:
  // named …Sql, declared to return a Fragment, or returning { sql },
  // followed through the owner's entry, whether it re-exports with
  // `export { x } from` or imports x and exports it by name (#2967's
  // source-control.ts). Its own folder may import it.
  write(
    "ledger/ledger-sql.ts",
    `import type { Fragment } from "effect/sql/Statement";
export const personSql = (id) => \`SELECT name FROM user WHERE id = \${id}\`;
export const grantLive = (sql): Fragment => sql\`1\`;
export const columns = (user) => ({ sql: \`, \${user} AS viewer\`, access: () => 1 });
export const plain = () => 1;`,
  );
  write(
    "ledger/ledger.ts",
    `import { grantLive } from "./ledger-sql.js";
export { columns, personSql } from "./ledger-sql.js";
export { grantLive };`,
  );
  write(
    "ledger/report.ts",
    `import { personSql } from "./ledger-sql.js";
export const report = personSql("?1");`,
  );
  write(
    "mail/digest.ts",
    `import { columns, grantLive, personSql } from "../ledger/ledger.js";
import { plain } from "../ledger/ledger-sql.js";
export const digest = [columns, personSql, grantLive, plain];`,
  );
  rmSync(baseline);
  assert.equal(check("--update").status, 0);
  const sqlImports = counts()["sql-exports-outside-owner"];
  assert.equal(
    sqlImports["apps/core/src/mail/digest.ts"],
    3,
    "personSql, grantLive, and columns count from another folder; plain does not",
  );
  assert.equal(
    sqlImports["apps/core/src/ledger/report.ts"],
    undefined,
    "The owning folder may use its own SQL",
  );
  remove("mail/digest.ts");
  remove("ledger/report.ts");
  remove("ledger/ledger.ts");
  remove("ledger/ledger-sql.ts");
  rmSync(baseline);
  assert.equal(check("--update").status, 0, "The tree is clean again");

  // GitHub's event words are GitHub's adapter's: "workflow_run" outside
  // source-control/github/ counts; inside it, or as prose, it does not.
  write(
    "automations/ci.ts",
    `export const ciEvent = (name) => name === "workflow_run";
export const note = "a workflow_run finished";`,
  );
  write(
    "source-control/github/events.ts",
    `export const events = ["workflow_run", "check_run", "synchronize"];`,
  );
  rmSync(baseline);
  assert.equal(check("--update").status, 0);
  assert.equal(
    counts()["provider-names"]["apps/core/src/automations/ci.ts"],
    1,
    "A GitHub event word outside source-control/github/ counts",
  );
  assert.equal(
    counts()["provider-names"]["apps/core/src/source-control/github/events.ts"],
    undefined,
    "GitHub's adapter reads its own event words",
  );
  remove("automations/ci.ts");
  remove("source-control/github/events.ts");
  rmSync(baseline);
  assert.equal(check("--update").status, 0, "The tree is clean again");

  // A WriteGuard is a grant check only source-control/ builds (#2967):
  // another folder importing one is listed, not counted, and a cast that
  // forges one outside source-control/ fails whatever the baseline.
  write(
    "source-control/authority-sql.ts",
    `import type { Fragment } from "effect/sql/Statement";
export type WriteGuard = Fragment & { readonly guard: "WriteGuard" };
const guard = (fragment: Fragment) => fragment as WriteGuard;
export const grantLive = (sql): WriteGuard => guard(sql\`1\`);`,
  );
  write(
    "source-control/grants.ts",
    `import { grantLive } from "./authority-sql.js";
export { grantLive };`,
  );
  write(
    "projects/grant-check.ts",
    `import { grantLive } from "../source-control/grants.js";
export const check = (sql) => grantLive(sql);`,
  );
  rmSync(baseline);
  const listed = check("--update");
  assert.equal(listed.status, 0, "source-control/ may brand its own guard");
  assert.equal(
    counts()["sql-exports-outside-owner"][
      "apps/core/src/projects/grant-check.ts"
    ],
    undefined,
    "A WriteGuard import is not counted",
  );
  assert.equal(check().status, 0);
  assert.match(
    check().output,
    /leaves out these WriteGuard imports.*apps\/core\/src\/projects\/grant-check\.ts ← grantLive/,
    "A WriteGuard import is listed",
  );
  for (const forged of [
    "export const a = (f) => f as WriteGuard;",
    "export const b = (f) => f as unknown as WriteGuard;",
    "export const c = (f) => <WriteGuard>f;",
    "export const d = (f) => f satisfies WriteGuard;",
    "export const e = (f) => { const g: WriteGuard = f as never; return g; };",
    "export const h = (t) => { const g: WriteGuard = JSON.parse(t); return g; };",
  ]) {
    write("projects/forge.ts", forged);
    const refused = check("--update");
    assert.equal(refused.status, 1, `A forged WriteGuard fails: ${forged}`);
    assert.match(
      refused.output,
      /apps\/core\/src\/projects\/forge\.ts:1: WriteGuard/,
    );
  }
  remove("projects/forge.ts");
  // A SourceThreadRead is a Thread read only threads/ builds (#3042): a
  // source-control provider forging one fails; threads/ building one passes.
  write(
    "threads/source-thread.ts",
    `export type SourceThreadRead = { readonly thread: string; readonly active: boolean } & { readonly brand: "SourceThreadRead" };
export const sourceThreadRead = (thread: string) => ({ thread, active: true }) as SourceThreadRead;`,
  );
  assert.equal(
    check("--update").status,
    0,
    "threads/ may build a SourceThreadRead",
  );
  for (const forged of [
    "export const a = (thread) => ({ thread, active: true }) as SourceThreadRead;",
    "export const b = (thread) => ({ thread, active: true }) satisfies SourceThreadRead;",
    "export const c = (t) => { const r: SourceThreadRead = JSON.parse(t); return r; };",
  ]) {
    write("source-control/forge.ts", forged);
    const refused = check("--update");
    assert.equal(
      refused.status,
      1,
      `A forged SourceThreadRead fails: ${forged}`,
    );
    assert.match(
      refused.output,
      /apps\/core\/src\/source-control\/forge\.ts:1: SourceThreadRead/,
    );
    assert.match(refused.output, /only threads\/ builds one/);
  }
  remove("source-control/forge.ts");
  // An InstallManager is proof the caller may change a plugin install, which
  // only the plugin settings authorization (access.ts) builds as it decides
  // canMutate (#3063): any other file that forges one to run a manager-only
  // hook fails, the routes beside it included.
  write(
    "settings/plugins/bundles/access.ts",
    `export type InstallManager = { readonly userId: string } & { readonly brand: "InstallManager" };
export const authorize = (canMutate: boolean, userId: string) => ({ canMutate, manager: canMutate ? ({ userId }) as InstallManager : undefined });`,
  );
  assert.equal(
    check("--update").status,
    0,
    "settings/plugins/bundles/access.ts may build an InstallManager",
  );
  for (const [file, forged] of [
    [
      "plugins/forge.ts",
      "export const a = (userId) => ({ userId }) as InstallManager;",
    ],
    [
      "plugins/forge.ts",
      "export const b = (t) => { const m: InstallManager = JSON.parse(t); return m; };",
    ],
    [
      "settings/plugins/bundles/forge.ts",
      "export const c = (access, userId) => access.canMutate ? ({ userId }) as InstallManager : undefined;",
    ],
  ]) {
    write(file, forged);
    const refused = check("--update");
    assert.equal(refused.status, 1, `A forged InstallManager fails: ${forged}`);
    assert.match(
      refused.output,
      new RegExp(
        `apps/core/src/${file.replaceAll(".", "\\.")}:1: InstallManager`,
      ),
    );
    remove(file);
  }
  remove("settings/plugins/bundles/access.ts");
  // A CallerAdmission or AdmittedCaller is proof a person passed a plugin
  // object's declared access, which only plugins/objects/admission.ts
  // builds: the socket route or a screen's call forging one fails.
  write(
    "plugins/objects/admission.ts",
    `export const admitCaller = (userId) => ({ ok: true, admission: { userId } as CallerAdmission });
export const callerFor = (admission) => ({ ref: admission.userId, name: "" }) as AdmittedCaller;`,
  );
  assert.equal(
    check("--update").status,
    0,
    "plugins/objects/admission.ts may build a CallerAdmission",
  );
  for (const [forged, type] of [
    [
      "export const a = (userId) => ({ userId }) as CallerAdmission;",
      "CallerAdmission",
    ],
    [
      "export const b = (t) => { const c: AdmittedCaller = JSON.parse(t); return c; };",
      "AdmittedCaller",
    ],
  ]) {
    write("plugins/objects/socket-routes.ts", forged);
    const refused = check("--update");
    assert.equal(refused.status, 1, `A forged ${type} fails: ${forged}`);
    assert.match(
      refused.output,
      new RegExp(`apps/core/src/plugins/objects/socket-routes\\.ts:1: ${type}`),
    );
    remove("plugins/objects/socket-routes.ts");
  }
  remove("plugins/objects/admission.ts");
  remove("threads/source-thread.ts");
  remove("projects/grant-check.ts");
  remove("source-control/grants.ts");
  remove("source-control/authority-sql.ts");
  // A module's listed exceptions and a nested module's entry are ways in;
  // any other inner file is not (execution/: its *-registration.ts files,
  // rendered from release templates, and execution/dxd/dxd.ts).
  write("execution/execution.ts", `export const run = 1;`);
  write("execution/inner.ts", `export const inner = 1;`);
  write("execution/deployment-orbs-registration.ts", `export const orbs = [];`);
  write("execution/dxd/dxd.ts", `export { frame } from "./protocol.js";`);
  write("execution/dxd/protocol.ts", `export const frame = 1;`);
  write(
    "mail/orbs.ts",
    `import { frame } from "../execution/dxd/dxd.js";
import { orbs } from "../execution/deployment-orbs-registration.js";
import { run } from "../execution/execution.js";
export const all = [frame, orbs, run];`,
  );
  write(
    "mail/inner.ts",
    `import { inner } from "../execution/inner.js";
export const used = inner;`,
  );
  rmSync(baseline);
  assert.equal(check("--update").status, 0);
  const bypasses = counts()["entry-bypass"];
  assert.equal(
    bypasses["apps/core/src/mail/orbs.ts > apps/core/src/execution"],
    undefined,
    "A listed exception and a nested module's entry are ways in",
  );
  assert.equal(
    bypasses["apps/core/src/mail/inner.ts > apps/core/src/execution"],
    1,
    "Any other inner file is not",
  );
  for (const path of [
    "mail/orbs.ts",
    "mail/inner.ts",
    "execution/dxd/protocol.ts",
    "execution/dxd/dxd.ts",
    "execution/deployment-orbs-registration.ts",
    "execution/inner.ts",
    "execution/execution.ts",
  ])
    remove(path);
  rmSync(baseline);
  assert.equal(check("--update").status, 0, "The tree is clean again");

  // The classes an entry point extends, env (its own count), and type-only
  // imports are not platform imports; any other cloudflare:workers value is.
  write(
    "mail/entry-classes.ts",
    `import { DurableObject, WorkerEntrypoint, type RpcTarget } from "cloudflare:workers";
import type { waitUntil } from "cloudflare:workers";
export class Mailbox extends DurableObject {}
export class Send extends WorkerEntrypoint {}
export type Later = typeof waitUntil | RpcTarget;`,
  );
  write(
    "mail/rpc.ts",
    `import * as workers from "cloudflare:workers";
export const target = workers.RpcTarget;`,
  );
  rmSync(baseline);
  assert.equal(check("--update").status, 0);
  assert.equal(
    counts()["worker-platform-imports"]["apps/core/src/mail/entry-classes.ts"],
    undefined,
    "Entry classes and type-only imports are not platform imports",
  );
  assert.equal(
    counts()["worker-platform-imports"]["apps/core/src/mail/rpc.ts"],
    1,
    "The module as a namespace is",
  );
  remove("mail/entry-classes.ts");
  remove("mail/rpc.ts");
  rmSync(baseline);
  assert.equal(check("--update").status, 0, "The tree is clean again");

  // execution/ is handed waitUntil; importing the platform's fails, lazily too.
  write("runtime/wait-until.ts", `export const waitUntil = (work) => work;`);
  write(
    "execution/later.ts",
    `export const later = () => import("../runtime/wait-until.js");`,
  );
  const handed = check("--update");
  assert.equal(
    handed.status,
    1,
    "execution/ may not import runtime/wait-until",
  );
  assert.match(
    handed.output,
    /apps\/core\/src\/execution\/later\.ts imports apps\/core\/src\/runtime\/wait-until\.ts: execution\/ is handed waitUntil/,
  );
  remove("execution/later.ts");
  remove("runtime/wait-until.ts");
  rmSync(baseline);
  assert.equal(check("--update").status, 0, "The tree is clean again");

  // A name removed on purpose fails wherever it comes back, whatever the
  // baseline; a threads read outside source-control/ is not counted.
  write(
    "plugins/agent-tools-context.ts",
    `export const threadsSourceControl = (threads) => threads.sourceControl;`,
  );
  const refusedName = check("--update");
  assert.equal(refusedName.status, 1, "threadsSourceControl may not come back");
  assert.match(
    refusedName.output,
    /apps\/core\/src\/plugins\/agent-tools-context\.ts names threadsSourceControl/,
  );
  remove("plugins/agent-tools-context.ts");
  write(
    "automations/opening-thread.ts",
    `export const opening = \`SELECT id FROM threads AS thread JOIN projects ON 1\`;`,
  );
  rmSync(baseline);
  assert.equal(check("--update").status, 0);
  assert.equal(
    counts()["source-control-thread-reads"][
      "apps/core/src/automations/opening-thread.ts"
    ],
    undefined,
    "dx's own folders may read threads",
  );
  remove("automations/opening-thread.ts");
  rmSync(baseline);
  assert.equal(check("--update").status, 0, "The tree is clean again");

  // source-control-thread-reads holds at zero (#3042): a threads read in
  // source-control/ fails even with a baseline that allows it, and --update
  // cannot record it.
  write(
    "source-control/owner.ts",
    `export const owner = (db, id) => db.prepare("SELECT owner_user_id FROM threads WHERE id = ?").bind(id);`,
  );
  const allowing = JSON.parse(readFileSync(baseline, "utf8"));
  allowing["source-control-thread-reads"] = {
    "apps/core/src/source-control/owner.ts": 1,
  };
  writeFileSync(baseline, JSON.stringify(allowing));
  for (const flags of [[], ["--update"]]) {
    const refused = check(...flags);
    assert.equal(
      refused.status,
      1,
      "source-control-thread-reads holds at zero",
    );
    assert.match(
      refused.output,
      /hold at zero[\s\S]*- source-control-thread-reads:[\s\S]*source-control\/owner\.ts: 1/,
    );
  }
  remove("source-control/owner.ts");
  rmSync(baseline);
  assert.equal(check("--update").status, 0, "The tree is clean again");

  // agent-newest-requester holds at zero: DxAgent hands no tool the newest
  // author alone, whatever the baseline.
  write(
    "agents/dx-agent.ts",
    `import { deliveryRequester } from "../spaces/agent-prompt.js";
export const tools = (delivery) => createThreadTools("thr", deliveryRequester(delivery));`,
  );
  const allowingNewest = JSON.parse(readFileSync(baseline, "utf8"));
  allowingNewest["agent-newest-requester"] = {
    "apps/core/src/agents/dx-agent.ts": 3,
  };
  writeFileSync(baseline, JSON.stringify(allowingNewest));
  for (const flags of [[], ["--update"]]) {
    const refused = check(...flags);
    assert.equal(refused.status, 1, "agent-newest-requester holds at zero");
    assert.match(
      refused.output,
      /hold at zero[\s\S]*- agent-newest-requester:[\s\S]*agents\/dx-agent\.ts: 3/,
    );
  }
  remove("agents/dx-agent.ts");
  rmSync(baseline);
  assert.equal(check("--update").status, 0, "The tree is clean again");

  // queued-drops-outside-owner holds at zero: a Stop or withdraw outside
  // dropQueued fails whatever the baseline.
  write(
    "threads/archive-stop.ts",
    `import { stopThreadAgent } from "./agent-routes.js";
export const archive = (threadId, env) => stopThreadAgent(threadId, env);
export const unqueue = (agent, threadId, env) => agent.withdraw(threadId, "sub", "body", env);`,
  );
  for (const flags of [[], ["--update"]]) {
    const refused = check(...flags);
    assert.equal(refused.status, 1, "a Stop outside dropQueued fails");
    assert.match(
      refused.output,
      /hold at zero[\s\S]*- queued-drops-outside-owner:[\s\S]*threads\/archive-stop\.ts: 4/,
    );
  }
  remove("threads/archive-stop.ts");
  rmSync(baseline);
  assert.equal(check("--update").status, 0, "The tree is clean again");

  // Nothing else in Core hand-builds a response's authors either: only the
  // hook's module and the type's own module name responseAuthorsOf.
  write(
    "automations/hand-built.ts",
    `import { responseAuthorsOf } from "../spaces/agent/response-authors.js";
export const authors = () => responseAuthorsOf([]);`,
  );
  for (const flags of [[], ["--update"]]) {
    const refused = check(...flags);
    assert.equal(
      refused.status,
      1,
      "a hand-built author list outside the hook fails",
    );
    assert.match(
      refused.output,
      /hold at zero[\s\S]*- agent-newest-requester:[\s\S]*automations\/hand-built\.ts: 3/,
    );
  }
  remove("automations/hand-built.ts");
  rmSync(baseline);
  assert.equal(check("--update").status, 0, "The tree is clean again");

  // Source control never imports automations/ or threads/, whatever the
  // baseline: a type-only or lazy import fails too.
  for (const [path, source, target] of [
    [
      "source-control/github/routes.ts",
      `import { deliver } from "../../automations/deliver.js";
export const route = () => deliver;`,
      "automations/deliver.ts",
    ],
    [
      "source-control/issue-links.ts",
      `import type { Threads } from "../threads/threads.js";
export type Link = Threads;`,
      "threads/threads.ts",
    ],
    [
      "source-control/pulls.ts",
      `export const open = () => import("../threads/threads.js");`,
      "threads/threads.ts",
    ],
  ]) {
    const made = !existsSync(join(root, "apps/core/src", target));
    if (made)
      write(target, "export const deliver = 1; export type Threads = {};");
    write(path, source);
    const refused = check("--update");
    assert.equal(refused.status, 1, `${path} may not import ${target}`);
    assert.match(
      refused.output,
      new RegExp(`apps/core/src/${path} imports apps/core/src/${target}`),
    );
    remove(path);
    if (made) remove(target);
  }
  rmSync(baseline);
  assert.equal(check("--update").status, 0, "The tree is clean again");

  // A limit in words counts too ("for up to an hour", "five minutes"); a
  // rate's denominator after a plural and the ordinal "a second" do not.
  write(
    "../../../packages/plugin-api/src/operations.ts",
    `const PER_MINUTE = 10;
export const a = "Delivered later, for up to an hour.";
export const b = "Waits five minutes.";
export const c = \`At most \${PER_MINUTE} messages a minute.\`;
export const d = "A second request is refused.";`,
  );
  rmSync(baseline);
  assert.equal(check("--update").status, 0);
  assert.equal(
    counts()["limit-text-literals"]["packages/plugin-api/src/operations.ts"],
    2,
    "An hour and five minutes count; a rate and an ordinal do not",
  );
  remove("../../../packages/plugin-api/src/operations.ts");
  rmSync(baseline);
  assert.equal(check("--update").status, 0, "The tree is clean again");

  // A local function whose body builds a service counts at each caller;
  // one that keeps what it built (??=) does not. A parameter typed
  // Parameters<typeof X.fromEnv>[0] is the whole Bindings record. A limit in
  // packages/client's text counts.
  write(
    "threads/threads.ts",
    `export class Threads { static fromEnv = (env) => env; }`,
  );
  write(
    "spaces/links.ts",
    `import { Threads } from "../threads/threads.js";
const threadsOf = (env: Parameters<typeof Threads.fromEnv>[0]) => Threads.fromEnv(env);
let kept;
const keptThreads = (env) => (kept ??= Threads.fromEnv(env));
export const a = (env) => threadsOf(env);
export const b = (env) => threadsOf(env);
export const c = (env) => keptThreads(env);`,
  );
  mkdirSync(join(root, "packages/client/src"), { recursive: true });
  writeFileSync(
    join(root, "packages/client/src/account-link.ts"),
    `export const expiry = "The link expires in 15 minutes.";`,
  );
  rmSync(baseline);
  assert.equal(check("--update").status, 0);
  assert.equal(
    counts()["service-built-outside-entry"]["apps/core/src/spaces/links.ts"],
    4,
    "The local wrapper's build, its two callers, and the kept build count",
  );
  assert.equal(
    counts()["bindings-parameter"]["apps/core/src/spaces/links.ts"],
    1,
    "Parameters<typeof X.fromEnv>[0] is the Bindings record",
  );
  assert.equal(
    counts()["limit-text-literals"]["packages/client/src/account-link.ts"],
    1,
    "A limit in packages/client's text counts",
  );
  remove("spaces/links.ts");

  // registeredOrbBilling builds the Orb billing policy from bindings
  // (BUILDER_FUNCTIONS): a call counts like X.fromEnv, by its name, an alias,
  // or a lazily imported module's member.
  write(
    "execution/orb-billing-registration.ts",
    `export const registeredOrbBilling = (bindings) => ({ bindings });`,
  );
  write(
    "mail/billing.ts",
    `import { registeredOrbBilling, registeredOrbBilling as policyFor } from "../execution/orb-billing-registration.js";
export const a = (env) => registeredOrbBilling(env);
export const b = (env) => policyFor(env);
export const c = async (env) =>
  (await import("../execution/orb-billing-registration.js")).registeredOrbBilling(env);`,
  );
  rmSync(baseline);
  assert.equal(check("--update").status, 0);
  assert.equal(
    counts()["service-built-outside-entry"]["apps/core/src/mail/billing.ts"],
    3,
    "A call of registeredOrbBilling builds a service, under any name",
  );
  remove("mail/billing.ts");
  remove("execution/orb-billing-registration.ts");
  rmSync(baseline);
  assert.equal(check("--update").status, 0, "The tree is clean again");
  remove("threads/threads.ts");
  rmSync(join(root, "packages/client"), { recursive: true, force: true });
  rmSync(baseline);
  assert.equal(check("--update").status, 0, "The tree is clean again");

  // A Flue client's type or constructor outside threads/ fails, whatever
  // the baseline, even when only a method is used.
  for (const [path, source] of [
    [
      "transcript/routes.ts",
      `import type { FlueClient } from "@flue/sdk";
export type Observe = (threadId: string) => Pick<FlueClient, "observe">;`,
    ],
    [
      "spaces/history.ts",
      `import { createFlueClient } from "@flue/sdk";
export const client = () => createFlueClient({});`,
    ],
  ]) {
    write(path, source);
    const refused = check("--update");
    assert.equal(refused.status, 1, `${path} may not hold a Flue client`);
    assert.match(
      refused.output,
      new RegExp(`apps/core/src/${path} holds a Flue client`),
    );
    remove(path);
  }
  write(
    "dev/reference-lifecycle/workflow.ts",
    `import { createFlueClient, type FlueClient } from "@flue/sdk";
export const client = (): FlueClient => createFlueClient({});`,
  );
  rmSync(baseline);
  assert.equal(check("--update").status, 0, "The reference lifecycle may");
  remove("dev/reference-lifecycle/workflow.ts");

  // Plugin rates are counted only in plugins/rates/.
  write(
    "plugins/rates/admission.ts",
    `export const admit = (db) => db.prepare(\`INSERT INTO plugin_rate_admission (id) SELECT ?1
  WHERE (SELECT count(*) FROM plugin_rate_admission WHERE admitted_at > ?2) < ?3\`);`,
  );
  rmSync(baseline);
  assert.equal(check("--update").status, 0, "plugins/rates/ counts rates");
  for (const [path, source] of [
    [
      "plugins/services/requests.ts",
      `export const open = (db) => db.prepare(\`INSERT INTO plugin_audit (id)
  SELECT ?1 WHERE (SELECT count(*) FROM plugin_audit
    WHERE plugin_id = ?2 AND created_at > ?3) < ?4\`);`,
    ],
    [
      "plugins/thread-ui/store.ts",
      `export const recent = (db) => db.prepare("SELECT count(*) AS count FROM plugin_ui_prompt WHERE kind = 'notify' AND created_at > ?");`,
    ],
    [
      "plugins/worker-host/host.ts",
      `export const peek = (db) => db.prepare("SELECT 1 FROM plugin_rate_admission");`,
    ],
    [
      "plugins/views/store.ts",
      `export const recent = (db) => db.prepare("SELECT count(1) FROM plugin_view_state WHERE updated_at >= ?");`,
    ],
  ]) {
    write(path, source);
    const refused = check("--update");
    assert.equal(refused.status, 1, `${path} may not count a rate`);
    assert.match(
      refused.output,
      new RegExp(`apps/core/src/${path} counts a plugin rate`),
    );
    remove(path);
  }
  // A count that is no window, such as prompts still waiting, is not a rate.
  write(
    "plugins/thread-ui/store.ts",
    `export const waiting = (db) => db.prepare("SELECT count(*) FROM plugin_ui_prompt WHERE status = 'pending' AND expires_at > ?");`,
  );
  assert.equal(check("--update").status, 0, "a waiting count passes");
  remove("plugins/thread-ui/store.ts");
  remove("plugins/rates/admission.ts");

  // A contract takes values. Handles and SQL count in the contract type and
  // in every type it reaches, in its file or through a relative import, under
  // any local name; the service built over it in the same file does not.
  write(
    "source-control/provider.ts",
    `import type { Bindings as Env } from "../http/types.js";
import type { GrantLookup } from "./grants.js";
export interface SourceControlProvider extends ProviderFacts {
  readonly recheck: (input: RecheckInput) => Promise<void>;
  readonly grants: GrantLookup;
  readonly threadId: string;
}
interface ProviderFacts { connectedSql(userId: string): string }
interface RecheckInput { readonly env: Env; readonly threadId: string }
export const providerFor = (db: D1Database, env: Env) => ({ db, env });`,
  );
  write(
    "source-control/grants.ts",
    `export interface GrantLookup {
  readonly live: (db: D1Database) => Promise<D1PreparedStatement>;
}
export interface Unrelated { readonly db: D1Database }`,
  );
  write(
    "source-control/token-renewal.ts",
    `export interface ProviderTokenRenewal {
  readonly due: (scheduledTime: number) => Promise<readonly string[]>;
}
export interface TokenRenewerHandles { readonly db: D1Database }`,
  );
  for (const flags of [[], ["--update"]]) {
    const refused = check(...flags);
    assert.equal(refused.status, 1, "contract-handles holds at zero");
    assert.match(refused.output, /hold at zero[\s\S]*- contract-handles:/);
    assert.match(
      refused.output,
      /source-control\/provider\.ts: 2\n\s+apps\/core\/src\/source-control\/grants\.ts: 2|source-control\/grants\.ts: 2\n\s+apps\/core\/src\/source-control\/provider\.ts: 2/,
      "A handle in a reached type, an aliased Bindings, a …Sql method, and a type in an imported file count; the file's other code and a contract of values do not",
    );
  }
  remove("source-control/grants.ts");
  contracts();
  assert.equal(check().status, 0, "Contracts of values pass");

  // owned-table-writes holds at zero: only plugins/events/ writes
  // plugin_event, though table-writes-outside-owner sees plugins/ as one
  // folder. A read elsewhere does not count.
  writeMigration(
    "0001_plugin_event.sql",
    "CREATE TABLE plugin_event (id TEXT PRIMARY KEY, data_json TEXT);",
  );
  write(
    "plugins/events/outbox.ts",
    `export const clear = (db, id) => db.prepare("UPDATE plugin_event SET data_json = NULL WHERE id = ?1").bind(id);`,
  );
  write(
    "plugins/services/events.ts",
    `export const read = (db, id) => db.prepare("SELECT data_json FROM plugin_event WHERE id = ?1").bind(id);`,
  );
  const owned = check();
  assert.equal(
    owned.status,
    0,
    `The owner writes plugin_event and others read it: ${owned.output}`,
  );
  write(
    "plugins/services/events.ts",
    `export const drop = (db, id) => db.prepare("DELETE FROM plugin_event WHERE id = ?1").bind(id);`,
  );
  for (const flags of [[], ["--update"]]) {
    const refused = check(...flags);
    assert.equal(refused.status, 1, "owned-table-writes holds at zero");
    assert.match(refused.output, /hold at zero[\s\S]*- owned-table-writes:/);
    assert.match(refused.output, /plugins\/services\/events\.ts: 1/);
    assert.doesNotMatch(refused.output, /plugins\/events\/outbox\.ts: 1/);
  }
  remove("plugins/services/events.ts");
  remove("plugins/events/outbox.ts");
  assert.equal(check().status, 0, "Without the second writer it passes");

  // An owner may be one file: only settings/plugins/bundles/web-files.ts
  // writes trusted_plugin_web_file, so its sibling in the same folder may
  // read the table but not write it.
  writeMigration(
    "0002_plugin_web_file.sql",
    "CREATE TABLE trusted_plugin_web_file (plugin_id TEXT, path TEXT);",
  );
  write(
    "settings/plugins/bundles/web-files.ts",
    `export const add = (db, id) => db.prepare("INSERT INTO trusted_plugin_web_file (plugin_id, path) VALUES (?1, 'web/a.js')").bind(id);`,
  );
  write(
    "settings/plugins/bundles/repository-d1.ts",
    `export const read = (db, id) => db.prepare("SELECT path FROM trusted_plugin_web_file WHERE plugin_id = ?1").bind(id);`,
  );
  const fileOwned = check();
  assert.equal(
    fileOwned.status,
    0,
    `web-files.ts writes trusted_plugin_web_file and its sibling reads it: ${fileOwned.output}`,
  );
  write(
    "settings/plugins/bundles/repository-d1.ts",
    `export const add = (db, id) => db.prepare("INSERT INTO trusted_plugin_web_file (plugin_id, path) VALUES (?1, 'web/b.js')").bind(id);`,
  );
  const sibling = check();
  assert.equal(sibling.status, 1, "a sibling of the owning file may not write");
  assert.match(
    sibling.output,
    /settings\/plugins\/bundles\/repository-d1\.ts: 1/,
  );
  assert.doesNotMatch(sibling.output, /bundles\/web-files\.ts: 1/);
  remove("settings/plugins/bundles/repository-d1.ts");
  remove("settings/plugins/bundles/web-files.ts");
  assert.equal(check().status, 0, "Without the sibling's write it passes");

  // plugin-guard-readers holds at zero: only plugins/guards.ts reads
  // DX_PLUGIN_GUARDS or imports the guard table or its brand.
  write(
    "plugins/guards.ts",
    `import { brandGuardOverride, PLUGIN_GUARDS } from "@dxcode/plugin-api/limits";
export const guard = (bindings, name) => brandGuardOverride(name, JSON.parse(bindings.DX_PLUGIN_GUARDS ?? "{}")[name]);
export const all = PLUGIN_GUARDS;`,
  );
  write(
    "plugins/timers/client.ts",
    `import { guard } from "../guards.js";
export const most = (bindings) => guard(bindings, "timers.perInstall");`,
  );
  assert.equal(check().status, 0, "The one reader passes");
  write(
    "plugins/timers/client.ts",
    `import { PLUGIN_GUARDS } from "@dxcode/plugin-api/limits";
import * as limits from "@dxcode/plugin-api/limits";
export const most = (bindings) => Number(bindings.DX_PLUGIN_GUARDS) || PLUGIN_GUARDS["timers.perInstall"].default;
export const raw = (env) => env?.["DX_PLUGIN_GUARDS"];
export const read = ({ DX_PLUGIN_GUARDS }) => DX_PLUGIN_GUARDS;
export const all = limits.PLUGIN_GUARDS;`,
  );
  for (const flags of [[], ["--update"]]) {
    const refused = check(...flags);
    assert.equal(refused.status, 1, "plugin-guard-readers holds at zero");
    assert.match(refused.output, /hold at zero[\s\S]*- plugin-guard-readers:/);
    assert.match(refused.output, /plugins\/timers\/client\.ts: 5/);
    assert.doesNotMatch(refused.output, /plugins\/guards\.ts: /);
  }
  remove("plugins/timers/client.ts");
  remove("plugins/guards.ts");
  assert.equal(check().status, 0, "Without the second reader it passes");

  // install-timer-deletes holds at zero: install_timer rows are deleted
  // only in object-timers.ts's cancel and #delivered, storage is emptied
  // only in emptyIfNoTimers and object.ts's destroy, and a closure, a
  // string built from pieces, or a DROP TABLE does not slip past.
  write(
    "plugins/timers/object-timers.ts",
    `export class InstallTimers {
  cancel(sql, timer) { sql.exec("DELETE FROM install_timer WHERE timer = ?", timer); }
  #delivered(sql, row) { sql.exec(\`DELETE FROM install_timer WHERE timer = ? AND attempts = ?\`, row.timer, row.attempts); }
  async emptyIfNoTimers(storage) { await storage.deleteAll(); }
  list(sql) { return sql.exec("SELECT * FROM install_timer"); }
}`,
  );
  assert.equal(check().status, 0, "Deleting in cancel and #delivered passes");
  write(
    "plugins/timers/object-timers.ts",
    `export class InstallTimers {
  cancel(sql, timer) { sql.exec("DELETE FROM install_timer WHERE timer = ?", timer); [1].forEach(() => sql.exec("DELETE FROM install_timer WHERE state = 'failed'")); }
  #giveUp(sql, row) { sql.exec("delete from " + "install_timer where timer = ?", row.timer); }
  reset(sql) { sql.exec("DROP TABLE IF EXISTS install_timer"); }
}
export const prune = (sql) => sql.exec(\`DELETE FROM install_timer WHERE state = 'failed'\`);`,
  );
  write(
    "plugins/hosts/durable/object.ts",
    `export class PluginDurableHostObject {
  async destroy() { await this.ctx.storage.deleteAll(); }
  async closeListeners() { await this.ctx.storage.deleteAll(); }
}
export const wipe = (sql) => sql.exec("DELETE FROM install_timer");`,
  );
  for (const flags of [[], ["--update"]]) {
    const refused = check(...flags);
    assert.equal(refused.status, 1, "install-timer-deletes holds at zero");
    assert.match(refused.output, /hold at zero[\s\S]*- install-timer-deletes:/);
    assert.match(refused.output, /plugins\/timers\/object-timers\.ts: 4/);
    assert.match(refused.output, /plugins\/hosts\/durable\/object\.ts: 2/);
  }
  remove("plugins/hosts/durable/object.ts");
  remove("plugins/timers/object-timers.ts");
  assert.equal(check().status, 0, "Without the other deletes it passes");

  // plugin-files-prefix holds at zero: only plugins/files/store.ts names
  // the R2 prefix of plugins' files, so its rows find every object; a key
  // built from pieces or in a template does not slip past.
  write(
    "plugins/files/store.ts",
    `export const pluginFilesPrefix = (id) => \`plugin-files/\${id}/\`;`,
  );
  assert.equal(check().status, 0, "The one owner passes");
  write(
    "plugins/files/route.ts",
    `export const key = (id, file) => \`plugin-files/\${id}/install/\${file}\`;
export const prefix = (id) => "plugin-" + "files/" + id;
export const purge = (bucket) => bucket.list({ prefix: "plugin-files/" });`,
  );
  for (const flags of [[], ["--update"]]) {
    const refused = check(...flags);
    assert.equal(refused.status, 1, "plugin-files-prefix holds at zero");
    assert.match(refused.output, /hold at zero[\s\S]*- plugin-files-prefix:/);
    assert.match(refused.output, /plugins\/files\/route\.ts: 3/);
    assert.doesNotMatch(refused.output, /plugins\/files\/store\.ts: /);
  }
  remove("plugins/files/route.ts");
  remove("plugins/files/store.ts");
  assert.equal(check().status, 0, "Without the second namer it passes");

  // object-facets holds at zero: only plugins/objects/enter.ts mounts a
  // plugin's class as a facet or loads it with getDurableObjectClass.
  write(
    "plugins/objects/enter.ts",
    `export const enterFacet = (state, worker) => state.facets.get("main", () => ({ class: worker.getDurableObjectClass("Room") }));`,
  );
  assert.equal(check().status, 0, "The one mounter passes");
  write(
    "plugins/objects/host.ts",
    `import { getDurableObjectClass } from "./loader.js";
export const reset = (ctx) => ctx.facets.abort("main", new Error("x"));
export const load = (worker) => worker?.["getDurableObjectClass"]("Room");
export const take = ({ facets }) => facets.delete("main");`,
  );
  for (const flags of [[], ["--update"]]) {
    const refused = check(...flags);
    assert.equal(refused.status, 1, "object-facets holds at zero");
    assert.match(refused.output, /hold at zero[\s\S]*- object-facets:/);
    assert.match(refused.output, /plugins\/objects\/host\.ts: 4/);
    assert.doesNotMatch(refused.output, /plugins\/objects\/enter\.ts: /);
  }
  remove("plugins/objects/host.ts");
  remove("plugins/objects/enter.ts");
  assert.equal(check().status, 0, "Without the second mounter it passes");

  // install-secret-reach holds at zero: only plugins/secrets/ names the
  // table, and only the host and a service's environment read a value.
  write(
    "plugins/secrets/install-secrets.ts",
    `export const readInstallSecret = (db, id) => db.prepare("SELECT ciphertext FROM plugin_install_secret WHERE plugin_id = ?1").bind(id);`,
  );
  write(
    "plugins/worker-host/host.ts",
    `import { readInstallSecret } from "../secrets/install-secrets.js";
export const secret = (db, id) => readInstallSecret(db, id);`,
  );
  const reach = check();
  assert.equal(
    reach.status,
    0,
    `The module and its reader reach install secrets: ${reach.output}`,
  );
  for (const [path, source] of [
    [
      "settings/environment-variables/execution.ts",
      `import { readInstallSecret } from "../../plugins/secrets/install-secrets.js";
export const values = (db, id) => readInstallSecret(db, id);`,
    ],
    [
      "settings/environment-variables/alias.ts",
      `import { readInstallSecret as read } from "../../plugins/secrets/install-secrets.js";
export const values = (db, id) => read(db, id);`,
    ],
    [
      "plugins/secrets/second-reader.ts",
      `export const all = (db) => db.prepare("SELECT name FROM plugin_install_secret").all();`,
    ],
    [
      "settings/environment-variables/leak.ts",
      `export const all = (db) => db.prepare("SELECT name FROM plugin_install_secret").all();`,
    ],
  ]) {
    write(path, source);
    for (const flags of [[], ["--update"]]) {
      const refused = check(...flags);
      assert.equal(refused.status, 1, "install-secret-reach holds at zero");
      assert.match(
        refused.output,
        /hold at zero[\s\S]*- install-secret-reach:/,
      );
    }
    remove(path);
  }
  remove("plugins/worker-host/host.ts");
  remove("plugins/secrets/install-secrets.ts");
  assert.equal(check().status, 0, "Without the outside reader it passes");

  // audit-action-literals holds at zero: an audit row reads its action from
  // the operation table or CORE_AUDIT_ACTIONS; a string written inline, in a
  // conditional, or through a wrapper that forwards it as the action fails.
  write(
    "plugins/audit/audit.ts",
    `export const insertPluginAudit = async (db, row) => db.prepare("INSERT INTO plugin_audit (action) VALUES (?1)").bind(row.action).run();`,
  );
  write(
    "plugins/hosts/read-actions.ts",
    `import { CORE_AUDIT_ACTIONS, operationAuditAction } from "@dxcode/plugin-api";
import { insertPluginAudit } from "../audit/audit.js";
export const a = (db) => insertPluginAudit(db, { action: operationAuditAction("exec") });
export const b = (db, mode) => insertPluginAudit(db, { action: mode ? CORE_AUDIT_ACTIONS.agentModeStart.action : operationAuditAction("agents.run") });
const audit = (db, action) => insertPluginAudit(db, { action });
export const c = (db) => audit(db, CORE_AUDIT_ACTIONS.draftLoad.action);`,
  );
  rmSync(baseline);
  const read = check("--update");
  assert.equal(
    read.status,
    0,
    `Actions read from the table and CORE_AUDIT_ACTIONS pass: ${read.output}`,
  );
  assert.deepEqual(counts()["audit-action-literals"], {});
  for (const [path, source] of [
    [
      "plugins/hosts/orb/new-host.ts",
      `import { insertPluginAudit } from "../../audit/audit.js";
export const run = (db) => insertPluginAudit(db, { action: "orb.exec", outcome: "success" });`,
    ],
    [
      "plugins/hosts/orb/branch.ts",
      `import { insertPluginAudit } from "../../audit/audit.js";
export const run = (db, mode) => insertPluginAudit(db, { action: mode ? "agent.mode.start" : "agent.run" });`,
    ],
    [
      "plugins/hosts/orb/wrapper.ts",
      `import { insertPluginAudit } from "../../audit/audit.js";
class Host {
  #audit(action, outcome) {
    return insertPluginAudit(this.db, { action, outcome });
  }
  run() {
    return this.#audit("agent.answer", "success");
  }
}
export const host = new Host();`,
    ],
  ]) {
    write(path, source);
    for (const flags of [[], ["--update"]]) {
      const refused = check(...flags);
      assert.equal(
        refused.status,
        1,
        `audit-action-literals holds at zero: ${path}`,
      );
      assert.match(
        refused.output,
        new RegExp(
          `hold at zero[\\s\\S]*- audit-action-literals:[\\s\\S]*${path.replaceAll("/", "\\/").replaceAll(".", "\\.")}`,
        ),
      );
    }
    remove(path);
  }
  remove("plugins/hosts/read-actions.ts");
  remove("plugins/audit/audit.ts");
  rmSync(baseline);
  assert.equal(check("--update").status, 0, "The tree is clean again");

  // inner-app-services holds at zero: an app of its own that mounts /v1/
  // routes gives its requests app.ts's services, by inheriting them from the
  // request it runs inside or providing both as app.ts does. One that only
  // provides Threads still fails; a listed app that maps Flue's own handler
  // does not count.
  write(
    "shell/settings-client.ts",
    `import { Hono } from "hono";
import { settingsRoutes } from "../settings/routes.js";
export const client = (context) => {
  const app = new Hono();
  app.use(async (inner, next) => { inner.set("principal", context.get("principal")); await next(); });
  app.route("/v1/settings", settingsRoutes);
  return app;
};`,
  );
  write(
    "threads/owner-call.ts",
    `import { Hono } from "hono";
import { provideThreads } from "./threads.js";
const app = new Hono();
app.use(provideThreads);
app.route(\`/v1/threads\`, {});`,
  );
  write(
    "threads/agent-routes.ts",
    `import { Hono } from "hono";
export const flueAtAgentPath = new Hono().route("/v1/agents/dx", {});`,
  );
  for (const flags of [[], ["--update"]]) {
    const refused = check(...flags);
    assert.equal(refused.status, 1, "inner-app-services holds at zero");
    assert.match(refused.output, /hold at zero[\s\S]*- inner-app-services:/);
    assert.match(refused.output, /shell\/settings-client\.ts: 1/);
    assert.match(refused.output, /threads\/owner-call\.ts: 1/);
    assert.doesNotMatch(refused.output, /agent-routes\.ts: 1/);
  }
  write(
    "shell/settings-client.ts",
    `import { Hono } from "hono";
import { inheritRequestServices } from "../http/request-services.js";
import { settingsRoutes } from "../settings/routes.js";
export const client = (context) => {
  const app = new Hono();
  app.use(async (inner, next) => { inheritRequestServices(context, inner); await next(); });
  app.route("/v1/settings", settingsRoutes);
  return app;
};`,
  );
  write(
    "threads/owner-call.ts",
    `import { Hono } from "hono";
import { provideLinkedAccounts } from "../notifications/notifications.js";
import { provideThreads } from "./threads.js";
const app = new Hono();
app.use(provideThreads);
app.use(provideLinkedAccounts);
app.route(\`/v1/threads\`, {});`,
  );
  const served = check();
  assert.equal(
    served.status,
    0,
    `Inner apps that inherit or provide the request's services pass\n${served.output}`,
  );
  for (const path of [
    "shell/settings-client.ts",
    "threads/owner-call.ts",
    "threads/agent-routes.ts",
  ])
    remove(path);

  // A listed contract renamed away fails, so the rule cannot measure
  // nothing. A type a registry passes to ContractTakesValues<…> is measured, and so is what
  // it reaches in a workspace package through `export *`. Cloudflare.Env,
  // typeof env, and every binding type count.
  write(
    "source-control/provider.ts",
    `export interface SourceControlAdapter { readonly threadId: string }`,
  );
  const renamedContract = check();
  assert.equal(renamedContract.status, 1, "A renamed contract fails");
  assert.match(
    renamedContract.output,
    /source-control\/provider\.ts#SourceControlProvider \(not found\)/,
  );
  contracts();
  writeFileSync(
    join(root, "packages/domain/package.json"),
    JSON.stringify({ name: "@dx/domain", exports: { ".": "./src/index.ts" } }),
  );
  mkdirSync(join(root, "packages/domain/src"), { recursive: true });
  writeFileSync(
    join(root, "packages/domain/src/index.ts"),
    `export * from "./db.js";`,
  );
  writeFileSync(
    join(root, "packages/domain/src/db.ts"),
    `export type Db = D1Database;`,
  );
  write(
    "notifications/channel.ts",
    `import { env } from "cloudflare:workers";
import type { Db } from "@dx/domain";
/** What a channel plugin implements. */
export interface ChannelProvider {
  readonly deliver: (input: { readonly db: Db }) => Promise<void>;
  readonly env: Cloudflare.Env;
  readonly worker: typeof env;
  readonly files: R2Bucket;
  readonly session: D1DatabaseSession;
  readonly agents: DurableObjectNamespace;
}
export interface Unregistered { readonly files: R2Bucket }`,
  );
  rmSync(baseline);
  assert.equal(
    check("--update").status,
    0,
    "An unregistered type is not a contract",
  );
  write(
    "notifications/channel-registry.ts",
    `import type { ContractTakesValues } from "../source-control/contract-takes-values.js";
import type { ChannelProvider } from "./channel.js";
export const register = (build: () => ContractTakesValues<ChannelProvider>) => build;`,
  );
  const marked = check();
  assert.equal(marked.status, 1, "A registered contract is measured");
  assert.match(marked.output, /packages\/domain\/src\/db\.ts: 1/);
  assert.match(marked.output, /apps\/core\/src\/notifications\/channel\.ts: 5/);
  remove("notifications/channel.ts");
  remove("notifications/channel-registry.ts");
  rmSync(join(root, "packages/domain/package.json"));
  rmSync(baseline);
  assert.equal(check("--update").status, 0, "The tree is clean again");

  // A contract takes no Worker secret's name, no D1 object names, no
  // typeof fetch, and no
  // string-index record of settings as a parameter (inline, Record<string,
  // …>, or a named type in its file). A callback's parameter is not its
  // input.
  write(
    "source-control/provider.ts",
    `interface DeploymentSettings { readonly [name: string]: string | undefined }
type Variables = Readonly<Record<string, string>>;
export interface SourceControlProvider {
  readonly threadId: string;
  readonly secret: string;
  readonly schemaObjects: readonly string[];
  readonly problem: (settings: DeploymentSettings) => string | undefined;
  readonly read: (values: Variables) => void;
  lookup(map: { readonly [key: string]: number }): void;
  readonly run: (callback: (environment: Record<string, string>) => void) => void;
  readonly fetcher?: typeof fetch;
}`,
  );
  const records = check();
  assert.equal(
    records.status,
    1,
    "Secrets, D1 names, and settings records fail",
  );
  assert.match(records.output, /source-control\/provider\.ts: 6\n/);
  contracts();
  assert.equal(check().status, 0, "Contracts of values pass");

  // A service is built where the Worker or a Durable Object starts: inside a
  // class cloudflare.ts exports, its handlers, and ENTRY_BUILDERS. A helper
  // beside the class, a route, a layer of the service outside its file, and
  // each caller of an exported function that builds one count; a factory
  // whose closure builds does not make its callers count.
  write(
    "threads/threads.ts",
    `import { SourceControl } from "../source-control/source-control.js";
export class Threads {
  static fromEnv = (env) => {
    let sourceControl;
    return Threads.layer({
      env,
      sourceControl: () => (sourceControl ??= SourceControl.fromEnv(env)),
    });
  };
  static layer = (handles) => handles;
}
export const requestThreads = (context) => Threads.fromEnv(context.env);`,
  );
  write(
    "source-control/source-control.ts",
    `export class SourceControl {
  static fromEnv = (env) => env;
}`,
  );
  write(
    "cloudflare.ts",
    `import { scheduled } from "./scheduled.js";
export { IndexObject } from "./search/index-object.js";
export default { scheduled } satisfies object;`,
  );
  write(
    "scheduled.ts",
    `import { Threads } from "./threads/threads.js";
import { sweep } from "./automations/sweep.js";
export const scheduled = (event, env) => sweep(env, Threads.fromEnv(env));`,
  );
  write(
    "search/index-object.ts",
    `import { Threads } from "../threads/threads.js";
const helper = (env) => Threads.fromEnv(env);
export class IndexObject {
  threads = Threads.fromEnv(this.env);
  #lazy;
  lazy() { return (this.#lazy ??= Threads.fromEnv(this.env)); }
  perCall() { return Threads.fromEnv(this.env); }
  read() { return helper(this.env); }
}`,
  );
  write(
    "automations/sweep.ts",
    `import { Threads } from "../threads/threads.js";
export const sweep = (env, threads = Threads.fromEnv(env)) => threads;
export const routes = (env) => ({ get: () => Threads.layer({ db: env.DB }) });`,
  );
  write(
    "models/models.ts",
    `import { Context } from "effect";
export class Models extends Context.Service()("Models") {
  static layer = (env) => env;
  static make = (env) => env;
}`,
  );
  // The composed build is allowed only inside a service's own fromEnv; a
  // route that calls that outer fromEnv still counts.
  write(
    "spaces/route.ts",
    `import { Threads } from "../threads/threads.js";
export const route = (context) => Threads.fromEnv(context.env);`,
  );
  write(
    "mail/shapes.ts",
    `import * as T from "../threads/threads.js";
import { Threads } from "../threads/threads.js";
import { Models } from "../models/models.js";
const { fromEnv } = Threads;
const build = Threads.fromEnv;
export const a = (env) => Threads["fromEnv"](env);
export const b = (env) => fromEnv(env);
export const c = (env) => build(env);
export const d = (env) => T.Threads.fromEnv(env);
export const e = async (env) =>
  (await import("../threads/threads.js")).Threads.fromEnv(env);
export const f = (env) => Models.make(env);
export const g = (env) => Models.layer(env);`,
  );
  write(
    "mail/wake.ts",
    `import { sweep, routes } from "../automations/sweep.js";
export const wake = (env) => [sweep(env), routes(env)];`,
  );
  rmSync(baseline);
  assert.equal(check("--update").status, 0);
  assert.deepEqual(
    counts()["service-built-outside-entry"],
    {
      "apps/core/src/automations/sweep.ts": 2,
      "apps/core/src/mail/shapes.ts": 7,
      "apps/core/src/mail/wake.ts": 1,
      "apps/core/src/search/index-object.ts": 2,
      "apps/core/src/spaces/route.ts": 1,
    },
    "A helper beside an entry class, a build in an entry class's method, a default parameter, a layer or make outside its file, any callee shape (bracketed, destructured, aliased, a namespace, import()), and a wrapper's caller count; a field initialiser, ??=, the handler, an entry builder, a service's own fromEnv building one it needs (while a route calling that fromEnv counts), and a factory's caller do not",
  );
  for (const path of [
    "threads/threads.ts",
    "cloudflare.ts",
    "scheduled.ts",
    "search/index-object.ts",
    "automations/sweep.ts",
    "mail/wake.ts",
    "models/models.ts",
    "mail/shapes.ts",
    "source-control/source-control.ts",
    "spaces/route.ts",
  ])
    remove(path);
  rmSync(baseline);
  assert.equal(check("--update").status, 0, "The tree is clean again");

  // A limit is written once and read from the table. Each way of reading one
  // counts as a reader: a direct read, an alias, an object of aliases, a
  // destructuring, and limit("op", "name") in the runtime source. 0 and 1
  // compared in the host are not limits.
  write(
    "../../../packages/plugin-api/src/limits.ts",
    `export const PLUGIN_LIMITS = {
  "storage.set": { keys: 1_000, keyChars: 256 },
  "storage.list": { keys: 1_000 },
  fetch: { timeoutMs: 15_000, responseBytes: 1_048_576 },
  exec: { outputBytes: 131_072 },
} as const;`,
  );
  write(
    "plugins/store/store.ts",
    `import { PLUGIN_OPERATIONS } from "@dxcode/plugin-api";
const limits = PLUGIN_OPERATIONS["storage.set"].limits;
const again = limits;
export const ok = (key) => key.length <= again.keyChars && PLUGIN_OPERATIONS["storage.list"].limits.keys;`,
  );
  write(
    "plugins/worker-host/host.ts",
    `import { PLUGIN_OPERATIONS } from "@dxcode/plugin-api";
const LIMITS = { fetch: PLUGIN_OPERATIONS.fetch.limits };
const { responseBytes } = PLUGIN_OPERATIONS.fetch.limits;
export const fetchLimits = [LIMITS.fetch.timeoutMs, responseBytes];
export const empty = (list) => list.length < 1 || list.length === 0;`,
  );
  write(
    "plugins/worker-host/runtime.ts",
    `const limit = (operation, name) => 0;
export const source = \`const OUTPUT = \${limit("exec", "outputBytes")};\`;`,
  );
  rmSync(baseline);
  assert.equal(check("--update").status, 0);
  assert.deepEqual(
    counts()["unread-plugin-limits"],
    { "storage.set.keys": 1 },
    "Only the limit no code reads counts",
  );
  // A length checked by hand counts even against a limit read from the
  // table: the operation's input schema checks it.
  assert.deepEqual(counts()["plugin-limit-literals"], {
    "apps/core/src/plugins/store/store.ts": 1,
  });
  // A number compared where an operation is bound counts: a binding outside
  // plugins/, and a file beside one under plugins/. A folder that binds no
  // operation, and a file outside plugins/ that reads no limit, do not.
  write(
    "notifications/plugin-send.ts",
    `import { PLUGIN_OPERATIONS } from "@dxcode/plugin-api";
export const LIMITS = PLUGIN_OPERATIONS["notifications.send"];
const MAX_CHARS = 300;
export const ok = (key) => key.length <= 128;
export const fits = (text) => text.length > MAX_CHARS;
export const some = (people) => people.length > 0 && people.length === 3;`,
  );
  write(
    "plugins/store/keys.ts",
    `export const ok = (keys) => keys.length < 1000;`,
  );
  write(
    "plugins/media/image.ts",
    `export const png = (bytes) => bytes[0] === 137 && bytes.length > 8;
export const read = (request) => readBoundedBody(request, 4096);`,
  );
  // A route that hands requests to the dispatcher binds operations, and a
  // size cap written as a number, or as a const set to one, handed to a
  // bounded body reader counts there; one read from the table does not.
  write(
    "plugins/screens/calls.ts",
    `import { PLUGIN_OPERATIONS } from "@dxcode/plugin-api";
const MAX_CALL_BODY_BYTES = 64 * 1_024;
export const body = (request) => readBoundedText(request, 64 * 1_024);
export const again = (request) => readBoundedText(request, MAX_CALL_BODY_BYTES);
export const json = (request) => readBoundedJson(request);
export const table = (request) =>
  readBoundedText(request, PLUGIN_OPERATIONS["exports.call"].limits.webInputBytes);`,
  );
  write(
    "plugins/screens/route.ts",
    `export const answer = (call) => dispatchPluginOperation(call);
export const read = (request) => readBoundedText(request, 1_000_000);`,
  );
  write("notifications/quiet.ts", `export const quiet = (hour) => hour >= 22;`);
  rmSync(baseline);
  assert.equal(check("--update").status, 0);
  assert.deepEqual(
    counts()["plugin-limit-literals"],
    {
      "apps/core/src/notifications/plugin-send.ts": 2,
      "apps/core/src/plugins/screens/calls.ts": 2,
      "apps/core/src/plugins/screens/route.ts": 1,
      "apps/core/src/plugins/store/keys.ts": 1,
      "apps/core/src/plugins/store/store.ts": 1,
    },
    "Where an operation is bound (a file reads the table or calls the dispatcher), a compared number counts, a length compared with anything but 0 or 1, and a size cap written as a number handed to a bounded body reader, each once",
  );
  // In @dx/domain's plugin schemas a number in a Schema bound counts too,
  // and so does a compared one; a named constant, 0, and 1 do not, nor a
  // domain file outside them.
  write(
    "../../../packages/domain/src/plugins/view.ts",
    `import { Schema } from "effect";
const MAX_HOSTS = 64;
export const Title = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200));
export const Pixels = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100_000 }));
export const Hosts = Schema.Array(Schema.String).check(Schema.isMaxLength(MAX_HOSTS));
export const fits = (text) => text.length > 300;`,
  );
  write(
    "../../../packages/domain/src/settings/plugin-bundle.ts",
    `import { Schema } from "effect";
export const WebPath = Schema.String.check(Schema.isMaxLength(512));`,
  );
  write(
    "../../../packages/domain/src/threads/title.ts",
    `import { Schema } from "effect";
export const Title = Schema.String.check(Schema.isMaxLength(200));`,
  );
  rmSync(baseline);
  assert.equal(check("--update").status, 0);
  const domainCounts = Object.fromEntries(
    Object.entries(counts()["plugin-limit-literals"]).filter(([path]) =>
      path.startsWith("packages/domain/"),
    ),
  );
  assert.deepEqual(
    domainCounts,
    {
      "packages/domain/src/plugins/view.ts": 3,
      "packages/domain/src/settings/plugin-bundle.ts": 1,
    },
    "In the domain's plugin schemas, a number in a Schema bound or a comparison counts; a named constant does not, nor a file outside them",
  );
  for (const path of [
    "../../../packages/plugin-api/src/limits.ts",
    "plugins/store/store.ts",
    "plugins/worker-host/host.ts",
    "plugins/worker-host/runtime.ts",
    "notifications/plugin-send.ts",
    "plugins/screens/calls.ts",
    "plugins/screens/route.ts",
    "plugins/store/keys.ts",
    "plugins/media/image.ts",
    "notifications/quiet.ts",
    "../../../packages/domain/src/plugins/view.ts",
    "../../../packages/domain/src/settings/plugin-bundle.ts",
    "../../../packages/domain/src/threads/title.ts",
  ])
    remove(path);
  rmSync(baseline);
  assert.equal(check("--update").status, 0, "The tree is clean again");

  // --rises-only, as the workflow runs main's copy with main's baseline: a
  // count that fell passes, a count that rose fails.
  write("mail/deliver.ts", violations["route-calls"][1]);
  rmSync(baseline);
  assert.equal(check("--update").status, 0);
  remove("mail/deliver.ts");
  assert.equal(check().status, 1, "A fall asks for --update");
  assert.equal(
    check("--rises-only").status,
    0,
    "--rises-only lets a fall pass",
  );
  write("mail/deliver.ts", violations["route-calls"][1]);
  write("mail/wake.ts", violations["route-calls"][1]);
  const risesOnly = check("--rises-only");
  assert.equal(risesOnly.status, 1, "--rises-only fails a rise");
  assert.match(
    risesOnly.output,
    /apps\/core\/src\/mail\/wake\.ts: 1 \(baseline 0\)/,
  );
  remove("mail/wake.ts");
  remove("mail/deliver.ts");
  rmSync(baseline);
  assert.equal(check("--update").status, 0, "The tree is clean again");

  // A baseline raised by hand fails against main's baseline at the merge
  // base, and so does --update; a count main does not have yet is new.
  const git = (...args) =>
    spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  write("mail/deliver.ts", violations["route-calls"][1]);
  rmSync(baseline);
  assert.equal(check("--update").status, 0);
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "main");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  assert.equal(check().status, 0, "main's own baseline passes");
  const onMain = counts();
  writeFileSync(
    baseline,
    JSON.stringify({
      ...onMain,
      "route-calls": {
        ...onMain["route-calls"],
        "apps/core/src/mail/deliver.ts": 2,
      },
      "a-new-count": { "apps/core/src/mail/deliver.ts": 3 },
    }),
  );
  for (const flags of [[], ["--update"]]) {
    const raised = check(...flags);
    assert.equal(raised.status, 1, "A hand-raised baseline fails");
    assert.match(
      raised.output,
      /above main's \(merge base [0-9a-f]+\)[\s\S]*- route-calls: \d+ \(main \d+\)\n\s+apps\/core\/src\/mail\/deliver\.ts: 2 \(main 1\)/,
    );
    assert.doesNotMatch(raised.output, /a-new-count/);
  }
  // A file renamed moves its entry at the same total: the guard allows it.
  const { "apps/core/src/mail/deliver.ts": renamed, ...others } =
    onMain["route-calls"];
  writeFileSync(
    baseline,
    JSON.stringify({
      ...onMain,
      "route-calls": { ...others, "apps/core/src/mail/delivery.ts": renamed },
    }),
  );
  assert.doesNotMatch(check().output, /above main's/, "A rename passes");
  // A folder that gains X/X.ts records the imports already past it.
  writeFileSync(baseline, JSON.stringify(onMain));
  write("billing/meter.ts", `export const meter = 1;`);
  write("billing/billing.ts", `export { meter } from "./meter.js";`);
  write(
    "spaces/meter.ts",
    `import { meter } from "../billing/meter.js";
export const read = () => meter;`,
  );
  assert.equal(check("--update").status, 0, "A new module is recorded");
  assert.equal(check().status, 0, "and passes against main's baseline");
  for (const path of [
    "billing/meter.ts",
    "billing/billing.ts",
    "spaces/meter.ts",
  ])
    remove(path);
  rmSync(join(root, ".git"), { recursive: true, force: true });
  remove("mail/deliver.ts");
  rmSync(baseline);
  assert.equal(check("--update").status, 0, "The tree is clean again");

  console.log(
    "Core architecture fixtures prove each count fails on a rise, any one file, folder, or table fails on its own rise, a drop asks for a lower baseline, and a lazy route call, an agent route helper outside threads/, or a plugin rate counted outside plugins/rates/ fails.",
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}

// The workflow's step that runs main's copy of the check, run as CI runs it:
// its own `run:` block from .github/workflows/architecture.yml, in a
// worktree of this commit, beside origin/main. #2847's step could not pass
// once merged, and no test ran it. Without git or origin/main (the public
// export) there is nothing to run.
const repository = dirname(dirname(script));
const workflow = join(repository, ".github/workflows/architecture.yml");
const inRepository = (...args) =>
  spawnSync("git", ["-C", repository, ...args], { encoding: "utf8" });
if (
  existsSync(workflow) &&
  inRepository("rev-parse", "--verify", "--quiet", "origin/main").status === 0
) {
  const lines = readFileSync(workflow, "utf8").split("\n");
  const step = lines.findIndex((line) =>
    line.includes("name: Check against main's rules and main's baseline"),
  );
  assert.ok(step >= 0, "architecture.yml has the main-copy step");
  const run = lines.findIndex(
    (line, index) => index > step && /^\s+run: \|$/.test(line),
  );
  const indent = lines[run + 1].match(/^\s*/)[0];
  const block = [];
  for (let index = run + 1; lines[index]?.startsWith(indent); index += 1)
    block.push(lines[index].slice(indent.length));
  const tree = mkdtempSync(join(tmpdir(), "dx-core-architecture-step-"));
  const temp = mkdtempSync(join(tmpdir(), "dx-core-architecture-temp-"));
  try {
    assert.equal(
      inRepository("worktree", "add", "--detach", "--force", tree, "HEAD")
        .status,
      0,
      "a worktree of this commit",
    );
    symlinkSync(join(repository, "node_modules"), join(tree, "node_modules"));
    const result = spawnSync("bash", ["-e", "-c", block.join("\n")], {
      cwd: tree,
      encoding: "utf8",
      env: { ...process.env, RUNNER_TEMP: temp },
    });
    assert.equal(
      result.status,
      0,
      `The workflow's main-copy step passes on this commit:\n${result.stdout}${result.stderr}`,
    );
  } finally {
    inRepository("worktree", "remove", "--force", tree);
    rmSync(tree, { recursive: true, force: true });
    rmSync(temp, { recursive: true, force: true });
  }
  console.log("The workflow's main-copy step passes on this commit.");
}
