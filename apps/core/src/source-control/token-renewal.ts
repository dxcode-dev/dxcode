import type { Bindings } from "../http/types.js";
import { sourceControlLogger } from "../logging.js";

/**
 * Renewing a provider's rotating tokens, shared by every provider. A
 * provider's refresh token is single-use (Bitbucket since Atlassian's
 * CHANGE-3052, GitHub App user tokens likewise), so a rotation whose answer dx
 * loses ends the connection. One `SourceControlTokenCoordinatorObject` per
 * provider and subject (an authorization or a connection) renews one rotation
 * at a time, journals the answer the moment it arrives, and keeps working when
 * the request that asked goes away. The adapter supplies the renewal itself
 * (its tables and the provider's token endpoint) and which subjects are due.
 *
 * Example: the minute cron asks GitHub's adapter for authorizations due within
 * the hour and renews each through the object named `github:<authorization>`.
 */

export interface TokenRenewalRequest {
  /** The authorization or connection whose tokens rotate. */
  readonly subjectId: string;
  readonly userId: string;
  /** `use`: a request needs a token now. `schedule`: the cron. */
  readonly trigger: "use" | "schedule";
  /** The access credential the provider just refused; renews even if unexpired. */
  readonly stale?: string;
  /** `schedule`: the cron tick's time, which decides what is due. */
  readonly at?: number;
}

export type TokenRenewalOutcome =
  | { readonly outcome: "current" }
  | { readonly outcome: "renewed"; readonly verified: boolean }
  | { readonly outcome: "reauthorization-required" }
  | { readonly outcome: "unavailable" }
  | { readonly outcome: "rate-limited"; readonly retryAt?: string };

/** Where one subject's in-flight renewal survives a reset. */
export interface RenewalJournal<Entry = unknown> {
  readonly read: () => Promise<Entry | undefined>;
  readonly write: (entry: Entry) => Promise<void>;
  readonly clear: () => Promise<void>;
}

export interface TokenRenewer {
  readonly renew: (
    request: TokenRenewalRequest,
  ) => Promise<TokenRenewalOutcome>;
}

/** What a provider with rotating tokens supplies. */
export interface ProviderTokenRenewal {
  /** Whether this deployment configures the provider, so its cron sweep runs. */
  readonly configured: (bindings: Bindings) => boolean;
  /** Subjects whose renewal is due at `scheduledTime`, at most `limit`. */
  readonly due: (
    db: D1Database,
    scheduledTime: number,
    limit: number,
  ) => Promise<
    ReadonlyArray<{ readonly subjectId: string; readonly userId: string }>
  >;
  /** The renewal itself, built from a deployment's bindings. */
  readonly renewal: (input: {
    readonly bindings: Bindings;
    readonly db: D1Database;
    readonly journalFor: (subjectId: string) => RenewalJournal;
    readonly fetcher?: typeof fetch;
  }) => Promise<TokenRenewer>;
  /**
   * Hands over and retires a subject's journal from the provider's former
   * per-provider coordinator object, so a rotation it answered before this
   * object existed is still committed.
   */
  readonly takeLegacyJournal?: (
    bindings: Bindings,
    subjectId: string,
  ) => Promise<unknown>;
  /** Logged when the renewal cannot be built (for example no configuration). */
  readonly configurationFailure: (request: TokenRenewalRequest) => void;
  /** The minute cron's renewal of every due subject. */
  readonly sweep: (bindings: Bindings, scheduledTime: number) => Promise<void>;
}

/** Journals kept in this isolate's memory, one per subject. */
export const memoryRenewalJournals = () => {
  const journals = new Map<string, RenewalJournal>();
  return (subjectId: string) => {
    let journal = journals.get(subjectId);
    if (journal === undefined) {
      let entry: unknown;
      journal = {
        read: async () => entry,
        write: async (next) => {
          entry = next;
        },
        clear: async () => {
          entry = undefined;
        },
      };
      journals.set(subjectId, journal);
    }
    return journal;
  };
};

