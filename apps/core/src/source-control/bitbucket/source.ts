import { sourceAccessDenied } from "../authority.js";
import type { SourceControlProvider } from "../provider.js";
import type { BitbucketEnv } from "./configuration.js";
import {
  authorizeBitbucketSource,
  bitbucketLiveGrant,
  readBitbucketThreadAuthority,
} from "./control-plane.js";
import { bitbucketFacts } from "./facts.js";
import { bitbucketAskedReach } from "./reach.js";
import { readBitbucketRepository } from "./repository-reader.js";
import {
  bitbucketNativeGitCredential,
  bitbucketOwnerClone,
  bitbucketRuntimeBroker,
  describeBitbucketError,
} from "./runtime.js";
import { bitbucketTokenRenewal } from "./token-renewer.js";

/**
 * What Bitbucket's adapter is built with: its D1, its part of the env, and
 * the fetch every call to Bitbucket goes through (the global `fetch` when
 * absent).
 */
export interface BitbucketHandles {
  readonly db: D1Database;
  readonly env: BitbucketEnv;
  readonly fetcher?: typeof fetch;
}

/**
 * Bitbucket decides repository access on every request, so a person's grant
 * is their one active connection, whichever account it signed in. Built once
 * with its handles.
 */
export const bitbucketSourceControlProvider = ({
  db,
  env,
  fetcher,
}: BitbucketHandles): SourceControlProvider => {
  const withFetch = fetcher === undefined ? {} : { fetcher };
  const connected = async (userId: string) =>
    (await db
      .prepare(
        "SELECT 1 AS connected FROM bitbucket_connection WHERE user_id = ? AND status = 'active' LIMIT 1",
      )
      .bind(userId)
      .first()) !== null;
  return {
    ...bitbucketFacts,
    authorize: async (input) => {
      if (input.owner.scope !== "personal")
        throw sourceAccessDenied(
          "personal-grant-not-allowed-for-workspace",
          "rebind",
        );
      return authorizeBitbucketSource({
        ...input,
        ...withFetch,
        db,
        bindings: env,
      });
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
          ...withFetch,
        },
        read,
      );
    },
    checkRunStart: async (run) => {
      // Run start's caller read the Thread (activation's target read).
      await readBitbucketThreadAuthority(db, run.read);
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
    connected,
    // Any active connection reaches the repository as far as dx's tables
    // can tell, so that answer is undecided; with `ask`, Bitbucket answers
    // with the person's own token (reach.ts).
    viewerReaches: async (userId, repositoryIds, options) => {
      if (options?.ask !== undefined)
        return bitbucketAskedReach(db, env, fetcher)(
          userId,
          repositoryIds,
          options.ask.workspaces,
          options.ask.deadlineMs,
        );
      const reaches = await connected(userId);
      return {
        reaches: new Set(reaches ? repositoryIds : []),
        connected: reaches,
        decided: false,
      };
    },
    tokenRenewal: bitbucketTokenRenewal(env, db, fetcher),
  };
};
