import { SourceControlProviderFailure } from "@dx/domain";
import { Effect, Layer } from "effect";
import { threadDaemonLogger } from "../../logging.js";
import { SourceAuditD1 } from "../audit.js";
import type { SourceControlProvider } from "../provider.js";
import { SourceRuntimeBroker, SourceRuntimeBrokerLive } from "../runtime.js";
import { SourceAuthorityRepositoryD1 } from "../runtime-authority.js";
import type { GitHubEnv } from "./configuration.js";
import {
  GitHubControlPlaneForbidden,
  readGitHubUserAccessToken,
} from "./control-plane.js";
import { GitHubProviderError } from "./provider-http.js";
import { GitHubRuntimeAdapterLive } from "./runtime-adapter.js";
import { threadToken } from "./thread-token-cache.js";

/** What GitHub's adapter is built with: its D1 and its part of the env. */
export interface GitHubHandles {
  readonly db: D1Database;
  readonly env: GitHubEnv;
  /** Every call to GitHub goes through it; the global `fetch` when absent. */
  readonly fetcher?: typeof fetch;
}

/**
 * Every command gets a one-repository installation token with the least
 * permissions its operation needs, rechecked before and after and audited.
 */
export const githubRuntimeBroker =
  ({ db, env }: GitHubHandles): SourceControlProvider["runtimeBroker"] =>
  (authorizationPolicy) => {
    const failure = () =>
      Layer.effect(
        SourceRuntimeBroker,
        Effect.fail(
          new SourceControlProviderFailure({
            provider: "github",
            retryable: false,
          }),
        ),
      );
    const layer = SourceRuntimeBrokerLive().pipe(
      Layer.provide(
        Layer.mergeAll(
          SourceAuthorityRepositoryD1(db),
          authorizationPolicy,
          GitHubRuntimeAdapterLive({ bindings: env }),
          SourceAuditD1(db),
        ),
      ),
      Layer.catchTag("ConfigError", failure),
      Layer.catchTag("GitHubAppConfigurationInvalid", failure),
    );
    return SourceRuntimeBroker.of({
      withCommandEnvironment: (
        threadId,
        actorUserId,
        request,
        callback,
        targetProviderRepositoryId,
      ) =>
        Effect.gen(function* () {
          return yield* (yield* SourceRuntimeBroker).withCommandEnvironment(
            threadId,
            actorUserId,
            request,
            callback,
            targetProviderRepositoryId,
          );
        }).pipe(Effect.provide(layer)),
    });
  };

/** github.com receives the Thread owner's GitHub App user token. */
export const githubNativeGitCredential =
  ({ db, env }: GitHubHandles): SourceControlProvider["nativeGitCredential"] =>
  async ({ thread, host }) => {
    if (host !== "github.com") return undefined;
    // One D1 round trip while the token resolved moments ago still stands.
    // The caller checks, in this same call, that the Thread is active.
    const issued = await threadToken(db, thread, "connection", () =>
      readGitHubUserAccessToken(env, db, thread.ownerUserId),
    );
    if (issued.token === undefined) return undefined;
    threadDaemonLogger.info("Native GitHub credential issued.", {
      event: "native_git_credential",
      threadId: thread.threadId,
      actorUserId: thread.ownerUserId,
      provider: "github",
      cached: issued.cached,
    });
    return { username: "x-access-token", password: issued.token };
  };

export const githubOwnerClone = ({
  db,
  env,
}: GitHubHandles): SourceControlProvider["ownerClone"] => ({
  token: (userId) => readGitHubUserAccessToken(env, db, userId),
  unavailable: () => false,
  // The template's exact-repository helper hands the token to Git.
  environment: (token, repository) => ({
    DX_SOURCE_PROVIDER: "github",
    DX_GIT_ALLOWED_PATH: repository.fullName,
    GH_TOKEN: token,
  }),
});

export const describeGitHubError: SourceControlProvider["describeError"] = (
  cause,
) =>
  cause instanceof GitHubControlPlaneForbidden
    ? { category: "forbidden", reconnect: true }
    : cause instanceof GitHubProviderError
      ? {
          category: cause.category,
          reconnect:
            cause.category === "unauthorized" || cause.category === "forbidden",
        }
      : undefined;

/** Whether the user has an active GitHub sign-in that holds a user token. */
export const githubConnected =
  ({ db }: Pick<GitHubHandles, "db">): SourceControlProvider["connected"] =>
  async (userId) =>
    (await db
      .prepare(`
        SELECT 1 AS connected FROM github_user_authorization
         WHERE user_id = ? AND status = 'active'
           AND access_token_reference_id IS NOT NULL
         LIMIT 1
      `)
      .bind(userId)
      .first()) !== null;
