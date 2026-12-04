import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const TAG = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

const git = (root, ...args) =>
  execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();

/** The commit the release tag names in this checkout, if it has the tag. */
const taggedCommit = (root, release) => {
  try {
    return git(
      root,
      "rev-parse",
      "--verify",
      "--quiet",
      `refs/tags/${release}^{commit}`,
    );
  } catch {
    return undefined;
  }
};

/**
 * The release this checkout builds, as Core reports it (`__DX_RELEASE__`):
 * the `release` field of `deploy/RELEASE.json`, such as `v0.2.229`, when the
 * commit being built is that release's tag (production deploys the tag), and
 * `v0.2.229+fb6d386` for any other commit, so staging, branch previews, and
 * `pnpm dev` name what they run. A source tree without Git, such as an
 * unpacked release archive, reports the bare tag.
 *
 * Throws when the file or its `release` field is missing, or when the
 * checkout's Git cannot name the commit, so a build fails instead of
 * shipping a Core that cannot say what it runs.
 *
 * @param {string} [repositoryRoot]
 * @returns {string}
 */
export const readDeployedRelease = (
  repositoryRoot = resolve(import.meta.dirname, "../../.."),
) => {
  const path = resolve(repositoryRoot, "deploy/RELEASE.json");
  const record = JSON.parse(readFileSync(path, "utf8"));
  const release = record?.release;
  if (typeof release !== "string" || !TAG.test(release))
    throw new Error(
      `${path} must name the release this checkout builds in its "release" field, such as "v0.2.229"; found ${JSON.stringify(release)}.`,
    );
  if (!existsSync(resolve(repositoryRoot, ".git"))) return release;
  let head;
  try {
    head = git(repositoryRoot, "rev-parse", "HEAD");
  } catch (cause) {
    throw new Error(
      `Git could not name the commit ${repositoryRoot} builds, so the build cannot report its release.`,
      { cause },
    );
  }
  return taggedCommit(repositoryRoot, release) === head
    ? release
    : `${release}+${git(repositoryRoot, "rev-parse", "--short=7", "HEAD")}`;
};
