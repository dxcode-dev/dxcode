#!/usr/bin/env node
// Fails a public file that reads a repository folder the public export leaves
// out whole, such as examples/ or wiki/, unless it checks the path exists:
//
//   node scripts/check-export-reads.mjs
//
// Such a read works here and breaks only on the exported tree, after merge,
// in the release's gates: #2749's plugin-api check copied examples/plugins,
// and every release's lint gate failed with ENOENT while main's lint passed.
// A read is allowed when its line calls existsSync, or when the variable
// that line assigns is passed to existsSync. The public tree has no export
// config, and every folder it reads ships, so there the check passes.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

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
const withoutComments = (text) =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "))
    .replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");

/**
 * `file:line reads path` for each read of a folder that does not ship.
 * `files` are the tracked paths, `shippedRoots` the top-level folders the
 * export writes, `exported(path)` whether a tracked file ships.
 */
const unexportedReads = ({ files, shippedRoots, exported, read }) => {
  const topLevel = (path) => path.split("/")[0];
  // A dot-folder (.agents/skills) names a place under a home directory.
  const unshipped = (path) =>
    !path.startsWith(".") &&
    !shippedRoots.has(topLevel(path)) &&
    files.some((file) => file === path || file.startsWith(`${path}/`));
  const findings = [];
  for (const file of files.filter(
    (path) =>
      SOURCE.test(path) &&
      !path.split("/").includes("node_modules") &&
      exported(path),
  )) {
    const text = withoutComments(read(file));
    text.split("\n").forEach((line, index) => {
      if (!pathCall.test(line) || line.includes("existsSync(")) return;
      for (const [, , literal] of line.matchAll(repositoryPath)) {
        if (!unshipped(literal)) continue;
        const assigned = /\b(?:const|let|var)\s+(\w+)\s*=/.exec(line)?.[1];
        if (
          assigned !== undefined &&
          new RegExp(`existsSync\\(\\s*${assigned}\\s*\\)`).test(text)
        )
          continue;
        findings.push(`${file}:${index + 1} reads ${literal}`);
      }
    });
  }
  return findings;
};

const main = () => {
  if (!existsSync(EXPORT_CONFIG)) {
    console.log("No export config: every folder this tree reads ships.");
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
  const shippedRoots = new Set(
    [
      ...manifest.sources.map(({ to }) => to),
      ...(manifest.generated ?? []),
    ].map((path) => path.split("/")[0]),
  );
  const findings = unexportedReads({
    files,
    shippedRoots,
    exported,
    read: (path) => readFileSync(join(root, path), "utf8"),
  });
  if (findings.length > 0) {
    console.error(
      `Public files read folders the public export leaves out, so they fail only in the release's gates. Check the path exists first (existsSync) and skip what needs it:\n${findings
        .map((finding) => `- ${finding}`)
        .join("\n")}`,
    );
    process.exit(1);
  }
  console.log("Public files read no folder the public export leaves out.");
};

main();
