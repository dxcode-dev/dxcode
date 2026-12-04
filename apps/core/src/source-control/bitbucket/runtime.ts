import { Effect } from "effect";
import { hashOAuthState } from "../../encoding/oauth-proof.js";
import { threadDaemonLogger } from "../../logging.js";
import { sourceAccessDenied } from "../authority.js";
import { githubCommandEnvironment } from "../github/runtime-adapter.js";
import { healThreadSourceAuthority, withHealedSource } from "../heal.js";
import type { SourceControlProvider, SourceThread } from "../provider.js";
import {
  SourceRuntimeBroker,
  type SourceRuntimeBrokerShape,
} from "../runtime.js";
import type { BitbucketEnv } from "./configuration.js";
import {
  bitbucketControlPlaneFor,
  bitbucketLiveGrant,
  mapBitbucketSourceError,
  readBitbucketThreadAuthority,
  readBitbucketThreadSource,
} from "./control-plane.js";
import { BitbucketProviderError } from "./provider-http.js";

export const BITBUCKET_GIT_PATH = "/api/source/bitbucket/git";
export const bitbucketCommandEnvironment = (
  origin: string,
  token: string,
  repositoryName: string,
) => {
  const base = githubCommandEnvironment("", repositoryName);
  const index = Number(base.GIT_CONFIG_COUNT);
  return Object.freeze({
    ...base,
    DX_SOURCE_PROVIDER: "bitbucket",
    DX_BITBUCKET_GIT_TOKEN: token,
    DX_BITBUCKET_GIT_ORIGIN: origin,
    DX_BITBUCKET_GIT_PATH: BITBUCKET_GIT_PATH,
    GIT_CONFIG_COUNT: String(index + 2),
    [`GIT_CONFIG_KEY_${index}`]: `url.${origin}${BITBUCKET_GIT_PATH}/${repositoryName}.git.insteadOf`,
    [`GIT_CONFIG_VALUE_${index}`]: `https://bitbucket.org/${repositoryName}.git`,
    [`GIT_CONFIG_KEY_${index + 1}`]: "http.followRedirects",
    [`GIT_CONFIG_VALUE_${index + 1}`]: "false",
  });
};

/**
 * Leases authorize the Thread owner's Bitbucket connection. The gateway takes
 * the repository from each request path and Bitbucket decides access, so a
 * native Git lease reaches every repository the owner can reach. Trusted dx
 * commands still recheck the Thread source before operating on it.
 */
export const bitbucketRuntimeBroker = (
  db: D1Database,
  bindings: BitbucketEnv,
): SourceRuntimeBrokerShape => brokerOf(db, bindings, false);

/**
 * The broker, which mints a native Git lease (`git-helper`) only for
 * `bitbucketNativeGitCredential`: that lease skips the Thread's source
 * authority, so only the native credential path, whose caller passes the
 * Thread's owner and checks it is active first, may ask for one.
 */
