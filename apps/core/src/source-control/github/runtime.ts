import { SourceControlProviderFailure } from "@dx/domain";
import { Effect, Layer } from "effect";
import { threadDaemonLogger } from "../../logging.js";
import { SourceAuditD1 } from "../audit.js";
import type { SourceControlProvider } from "../provider.js";
import { SourceRuntimeBroker, SourceRuntimeBrokerLive } from "../runtime.js";
import { SourceAuthorityRepositoryD1 } from "../runtime-authority.js";
import {
  GITHUB_CLI_WRAPPER_INSTALL_COMMAND,
  githubCliWrapper,
} from "./cli-wrapper.js";
import {
  GitHubControlPlaneForbidden,
  readGitHubUserAccessToken,
} from "./control-plane.js";
import { GitHubProviderError } from "./provider-http.js";
import {
  GITHUB_CONFIG_DIRECTORY,
  GitHubRuntimeAdapterLive,
} from "./runtime-adapter.js";
import { threadToken } from "./thread-token-cache.js";

/**
 * Every command gets a one-repository installation token with the least
 * permissions its operation needs, rechecked before and after and audited.
 */
export const githubRuntimeBroker: SourceControlProvider["runtimeBroker"] = ({
  db,
  bindings,
  authorizationPolicy,
}) => {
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
        GitHubRuntimeAdapterLive({ bindings }),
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
export const githubNativeGitCredential: SourceControlProvider["nativeGitCredential"] =
  async ({ db, bindings, threadId, host }) => {
    if (host !== "github.com") return undefined;
    // One D1 round trip while the token resolved moments ago still stands.
    const issued = await threadToken(
      db,
      threadId,
      "connection",
      (ownerUserId) => readGitHubUserAccessToken(bindings, db, ownerUserId),
      { activeOnly: true },
    );
    if (issued?.token === undefined) return undefined;
    threadDaemonLogger.info("Native GitHub credential issued.", {
      event: "native_git_credential",
      threadId,
      actorUserId: issued.ownerUserId,
      provider: "github",
      cached: issued.cached,
    });
    return { username: "x-access-token", password: issued.token };
  };

export const githubOwnerClone: SourceControlProvider["ownerClone"] = {
  token: ({ bindings, db, userId }) =>
    readGitHubUserAccessToken(bindings, db, userId),
  unavailable: () => false,
  // The template's exact-repository helper hands the token to Git.
  environment: (token, repository) => ({
    DX_SOURCE_PROVIDER: "github",
    DX_GIT_ALLOWED_PATH: repository.fullName,
    GH_TOKEN: token,
  }),
};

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

export const githubCli: NonNullable<SourceControlProvider["cli"]> = {
  connectedSql: (userId) => `EXISTS (
    SELECT 1 FROM github_user_authorization github_cli
     WHERE github_cli.user_id = ${userId} AND github_cli.status = 'active'
       AND github_cli.access_token_reference_id IS NOT NULL
  )`,
  installCommand: GITHUB_CLI_WRAPPER_INSTALL_COMMAND,
  installEnvironment: () => ({ DX_GH_WRAPPER: githubCliWrapper() }),
};

export const githubProtectedEnvironment = {
  GH_TOKEN: "",
  GITHUB_TOKEN: "",
  GH_ENTERPRISE_TOKEN: "",
  GITHUB_ENTERPRISE_TOKEN: "",
  GH_DEBUG: "",
  GH_HOST: "github.com",
  GH_REPO: "",
  GH_CONFIG_DIR: GITHUB_CONFIG_DIRECTORY,
  GH_PROMPT_DISABLED: "1",
} as const;
