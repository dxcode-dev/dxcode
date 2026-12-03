import { Effect } from "effect";
import type { Bindings } from "../../http/types.js";
import { sourceControlLogger } from "../../logging.js";
import { loadConfigEncryptionKeyring } from "../../settings/config-encryption.js";
import {
  IntegrationCredentialVault,
  IntegrationCredentialVaultD1,
} from "../../settings/integrations/credential-vault.js";
import type { ContractTakesValues } from "../contract-takes-values.js";
import {
  type ProviderTokenRenewal,
  sweepTokenRenewals,
  type TokenRenewalRequest,
  tokenRenewerFor,
} from "../token-renewal.js";
import { type GitHubEnv, loadGitHubAppConfiguration } from "./configuration.js";
import { createGitHubProvider } from "./provider-http.js";
import {
  createGitHubRenewal,
  type GitHubRenewer,
  RENEW_BEFORE_MS,
  type RenewalJournal,
  type RenewalRequest,
} from "./token-renewal.js";

/** The renewal for one authorization, built from a deployment's env. */
export const renewalFor = async (
  env: GitHubEnv,
  db: D1Database,
  journalFor: (authorizationId: string) => RenewalJournal,
  fetcher?: typeof fetch,
) => {
  const config = await Effect.runPromise(loadGitHubAppConfiguration(env));
  const keyring = await Effect.runPromise(loadConfigEncryptionKeyring(env));
  const vault = await Effect.runPromise(
    Effect.gen(function* () {
      return yield* IntegrationCredentialVault;
    }).pipe(Effect.provide(IntegrationCredentialVaultD1(db))),
  );
  return createGitHubRenewal({
    db,
    keyring,
    vault,
    provider: createGitHubProvider(config, fetcher),
    journalFor,
  });
};

const due = async (db: D1Database, scheduledTime: number, limit: number) =>
  (
    await db
      .prepare(
        `SELECT id, user_id FROM github_user_authorization
      WHERE status = 'active'
        AND refresh_token_reference_id IS NOT NULL
        AND expires_at IS NOT NULL
        AND ((next_renewal_at IS NOT NULL AND next_renewal_at <= ?1)
             OR (next_renewal_at IS NULL AND expires_at <= ?2))
      ORDER BY COALESCE(next_renewal_at, expires_at)
      LIMIT ${limit}`,
      )
      .bind(
        new Date(scheduledTime).toISOString(),
        new Date(scheduledTime + RENEW_BEFORE_MS).toISOString(),
      )
      .all<{ id: string; user_id: string }>()
  ).results.map((row) => ({ subjectId: row.id, userId: row.user_id }));

const configured = (env: GitHubEnv) =>
  Boolean(env.DX_INTEGRATION_GITHUB_APP?.trim());

/**
 * GitHub's part of token renewal (`../token-renewal.ts`) for one
 * deployment: its renewal, which subjects are due, and the journal its former
 * coordinator object may still hold.
 */
export const githubTokenRenewal = (
  env: GitHubEnv,
  db: D1Database,
  fetcher?: typeof fetch,
): ContractTakesValues<ProviderTokenRenewal, "ProviderTokenRenewal"> => ({
  configured: configured(env),
  due: (scheduledTime, limit) => due(db, scheduledTime, limit),
  renewal: async ({ journalFor }) => {
    const renewal = await renewalFor(
      env,
      db,
      journalFor as (subjectId: string) => RenewalJournal,
      fetcher,
    );
    return { renew: (request) => renewal.renew(toProviderRequest(request)) };
  },
  takeLegacyJournal: async (subjectId) => {
    const namespace = env.GITHUB_TOKEN_COORDINATOR;
    return namespace === undefined
      ? undefined
      : namespace.get(namespace.idFromName(subjectId)).takeJournal();
  },
  configurationFailure: (request) =>
    sourceControlLogger.warn("GitHub user token refresh settled.", {
      event: "github_user_token_refresh",
      authorizationId: request.subjectId,
      trigger: request.trigger,
      outcome: "retryable",
      reason: "configuration",
    }),
  sweep: (scheduledTime) => sweep(env, db, scheduledTime, fetcher),
});

const toProviderRequest = (request: TokenRenewalRequest): RenewalRequest => ({
  authorizationId: request.subjectId,
  userId: request.userId,
  trigger: request.trigger,
});

/** Who renews GitHub's subjects: the shared object, or this isolate. */
const renewerFor = (env: GitHubEnv, db: D1Database, fetcher?: typeof fetch) =>
  tokenRenewerFor("github", {
    db,
    coordinator: env.SOURCE_CONTROL_TOKEN_COORDINATOR,
    renewHere: (journalFor) =>
      githubTokenRenewal(env, db, fetcher).renewal({ journalFor }),
    isolated: fetcher !== undefined,
  });

/**
 * Who renews a GitHub subject's tokens: the shared coordinator object
 * where the deployment binds one, otherwise this isolate, one renewal per
 * subject at a time.
 */
export const githubRenewerFor = (
  env: GitHubEnv,
  db: D1Database,
  fetcher?: typeof fetch,
): GitHubRenewer => {
  const renewer = renewerFor(env, db, fetcher);
  return {
    renew: (request) =>
      renewer.renew({
        subjectId: request.authorizationId,
        userId: request.userId,
        trigger: request.trigger,
      }),
  };
};

const sweep = (
  env: GitHubEnv,
  db: D1Database,
  scheduledTime: number,
  fetcher?: typeof fetch,
) =>
  sweepTokenRenewals(
    { id: "github", displayName: "GitHub" },
    { due: (at, limit) => due(db, at, limit) },
    {
      enabled: env.DX_RUNTIME_MODE !== "local" && configured(env),
      renewer: () => renewerFor(env, db, fetcher),
    },
    scheduledTime,
  );

/**
 * The cron's part: every active subject whose renewal is due is renewed,
 * whether or not anyone is using dx. Without D1 there is nothing to renew.
 */
export const sweepGitHubRenewals = async (
  env: GitHubEnv & Pick<Bindings, "DB">,
  scheduledTime: number,
  fetcher?: typeof fetch,
) => {
  if (env.DB !== undefined) await sweep(env, env.DB, scheduledTime, fetcher);
};
