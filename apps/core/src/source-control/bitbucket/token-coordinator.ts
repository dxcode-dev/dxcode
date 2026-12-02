import { DurableObject } from "cloudflare:workers";
import type { Bindings } from "../../http/types.js";
import { sourceControlLogger } from "../../logging.js";
import { tokenCoordinatorName } from "../token-renewal.js";
import type {
  BitbucketRenewer,
  RenewalJournal,
  RenewalJournalEntry,
  RenewalOutcome,
  RenewalRequest,
} from "./token-renewal.js";
import { renewalFor } from "./token-renewer.js";

const JOURNAL_KEY = "renewal-journal";
const RETIRED_KEY = "retired";

/**
 * Retired: `SourceControlTokenCoordinatorObject` renews every provider's
 * tokens. This class stays deployed until the shared object has taken every
 * journal it holds (`takeJournal`); a renewal that still reaches it after
 * that goes to the shared object.
 *
 * One object per Bitbucket connection. It renews that connection's tokens
 * one at a time, journals each answer in its own storage the moment it
 * arrives, and keeps working when the request that asked disconnects: an
 * outbound fetch keeps a Durable Object running, where a cancelled Worker
 * request would drop the rotated refresh token.
 */
export class BitbucketTokenCoordinatorObject extends DurableObject<Bindings> {
  #chain: Promise<unknown> = Promise.resolve();
  #taking: Promise<RenewalJournalEntry | undefined> | undefined;

  renew(request: RenewalRequest): Promise<RenewalOutcome> {
    const run = this.#chain
      .catch(() => undefined)
      .then(() => this.#renew(request));
    this.#chain = run.catch(() => undefined);
    this.ctx.waitUntil(this.#chain);
    return run;
  }

  /**
   * Hands this object's journal to `SourceControlTokenCoordinatorObject`,
   * after any renewal in flight here, and retires this object: later renewals
   * go to the shared object, so one subject never renews in two places. The
   * journal is kept and answered again on every call, so a hand-over the
   * shared object lost (a reset before it saved the entry) can be repeated;
   * replaying a committed answer is harmless.
   */
  async takeJournal(): Promise<RenewalJournalEntry | undefined> {
    // Retired already: answer at once, never behind a renewal this object
    // forwarded to the shared object, which may be the one asking.
    if ((await this.ctx.storage.get(RETIRED_KEY)) === true)
      return this.ctx.storage.get<RenewalJournalEntry>(JOURNAL_KEY);
    // One hand-over at a time: a second ask while one waits shares it,
    // never queueing behind a renewal this object forwards meanwhile.
    if (this.#taking !== undefined) return this.#taking;
    const run = this.#chain
      .catch(() => undefined)
      .then(async () => {
        await this.ctx.storage.put(RETIRED_KEY, true);
        return this.ctx.storage.get<RenewalJournalEntry>(JOURNAL_KEY);
      });
    this.#taking = run;
    void run.then(
      () => {
        this.#taking = undefined;
      },
      () => {
        this.#taking = undefined;
      },
    );
    this.#chain = run.catch(() => undefined);
    return run;
  }

  async #renew(request: RenewalRequest): Promise<RenewalOutcome> {
    const db = this.env.DB;
    if (db === undefined) return { outcome: "unavailable" };
    const storage = this.ctx.storage;
    const shared = this.env.SOURCE_CONTROL_TOKEN_COORDINATOR;
    if (shared !== undefined && (await storage.get(RETIRED_KEY)) === true)
      return shared
        .get(
          shared.idFromName(
            tokenCoordinatorName("bitbucket", request.connectionId),
          ),
        )
        .renew("bitbucket", {
          subjectId: request.connectionId,
          userId: request.userId,
          trigger: request.trigger,
          ...("stale" in request && request.stale !== undefined
            ? { stale: request.stale }
            : {}),
          ...("at" in request && request.at !== undefined
            ? { at: request.at }
            : {}),
        }) as Promise<RenewalOutcome>;
    const journal: RenewalJournal = {
      read: () => storage.get<RenewalJournalEntry>(JOURNAL_KEY),
      write: (entry) => storage.put(JOURNAL_KEY, entry),
      clear: async () => {
        await storage.delete(JOURNAL_KEY);
      },
    };
    let renewal: BitbucketRenewer;
    try {
      renewal = await renewalFor(this.env, db, () => journal);
    } catch {
      sourceControlLogger.warn("Bitbucket token refresh settled.", {
        event: "bitbucket_token_refresh",
        connectionId: request.connectionId,
        trigger: request.trigger,
        outcome: "retryable",
        reason: "configuration",
      });
      return { outcome: "unavailable" };
    }
    return renewal.renew(request);
  }
}
