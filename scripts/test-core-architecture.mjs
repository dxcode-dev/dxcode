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
const check = (...flags) => {
  const result = spawnSync(
    process.execPath,
    [script, "--root", root, "--baseline", baseline, ...flags],
    { encoding: "utf8" },
  );
  return { status: result.status, output: result.stdout + result.stderr };
};
const counts = () => JSON.parse(readFileSync(baseline, "utf8"));

// One violation of each count, written to a fixture Core.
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
};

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
    },
    "A mounted Hono app's fetch and a wrapper's callers count; its forwarding call, comments, owners, tests, Copilot, and logger names do not",
  );
  assert.equal(check().status, 0, "An unchanged tree passes");

  for (const [key, [path, source]] of Object.entries(violations)) {
    write(path, source);
    const risen = check();
    assert.equal(risen.status, 1, `A new ${key} violation fails`);
    assert.match(risen.output, new RegExp(`- ${key}: \\d+, baseline allows`));
    assert.match(
      risen.output,
      new RegExp(`apps/core/src/${path}: 1 \\(baseline 0\\)`),
      `${key} names the file that rose`,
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
    }),
  );
  assert.equal(check().status, 0, "The baseline allows today's violations");
  for (const [key, [path]] of Object.entries(violations)) {
    remove(path);
    const lowered = check();
    assert.equal(lowered.status, 1, `A removed ${key} violation fails`);
    assert.match(lowered.output, /Lower the baseline/);
    assert.match(lowered.output, /check-core-architecture\.mjs --update/);
    assert.equal(check("--update").status, 0, `--update lowers ${key}`);
    assert.equal(
      counts()[key][`apps/core/src/${path}`],
      undefined,
      `${key} baseline is lowered`,
    );
    assert.equal(check().status, 0, `The lowered ${key} baseline passes`);
  }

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
