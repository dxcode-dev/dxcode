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
import { loadBitbucketConfiguration } from "./configuration.js";
import { createBitbucketProvider } from "./provider-http.js";
import {
  type BitbucketRenewer,
  createBitbucketRenewal,
  RENEW_BEFORE_MS,
  type RenewalJournal,
  type RenewalRequest,
} from "./token-renewal.js";

/** The renewal for one connection, built from a deployment's bindings. */
export const renewalFor = async (
  bindings: Bindings,
  db: D1Database,
  journalFor: (connectionId: string) => RenewalJournal,
  fetcher?: typeof fetch,
) => {
  const config = await Effect.runPromise(loadBitbucketConfiguration(bindings));
  const keyring = await Effect.runPromise(
    loadConfigEncryptionKeyring(bindings),
  );
  const vault = await Effect.runPromise(
    Effect.gen(function* () {
      return yield* IntegrationCredentialVault;
    }).pipe(Effect.provide(IntegrationCredentialVaultD1(db))),
  );
  return createBitbucketRenewal({
    db,
    keyring,
    vault,
    provider: createBitbucketProvider(config, fetcher),
    journalFor,
  });
};

/**
 * Bitbucket's part of token renewal (`../token-renewal.ts`): its renewal,
 * which subjects are due, and the journal its former coordinator object may
 * still hold.
 */
export const bitbucketTokenRenewal: ProviderTokenRenewal = {
  configured: (bindings) =>
    Boolean(bindings.DX_INTEGRATION_BITBUCKET_OAUTH?.trim()) &&
    bindings.DX_INTEGRATION_BITBUCKET_OAUTH?.trim() !== "{}",
  due: async (db, scheduledTime, limit) =>
    (
      await db
        .prepare(
          `SELECT id, user_id FROM bitbucket_connection
        WHERE status = 'active'
          AND (next_renewal_at <= ?1 OR expires_at IS NULL
               OR (COALESCE(renewal_failures, 0) = 0 AND expires_at <= ?2))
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
    const namespace = bindings.BITBUCKET_TOKEN_COORDINATOR;
    return namespace === undefined
      ? undefined
      : namespace.get(namespace.idFromName(subjectId)).takeJournal();
  },
  configurationFailure: (request) =>
    sourceControlLogger.warn("Bitbucket token refresh settled.", {
      event: "bitbucket_token_refresh",
      connectionId: request.subjectId,
      trigger: request.trigger,
      outcome: "retryable",
      reason: "configuration",
    }),
  sweep: (bindings, scheduledTime) =>
    sweepBitbucketRenewals(bindings, scheduledTime),
};

const toProviderRequest = (request: TokenRenewalRequest): RenewalRequest => ({
  connectionId: request.subjectId,
  userId: request.userId,
  trigger: request.trigger,
  ...(request.stale === undefined ? {} : { stale: request.stale }),
  ...(request.at === undefined ? {} : { at: request.at }),
});

/**
 * Who renews a Bitbucket subject's tokens: the shared coordinator object
 * where the deployment binds one, otherwise this isolate, one renewal per
 * subject at a time.
 */
export const bitbucketRenewerFor = (
  bindings: Bindings,
  db: D1Database,
  fetcher?: typeof fetch,
): BitbucketRenewer => {
  const renewer = tokenRenewerFor("bitbucket", {
    db,
    coordinator: bindings.SOURCE_CONTROL_TOKEN_COORDINATOR,
    renewHere: (journalFor) =>
      bitbucketTokenRenewal.renewal({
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
        subjectId: request.connectionId,
        userId: request.userId,
        trigger: request.trigger,
        ...(request.stale === undefined ? {} : { stale: request.stale }),
        ...(request.at === undefined ? {} : { at: request.at }),
      }),
  };
};

/**
 * The cron's part: every active subject whose renewal is due is renewed,
 * whether or not anyone is using dx.
 */
export const sweepBitbucketRenewals = (
  bindings: Bindings,
  scheduledTime: number,
  fetcher?: typeof fetch,
) =>
  sweepTokenRenewals(
    { id: "bitbucket", displayName: "Bitbucket" },
    bitbucketTokenRenewal,
    {
      db: bindings.DB,
      enabled:
        bindings.DX_RUNTIME_MODE !== "local" &&
        bitbucketTokenRenewal.configured(bindings),
      renewer: () =>
        bindings.DB === undefined
          ? { renew: async () => ({ outcome: "unavailable" as const }) }
          : tokenRenewerFor("bitbucket", {
              db: bindings.DB,
              coordinator: bindings.SOURCE_CONTROL_TOKEN_COORDINATOR,
              renewHere: (journalFor) =>
                bitbucketTokenRenewal.renewal({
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
