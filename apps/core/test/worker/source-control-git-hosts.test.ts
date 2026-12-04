import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import {
  ownerlessGitHosts,
  threadGitHosts,
} from "../../src/source-control/git-hosts.js";
import { createSourceControlRegistry } from "../../src/source-control/provider-registry.js";
import { sourceThreadOf } from "../../src/threads/threads.js";

const github = {
  host: "github.com",
  sshToHttps: true,
  runnerCredentialFallback: true,
};
const bitbucket = {
  host: "bitbucket.org",
  sshToHttps: true,
  runnerCredentialFallback: false,
};

// Bitbucket's `whileConnectedSql` as `threadGitHosts` runs it on D1: SSH
// bitbucket.org remotes use HTTPS only while the Thread owner's connection is
// active. GitHub's host applies always.
it("rewrites bitbucket.org only for a Thread whose owner's Bitbucket connection is active", async () => {
  const timestamp = new Date().toISOString();
  const workspaceId = "git-hosts-workspace";
  const owners = [
    { name: "active", status: "active" },
    { name: "reauthorize", status: "reauthorization-required" },
    { name: "disconnected", status: "disconnected" },
    { name: "none", status: undefined },
  ] as const;
  const threadOf = (index: number) =>
    `thr_00000000-0000-4000-8000-00000000274${index}`;
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, 'Git hosts', 'git-hosts', 1)",
    ).bind(workspaceId),
    ...owners.flatMap(({ name, status }, index) => {
      const owner = `git-hosts-${name}`;
      const project = `git-hosts-project-${name}`;
      return [
        env.DB.prepare(
          'INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, 1, 1)',
        ).bind(owner, owner, `${owner}@example.com`),
        env.DB.prepare(
          "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'owner', 1)",
        ).bind(`${owner}-member`, workspaceId, owner),
        env.DB.prepare(
          `INSERT INTO projects (
             id, owner_user_id, workspace_id, name, runner_profile_id,
             created_at, updated_at
           ) VALUES (?, ?, ?, ?, 'a1.medium', ?, ?)`,
        ).bind(project, owner, workspaceId, project, timestamp, timestamp),
        env.DB.prepare(
          "INSERT INTO threads (id, project_id, owner_user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
        ).bind(threadOf(index), project, owner, timestamp, timestamp),
        ...(status === undefined
          ? []
          : [
              env.DB.prepare(
                `INSERT INTO bitbucket_connection (
                   id, user_id, provider_account_id, account_name, status,
                   authorization_epoch, created_at, updated_at
                 ) VALUES (?, ?, ?, 'team', ?, 1, ?, ?)`,
              ).bind(
                `${owner}-connection`,
                owner,
                `{${name}}`,
                status,
                timestamp,
                timestamp,
              ),
            ]),
      ];
    }),
  ]);

  // `connected` reads D1 alone. The owner comes from the caller that holds
  // the Thread, as the terminal object passes it.
  const registry = createSourceControlRegistry({ db: env.DB, env: {} });
  const ownerOf = (threadId: string) => () =>
    sourceThreadOf(env.DB, threadId).then((thread) => thread?.ownerUserId);
  const hosts = await Promise.all(
    owners.map((_, index) =>
      threadGitHosts(registry, ownerOf(threadOf(index))),
    ),
  );

  expect(hosts).toEqual([[github, bitbucket], [github], [github], [github]]);
  // A Thread D1 does not have is no owner: GitHub's host alone.
  await expect(
    threadGitHosts(
      registry,
      ownerOf("thr_00000000-0000-4000-8000-000000002749"),
    ),
  ).resolves.toEqual([github]);
  expect(ownerlessGitHosts()).toEqual([github]);
});
