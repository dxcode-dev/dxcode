import { env } from "cloudflare:test";
import {
  ProjectRepository,
  ThreadRepository,
  type UserId,
  WorkspaceId,
} from "@dx/domain";
import { Effect, Schema } from "effect";
import { expect, it } from "vitest";
import { deleteWorkspace } from "../../src/settings/workspace/deletion.js";
import { project, thread } from "./fixtures.js";
import { runRepositories } from "./runtime.js";

// Deleting a workspace ends its GitHub access in the same D1 batch: its
// owner grants are disconnected and their repository selections deleted,
// its App setup and OAuth ceremonies are deleted, and so are the GitHub
// subscriptions of its Threads and Projects. Another workspace's rows and a
// person's own grant survive.

const owner = "wsdel-sc-owner" as UserId;
const workspaceId = "wsdel-sc-workspace";
const otherWorkspaceId = "wsdel-sc-other";
const now = "2026-12-03T00:00:00.000Z";

const workspaceProject = {
  ...project("prj_00000000-0000-4000-8000-00000000e001", owner, "Team"),
  workspaceId: Schema.decodeUnknownSync(WorkspaceId)(workspaceId),
};
const workspaceThread = thread(
  "thr_00000000-0000-4000-8000-00000000e101",
  workspaceProject.id,
  owner,
);
const personalProject = project(
  "prj_00000000-0000-4000-8000-00000000e002",
  owner,
  "Mine",
);
const personalThread = thread(
  "thr_00000000-0000-4000-8000-00000000e102",
  personalProject.id,
  owner,
);

const envelope = [
  "n".repeat(16),
  "c".repeat(32),
  "w".repeat(16),
  "k".repeat(64),
];
const credential = (id: string, scopeOwner: string) =>
  env.DB.prepare(
    `INSERT INTO integration_credential (id, owner_scope, owner_id, purpose,
       envelope_version, key_version, value_nonce, ciphertext,
       wrapped_key_nonce, wrapped_key, created_at, rotated_at)
     VALUES (?1, 'workspace', ?2, 'pkce-verifier', 1, 1, ?3, ?4, ?5, ?6, 'now', 'now')`,
  ).bind(id, scopeOwner, ...envelope);
const grant = (
  id: string,
  scope: string,
  scopeOwner: string,
  installation: string,
) =>
  env.DB.prepare(
    `INSERT INTO github_owner_grant (id, owner_scope, owner_id, installation_id,
       status, created_by_user_id, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, 'active', ?5, ?6, ?6)`,
  ).bind(id, scope, scopeOwner, installation, owner, now);
const selection = (grantId: string, installation: string) =>
  env.DB.prepare(
    `INSERT INTO github_owner_repository_selection (owner_grant_id,
       installation_id, provider_repository_id, selected_at, selected_by_user_id)
     VALUES (?1, ?2, ?2 || '-repo', ?3, ?4)`,
  ).bind(grantId, installation, now, owner);
const setupCeremony = (id: string, verifier: string) =>
  env.DB.prepare(
    `INSERT INTO github_setup_transaction (id, state_hash, actor_user_id,
       browser_session_id, owner_scope, owner_id, status,
       verifier_reference_id, expires_at, created_at)
     VALUES (?1, ?2, ?3, 'session', 'workspace', ?4, 'pending', ?5, ?6, ?6)`,
  ).bind(
    id,
    id.padEnd(64, "a").slice(0, 64),
    owner,
    workspaceId,
    verifier,
    now,
  );
const oauthCeremony = (id: string, verifier: string) =>
  env.DB.prepare(
    `INSERT INTO github_oauth_transaction (id, state_hash, actor_user_id,
       browser_session_id, verifier_reference_id, expires_at, created_at)
     VALUES (?1, ?2, ?3, 'session', ?4, ?5, ?5)`,
  ).bind(id, id.padEnd(64, "b").slice(0, 64), owner, verifier, now);
const subscription = (id: string, threadId: string, projectId: string | null) =>
  env.DB.prepare(
    `INSERT INTO github_subscription (id, owner_user_id, thread_id, title,
       repository, filter_kind, filter_json, destination, project_id, automatic,
       enabled, state, equivalence_key, created_at, updated_at)
     VALUES (?1, ?2, ?3, 'CI', 'o/r', 'ci', '{}', 'this-thread', ?4, 0, 1,
       'active', ?5, ?6, ?6)`,
  ).bind(id, owner, threadId, projectId, id.slice(4).padEnd(64, "0"), now);

const count = async (sql: string, ...values: Array<unknown>) =>
  (
    await env.DB.prepare(sql)
      .bind(...values)
      .first<{ n: number }>()
  )?.n;

