import { sourceAccessDenied } from "../authority.js";
import type { SourceControlProvider } from "../provider.js";
import type { BitbucketEnv } from "./configuration.js";
import {
  authorizeBitbucketSource,
  bitbucketLiveGrant,
  readBitbucketThreadAuthority,
  recheckBitbucketThreadSource,
} from "./control-plane.js";
import { bitbucketFacts } from "./facts.js";
import { readBitbucketRepository } from "./repository-reader.js";
import {
  bitbucketNativeGitCredential,
  bitbucketOwnerClone,
  bitbucketRuntimeBroker,
  describeBitbucketError,
} from "./runtime.js";
import { bitbucketTokenRenewal } from "./token-renewer.js";

/** What Bitbucket's adapter is built with: its D1 and its part of the env. */
export interface BitbucketHandles {
  readonly db: D1Database;
  readonly env: BitbucketEnv;
}

/**
 * Bitbucket decides repository access on every request, so a person's grant
 * is their one active connection, whichever account it signed in. Built once
 * with its handles.
 */
export const bitbucketSourceControlProvider = ({
  db,
  env,
}: BitbucketHandles): SourceControlProvider => ({
  ...bitbucketFacts,
  authorize: async (input) => {
    if (input.owner.scope !== "personal")
      throw sourceAccessDenied(
        "personal-grant-not-allowed-for-workspace",
        "rebind",
      );
    return authorizeBitbucketSource({ ...input, db, bindings: env });
  },
  readRepository: async (input, read) => {
    if (input.owner.scope !== "personal")
      throw sourceAccessDenied(
        "personal-grant-not-allowed-for-workspace",
        "rebind",
      );
    return readBitbucketRepository(
      {
        db,
        bindings: env,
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
  recheckThreadSource: (input) =>
    recheckBitbucketThreadSource({ ...input, db, bindings: env }),
  checkRunStart: async (run) => {
    await readBitbucketThreadAuthority(db, run.threadId, run.ownerUserId);
  },
  memberGrant: async (input) =>
    db
      .prepare(
        "SELECT id FROM bitbucket_connection WHERE user_id = ? AND status = 'active' LIMIT 1",
      )
      .bind(input.userId)
      .first<{ id: string }>(),
  liveGrant: (input) => bitbucketLiveGrant(db, input),
  isWorkspaceGrant: async () => false,
  runtimeBroker: () => bitbucketRuntimeBroker(db, env),
  nativeGitCredential: bitbucketNativeGitCredential(db, env),
  ownerClone: bitbucketOwnerClone(db, env),
  describeError: describeBitbucketError,
  connected: async (userId) =>
    (await db
      .prepare(
        "SELECT 1 AS connected FROM bitbucket_connection WHERE user_id = ? AND status = 'active' LIMIT 1",
      )
      .bind(userId)
      .first()) !== null,
  tokenRenewal: bitbucketTokenRenewal(env, db),
});
