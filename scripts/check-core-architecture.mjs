// Ratchet on Core's structure (wiki/code-ownership.md). It measures four
// counts in apps/core/src production files and compares each with
// scripts/core-architecture-baseline.json:
//
// - route-calls: in-process calls to Core's own HTTP routes.
// - harness-by-model-id: files that pick the agent harness from a model or
//   provider id.
// - provider-names: providers named outside the module that owns them.
// - entry-bypass: imports that reach past a listed module's entry file.
//
// A count above its baseline fails and names the files that rose. A count
// below it, or the same total spread over other files, fails until the
// baseline is rewritten with --update, so the baseline only goes down.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse } from "@babel/parser";
import traverse from "@babel/traverse";

const repositoryRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const CORE_SOURCE = "apps/core/src";
const BASELINE = "scripts/core-architecture-baseline.json";
const EXPORT_CONFIG = "internal/release/public-release/export.json";

/** What each count means, printed with every failure. */
export const COUNTS = {
  "route-calls":
    "In-process calls to Core's own HTTP routes: calls to ownerRequest (through any local wrapper) and .request/.fetch on a Hono app that mounts route modules. Call the owning module's function instead.",
  "harness-by-model-id":
    'Files outside claude-code/ that pick the agent harness from a model or provider id: they use isClaudeCodeModel or CLAUDE_CODE_PROVIDER_ID, or compare a value with "claude-code" or "claude-code/…". Ask the owning module instead.',
  "provider-names":
    "Providers named in code (identifiers, strings, import paths; not comments) outside the module that owns them, one per provider per file. Call the owning module's interface instead.",
  "entry-bypass":
    "Imports from outside a module with a listed entry file that target any other file of that module. Import the entry file, and export what you need from it.",
};

/**
 * Each owner module and the providers only it may name. A provider's
 * pattern matches identifiers, string text, and import paths. Orb providers
 * whose ids are common words (cloudflare, docker, local, runner) are left
 * out: Cloudflare is also the platform Core runs on.
 */
export const PROVIDER_OWNERS = [
  {
    owner: "source-control",
    // The GitHub Copilot model provider signs in with GitHub.
    alsoAllowed: ["settings/model-subscriptions/github-copilot/"],
    providers: {
      // GitHub Copilot is a model provider, not source control.
      github: /github(?![-_ ]?copilot)/i,
      bitbucket: /bitbucket/i,
    },
  },
  {
    owner: "execution",
    providers: {
      e2b: /e2b/i,
      freestyle: /freestyle/i,
      agent37: /agent37/i,
      lizard: /lizard/i,
      // Not "sailboat" in icon names.
      boat: /(?<![a-z])boat|Boat|BOAT/,
    },
  },
];

/** The harness module, the one place that may read `claude-code` ids. */
const HARNESS_OWNER = "claude-code";
const HARNESS_IDENTIFIERS = new Set([
  "isClaudeCodeModel",
  "CLAUDE_CODE_PROVIDER_ID",
]);
const isHarnessText = (text) =>
  text === "claude-code" || text.startsWith("claude-code/");

/**
 * Modules with one way in: a folder under apps/core/src and its entry file.
 * Code outside the folder imports only the entry. Each listed module
 * complied when it was added; a later step that gives a module an entry
 * adds it here.
 */
export const MODULE_ENTRIES = {
  email: "sender.ts",
  health: "handler.ts",
  models: "models.ts",
  onboarding: "routes.ts",
  "orb-metrics": "samples.ts",
  readiness: "handler.ts",
  shell: "routes.ts",
  "sidebar-layout": "routes.ts",
  site: "page-not-found.ts",
  "thread-services": "manifest.ts",
  transcript: "transcript-routes.ts",
  "workers-ai": "clef.ts",
};

const normalized = (path) => path.split(sep).join("/");
const walk = (directory) =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? walk(path) : [path];
  });
const isProductionSource = (path) =>
  extname(path) === ".ts" &&
  !path.endsWith(".d.ts") &&
  !path.includes(".test.") &&
  !path.includes(".spec.") &&
  !normalized(path).split("/").includes("testing");

/** A glob as the public export reads it: `**` crosses folders, `*` does not. */
const globPattern = (glob) =>
  new RegExp(
    `^${glob
      .split("**")
      .map((part) =>
        part
          .split("*")
          .map((piece) => piece.replace(/[|\\{}()[\]^$+?.]/g, "\\$&"))
          .join("[^/]*"),
      )
      .join(".*")}$`,
  );

