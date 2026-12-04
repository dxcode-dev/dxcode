import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readDeployedRelease } from "./deployed-release.mjs";

/**
 * What a build reports as the release it runs. Ways it could be wrong:
 * - a build of the tagged release commit shows a commit suffix, so production
 *   looks like an unreleased build;
 * - a build after the release shows the bare tag, so staging and previews
 *   claim to run a release they don't;
 * - the suffix names a commit other than the one built;
 * - a tag of the same name on another commit counts as "this is the release";
 * - a missing or malformed `release` field builds anyway;
 * - a source tree without Git (an unpacked release archive) fails to build.
 */
const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true });
});

const git = (root, ...args) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();

const checkout = (record = { version: 1, release: "v1.2.3" }) => {
  const root = mkdtempSync(join(tmpdir(), "dx-deployed-release-"));
  roots.push(root);
  mkdirSync(join(root, "deploy"));
  writeFileSync(join(root, "deploy/RELEASE.json"), JSON.stringify(record));
  return root;
};

const repository = (record) => {
  const root = checkout(record);
  git(root, "init", "--quiet", "--initial-branch=main");
  git(root, "config", "user.email", "release-bot@example.com");
  git(root, "config", "user.name", "Release bot");
  git(root, "config", "commit.gpgsign", "false");
  git(root, "config", "tag.gpgsign", "false");
  git(root, "add", ".");
  git(root, "commit", "--quiet", "-m", "Release v1.2.3");
  return root;
};

const commit = (root, message) => {
  writeFileSync(join(root, `${message}.txt`), message);
  git(root, "add", ".");
  git(root, "commit", "--quiet", "-m", message);
  return git(root, "rev-parse", "--short=7", "HEAD");
};

describe("readDeployedRelease", () => {
  it("names the bare tag when the release tag is the commit being built", () => {
    const root = repository();
    git(root, "tag", "v1.2.3");
    expect(readDeployedRelease(root)).toBe("v1.2.3");
  });

  it("names the tag and the built commit for a build after the release", () => {
    const root = repository();
    git(root, "tag", "v1.2.3");
    const head = commit(root, "after-release");
    expect(readDeployedRelease(root)).toBe(`v1.2.3+${head}`);
  });

  it("names the built commit when the release is not tagged in this checkout", () => {
    const root = repository();
    const head = git(root, "rev-parse", "--short=7", "HEAD");
    expect(readDeployedRelease(root)).toBe(`v1.2.3+${head}`);
  });

  it("does not take a tag on another commit for the release", () => {
    const root = repository();
    const tagged = commit(root, "tagged");
    git(root, "tag", "v1.2.3");
    git(root, "checkout", "--quiet", "--detach", "HEAD~1");
    const head = git(root, "rev-parse", "--short=7", "HEAD");
    expect(head).not.toBe(tagged);
    expect(readDeployedRelease(root)).toBe(`v1.2.3+${head}`);
  });

  it("names the bare tag in a source tree without Git", () => {
    expect(readDeployedRelease(checkout())).toBe("v1.2.3");
  });

  it.each([
    { version: 1 },
    { version: 1, release: "" },
    { version: 1, release: "1.2.3" },
    { version: 1, release: "v1.2" },
    { version: 1, release: 123 },
  ])(
    "fails the build when deploy/RELEASE.json names no release: %j",
    (record) => {
      expect(() => readDeployedRelease(repository(record))).toThrow(
        /must name the release/,
      );
    },
  );
});