/** Serializes renewals per subject within this isolate. */
export const serializedRenewer = (
  renewer: () => TokenRenewer,
): TokenRenewer => {
  const chains = new Map<string, Promise<unknown>>();
  return {
    renew: (request) => {
      const key = request.subjectId;
      const previous = chains.get(key) ?? Promise.resolve();
      const run = previous
        .catch(() => undefined)
        .then(() => renewer().renew(request));
      const settled = run.catch(() => undefined);
      chains.set(key, settled);
      void settled.then(() => {
        if (chains.get(key) === settled) chains.delete(key);
      });
      return run;
    },
  };
};

/** The coordinator object's name for one provider's subject. */
export const tokenCoordinatorName = (provider: string, subjectId: string) =>
  `${provider}:${subjectId}`;

const inProcess = new WeakMap<D1Database, Map<string, TokenRenewer>>();

/** What `tokenRenewerFor` reads: the shared object, and how to renew here. */
export interface TokenRenewerHandles {
  readonly db: D1Database;
  readonly coordinator: Bindings["SOURCE_CONTROL_TOKEN_COORDINATOR"];
  /** Builds the provider's renewal in this isolate, with these journals. */
  readonly renewHere: (
    journalFor: (subjectId: string) => RenewalJournal,
  ) => Promise<TokenRenewer>;
  /** Tests renew in this isolate with their own fetch, never cached. */
  readonly isolated: boolean;
}

/**
 * Who renews a provider's subject: its coordinator object where the
 * deployment binds one, otherwise this isolate, one renewal per subject at a
 * time.
 */
export const tokenRenewerFor = (
  provider: string,
  handles: TokenRenewerHandles,
): TokenRenewer => {
  const namespace = handles.coordinator;
  if (namespace !== undefined && !handles.isolated)
    return {
      renew: (request) =>
        namespace
          .get(
            namespace.idFromName(
              tokenCoordinatorName(provider, request.subjectId),
            ),
          )
          .renew(provider, request) as Promise<TokenRenewalOutcome>,
    };
  let cache = handles.isolated ? undefined : inProcess.get(handles.db);
  const cached = cache?.get(provider);
  if (cached !== undefined) return cached;
  const journals = memoryRenewalJournals();
  const renewer = serializedRenewer(() => ({
    renew: async (request) =>
      (await handles.renewHere(journals)).renew(request),
  }));
  if (!handles.isolated) {
    if (cache === undefined) {
      cache = new Map();
      inProcess.set(handles.db, cache);
    }
    cache.set(provider, renewer);
  }
  return renewer;
};

const SWEEP_LIMIT = 50;
const SWEEP_CONCURRENCY = 5;

/**
 * The cron's part for one provider: every subject whose renewal is due is
 * renewed, whether or not anyone is using dx.
 */
export const sweepTokenRenewals = async (
  provider: { readonly id: string; readonly displayName: string },
  renewal: Pick<ProviderTokenRenewal, "due">,
  handles: {
    readonly db: D1Database | undefined;
    /** Off in local runtime and where the deployment lacks the provider. */
    readonly enabled: boolean;
    readonly renewer: () => TokenRenewer;
  },
  scheduledTime: number,
) => {
  const db = handles.db;
  if (db === undefined || !handles.enabled) return;
  const due = await renewal.due(db, scheduledTime, SWEEP_LIMIT);
  if (due.length === 0) return;
  const renewer = handles.renewer();
  const outcomes: Array<TokenRenewalOutcome["outcome"]> = [];
  const queue = [...due];
  await Promise.all(
    Array.from({ length: SWEEP_CONCURRENCY }, async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const result = await renewer
          .renew({
            subjectId: next.subjectId,
            userId: next.userId,
            trigger: "schedule",
            at: scheduledTime,
          })
          .catch((): TokenRenewalOutcome => ({ outcome: "unavailable" }));
        outcomes.push(result.outcome);
      }
    }),
  );
  sourceControlLogger.info(`${provider.displayName} renewal sweep settled.`, {
    event: `${provider.id}_token_renewal_sweep`,
    due: due.length,
    renewed: outcomes.filter((outcome) => outcome === "renewed").length,
    current: outcomes.filter((outcome) => outcome === "current").length,
    failed: outcomes.filter(
      (outcome) => outcome === "unavailable" || outcome === "rate-limited",
    ).length,
    reauthorizationRequired: outcomes.filter(
      (outcome) => outcome === "reauthorization-required",
    ).length,
  });
};
