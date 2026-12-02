import { Effect } from "effect";
import type { Bindings } from "../../http/types.js";
import { sourceControlLogger } from "../../logging.js";
import { loadConfigEncryptionKeyring } from "../../settings/config-encryption.js";
import {
  IntegrationCredentialVault,
  IntegrationCredentialVaultD1,
} from "../../settings/integrations/credential-vault.js";
import {
  type ProviderTokenRenewal,
  sweepTokenRenewals,
  type TokenRenewalRequest,
  tokenRenewerFor,
} from "../token-renewal.js";
import { loadGitHubAppConfiguration } from "./configuration.js";
import { createGitHubProvider } from "./provider-http.js";
import {
  createGitHubRenewal,
  type GitHubRenewer,
  RENEW_BEFORE_MS,
  type RenewalJournal,
  type RenewalRequest,
} from "./token-renewal.js";

/** The renewal for one authorization, built from a deployment's bindings. */
export const renewalFor = async (
  bindings: Bindings,
  db: D1Database,
  journalFor: (authorizationId: string) => RenewalJournal,
  fetcher?: typeof fetch,
) => {
  const config = await Effect.runPromise(loadGitHubAppConfiguration(bindings));
  const keyring = await Effect.runPromise(
    loadConfigEncryptionKeyring(bindings),
  );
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

/**
 * GitHub's part of token renewal (`../token-renewal.ts`): its renewal,
 * which subjects are due, and the journal its former coordinator object may
 * still hold.
 */
export const githubTokenRenewal: ProviderTokenRenewal = {
  configured: (bindings) => Boolean(bindings.DX_INTEGRATION_GITHUB_APP?.trim()),
  due: async (db, scheduledTime, limit) =>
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
    ).results.map((row) => ({ subjectId: row.id, userId: row.user_id })),
  renewal: async ({ bindings, db, journalFor, fetcher }) => {
    const renewal = await renewalFor(
      bindings,
      db,
      journalFor as (subjectId: string) => RenewalJournal,
      fetcher,
    );
    return { renew: (request) => renewal.renew(toProviderRequest(request)) };
  },
  takeLegacyJournal: async (bindings, subjectId) => {
    const namespace = bindings.GITHUB_TOKEN_COORDINATOR;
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
  sweep: (bindings, scheduledTime) =>
    sweepGitHubRenewals(bindings, scheduledTime),
};

const toProviderRequest = (request: TokenRenewalRequest): RenewalRequest => ({
  authorizationId: request.subjectId,
  userId: request.userId,
  trigger: request.trigger,
});

/**
 * Who renews a GitHub subject's tokens: the shared coordinator object
 * where the deployment binds one, otherwise this isolate, one renewal per
 * subject at a time.
 */
export const githubRenewerFor = (
  bindings: Bindings,
  db: D1Database,
  fetcher?: typeof fetch,
): GitHubRenewer => {
  const renewer = tokenRenewerFor("github", {
    db,
    coordinator: bindings.SOURCE_CONTROL_TOKEN_COORDINATOR,
    renewHere: (journalFor) =>
      githubTokenRenewal.renewal({
        bindings,
        db,
        journalFor,
        ...(fetcher === undefined ? {} : { fetcher }),
      }),
    isolated: fetcher !== undefined,
  });
  return {
    renew: (request) =>
      renewer.renew({
        subjectId: request.authorizationId,
        userId: request.userId,
        trigger: request.trigger,
      }),
  };
};

/**
 * The cron's part: every active subject whose renewal is due is renewed,
 * whether or not anyone is using dx.
 */
export const sweepGitHubRenewals = (
  bindings: Bindings,
  scheduledTime: number,
  fetcher?: typeof fetch,
) =>
  sweepTokenRenewals(
    { id: "github", displayName: "GitHub" },
    githubTokenRenewal,
    {
      db: bindings.DB,
      enabled:
        bindings.DX_RUNTIME_MODE !== "local" &&
        githubTokenRenewal.configured(bindings),
      renewer: () =>
        bindings.DB === undefined
          ? { renew: async () => ({ outcome: "unavailable" as const }) }
          : tokenRenewerFor("github", {
              db: bindings.DB,
              coordinator: bindings.SOURCE_CONTROL_TOKEN_COORDINATOR,
              renewHere: (journalFor) =>
                githubTokenRenewal.renewal({
                  bindings,
                  db: bindings.DB as D1Database,
                  journalFor,
                  ...(fetcher === undefined ? {} : { fetcher }),
                }),
              isolated: fetcher !== undefined,
            }),
    },
    scheduledTime,
  );
