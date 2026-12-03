import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

// An adapter hands its events to the features that follow them; it never
// calls them (wiki/architecture-direction.md, "Provider tools"). GitHub's
// webhook route once called `automations/deliver.ts` itself: now it hands
// each translated webhook to the listener `app.ts` sets, and
// `automations/` subscribes. Example: `source-control/github/routes.ts`
// importing `../../automations/deliver.js` fails here.
const ROOT = import.meta.dirname;
const CONSUMERS = ["automations"];

const files = (directory: string): string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return files(path);
    return entry.name.endsWith(".ts") && !entry.name.includes(".test.")
      ? [path]
      : [];
  });

const IMPORT = /\bfrom\s+["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/g;

describe("source-control's consumers", () => {
  it("are never imported from inside source-control/", () => {
    const reaching = files(ROOT).flatMap((path) =>
      [...readFileSync(path, "utf8").matchAll(IMPORT)].flatMap((match) => {
        const specifier = match[1] ?? match[2] ?? "";
        if (!specifier.startsWith(".")) return [];
        const target = relative(ROOT, join(path, "..", specifier));
        return CONSUMERS.some((consumer) =>
          target.startsWith(join("..", consumer)),
        )
          ? [`${relative(ROOT, path)} → ${specifier}`]
          : [];
      }),
    );
    expect(reaching).toEqual([]);
  });
});
