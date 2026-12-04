import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { pluginCallerRole } from "./caller-role.js";

// `ctx.caller.role` (wiki/plugin-screens-design.md, "How a screen calls
// dx"). Ways it could fail: a workspace member read as admin; an admin or
// the workspace's owner read as member; an admin of another workspace read
// as admin of this one; a member of a shared Thread read as the owner of
// its owner's personal install; a person with no membership read as
// anything but member; a call no person made (a webhook, a schedule, a
// channel's message, run as the installer) read as the installer's role.

const db = (() => {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(
    "CREATE TABLE member (id TEXT, organizationId TEXT, userId TEXT, role TEXT)",
  );
  for (const [org, user, role] of [
    ["org_acme", "usr_ada", "owner"],
    ["org_acme", "usr_oscar", "admin"],
    ["org_acme", "usr_priya", "member"],
    ["org_acme", "usr_aud", "auditor"],
    ["org_globex", "usr_gil", "admin"],
  ])
    sqlite
      .prepare("INSERT INTO member VALUES (?, ?, ?, ?)")
      .run(`${org}-${user}`, org, user, role);
  return {
    prepare: (query: string) => ({
      bind: (...values: Array<string>) => ({
        first: async () => sqlite.prepare(query).get(...values) ?? null,
      }),
    }),
  } as unknown as D1Database;
})();

const workspace = { scope: "workspace", targetId: "org_acme" } as const;
const personal = { scope: "personal", targetId: "usr_priya" } as const;
const repository = { scope: "repository", targetId: "prj_api" } as const;

describe("ctx.caller.role", () => {
  it.each([
    ["usr_ada", "admin"],
    ["usr_oscar", "admin"],
    ["usr_priya", "member"],
    ["usr_aud", "member"],
    ["usr_gil", "member"],
    ["usr_stranger", "member"],
  ])("a workspace install: %s is %s", async (userId, role) => {
    expect(
      await pluginCallerRole(db, workspace, {
        userId,
        ownerUserId: userId,
        personActed: true,
      }),
    ).toBe(role);
  });

  it("a personal install: its person is owner, a shared Thread's member is not", async () => {
    expect(
      await pluginCallerRole(db, personal, {
        userId: "usr_priya",
        ownerUserId: "usr_priya",
        personActed: true,
      }),
    ).toBe("owner");
    expect(
      await pluginCallerRole(db, personal, {
        userId: "usr_oscar",
        ownerUserId: "usr_priya",
        personActed: true,
      }),
    ).toBe("member");
  });

  it("a repository's plugin: the Thread's owner is owner", async () => {
    expect(
      await pluginCallerRole(db, repository, {
        userId: "usr_priya",
        ownerUserId: "usr_priya",
        personActed: true,
      }),
    ).toBe("owner");
    expect(
      await pluginCallerRole(db, repository, {
        userId: "usr_oscar",
        ownerUserId: "usr_priya",
        personActed: true,
      }),
    ).toBe("member");
  });

  it.each([
    ["the workspace's owner", workspace, "usr_ada"],
    ["an admin", workspace, "usr_oscar"],
    ["a personal install's person", personal, "usr_priya"],
  ])(
    "is member for a call no person made, run as %s",
    async (_who, install, userId) => {
      expect(
        await pluginCallerRole(db, install, {
          userId,
          ownerUserId: userId,
          personActed: false,
        }),
      ).toBe("member");
    },
  );
});
