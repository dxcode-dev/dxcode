import { SOURCE_CONTROL_CONTRACT_VERSION } from "@dx/domain";
import { sourceAccessDenied } from "../authority.js";
import type { SourceControlProvider } from "../provider.js";
import {
  authorizeBitbucketSource,
  readBitbucketThreadAuthority,
  recheckBitbucketThreadSource,
} from "./control-plane.js";
import { readBitbucketRepository } from "./repository-reader.js";
import {
  bitbucketNativeGitCredential,
  bitbucketOwnerClone,
  bitbucketProtectedEnvironment,
  bitbucketRuntimeBroker,
  describeBitbucketError,
} from "./runtime.js";
import { bitbucketTokenRenewal } from "./token-renewer.js";

/**
 * Bitbucket decides repository access on every request, so a person's grant
 * is their one active connection, whichever account it signed in.
 */
export const bitbucketSourceControlProvider: SourceControlProvider = {
  descriptor: {
    contractVersion: SOURCE_CONTROL_CONTRACT_VERSION,
    provider: "bitbucket",
    availability: "enabled",
    displayName: "Bitbucket",
    capabilities: [
      "personal-grant",
      "repository-discovery",
      "repository-selection",
      "runtime-read",
      "runtime-write",
    ],
  },
  authorize: async (input) => {
    if (input.owner.scope !== "personal")
      throw sourceAccessDenied(
        "personal-grant-not-allowed-for-workspace",
        "rebind",
      );
    return authorizeBitbucketSource(input);
  },
  readRepository: async (input, read) => {
    if (input.owner.scope !== "personal")
      throw sourceAccessDenied(
        "personal-grant-not-allowed-for-workspace",
        "rebind",
      );
    return readBitbucketRepository(
      {
        db: input.db,
        bindings: input.bindings,
        userId: input.owner.id,
        grantId: input.grantId,
        repositoryId: input.repositoryId,
        ...(input.workspaceId === undefined
          ? {}
          : { workspaceId: input.workspaceId }),
        ...(input.fetcher === undefined ? {} : { fetcher: input.fetcher }),
      },
      read,
    );
  },
  recheckThreadSource: (input) => recheckBitbucketThreadSource(input),
  checkRunStart: async (db, run) => {
    await readBitbucketThreadAuthority(db, run.threadId, run.ownerUserId);
  },
  memberGrant: async (db, input) =>
    db
      .prepare(
        "SELECT id FROM bitbucket_connection WHERE user_id = ? AND status = 'active' LIMIT 1",
      )
      .bind(input.userId)
      .first<{ id: string }>(),
  liveGrant: async (db, input) => {
    const row = await db
      .prepare(`
        SELECT id, authorization_epoch FROM bitbucket_connection
         WHERE user_id = ? AND status = 'active'
         ORDER BY id = ? DESC, updated_at DESC LIMIT 1
      `)
      .bind(input.userId, input.preferredGrantId)
      .first<{ id: string; authorization_epoch: number }>();
    return row === null
      ? undefined
      : {
          grantId: row.id,
          installationId: null,
          authorizationEpoch: Number(row.authorization_epoch),
          installationEpoch: 0,
        };
  },
  isWorkspaceGrant: async () => false,
  runtimeBroker: ({ db, bindings }) => bitbucketRuntimeBroker(db, bindings),
  nativeGitCredential: bitbucketNativeGitCredential,
  ownerClone: bitbucketOwnerClone,
  describeError: describeBitbucketError,
  tokenRenewal: bitbucketTokenRenewal,
  // Bitbucket has no workflow permission, but dx still proves the range
  // before pushing, as it always has.
  push: {
    workflowPaths: [".github/workflows"],
    workflowOperation: "contents-push",
    lfsBeforePush: true,
  },
  protectedEnvironment: bitbucketProtectedEnvironment,
  // While the Thread owner has an active Bitbucket connection, SSH
  // bitbucket.org remotes use HTTPS so the native credential helper applies.
  gitHosts: [
    {
      host: "bitbucket.org",
      sshToHttps: {
        whileConnectedSql: (userId) => `EXISTS (
          SELECT 1 FROM bitbucket_connection bitbucket_git
           WHERE bitbucket_git.user_id = ${userId}
             AND bitbucket_git.status = 'active'
        )`,
      },
      runnerCredentialFallback: false,
    },
  ],
};
