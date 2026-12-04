#!/usr/bin/env node
// Fails when Git tracks any file under .dx/, the folder of a checkout's own
// local state (deployments, release records, smoke builds):
//
//   node scripts/check-tracked-local-state.mjs
//
// .gitignore lists each such folder, but an ignore stops only a new file: a
// branch cut before an entry was added still commits the file with
// `git add -A` after a run writes it, as three pull requests did with
// .dx/package-smoke/<hash>/wrangler.json. Outside a Git checkout nothing is
// tracked, so the check passes.
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

// The .dx/ files a commit may hold, each by its exact path, such as a
// .dx/services.yaml the repository decides to share. A file joins this list
// in a reviewed change; the rule itself never loosens.
const ALLOWED = new Set([]);

const root = resolve(import.meta.dirname, "..");
const listed = spawnSync("git", ["ls-files", "-z", "--", ".dx"], {
  cwd: root,
  encoding: "utf8",
});
if (listed.status !== 0) {
  console.log("Not a Git checkout: Git tracks nothing under .dx/.");
  process.exit(0);
}
const tracked = listed.stdout
  .split("\0")
  .filter((path) => path !== "" && !ALLOWED.has(path));
if (tracked.length > 0) {
  console.error(
    `Git tracks local state under .dx/, which no commit may hold. Remove it with \`git rm --cached\`, or list a file a reviewed change decides to share in ALLOWED (scripts/check-tracked-local-state.mjs):\n${tracked
      .map((path) => `- ${path}`)
      .join("\n")}`,
  );
  process.exit(1);
}
console.log("Git tracks no file under .dx/ beyond its allow list.");