/**
 * Whether the public export ships a repository path as it is. Files it
 * leaves out or replaces (export.json's private globs and source excludes)
 * are not measured, so the public tree, which has no export.json, measures
 * the same counts and the baseline names no private file.
 */
const exportedPathFilter = (root) => {
  const path = join(root, EXPORT_CONFIG);
  if (!existsSync(path)) return () => true;
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  const privatePatterns = (manifest.private ?? []).map(globPattern);
  const excludes = (manifest.sources ?? []).flatMap(({ from, exclude = [] }) =>
    exclude.map((glob) => globPattern(`${from}/${glob}`)),
  );
  return (repositoryPath) =>
    ![...privatePatterns, ...excludes].some((pattern) =>
      pattern.test(repositoryPath),
    );
};

const parsed = (source, path) =>
  parse(source, {
    sourceType: "module",
    sourceFilename: path,
    plugins: ["typescript"],
  });

/** Resolves a relative import to a file under the source root, or undefined. */
const resolveImport = (fromPath, specifier) => {
  if (!specifier.startsWith(".")) return undefined;
  const raw = resolve(dirname(fromPath), specifier);
  const base = raw.replace(/\.js$/, "");
  return [`${base}.ts`, join(base, "index.ts"), raw].find(existsSync);
};

const moduleOf = (sourcePath) => sourcePath.split("/")[0];

/** Every import, export-from, and literal dynamic import: `{ specifier }`. */
const importSpecifiers = (ast) => {
  const found = [];
  traverse(ast, {
    ImportDeclaration(node) {
      found.push(node.node.source.value);
    },
    ExportNamedDeclaration(node) {
      if (node.node.source) found.push(node.node.source.value);
    },
    ExportAllDeclaration(node) {
      found.push(node.node.source.value);
    },
    CallExpression(node) {
      const [argument] = node.node.arguments;
      if (
        node.node.callee.type === "Import" &&
        argument?.type === "StringLiteral"
      )
        found.push(argument.value);
    },
    ImportExpression(node) {
      if (node.node.source.type === "StringLiteral")
        found.push(node.node.source.value);
    },
  });
  return found;
};

/**
 * The name of a function that only forwards to this call: an arrow whose
 * body is the call, or a function whose one statement returns it.
 */
const forwardingWrapper = (call) => {
  const fn = call.getFunctionParent();
  if (fn === null) return undefined;
  const body = fn.node.body;
  const awaited = (node) =>
    node?.type === "AwaitExpression" ? node.argument : node;
  const forwards =
    awaited(body) === call.node ||
    (body.type === "BlockStatement" &&
      body.body.length === 1 &&
      body.body[0].type === "ReturnStatement" &&
      awaited(body.body[0].argument) === call.node);
  if (!forwards) return undefined;
  if (fn.isFunctionDeclaration() && fn.node.id) return fn.node.id.name;
  const parent = fn.parentPath;
  if (parent?.isVariableDeclarator() && parent.node.id.type === "Identifier")
    return parent.node.id.name;
  return undefined;
};

const routeCalls = (ast, absolutePath) => {
  const ownerRequest = new Set();
  const honoApps = new Set();
  const mounted = new Set();
  traverse(ast, {
    ImportDeclaration(node) {
      const target = resolveImport(absolutePath, node.node.source.value);
      if (!normalized(target ?? "").endsWith("/threads/owner-request.ts"))
        return;
      for (const specifier of node.node.specifiers)
        if (
          specifier.type === "ImportSpecifier" &&
          (specifier.imported.name ?? specifier.imported.value) ===
            "ownerRequest"
        )
          ownerRequest.add(specifier.local.name);
    },
    VariableDeclarator(node) {
      const init = node.node.init;
      if (
        node.node.id.type === "Identifier" &&
        init?.type === "NewExpression" &&
        init.callee.type === "Identifier" &&
        init.callee.name === "Hono"
      )
        honoApps.add(node.node.id.name);
    },
  });
  const calls = [];
  traverse(ast, {
    CallExpression(node) {
      const callee = node.node.callee;
      if (callee.type === "Identifier") calls.push({ node, name: callee.name });
      if (
        callee.type === "MemberExpression" &&
        callee.object.type === "Identifier" &&
        callee.property.type === "Identifier"
      ) {
        if (callee.property.name === "route") mounted.add(callee.object.name);
        if (["request", "fetch"].includes(callee.property.name))
          calls.push({
            node,
            name: `${callee.object.name}.${callee.property.name}`,
            app: callee.object.name,
          });
      }
    },
  });
  // A function that only forwards to ownerRequest and is called in this
  // file is a wrapper: each of its callers makes a route call, and its own
  // forwarding call does not count.
  const called = new Set(calls.map((call) => call.name));
  let wrappers = new Set(ownerRequest);
  for (;;) {
    const next = new Set(wrappers);
    for (const call of calls) {
      const wrapper = wrappers.has(call.name)
        ? forwardingWrapper(call.node)
        : undefined;
      if (wrapper !== undefined && called.has(wrapper)) next.add(wrapper);
    }
    if (next.size === wrappers.size) break;
    wrappers = next;
  }
  return calls.filter((call) => {
    if (call.app !== undefined)
      return honoApps.has(call.app) && mounted.has(call.app);
    return (
      wrappers.has(call.name) && !wrappers.has(forwardingWrapper(call.node))
    );
  }).length;
};

