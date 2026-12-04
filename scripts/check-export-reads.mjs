#!/usr/bin/env node
// Fails a public file that reads a repository file or folder none of whose
// files the public export ships, such as examples/, wiki/, or an artifacts/
// file beside the two that ship, unless it checks the path exists:
//
//   node scripts/check-export-reads.mjs
//
// Such a read works here and breaks only on the exported tree, after merge,
// in the release's gates: #2749's plugin-api check copied examples/plugins,
// and every release's lint gate failed with ENOENT while main's lint passed.
// A read is judged by the files that ship, never by their top-level folder.
// It is allowed when its line calls existsSync, when the variable that line
// assigns is passed to existsSync, or when another line checks that same
// path exists. A Vite import.meta.glob of a folder none of whose files ship
// is never allowed: it matches nothing on the exported tree, so whatever
// reads its files fails there with no error naming the folder. Nor is a
// toMatchFileSnapshot path that does not ship: CI=1 fails on a missing
// snapshot. A snapshot named by a build flag (__DX_RECORD_D1_CALLS__) is a
// recording, written only when a run asks for one; the flag exempts only the
// snapshot whose path names it. A read is the whole call, across lines, and
// a literal beside import.meta.url, import.meta.dirname, or __dirname is
// resolved from the reading file's folder. The release writes its squashed
// migrations into apps/core/migrations, so a read of that folder passes, but
// one of a named migration does not: the export leaves each file out, and
// #3131's web-files.test.ts failed Release on b053ebf reading
// 0284_plugin_web_files.sql. The public tree has no export config, and
// every file it reads ships, so there the check passes.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const EXPORT_CONFIG = join(root, "internal/release/public-release/export.json");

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

