import {
  SourceControlAccessDenied,
  SourceControlProviderFailure,
} from "@dx/domain";
import { Effect, Redacted } from "effect";
import { type SourceOwner, sourceAccessDenied } from "../authority.js";
import type { AuthorizedSource, SourceControlProvider } from "../provider.js";
import { createGitHubAppJwt } from "./app-auth.js";
import { loadGitHubAppConfiguration } from "./configuration.js";
import {
  readGitHubUserAccessToken,
  syncGitHubCollaboratorGrants,
} from "./control-plane.js";
import { githubFacts } from "./facts.js";
import {
  githubHealing,
  githubMemberGrant,
  githubViewerReaches,
  readLiveGrantAuthority,
  validateLiveGrantAuthority,
} from "./grants.js";
import { githubIssueEvents } from "./issue-events.js";
import {
  createGitHubProvider,
  GitHubProviderError,
  type GitHubResolvedSource,
} from "./provider-http.js";
import { createGitHubRepositoryReader } from "./repository-reader.js";
import {
  describeGitHubError,
  type GitHubHandles,
  githubConnected,
  githubNativeGitCredential,
  githubOwnerClone,
  githubRuntimeBroker,
} from "./runtime.js";
import { githubTokenRenewal } from "./token-renewer.js";

const providerFailure = (cause: unknown) => {
  if (cause instanceof SourceControlAccessDenied) return cause;
  if (cause instanceof GitHubProviderError) {
    if (["not-found", "forbidden", "unauthorized"].includes(cause.category))
      return sourceAccessDenied("repository-access-removed", "rebind");
    return new SourceControlProviderFailure({
      provider: "github",
      retryable:
        cause.category === "rate-limited" || cause.category === "unavailable",
    });
  }
  return new SourceControlProviderFailure({
    provider: "github",
    retryable: true,
  });
};

const INSTALLATION_DENIAL_CLEANUP_TIMEOUT_MS = 1_000;

type SettledPromise<T> =
  | { readonly status: "fulfilled"; readonly value: T }
  | { readonly status: "rejected"; readonly reason: unknown };

const settlePromise = <T>(start: () => Promise<T>) =>
  Promise.resolve()
    .then(start)
    .then(
      (value): SettledPromise<T> => ({ status: "fulfilled", value }),
      (reason): SettledPromise<T> => ({ status: "rejected", reason }),
    );