const readsHarness = (ast) => {
  let reads = false;
  const harnessConstants = new Set();
  traverse(ast, {
    VariableDeclarator(node) {
      const init = node.node.init;
      if (
        node.node.id.type === "Identifier" &&
        init?.type === "StringLiteral" &&
        isHarnessText(init.value)
      )
        harnessConstants.add(node.node.id.name);
    },
  });
  const harnessValue = (expression) => {
    if (expression == null) return false;
    if (expression.type === "StringLiteral")
      return isHarnessText(expression.value);
    if (expression.type === "Identifier")
      return harnessConstants.has(expression.name);
    if (expression.type === "TemplateLiteral") {
      const [first, second] = expression.quasis;
      return (
        isHarnessText(first.value.cooked ?? "") ||
        (first.value.cooked === "" &&
          harnessValue(expression.expressions[0]) &&
          (second?.value.cooked ?? "").startsWith("/"))
      );
    }
    return false;
  };
  traverse(ast, {
    Identifier(node) {
      if (HARNESS_IDENTIFIERS.has(node.node.name)) reads = true;
    },
    BinaryExpression(node) {
      if (
        ["===", "!==", "==", "!="].includes(node.node.operator) &&
        (harnessValue(node.node.left) || harnessValue(node.node.right))
      )
        reads = true;
    },
    SwitchCase(node) {
      if (harnessValue(node.node.test)) reads = true;
    },
    CallExpression(node) {
      const callee = node.node.callee;
      if (
        callee.type === "MemberExpression" &&
        callee.property.type === "Identifier" &&
        callee.property.name === "startsWith" &&
        harnessValue(node.node.arguments[0])
      )
        reads = true;
    },
  });
  return reads ? 1 : 0;
};

const namedProviders = (ast, providers) => {
  const named = new Set();
  const check = (text) => {
    for (const [name, pattern] of Object.entries(providers))
      if (pattern.test(text)) named.add(name);
  };
  traverse(ast, {
    Identifier(node) {
      check(node.node.name);
    },
    StringLiteral(node) {
      check(node.node.value);
    },
    TemplateElement(node) {
      check(node.node.value.raw);
    },
  });
  return named.size;
};

const entryBypasses = (specifiers, absolutePath, sourceRoot, entries) => {
  const from = moduleOf(normalized(relative(sourceRoot, absolutePath)));
  let count = 0;
  for (const specifier of specifiers) {
    const target = resolveImport(absolutePath, specifier);
    if (target === undefined) continue;
    const targetPath = normalized(relative(sourceRoot, target));
    const module = moduleOf(targetPath);
    const entry = entries[module];
    if (entry === undefined || module === from) continue;
    if (targetPath !== `${module}/${entry}`) count += 1;
  }
  return count;
};

/**
 * Measures every count for a repository root: `{ count: { path: n } }`,
 * paths relative to the root, files with zero left out.
 */
