import { describe, expect, it, vi } from "vitest";

// The Release gate's check that a plugin object's audit row names a person
// (wiki/plugin-objects-design.md, "The host's entry", Audit). Ways it could
// fail: a workspace install's row names the workspace as its person, a
// workspace install with no installer writes a row naming nobody real, or
// a personal install's row names someone other than its owner.

const rows = vi.hoisted(() => [] as Array<{ ownerUserId: string }>);
vi.mock("../audit/audit.js", () => ({
  insertPluginAudit: async (_db: unknown, row: { ownerUserId: string }) => {
    rows.push(row);
    return "pla_test";
  },
}));

const { auditObject } = await import("./audit.js");

const row = {
  action: "create",
  object: "Room",
  name: "standup",
  outcome: "success",
} as const;
const base = { pluginId: "plg_1", name: "rooms", version: "1.0.0" };

describe("a plugin object's audit row", () => {
  it("names the person the install acts as, or is not written", async () => {
    rows.length = 0;
    const db = {} as D1Database;
    await auditObject(
      db,
      {
        ...base,
        scope: "workspace",
        targetId: "org_acme",
        installedByUserId: "usr_ada",
      },
      row,
    );
    await auditObject(
      db,
      { ...base, scope: "personal", targetId: "usr_ben" },
      row,
    );
    // A workspace install with no installer acts as nobody: no row, never
    // one naming the workspace.
    await auditObject(
      db,
      { ...base, scope: "workspace", targetId: "org_acme" },
      row,
    );
    await auditObject(
      db,
      { ...base, scope: "repository", targetId: "prj_x" },
      row,
    );
    expect(rows.map(({ ownerUserId }) => ownerUserId)).toEqual([
      "usr_ada",
      "usr_ben",
    ]);
  });
});
