// Only limits.ts puts the limit brands on a value: a `PluginLimit` is a
// number the table wrote, and a `LimitRefusal` is what `limitRefusal`
// built from one (decided 2026-12-03). A cast elsewhere, such as
// `64 as PluginLimit`, makes a local number pass as a limit, so this check
// refuses every cast to either brand, and every use of the brand classes,
// in the repository's TypeScript outside limits.ts, and a value given a
// brand's type straight from `as never`, `as any`, `as unknown`, or
// `JSON.parse`. What it cannot see: a brand's type taken from a function
// that returns `any`, or `as never` passed straight as an argument typed
// with a brand; the type checks (\`check/limits.ts\`) cover the rest. Run by
// `pnpm --filter @dxcode/plugin-api check`, which `pnpm lint` runs.
//
// It checks itself first on samples, so a pattern that stops matching
// fails here rather than letting casts through.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../..", import.meta.url));
const owner = "packages/plugin-api/src/limits.ts";
const SCANNED = ["apps", "packages", "scripts"];
const SKIPPED = new Set([
  "node_modules",
  "dist",
  ".wrangler",
  ".dx",
  "build",
  "coverage",
]);

const BRAND = "(?:PluginLimit|LimitRefusal)(?:Brand)?\\b";
const PATTERNS = [
  // `x as PluginLimit`, `x as unknown as LimitRefusal`, `as PluginLimit[]`.
  new RegExp(`\\bas\\s+(?:unknown\\s+as\\s+|never\\s+as\\s+)?${BRAND}`),
  // `<PluginLimit>x`.
  new RegExp(`<\\s*${BRAND}\\s*>\\s*[\\w(]`),
  // The brand classes themselves, which only limits.ts declares.
  /\b(?:PluginLimitBrand|LimitRefusalBrand)\b/,
];

// A value given a brand's type from an escape hatch, read across lines:
// `const n: PluginLimit = 64 as never`, `= JSON.parse(text)`, or `as any`
// and `as unknown` likewise.
const ESCAPES = new RegExp(
  `:\\s*${BRAND}[^;={}()]*=(?!>)\\s*(?:[^;]*?\\bas\\s+(?:never|any|unknown)\\b|JSON\\.parse\\s*\\()`,
  "g",
);

const casts = (source) => {
  const lines = source
    .split("\n")
    .flatMap((line, index) =>
      PATTERNS.some((pattern) => pattern.test(line))
        ? [{ line: index + 1, text: line.trim() }]
        : [],
    );
  const escapes = [...source.matchAll(ESCAPES)].map((match) => ({
    line: source.slice(0, match.index).split("\n").length,
    text: match[0].replace(/\s+/g, " ").trim(),
  }));
  return [...lines, ...escapes];
};

const SAMPLES = {
  refused: [
    "const local = 64 as PluginLimit;",
    "const max = value as unknown as PluginLimit;",
    "return { refusal, limit, message } as LimitRefusal;",
    "const n = <PluginLimit>64;",
    "type Mine = number & PluginLimitBrand;",
    "const n: PluginLimit = 64 as never;",
    "const n: PluginLimit =\n  JSON.parse(text);",
    "const r: LimitRefusal = {\n  refusal: 'too_large',\n} as unknown;",
    "const max: PluginLimit = read() as any;",
  ],
  allowed: [
    "const max: PluginLimit = PLUGIN_LIMITS.exec.runsPerCall;",
    "import { type LimitRefusal, limitRefusal } from '@dxcode/plugin-api';",
    "export const textOfAtMost = (max: PluginLimit) => max;",
    "readonly admitInCall?: () => LimitRefusal | undefined;",
    "const fromTable: PluginLimit = PLUGIN_LIMITS.exec.cwdChars;",
    "export const textOfAtMost = (max: PluginLimit, description?: string) =>\n  described(Schema.String, String(max as never));",
  ],
};
const missed = SAMPLES.refused.filter((line) => casts(line).length === 0);
const flagged = SAMPLES.allowed.filter((line) => casts(line).length > 0);
if (missed.length > 0 || flagged.length > 0) {
  console.error("check-limit-casts does not match its own samples:");
  for (const line of missed) console.error(`  missed: ${line}`);
  for (const line of flagged) console.error(`  flagged: ${line}`);
  process.exit(1);
}

const files = function* (folder) {
  let entries;
  try {
    entries = readdirSync(folder, { withFileTypes: true });
  } catch {
    // A folder this checkout does not have.
    return;
  }
  for (const entry of entries) {
    if (SKIPPED.has(entry.name)) continue;
    const path = join(folder, entry.name);
    if (entry.isDirectory()) yield* files(path);
    else if (/\.(?:ts|tsx|mts|cts)$/.test(entry.name)) yield path;
  }
};

const found = [];
for (const top of SCANNED)
  for (const path of files(join(root, top))) {
    const file = relative(root, path);
    if (file === owner) continue;
    for (const cast of casts(readFileSync(path, "utf8")))
      found.push(`${file}:${cast.line}: ${cast.text}`);
  }

// An operator's override becomes a limit only through brandGuardOverride,
// and only the one reader of DX_PLUGIN_GUARDS may call it
// (wiki/plugin-objects-design.md, "Limits: ceilings and guards").
const GUARD_READER = "apps/core/src/plugins/guards.ts";
const BRANDS_GUARD = /\bbrandGuardOverride\b/;
if (!BRANDS_GUARD.test("guard(brandGuardOverride(name, value))")) {
  console.error("check-limit-casts does not match its own guard sample.");
  process.exit(1);
}
for (const top of SCANNED)
  for (const path of files(join(root, top))) {
    const file = relative(root, path);
    if (file === owner || file === GUARD_READER) continue;
    readFileSync(path, "utf8")
      .split("\n")
      .forEach((text, index) => {
        if (BRANDS_GUARD.test(text))
          found.push(
            `${file}:${index + 1}: ${text.trim()} (only ${GUARD_READER} brands an operator's guard)`,
          );
      });
  }

if (found.length > 0) {
  console.error(
    "Only packages/plugin-api/src/limits.ts brands a limit. Read the limit from PLUGIN_LIMITS, or build its refusal with limitRefusal, instead of casting:",
  );
  for (const line of found) console.error(`  ${line}`);
  process.exit(1);
}
console.log("No limit brand is cast outside limits.ts.");