const brokerOf = (
  db: D1Database,
  bindings: BitbucketEnv,
  nativeLease: boolean,
): SourceRuntimeBrokerShape =>
  SourceRuntimeBroker.of({
    withCommandEnvironment: (
      threadId,
      actorUserId,
      request,
      callback,
      targetRepositoryId,
    ) => {
      const acquire = Effect.tryPromise({
        try: async () => {
          if (
            !["checkout", "fetch", "repository-read", "contents-push"].includes(
              request.operation,
            )
          )
            throw sourceAccessDenied("unsupported-capability", "reconfigure");
          const origin = new URL(bindings.DX_AUTH_URL as string).origin;
          if (!origin.startsWith("https://"))
            throw sourceAccessDenied("provider-disabled", "reconfigure");
          const native = request.invocationSource === "git-helper";
          if (native && !nativeLease)
            throw sourceAccessDenied("unsupported-capability", "reconfigure");
          // The Thread as the check's own read found it: a refused check
          // heals only a Thread that read is for, active.
          let seen:
            | { readonly thread: SourceThread; readonly active: boolean }
            | undefined;
          const authority = native
            ? undefined
            : await withHealedSource(
                async () =>
                  seen !== undefined &&
                  healThreadSourceAuthority(
                    db,
                    (provider) =>
                      provider === "bitbucket"
                        ? {
                            isWorkspaceGrant: async () => false,
                            liveGrant: (input) => bitbucketLiveGrant(db, input),
                          }
                        : undefined,
                    seen,
                  ),
                async () => {
                  const read = await readBitbucketThreadSource(
                    db,
                    threadId,
                    actorUserId,
                  );
                  seen = read.thread;
                  if (read.authority === undefined)
                    throw sourceAccessDenied("stale-snapshot", "rebind");
                  return read.authority;
                },
              );
          if (
            authority !== undefined &&
            targetRepositoryId !== undefined &&
            targetRepositoryId !== authority.providerRepositoryId
          )
            throw sourceAccessDenied("repository-not-selected", "rebind");
          // A native lease (`git-helper`) comes only from
          // `bitbucketNativeGitCredential` (`brokerOf`), whose caller holds
          // the Thread, passes its owner as the actor, and checked that the
          // Thread is active before asking.
          const service = await bitbucketControlPlaneFor(db, bindings);
          const connection = await service.withConnection(
            actorUserId,
            authority?.grantId,
            async (token, row, provider) => {
              if (authority === undefined) return row;
              if (row.authorization_epoch !== authority.authorizationEpoch)
                throw sourceAccessDenied("stale-authorization-epoch", "retry");
              const repository = await provider.getRepository(
                token,
                authority.providerWorkspaceId,
                authority.providerRepositoryId,
              );
              if (
                repository.id !== authority.providerRepositoryId ||
                repository.fullName !== authority.repositoryName
              )
                throw sourceAccessDenied("stale-binding", "rebind");
              return row;
            },
            { replayable: true },
          );
          if (
            authority !== undefined &&
            JSON.stringify(
              await readBitbucketThreadAuthority(db, threadId, actorUserId),
            ) !== JSON.stringify(authority)
          )
            throw sourceAccessDenied("stale-authorization-epoch", "retry");
          const token = crypto.randomUUID() + crypto.randomUUID();
          const id = await hashOAuthState(token);
          await db.batch([
            db
              .prepare("DELETE FROM bitbucket_git_lease WHERE expires_at <= ?")
              .bind(new Date().toISOString()),
            db
              .prepare(`INSERT INTO bitbucket_git_lease (id_hash,thread_id,actor_user_id,connection_id,authorization_epoch,operation,expires_at,created_at)
            VALUES (?,?,?,?,?,?,?,?)`)
              .bind(
                id,
                threadId,
                actorUserId,
                connection.id,
                connection.authorization_epoch,
                request.operation,
                new Date(Date.now() + 180_000).toISOString(),
                new Date().toISOString(),
              ),
          ]);
          return {
            id,
            environment:
              authority === undefined
                ? Object.freeze({
                    DX_SOURCE_PROVIDER: "bitbucket",
                    DX_BITBUCKET_GIT_TOKEN: token,
                  })
                : bitbucketCommandEnvironment(
                    origin,
                    token,
                    authority.repositoryName,
                  ),
          };
        },
        catch: mapBitbucketSourceError,
      });
      return Effect.acquireUseRelease(
        acquire,
        (lease) => callback(lease.environment),
        (lease) =>
          request.invocationSource === "git-helper"
            ? Effect.void
            : Effect.tryPromise(async () => {
                await db
                  .prepare("DELETE FROM bitbucket_git_lease WHERE id_hash = ?")
                  .bind(lease.id)
                  .run();
              }).pipe(Effect.ignore),
      );
    },
  });

/**
 * bitbucket.org receives the Thread owner's Bitbucket access token. dxd
 * releases that still rewrite bitbucket.org remotes to dx's gateway receive a
 * short-lived lease for the same connection instead.
 */
export const bitbucketNativeGitCredential =
  (
    db: D1Database,
    bindings: BitbucketEnv,
  ): SourceControlProvider["nativeGitCredential"] =>
  async ({ thread, host, path }) => {
    const legacy =
      host !== "bitbucket.org" &&
      `/${path ?? ""}`.startsWith(`${BITBUCKET_GIT_PATH}/`) &&
      host === new URL(bindings.DX_AUTH_URL as string).host.toLowerCase();
    if (host !== "bitbucket.org" && !legacy) return undefined;
    // The caller holds the Thread and checks, in this same call, that it is
    // active; the credential is the owner's own connection.
    if (!legacy) {
      const control = await bitbucketControlPlaneFor(db, bindings);
      const password = await control.withConnection(
        thread.ownerUserId,
        undefined,
        async (token) => token,
      );
      threadDaemonLogger.info("Native Bitbucket credential issued.", {
        event: "native_git_credential",
        threadId: thread.threadId,
        actorUserId: thread.ownerUserId,
        provider: "bitbucket",
      });
      return { username: "x-token-auth", password };
    }
    const environment = await Effect.runPromise(
      brokerOf(db, bindings, true).withCommandEnvironment(
        thread.threadId,
        thread.ownerUserId,
        { operation: "contents-push", invocationSource: "git-helper" },
        (value) => Effect.succeed(value),
      ),
    );
    const password = environment.DX_BITBUCKET_GIT_TOKEN;
    return password === undefined ? undefined : { username: "dx", password };
  };

export const bitbucketOwnerClone = (
  db: D1Database,
  bindings: BitbucketEnv,
): SourceControlProvider["ownerClone"] => ({
  token: (userId) =>
    bitbucketControlPlaneFor(db, bindings).then((control) =>
      control.withConnection(userId, undefined, async (token) => token),
    ),
  unavailable: (cause) => cause instanceof BitbucketProviderError,
  // Environment configuration keeps the token out of the command line; it
  // applies only to this exact repository.
  environment: (token, repository) => ({
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `http.${repository.cloneUrl}.extraHeader`,
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${btoa(`x-token-auth:${token}`)}`,
  }),
});

export const describeBitbucketError: SourceControlProvider["describeError"] = (
  cause,
) =>
  cause instanceof BitbucketProviderError
    ? // The owner's connection being gone surfaces as an access refusal
      // with a reconnect action, not as a provider error.
      { category: cause.category, reconnect: false }
    : undefined;
