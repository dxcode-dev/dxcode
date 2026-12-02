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
};
const named = (path, entry) => entry ?? `apps/core/src/${path}`;

try {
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
    },
    "A mounted Hono app's fetch and a wrapper's callers count; its forwarding call, comments, owners, tests, Copilot, logger names, type-only cycles, one folder's writes, and SQL-like prose do not",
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

  // The same total in another file is a stale baseline, not a rise.
  write(...violations["provider-names"]);
  rmSync(baseline);
  assert.equal(check("--update").status, 0, "A first --update records");
  remove(violations["provider-names"][0]);
  write("projects/routes.ts", `export const repositoryHost = "bitbucket";`);
  const moved = check();
  assert.equal(moved.status, 1, "A moved violation asks for --update");
  assert.doesNotMatch(moved.output, /baseline allows/);
  assert.match(moved.output, /--update/);

  console.log(
    "Core architecture fixtures prove each count fails on a rise and asks for a lower baseline on a drop.",
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}
