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
import {
  type BitbucketEnv,
  loadBitbucketConfiguration,
} from "./configuration.js";
import { createBitbucketProvider } from "./provider-http.js";
import {
  type BitbucketRenewer,
  createBitbucketRenewal,
  RENEW_BEFORE_MS,
  type RenewalJournal,
  type RenewalRequest,
} from "./token-renewal.js";

/** The renewal for one connection, built from a deployment's env. */
export const renewalFor = async (
  env: BitbucketEnv,
  db: D1Database,
  journalFor: (connectionId: string) => RenewalJournal,
  fetcher?: typeof fetch,
) => {
  const config = await Effect.runPromise(loadBitbucketConfiguration(env));
  const keyring = await Effect.runPromise(loadConfigEncryptionKeyring(env));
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

const due = async (db: D1Database, scheduledTime: number, limit: number) =>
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
  ).results.map((row) => ({ subjectId: row.id, userId: row.user_id }));

const configured = (env: BitbucketEnv) =>
  Boolean(env.DX_INTEGRATION_BITBUCKET_OAUTH?.trim()) &&
  env.DX_INTEGRATION_BITBUCKET_OAUTH?.trim() !== "{}";

/**
 * Bitbucket's part of token renewal (`../token-renewal.ts`) for one
 * deployment: its renewal, which subjects are due, and the journal its former
 * coordinator object may still hold.
 */
export const bitbucketTokenRenewal = (
  env: BitbucketEnv,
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
    const namespace = env.BITBUCKET_TOKEN_COORDINATOR;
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
  sweep: (scheduledTime) => sweep(env, db, scheduledTime, fetcher),
});

const toProviderRequest = (request: TokenRenewalRequest): RenewalRequest => ({
  connectionId: request.subjectId,
  userId: request.userId,
  trigger: request.trigger,
  ...(request.stale === undefined ? {} : { stale: request.stale }),
  ...(request.at === undefined ? {} : { at: request.at }),
});

/** Who renews Bitbucket's subjects: the shared object, or this isolate. */
const renewerFor = (
  env: BitbucketEnv,
  db: D1Database,
  fetcher?: typeof fetch,
) =>
  tokenRenewerFor("bitbucket", {
    db,
    coordinator: env.SOURCE_CONTROL_TOKEN_COORDINATOR,
    renewHere: (journalFor) =>
      bitbucketTokenRenewal(env, db, fetcher).renewal({ journalFor }),
    isolated: fetcher !== undefined,
  });

/**
 * Who renews a Bitbucket subject's tokens: the shared coordinator object
 * where the deployment binds one, otherwise this isolate, one renewal per
 * subject at a time.
 */
export const bitbucketRenewerFor = (
  env: BitbucketEnv,
  db: D1Database,
  fetcher?: typeof fetch,
): BitbucketRenewer => {
  const renewer = renewerFor(env, db, fetcher);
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

const sweep = (
  env: BitbucketEnv,
  db: D1Database,
  scheduledTime: number,
  fetcher?: typeof fetch,
) =>
  sweepTokenRenewals(
    { id: "bitbucket", displayName: "Bitbucket" },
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
export const sweepBitbucketRenewals = async (
  env: BitbucketEnv & Pick<Bindings, "DB">,
  scheduledTime: number,
  fetcher?: typeof fetch,
) => {
  if (env.DB !== undefined) await sweep(env, env.DB, scheduledTime, fetcher);
};