const SOURCE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
// A path or file call, and a two-segment-or-longer relative path in quotes.
const pathCall =
  /\b(?:join|resolve|existsSync|readFileSync|readdirSync|cpSync|statSync|lstatSync|createReadStream|copyFileSync)\s*\(/;
const repositoryPath = /(["'`])((?:[\w@.-]+\/)+[\w@.-]+)\/?\1/g;
// The string literals of each import.meta.glob call, with their line. A glob
// pattern such as "x/**/*" holds a comment opener, so the calls are read from
// the file as written, and one on a line that is only a comment is skipped.
const globCall = /\bimport\.meta\.glob\s*(?:<[^>]*>\s*)?\(/g;
// A call that reads a file or folder, read whole: its arguments may span lines.
const fileCall =
  /\b(?:readFileSync|readdirSync|createReadStream|copyFileSync|cpSync|statSync|lstatSync|opendirSync|readFile|readdir)\s*\(/g;
// What makes a literal relative to the reading file, not the repository.
const fileRelative =
  /\bimport\.meta\.(?:url|dirname|filename)\b|\b__dirname\b|\bdirname\s*\(/;
// Where the string literal opening at `index` closes, past escaped
// characters; -1 when it never does.
const stringEnd = (text, index) => {
  const quote = text[index];
  for (let at = index + 1; at < text.length; at += 1) {
    if (text[at] === "\\") at += 1;
    else if (text[at] === quote) return at;
  }
  return -1;
};
// The text of a call's arguments, from after its "(" to its matching ")".
const callArguments = (text, start) => {
  let depth = 1;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (char === '"' || char === "'" || char === "`") {
      const close = stringEnd(text, index);
      if (close === -1) return text.slice(start);
      index = close;
    } else if (char === "(") depth += 1;
    else if (char === ")") {
      depth -= 1;
      if (depth === 0) return text.slice(start, index);
    }
  }
  return text.slice(start);
};
// A call's arguments split at its own commas, each with its offset.
const topLevelArguments = (args) => {
  const parts = [];
  let depth = 0;
  let from = 0;
  for (let index = 0; index < args.length; index += 1) {
    const char = args[index];
    if (char === '"' || char === "'" || char === "`") {
      const close = stringEnd(args, index);
      if (close === -1) break;
      index = close;
    } else if ("([{".includes(char)) depth += 1;
    else if (")]}".includes(char)) depth -= 1;
    else if (char === "," && depth === 0) {
      parts.push({ text: args.slice(from, index), offset: from });
      from = index + 1;
    }
  }
  parts.push({ text: args.slice(from), offset: from });
  return parts;
};
const pathJoin = /\b(?:join|resolve)\s*\(/g;
const wholeLiteral = /^\s*(["'])((?:(?!\1)[^\\\n]|\\.)*)\1\s*$/;
// The path a join(…) or resolve(…) inside a read call ends with, when its
// last arguments are string literals: join(import.meta.dirname, "..",
// "migrations", "0284_x.sql") names "../migrations/0284_x.sql", which no
// single literal does. Each with the offset of its last literal.
const joinedLiterals = (args) => {
  const joined = [];
  for (const found of args.matchAll(pathJoin)) {
    const start = found.index + found[0].length;
    const tail = [];
    for (const part of topLevelArguments(
      callArguments(args, start),
    ).toReversed()) {
      const literal = wholeLiteral.exec(part.text);
      if (literal === null) break;
      tail.unshift({ value: literal[2], index: start + part.offset });
    }
    if (tail.length > 1)
      joined.push({
        value: posix.join(...tail.map(({ value }) => value)),
        index: tail.at(-1).index,
      });
  }
  return joined;
};
// One migration under apps/core/migrations: a folder the release fills with
// its own files, none of them the private ones.
const namedMigration = /^apps\/core\/migrations\/[^/]+\.sql$/;

// Vitest's file snapshot: CI=1 fails a test whose snapshot file is missing.
const snapshotCall = /\btoMatchFileSnapshot\s*\(/g;
const quoted = /(["'`])((?:(?!\1)[^\\\n]|\\.)*)\1/g;
const callPatterns = (text, uncommentedLines, call, name) => {
  const patterns = [];
  for (const found of text.matchAll(call)) {
    const callLine = text.slice(0, found.index).split("\n").length;
    if (!uncommentedLines[callLine - 1]?.includes(name)) continue;
    // The first argument: one pattern or an array of them, before the
    // options object.
    const start = found.index + found[0].length;
    const rest = text.slice(start);
    const end = rest.search(/^\s*\[/) === 0 ? rest.indexOf("]") : -1;
    const argument =
      end === -1
        ? (/^\s*(["'`])(?:(?!\1).)*\1/.exec(rest)?.[0] ?? "")
        : rest.slice(0, end);
    for (const literal of argument.matchAll(quoted)) {
      const offset = start + literal.index;
      patterns.push({
        pattern: literal[2],
        line: text.slice(0, offset).split("\n").length,
      });
    }
  }
  return patterns;
};

// The repository folder a glob pattern names before its first wildcard,
// resolved from the importing file; undefined outside the repository or for
// a negated or root-relative pattern.
const globFolder = (file, pattern) => {
  if (pattern.startsWith("!") || !pattern.startsWith(".")) return undefined;
  const wildcard = pattern.search(/[*?{[]/);
  const prefix = wildcard === -1 ? pattern : pattern.slice(0, wildcard);
  const folder = posix.normalize(
    posix.join(
      posix.dirname(file),
      prefix.slice(0, prefix.lastIndexOf("/") + 1),
    ),
  );
  return folder.startsWith("..") ? undefined : folder.replace(/\/$/, "");
};

// The repository path a file snapshot is written to, resolved from the test
// file; undefined outside the repository or for a name a run interpolates.
const snapshotPath = (file, pattern) => {
  if (!pattern.startsWith(".") || pattern.includes("${")) return undefined;
  const path = posix.normalize(posix.join(posix.dirname(file), pattern));
  return path.startsWith("..") ? undefined : path;
};

// A recording a run writes only when asked for one, such as
// `artifacts/request-d1-calls/${__DX_RECORD_D1_CALLS__}.json`: its name is a
// build flag the recording run sets, so no test run compares against it.
const recordingFlag = /\b__DX_[A-Z0-9_]+__\b/;

const withoutComments = (text) =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "))
    .replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");

/**
 * `file:line reads path` for each read of a tracked file or folder that does
 * not ship. `files` are the tracked paths, `shipped(path)` whether the
 * export writes a path (copied or generated).
 */
const unexportedReads = ({ files, shipped, shippedFolders, read }) => {
  // The path names tracked files, and the export ships none of them: a whole
  // folder left out (examples/), one inside a shipped one (apps/docs outside
  // its exported content), or a single file the export leaves out (an
  // artifacts/ file beside the two that ship). A dot-folder (.agents/skills)
  // names a place under a home directory.
  const shipsNoneOf = (path) => {
    if (path.startsWith(".")) return false;
    // A named file in a folder the release writes ships only if the export
    // copies it.
    if (namedMigration.test(path) && shippedFolders.has("apps/core/migrations"))
      return files.includes(path) && !shipped(path);
    if (shippedFolders.has(path)) return false;
    const inside = files.filter(
      (file) => file === path || file.startsWith(`${path}/`),
    );
    return inside.length > 0 && !inside.some(shipped);
  };
  const findings = [];
  for (const file of files.filter(
    (path) =>
      SOURCE.test(path) &&
      !path.split("/").includes("node_modules") &&
      shipped(path),
  )) {
    const source = read(file);
    const text = withoutComments(source);
    const lines = text.split("\n");
    lines.forEach((line, index) => {
      if (!pathCall.test(line) || line.includes("existsSync(")) return;
      for (const [, , literal] of line.matchAll(repositoryPath)) {
        if (!shipsNoneOf(literal)) continue;
        // Another line checks this very path exists, as a guard such as
        // `hasDocsSite()` does before the read.
        if (
          lines.some(
            (other) => other.includes("existsSync(") && other.includes(literal),
          )
        )
          continue;
        const assigned = /\b(?:const|let|var)\s+(\w+)\s*=/.exec(line)?.[1];
        if (
          assigned !== undefined &&
          new RegExp(`existsSync\\(\\s*${assigned}\\s*\\)`).test(text)
        )
          continue;
        findings.push(`${file}:${index + 1} reads ${literal}`);
      }
    });
    // Each read call whole, so a path on its own line, or one relative to
    // this file, is judged too.
    for (const found of text.matchAll(fileCall)) {
      const start = found.index + found[0].length;
      const args = callArguments(text, start);
      if (args.includes("existsSync(")) continue;
      const relative = fileRelative.test(args);
      const literals = [
        ...[...args.matchAll(quoted)].map((literal) => ({
          value: literal[2],
          index: literal.index,
        })),
        ...joinedLiterals(args),
      ];
      for (const literal of literals) {
        const value = literal.value;
        // Beside import.meta.url or dirname, any literal that is not
        // absolute or a URL is relative to this file, "./x" or "x" alike.
        const path = relative
          ? value !== "" && !/^(?:\/|[a-z][\w+.-]*:)/i.test(value)
            ? posix.normalize(posix.join(posix.dirname(file), value))
            : undefined
          : /^(?:[\w@.-]+\/)+[\w@.-]+\/?$/.test(value)
            ? value.replace(/\/$/, "")
            : undefined;
        if (path === undefined || path.startsWith("..")) continue;
        if (!shipsNoneOf(path)) continue;
        if (
          lines.some(
            (other) =>
              other.includes("existsSync(") &&
              (other.includes(value) || other.includes(path)),
          )
        )
          continue;
        const line = text.slice(0, start + literal.index).split("\n").length;
        const callLine =
          lines[text.slice(0, found.index).split("\n").length - 1];
        const assigned = /\b(?:const|let|var)\s+(\w+)\s*=/.exec(
          callLine ?? "",
        )?.[1];
        if (
          assigned !== undefined &&
          new RegExp(`existsSync\\(\\s*${assigned}\\s*\\)`).test(text)
        )
          continue;
        findings.push(`${file}:${line} reads ${path}`);
      }
    }
    for (const { pattern, line } of callPatterns(
      source,
      lines,
      globCall,
      "import.meta.glob",
    )) {
      const folder = globFolder(file, pattern);
      if (folder !== undefined && shipsNoneOf(folder))
        findings.push(`${file}:${line} globs ${folder}`);
    }
    // A file snapshot must ship: CI=1 fails when it is missing.
    for (const { pattern, line } of callPatterns(
      source,
      lines,
      snapshotCall,
      "toMatchFileSnapshot",
    )) {
      // Only the snapshot whose own path names the flag is a recording.
      if (recordingFlag.test(pattern)) continue;
      const path =
        snapshotPath(file, pattern) ?? globFolder(file, pattern.split("${")[0]);
      if (path !== undefined && !shipped(path))
        findings.push(`${file}:${line} snapshots ${path}`);
    }
  }
  return [...new Set(findings)];
};

const main = () => {
  if (!existsSync(EXPORT_CONFIG)) {
    console.log("No export config: every file this tree reads ships.");
    return;
  }
  const manifest = JSON.parse(readFileSync(EXPORT_CONFIG, "utf8"));
  const files = execFileSync("git", ["ls-files", "-z"], {
    cwd: root,
    encoding: "utf8",
  })
    .split("\0")
    .filter(Boolean);
  const privatePatterns = (manifest.private ?? []).map(globPattern);
  const rules = manifest.sources.map(({ from, exclude = [] }) => ({
    from,
    excludes: exclude.map((glob) => globPattern(`${from}/${glob}`)),
  }));
  const exported = (path) =>
    !privatePatterns.some((pattern) => pattern.test(path)) &&
    rules.some(
      ({ from, excludes }) =>
        (path === from || path.startsWith(`${from}/`)) &&
        !excludes.some((pattern) => pattern.test(path)),
    );
  const generated = new Set(manifest.generated ?? []);
  const findings = unexportedReads({
    files,
    shipped: (path) => exported(path) || generated.has(path),
    // The release writes its squashed public migrations into this folder.
    shippedFolders: new Set(
      generated.has("apps/core/migration-manifest.json")
        ? ["apps/core/migrations"]
        : [],
    ),
    read: (path) => readFileSync(join(root, path), "utf8"),
  });
  if (findings.length > 0) {
    console.error(
      `Public files read files the public export leaves out, so they fail only in the release's gates. Check the path exists first (existsSync) and skip what needs it; leave a file that globs or snapshots one out of the export, or ship the file it needs:\n${findings
        .map((finding) => `- ${finding}`)
        .join("\n")}`,
    );
    process.exit(1);
  }
  console.log("Public files read no file the public export leaves out.");
};

main();
