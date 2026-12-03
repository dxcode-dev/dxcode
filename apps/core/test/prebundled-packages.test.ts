import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  isWorkspaceSource,
  prebundledPackageImports,
  resolvedPath,
} from "./prebundled-packages.js";

/**
 * Core's worker tests pre-bundle third-party packages only. A pre-bundled
 * workspace package goes stale when its source changes, because Vite keys
 * the cache on the lockfile and config: on 2026-12-02 an Orb whose bundle of
 * `@dxcode/plugin-api` predated `conversations.receive` failed
 * conversations.test.ts with the operation undefined, while main passed.
 */
describe("the worker tests' pre-bundled packages", () => {
  const coreRoot = path.join(import.meta.dirname, "..");
  const listed = prebundledPackageImports(coreRoot);

  it("include no package of this workspace", () => {
    const workspace = listed.filter((specifier) => {
      const resolved = resolvedPath(specifier);
      return resolved !== undefined && isWorkspaceSource(resolved);
    });
    expect(workspace).toEqual([]);
  });

  it("leave out the plugin packages Core imports, as it does @dx/*", () => {
    for (const specifier of ["@dxcode/plugin-api", "@dx/domain", "@dx/api"]) {
      const resolved = resolvedPath(specifier);
      expect(resolved && isWorkspaceSource(resolved)).toBe(true);
      expect(listed).not.toContain(specifier);
    }
  });

  it("still pre-bundle third-party packages", () => {
    expect(listed).toContain("effect");
  });
});
