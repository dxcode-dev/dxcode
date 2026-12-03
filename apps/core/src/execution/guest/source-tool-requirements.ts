import { Schema } from "effect";

export const SOURCE_TOOL_VERSION_CONTRACT = Object.freeze({
  git: { minimum: [2, 39, 0], maximumMajor: 2 },
  gh: { minimum: [2, 40, 0], maximumMajor: 2 },
  gitLfs: { minimum: [3, 4, 0], maximumMajor: 3 },
} as const);

export class SourceRuntimeToolUnavailable extends Schema.TaggedError<SourceRuntimeToolUnavailable>()(
  "SourceRuntimeToolUnavailable",
  {
    tool: Schema.Literals(["git", "gh", "git-lfs"]),
    reason: Schema.Literals([
      "missing",
      "unsupported-version",
      "invalid-output",
    ]),
    action: Schema.Literal("update-orb-template"),
  },
) {}
