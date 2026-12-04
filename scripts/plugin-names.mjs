// plugin-names (wiki/plugin-screens-design.md, the checks table): Core and
// the web app name no plugin. A plugin adds or changes a screen with no dx
// release, so `if (install.name === "log-watch")` in Core or a
// `LogWatchScreen.tsx` in the web app is a plugin built into dx.
//
// The names come from two places:
// - every `name` with a hyphen under examples/plugins/*/plugin.json (the
//   part after a reverse-domain prefix: `com.example.log-watch` is
//   `log-watch`), matched in kebab, camel, and Pascal case (`log-watch`,
//   `logWatch`, `LogWatch`, `log_watch`, `LOG_WATCH`) in identifiers,
//   strings, template text, and JSX text;
// - ONE_WORD_PLUGINS, the one-word plugins dx is moving out of its own code,
//   listed by hand because one-word names would match ordinary words
//   (`reviewer`); each is matched by its stem in identifiers and import
//   paths (`HuddleLayer`, `features/huddle/`), and as a string that is the
//   name itself (`install.name === "huddles"`).
// Channel services are counted by channel-names instead.
//
// One count per name per file. Today's hits, the built-in Huddles and
// Artifacts features themselves, are the baseline, which falls as each
// moves out. The public export ships no examples/, so there the rule is
// not measured: `pluginNamePatterns` answers undefined.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import traverse from "@babel/traverse";

/** One-word plugins dx is moving out of its own code: name → stem. */
export const ONE_WORD_PLUGINS = { huddles: "huddle", artifacts: "artifact" };

const EXAMPLES = "examples/plugins";

const camel = (kebab) =>
  kebab.replace(/-([a-z0-9])/g, (_, letter) => letter.toUpperCase());
const pascal = (kebab) =>
  camel(kebab).replace(/^[a-z]/, (letter) => letter.toUpperCase());
const snake = (kebab) => kebab.replaceAll("-", "_");
const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * `{ hyphenated, oneWord }`, each `Map<name, RegExp>`, or undefined where
 * the tree has no examples/plugins (the public export).
 */
export const pluginNamePatterns = (root) => {
  const examples = join(root, EXAMPLES);
  if (!existsSync(examples)) return undefined;
  const names = new Set();
  for (const entry of readdirSync(examples, { withFileTypes: true })) {
    const manifest = join(examples, entry.name, "plugin.json");
    if (!entry.isDirectory() || !existsSync(manifest)) continue;
    const name = String(JSON.parse(readFileSync(manifest, "utf8")).name ?? "")
      .split(".")
      .at(-1);
    if (name.includes("-")) names.add(name);
  }
  return {
    // log-watch, logWatch, LogWatch, log_watch, and LOG_WATCH.
    hyphenated: new Map(
      [...names]
        .sort()
        .map((name) => [
          name,
          new RegExp(
            [name, camel(name), pascal(name), snake(name)]
              .map(escaped)
              .join("|"),
            "i",
          ),
        ]),
    ),
    oneWord: new Map(
      Object.entries(ONE_WORD_PLUGINS).map(([name, stem]) => [
        name,
        new RegExp(escaped(stem), "i"),
      ]),
    ),
  };
};

/** The plugins a parsed file names, as a set of their names. */
export const pluginNamesIn = (ast, patterns) => {
  const named = new Set();
  const hyphenated = (text) => {
    for (const [name, pattern] of patterns.hyphenated)
      if (pattern.test(text)) named.add(name);
  };
  const oneWord = (text) => {
    for (const [name, pattern] of patterns.oneWord)
      if (pattern.test(text)) named.add(name);
  };
  const isPath = (path) =>
    path.parentPath?.isImportDeclaration() ||
    path.parentPath?.isExportNamedDeclaration() ||
    path.parentPath?.isExportAllDeclaration() ||
    (path.parentPath?.isCallExpression() &&
      path.parentPath.node.callee.type === "Import");
  traverse(ast, {
    Identifier(path) {
      hyphenated(path.node.name);
      oneWord(path.node.name);
    },
    JSXIdentifier(path) {
      oneWord(path.node.name);
    },
    StringLiteral(path) {
      hyphenated(path.node.value);
      // A path, or the plugin's own name: install.name === "huddles".
      if (
        isPath(path) ||
        Object.hasOwn(ONE_WORD_PLUGINS, path.node.value.toLowerCase())
      )
        oneWord(path.node.value);
    },
    JSXText(path) {
      hyphenated(path.node.value);
    },
    TemplateElement(path) {
      hyphenated(path.node.value.raw);
    },
  });
  return named;
};