const cleanupSettledLease = async <T>(
  leaseResult: Promise<SettledPromise<T>>,
  revoke: (lease: T) => Promise<unknown>,
  waitUntil?: (promise: Promise<unknown>) => void,
) => {
  const cleanup = leaseResult.then(async (result) => {
    if (result.status !== "fulfilled") return;
    try {
      await revoke(result.value);
    } catch {
      // Revocation is best effort; the provider lease has a natural expiry.
    }
  });
  waitUntil?.(cleanup);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, INSTALLATION_DENIAL_CLEANUP_TIMEOUT_MS);
  });
  try {
    await Promise.race([cleanup, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

/**
 * Runs `use` with a one-repository, read-minimum GitHub installation token for
 * a live, entitled grant, then revokes the token and fails closed when the
 * grant's epochs moved meanwhile. It answers the grant as `use` saw it.
 * Provider errors pass through unmapped.
 */
const withGitHubLease = async (
  { db, env, fetcher }: GitHubHandles,
  input: {
    readonly owner: SourceOwner;
    readonly grantId: string;
    readonly repositoryId: string;
    readonly waitUntil?: (promise: Promise<unknown>) => void;
  },
  use: (
    provider: ReturnType<typeof createGitHubProvider>,
    token: string,
  ) => Promise<void>,
) => {
  const before = validateLiveGrantAuthority(
    await readLiveGrantAuthority(
      db,
      input.owner,
      input.grantId,
      input.repositoryId,
    ),
  );
  const config = await Effect.runPromise(loadGitHubAppConfiguration(env));
  const provider = createGitHubProvider(config, fetcher);
  const appJwt = await createGitHubAppJwt({
    appId: config.appId,
    privateKeyPem: Redacted.value(config.privateKeyPem),
  });
  const installationResult = settlePromise(() =>
    provider
      .getInstallation(appJwt, before.installation_id)
      .then((installation) => {
        if (installation.suspendedAt !== undefined)
          throw sourceAccessDenied("installation-suspended", "reconfigure");
        if (
          installation.permissions.contents !== "write" ||
          installation.permissions.metadata !== "read"
        )
          throw sourceAccessDenied(
            "installation-permissions-changed",
            "reconfigure",
          );
      }),
  );
  const leaseResult = settlePromise(() =>
    provider.createInstallationToken(appJwt, before.installation_id, {
      repositoryId: input.repositoryId,
      permissions: { contents: "read", metadata: "read" },
    }),
  );
  const installation = await installationResult;
  if (installation.status === "rejected") {
    await cleanupSettledLease(
      leaseResult,
      (value) => provider.revokeInstallationToken(value.token),
      input.waitUntil,
    );
    throw installation.reason;
  }
  const leaseOutcome = await leaseResult;
  if (leaseOutcome.status === "rejected") throw leaseOutcome.reason;
  const lease = leaseOutcome.value;
  try {
    await use(provider, lease.token);
  } finally {
    // The token expires on its own; revoking it need not delay the answer.
    const revocation = provider.revokeInstallationToken(lease.token).then(
      () => undefined,
      () => undefined,
    );
    if (input.waitUntil === undefined) await revocation;
    else input.waitUntil(revocation);
  }
  const after = validateLiveGrantAuthority(
    await readLiveGrantAuthority(
      db,
      input.owner,
      input.grantId,
      input.repositoryId,
    ),
  );
  if (
    before.grant_epoch !== after.grant_epoch ||
    before.installation_epoch !== after.installation_epoch ||
    before.policy_revision !== after.policy_revision
  )
    throw sourceAccessDenied("stale-authorization-epoch", "retry");
  return before;
};

/**
 * GitHub's adapter, built once with its D1, its part of the env, and the
 * fetch it calls GitHub with (`GitHubHandles`).
 */
export const githubSourceControlProvider = (
  handles: GitHubHandles,
): SourceControlProvider => {
  const { db, env } = handles;
  return {
    ...githubFacts,
    authorize: async (input): Promise<AuthorizedSource> => {
      try {
        let resolved: GitHubResolvedSource | undefined;
        let files: Readonly<Record<string, string>> | undefined;
        const before = await withGitHubLease(
          handles,
          input,
          async (provider, token) => {
            resolved = await provider.resolveRepositorySource(
              token,
              input.repositoryId,
            );
            if (input.readFiles !== undefined)
              files = await provider.readFiles(
                token,
                input.repositoryId,
                resolved.commitSha,
                input.readFiles.paths,
                input.readFiles.maxBytes,
              );
          },
        );
        if (resolved === undefined)
          throw sourceAccessDenied("stale-binding", "rebind");
        return {
          provider: "github",
          owner: input.owner,
          grantId: input.grantId,
          installationId: before.installation_id,
          providerRepositoryId: resolved.repository.id,
          fullName: resolved.repository.fullName,
          webUrl: resolved.repository.webUrl,
          cloneUrl: resolved.repository.cloneUrl,
          defaultBranch: resolved.repository.defaultBranch,
          visibility: resolved.repository.visibility,
          commitSha: resolved.commitSha,
          authorizationEpoch: before.grant_epoch,
          installationEpoch: before.installation_epoch,
          policyRevision: before.policy_revision,
          ...(files === undefined ? {} : { files }),
        };
      } catch (cause) {
        throw providerFailure(cause);
      }
    },
    readRepository: async (input, read) => {
      const values: Array<Awaited<ReturnType<typeof read>>> = [];
      await withGitHubLease(handles, input, async (_provider, token) => {
        values.push(
          await read(
            createGitHubRepositoryReader({
              target: { repositoryId: input.repositoryId },
              token,
              ...(handles.fetcher === undefined
                ? {}
                : { fetcher: handles.fetcher }),
            }),
          ),
        );
      });
      const [value] = values;
      if (values.length !== 1)
        throw sourceAccessDenied("stale-binding", "retry");
      return value as Awaited<ReturnType<typeof read>>;
    },
    checkRunStart: async (run) => {
      const live = validateLiveGrantAuthority(
        await readLiveGrantAuthority(
          db,
          undefined,
          run.grantId,
          run.providerRepositoryId,
        ),
      );
      if (
        live.installation_id !== run.installationId ||
        live.grant_epoch !== run.authorizationEpoch ||
        live.installation_epoch !== run.installationEpoch ||
        live.policy_revision !== run.policyRevision
      )
        throw sourceAccessDenied("stale-authorization-epoch", "retry");
    },
    memberGrant: (input) => githubMemberGrant(db, input),
    ...githubHealing(db),
    // A collaborator on the repository reaches it through the creator's
    // installation while GitHub lists it for their own GitHub sign-in.
    refreshMemberGrants: ({ userId, missing }) =>
      syncGitHubCollaboratorGrants(env, db, userId, missing),
    runtimeBroker: githubRuntimeBroker(handles),
    nativeGitCredential: githubNativeGitCredential(handles),
    ownerClone: githubOwnerClone(handles),
    describeError: describeGitHubError,
    viewerReader: {
      host: "github.com",
      accepts: (fullName) =>
        /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(fullName),
      token: (userId) => readGitHubUserAccessToken(env, db, userId),
      reader: ({ fullName, token }) =>
        createGitHubRepositoryReader({
          target: { fullName },
          token,
          ...(handles.fetcher === undefined
            ? {}
            : { fetcher: handles.fetcher }),
        }),
    },
    connected: githubConnected(handles),
    viewerReaches: githubViewerReaches(db),
    tokenRenewal: githubTokenRenewal(env, db, handles.fetcher),
    issueEvents: githubIssueEvents(env, db),
    privateSubmodules: {
      repositoryName: async ({ installationId, repositoryId }) =>
        (
          await db
            .prepare(`
            SELECT full_name
              FROM github_installation_repository
             WHERE installation_id = ? AND provider_repository_id = ?
               AND entitled = 1
             LIMIT 1
          `)
            .bind(installationId, repositoryId)
            .first<{ full_name: string }>()
        )?.full_name,
    },
  };
};