export const measureCoreArchitecture = ({
  root = repositoryRoot,
  entries = MODULE_ENTRIES,
} = {}) => {
  const sourceRoot = join(root, CORE_SOURCE);
  const exported = exportedPathFilter(root);
  const counts = Object.fromEntries(
    Object.keys(COUNTS).map((key) => [key, {}]),
  );
  for (const absolutePath of walk(sourceRoot)
    .filter(isProductionSource)
    .sort()) {
    const path = normalized(relative(root, absolutePath));
    if (!exported(path)) continue;
    const sourcePath = normalized(relative(sourceRoot, absolutePath));
    const ast = parsed(readFileSync(absolutePath, "utf8"), absolutePath);
    const module = moduleOf(sourcePath);
    const record = (key, value) => {
      if (value > 0) counts[key][path] = value;
    };
    record("route-calls", routeCalls(ast, absolutePath));
    if (module !== HARNESS_OWNER)
      record("harness-by-model-id", readsHarness(ast));
    record(
      "provider-names",
      PROVIDER_OWNERS.filter(
        ({ owner, alsoAllowed = [] }) =>
          owner !== module &&
          !alsoAllowed.some((prefix) => sourcePath.startsWith(prefix)),
      ).reduce((sum, { providers }) => sum + namedProviders(ast, providers), 0),
    );
    record(
      "entry-bypass",
      entryBypasses(importSpecifiers(ast), absolutePath, sourceRoot, entries),
    );
  }
  return counts;
};

const total = (entries) =>
  Object.values(entries).reduce((sum, value) => sum + value, 0);

/**
 * Compares measured counts with a baseline. `risen` lists counts above their
 * baseline with the files that rose; `stale` lists counts whose baseline no
 * longer matches but did not rise, which --update rewrites.
 */
export const compareWithBaseline = (counts, baseline) => {
  const risen = [];
  const stale = [];
  for (const key of Object.keys(COUNTS)) {
    const now = counts[key] ?? {};
    const allowed = baseline[key] ?? {};
    const files = [...new Set([...Object.keys(now), ...Object.keys(allowed)])]
      .sort()
      .filter((path) => (now[path] ?? 0) !== (allowed[path] ?? 0))
      .map((path) => ({
        path,
        count: now[path] ?? 0,
        allowed: allowed[path] ?? 0,
      }));
    const entry = { key, count: total(now), allowed: total(allowed), files };
    if (entry.count > entry.allowed)
      risen.push({
        ...entry,
        files: files.filter(({ count, allowed }) => count > allowed),
      });
    else if (files.length > 0) stale.push(entry);
  }
  return { risen, stale };
};

const option = (name) => {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
};

const main = () => {
  // --root and --baseline let the test run the check on a fixture tree.
  const root = resolve(option("--root") ?? repositoryRoot);
  const baselinePath = resolve(root, option("--baseline") ?? BASELINE);
  const counts = measureCoreArchitecture({ root });
  const baseline = existsSync(baselinePath)
    ? JSON.parse(readFileSync(baselinePath, "utf8"))
    : {};
  const { risen, stale } = compareWithBaseline(counts, baseline);
  const command = "node scripts/check-core-architecture.mjs --update";
  const printRisen = () => {
    for (const { key, count, allowed, files } of risen) {
      console.error(
        `- ${key}: ${count}, baseline allows ${allowed}. ${COUNTS[key]}`,
      );
      for (const file of files)
        console.error(
          `    ${file.path}: ${file.count} (baseline ${file.allowed})`,
        );
    }
  };
  if (process.argv.includes("--update")) {
    // The first --update, with no baseline yet, records today's counts.
    if (risen.length > 0 && existsSync(baselinePath)) {
      console.error(
        "The baseline only goes down. Fix these first (wiki/code-ownership.md):",
      );
      printRisen();
      process.exit(1);
    }
    writeFileSync(baselinePath, `${JSON.stringify(counts, undefined, 2)}\n`);
    console.log(`Wrote ${normalized(relative(root, baselinePath))}.`);
    return;
  }
  if (risen.length > 0) {
    console.error("Core architecture check failed (wiki/code-ownership.md):");
    printRisen();
    process.exitCode = 1;
  }
  if (stale.length > 0) {
    console.error(
      `Core architecture baseline is out of date. Run ${command} and commit scripts/core-architecture-baseline.json:`,
    );
    for (const { key, count, allowed, files } of stale) {
      console.error(
        `- ${key}: ${count}, baseline ${allowed}${count < allowed ? ". Lower the baseline" : ""}.`,
      );
      for (const file of files)
        console.error(
          `    ${file.path}: ${file.count} (baseline ${file.allowed})`,
        );
    }
    process.exitCode = 1;
  }
  if (process.exitCode === 1) return;
  console.log(
    `Core architecture counts hold: ${Object.keys(COUNTS)
      .map((key) => `${key} ${total(counts[key])}`)
      .join(", ")}.`,
  );
};

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