it("ends the workspace's GitHub access in its deletion batch, and nothing else's", async () => {
  await env.DB.batch([
    env.DB.prepare(
      'INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, 1, 1)',
    ).bind(owner, "Owner", `${owner}@example.com`),
    env.DB.prepare(
      "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, 'Team', 'wsdel-sc', 1), (?, 'Other', 'wsdel-sc-other', 1)",
    ).bind(workspaceId, otherWorkspaceId),
    env.DB.prepare(
      "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES ('wsdel-sc-m', ?, ?, 'owner', 1)",
    ).bind(workspaceId, owner),
    ...["9501", "9502", "9503"].flatMap((installation) => [
      env.DB.prepare(
        `INSERT INTO github_installation (installation_id, app_id,
           provider_account_id, provider_account_login, provider_account_type,
           repository_selection, status, permissions_version, created_at,
           updated_at)
         VALUES (?1, '12345', ?1 || '-account', 'team', 'organization',
           'selected', 'active', 1, ?2, ?2)`,
      ).bind(installation, now),
      env.DB.prepare(
        `INSERT INTO github_installation_repository (installation_id,
           provider_repository_id, full_name, web_url, visibility, entitled,
           last_reconciled_at)
         VALUES (?1, ?1 || '-repo', 'team/repository',
           'https://github.com/team/repository', 'private', 1, ?2)`,
      ).bind(installation, now),
    ]),
    grant("wsdel-sc-grant", "workspace", workspaceId, "9501"),
    grant("wsdel-sc-other-grant", "workspace", otherWorkspaceId, "9502"),
    grant("wsdel-sc-own-grant", "personal", owner, "9503"),
    selection("wsdel-sc-grant", "9501"),
    selection("wsdel-sc-other-grant", "9502"),
    selection("wsdel-sc-own-grant", "9503"),
    credential("wsdel-sc-verifier", workspaceId),
    credential("wsdel-sc-other-verifier", otherWorkspaceId),
    setupCeremony("1", "wsdel-sc-verifier"),
    oauthCeremony("2", "wsdel-sc-verifier"),
    oauthCeremony("3", "wsdel-sc-other-verifier"),
  ]);
  await runRepositories(
    Effect.gen(function* () {
      const projects = yield* ProjectRepository;
      yield* projects.insert(workspaceProject);
      yield* projects.insert(personalProject);
      const threads = yield* ThreadRepository;
      yield* threads.insert(workspaceThread);
      yield* threads.insert(personalThread);
    }),
  );
  await env.DB.batch([
    subscription(`ghs_${"1".repeat(32)}`, workspaceThread.id, null),
    subscription(
      `ghs_${"2".repeat(32)}`,
      personalThread.id,
      workspaceProject.id,
    ),
    subscription(
      `ghs_${"3".repeat(32)}`,
      personalThread.id,
      personalProject.id,
    ),
  ]);

  await deleteWorkspace(
    env.DB,
    {
      workspaceId,
      displayName: "Team",
      shortName: "wsdel-sc",
      role: "owner",
      userId: owner,
    },
    { confirmShortName: "wsdel-sc", threads: "keep" },
  );

  const grants = await env.DB.prepare(
    "SELECT id, status FROM github_owner_grant WHERE id LIKE 'wsdel-sc-%' ORDER BY id",
  ).all<{ id: string; status: string }>();
  expect(grants.results).toEqual([
    { id: "wsdel-sc-grant", status: "disconnected" },
    { id: "wsdel-sc-other-grant", status: "active" },
    { id: "wsdel-sc-own-grant", status: "active" },
  ]);
  const selections = await env.DB.prepare(
    "SELECT owner_grant_id FROM github_owner_repository_selection WHERE owner_grant_id LIKE 'wsdel-sc-%' ORDER BY owner_grant_id",
  ).all<{ owner_grant_id: string }>();
  expect(selections.results.map((row) => row.owner_grant_id)).toEqual([
    "wsdel-sc-other-grant",
    "wsdel-sc-own-grant",
  ]);
  expect(
    await count(
      "SELECT count(*) AS n FROM github_setup_transaction WHERE id = '1'",
    ),
  ).toBe(0);
  expect(
    await count(
      "SELECT count(*) AS n FROM github_oauth_transaction WHERE id IN ('2', '3')",
    ),
  ).toBe(1);
  expect(
    await count(
      "SELECT count(*) AS n FROM integration_credential WHERE id = 'wsdel-sc-verifier'",
    ),
  ).toBe(0);
  const subscriptions = await env.DB.prepare(
    "SELECT id FROM github_subscription WHERE owner_user_id = ?",
  )
    .bind(owner)
    .all<{ id: string }>();
  expect(subscriptions.results.map((row) => row.id)).toEqual([
    `ghs_${"3".repeat(32)}`,
  ]);
});
