import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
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
  "entry-bypass": [
    "mail/send.ts",
    `import { template } from "../email/templates.js";
export const send = () => template;`,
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
  "tool-name-literals": [
    "spaces/kept-tools.ts",
    `export const kept = new Set(["create_thread", "post"]);`,
  ],
};
const named = (path, entry) => entry ?? `apps/core/src/${path}`;

try {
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
  write("email/sender.ts", `export { template } from "./templates.js";`);
  write("email/templates.ts", `export const template = "";`);
  // Code the counts must not see.
  write(
    "source-control/github/app.ts",
    `export const githubApp = "github"; // The owner names its providers.`,
  );
  write("claude-code/provider.ts", `export const id = "claude-code";`);
  write(
    "threads/agent-tools.ts",
    `import { ownerRequest as requestAsOwner } from "./owner-request.js";
import { send } from "../email/sender.js";
// GitHub and E2B named in a comment do not count.
export const copilot = "github-copilot";
export const logger = ["dx", "claude-code"];
const ownerRequest = (context, path) => requestAsOwner(context, "GET", path);
export const tools = { send, list: (context) => ownerRequest(context, "/v1/threads") };`,
  );
  write(
    "shell/routes.ts",
    `import { Hono } from "hono";
import { threadRoutes } from "../threads/routes.js";
const parts = new Hono();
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
    counts(),
    {
      "route-calls": {
        "apps/core/src/shell/routes.ts": 1,
        "apps/core/src/threads/agent-tools.ts": 1,
      },
      "harness-by-model-id": {},
      "provider-names": {},
      "entry-bypass": {},
      "import-cycle": {},
      "table-writes-outside-owner": {},
      "bindings-parameter": {},
      "tool-name-literals": {},
    },
    "A mounted Hono app's fetch and a wrapper's callers count; its forwarding call, comments, owners, tests, Copilot, logger names, type-only cycles, one folder's writes, SQL-like prose, and Bindings in types or a Pick do not",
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
  for (const [path, source] of Object.values(violations)) write(path, source);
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
      "entry-bypass": { "apps/core/src/mail/send.ts": 1 },
      "import-cycle": {
        "apps/core/src/email": 1,
        "apps/core/src/threads": 1,
      },
      "table-writes-outside-owner": { threads: 1 },
      "bindings-parameter": { "apps/core/src/orb-metrics/sweep.ts": 1 },
      "tool-name-literals": { "apps/core/src/spaces/kept-tools.ts": 1 },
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

  // Only the Threads module and the file that defines them use the agent
  // route helpers, whatever the baseline.
  write(
    "agents/routes.ts",
    `export const sendThreadAgent = () => {};
export const readThreadAgent = () => {};`,
  );
  write(
    "threads/post.ts",
    `export const post = async () => {
  const { sendThreadAgent } = await import("../agents/routes.js");
  return sendThreadAgent();
};`,
  );
  assert.equal(check("--update").status, 0, "threads/ may use them");
  for (const [path, source] of [
    [
      "spaces/deliver.ts",
      `import { sendThreadAgent } from "../agents/routes.js";
export const deliver = () => sendThreadAgent();`,
    ],
    [
      "mail/history.ts",
      `export const history = async () =>
  (await import("../agents/routes.js"))["readThreadAgent"]();`,
    ],
  ]) {
    write(path, source);
    const refused = check("--update");
    assert.equal(refused.status, 1, `${path} may not use them`);
    assert.match(
      refused.output,
      new RegExp(`apps/core/src/${path} uses an agent route helper`),
    );
    remove(path);
  }
  assert.equal(check().status, 0, "Without them the tree passes");

  // A Thread's Flue client reads around Threads as well: app.ts, the
  // transcript's live observation, may use it; nothing else outside threads/.
  write(
    "app.ts",
    `import { threadFlueClient } from "./agents/routes.js";
export const routes = { flue: threadFlueClient };`,
  );
  assert.equal(check("--update").status, 0, "app.ts may use it");
  write(
    "transcript/routes.ts",
    `import { threadFlueClient } from "../agents/routes.js";
export const history = () => threadFlueClient();`,
  );
  const flueClient = check("--update");
  assert.equal(flueClient.status, 1, "transcript/ may not use it");
  assert.match(
    flueClient.output,
    /apps\/core\/src\/transcript\/routes\.ts uses an agent route helper/,
  );
  remove("transcript/routes.ts");
  remove("app.ts");
  assert.equal(check().status, 0, "Without it the tree passes");

  console.log(
    "Core architecture fixtures prove each count fails on a rise, any one file, folder, or table fails on its own rise, a drop asks for a lower baseline, and a lazy route call or an agent route helper outside threads/ fails.",
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}
