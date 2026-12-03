// The building-plugins built-in skill, which an agent reads before it writes
// a plugin (and `manage_dx` `plugins docs` serves), is held to the plugin API
// two ways. It runs in `pnpm lint`, so a pull request fails before merge.
//
// 1. Its reference copies each equal their source: the SDK's README and
//    types, the operation types the generator writes, and the UI kit's
//    README. A missing source fails too. `--write` copies the sources over.
// 2. Its hand-written skill.md names only fields the operation table has: a
//    `ctx.<namespace>.<operation>({ … })` call's fields are the operation's
//    input fields, and a hook row's payload (`| \`hook\` | … | \`{ … }\` |`)
//    names the hook's payload fields.
//
// `--root` and `--fields` (a JSON file of `{ operations, hooks }` field
// lists) let scripts/test-skill-reference.mjs run it on a fixture.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const option = (name) => {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
};
const root = resolve(
  option("--root") ?? dirname(dirname(fileURLToPath(import.meta.url))),
);
const SKILL = "apps/core/src/agents/built-in-skills/building-plugins";
const REFERENCE = `${SKILL}/reference`;

/** Each reference copy and the file it copies. */
const REFERENCE_COPIES = [
  ["README.md", "packages/plugin/README.md"],
  ["plugin-api.ts.txt", "packages/plugin/src/index.ts"],
  ["plugin-operations.ts.txt", "packages/plugin/src/operations.generated.ts"],
  ["plugin-ui.md", "packages/plugin-ui/README.md"],
];

const problems = [];
const write = process.argv.includes("--write");
if (existsSync(join(root, SKILL))) {
  for (const [copy, source] of REFERENCE_COPIES) {
    const copyPath = join(root, REFERENCE, copy);
    const sourcePath = join(root, source);
    if (!existsSync(sourcePath)) {
      problems.push(`${source}, which ${REFERENCE}/${copy} copies, is missing`);
      continue;
    }
    const same =
      existsSync(copyPath) &&
      readFileSync(copyPath, "utf8") === readFileSync(sourcePath, "utf8");
    if (same) continue;
    if (write) copyFileSync(sourcePath, copyPath);
    else problems.push(`${REFERENCE}/${copy} differs from ${source}`);
  }
}

/** The table's field names: from `--fields`, or from the plugin API. */
const tableFields = () => {
  const file = option("--fields");
  if (file !== undefined) return JSON.parse(readFileSync(file, "utf8"));
  const pluginApi = join(root, "packages/plugin-api");
  const result = spawnSync(
    join(pluginApi, "node_modules/.bin/tsx"),
    ["scripts/operation-fields.ts"],
    { cwd: pluginApi, encoding: "utf8" },
  );
  if (result.status !== 0)
    throw new Error(`Reading the operation table failed: ${result.stderr}`);
  return JSON.parse(result.stdout);
};

/** The top-level keys of an object literal's text: `{ a, b: { c }, d? }`. */
const topLevelKeys = (text) => {
  const keys = [];
  let depth = 0;
  let part = "";
  const flush = () => {
    const key = /^\s*(?:\.\.\.)?([A-Za-z_$][\w$]*)\??\s*(?::|$)/.exec(part);
    if (key && !part.trim().startsWith("...")) keys.push(key[1]);
    part = "";
  };
  for (const char of text) {
    if ("{[(`".includes(char)) depth += 1;
    if ("}])".includes(char)) depth -= 1;
    if (char === "," && depth === 0) flush();
    else if (depth >= 0) part += char;
  }
  flush();
  return keys;
};

const skillPath = join(root, SKILL, "skill.md");
if (existsSync(skillPath)) {
  const { operations, hooks } = tableFields();
  const skill = readFileSync(skillPath, "utf8");
  // ctx.<namespace>.<operation>({ … }): an operation's input.
  for (const match of skill.matchAll(
    /\bctx\.([a-z]+)\.([A-Za-z]+)\(\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/g,
  )) {
    const operation = `${match[1]}.${match[2]}`;
    const fields = operations[operation];
    if (fields === undefined) continue;
    for (const key of topLevelKeys(match[3]))
      if (!fields.includes(key))
        problems.push(
          `skill.md calls ${operation} with \`${key}\`, which its input does not have (${fields.join(", ") || "none"})`,
        );
  }
  // | `hook.name` | … | `{ payload }` | …: a hook's payload.
  for (const line of skill.split("\n")) {
    const cells = line.split("|").map((cell) => cell.trim());
    const hook = /^`([a-z]+\.[A-Za-z.]+)`$/.exec(cells[1] ?? "")?.[1];
    if (hook === undefined || hooks[hook] === undefined) continue;
    const payload = /^`\{(.*)\}`$/.exec(cells[3] ?? "")?.[1];
    if (payload === undefined) continue;
    for (const key of topLevelKeys(payload))
      if (!hooks[hook].includes(key))
        problems.push(
          `skill.md gives ${hook} a payload field \`${key}\`, which the hook does not have (${hooks[hook].join(", ") || "none"})`,
        );
  }
}

if (problems.length > 0) {
  console.error(
    "The building-plugins skill differs from the plugin API. Sync a stale reference with node scripts/check-skill-reference.mjs --write, and write skill.md from the operation table:",
  );
  for (const line of problems) console.error(`- ${line}`);
  process.exit(1);
}
console.log("The building-plugins skill matches the plugin API.");
