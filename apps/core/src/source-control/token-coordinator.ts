import { DurableObject } from "cloudflare:workers";
import type { Bindings } from "../http/types.js";
import { createSourceControlRegistry } from "./provider-registry.js";
import type {
  RenewalJournal,
  TokenRenewalOutcome,
  TokenRenewalRequest,
} from "./token-renewal.js";

const JOURNAL_KEY = "renewal-journal";
const LEGACY_TAKEN_KEY = "legacy-journal-taken";

/**
 * One object per provider and subject (`github:<authorization>`,
 * `bitbucket:<connection>`), for every provider. It renews that subject's
 * tokens one at a time, journals each answer in its own storage the moment it
 * arrives, and keeps working when the request that asked disconnects: an
 * outbound fetch keeps a Durable Object running, where a cancelled Worker
 * request would drop the rotated refresh token (#1952, #1953).
 */
export class SourceControlTokenCoordinatorObject extends DurableObject<Bindings> {
  #chain: Promise<unknown> = Promise.resolve();
  #registry: ReturnType<typeof createSourceControlRegistry> | undefined;

  /**
   * The provider's renewal, from the adapters this object builds once from
   * its env; `undefined` without D1 or for a provider whose tokens do not
   * rotate.
   */
  #renewal(provider: string) {
    const db = this.env.DB;
    if (db === undefined) return undefined;
    this.#registry ??= createSourceControlRegistry({ db, env: this.env });
    return this.#registry.adapterFor(provider)?.tokenRenewal;
  }

  renew(
    provider: string,
    request: TokenRenewalRequest,
  ): Promise<TokenRenewalOutcome> {
    const run = this.#chain
      .catch(() => undefined)
      .then(() => this.#renew(provider, request));
    this.#chain = run.catch(() => undefined);
    this.ctx.waitUntil(this.#chain);
    return run;
  }

  async #renew(
    provider: string,
    request: TokenRenewalRequest,
  ): Promise<TokenRenewalOutcome> {
    const renewal = this.#renewal(provider);
    if (renewal === undefined) return { outcome: "unavailable" };
    const storage = this.ctx.storage;
    const journal: RenewalJournal = {
      read: () => storage.get(JOURNAL_KEY),
      write: (entry) => storage.put(JOURNAL_KEY, entry),
      clear: async () => {
        await storage.delete(JOURNAL_KEY);
      },
    };
    // A rotation the provider's former object answered is committed here.
    // The former object keeps its entry until this object has saved it, so
    // a failure anywhere before the mark below repeats the hand-over.
    if (
      renewal.takeLegacyJournal !== undefined &&
      (await storage.get(LEGACY_TAKEN_KEY)) === undefined
    ) {
      try {
        const legacy = await renewal.takeLegacyJournal(request.subjectId);
        if (legacy !== undefined && (await journal.read()) === undefined)
          await journal.write(legacy);
        await storage.put(LEGACY_TAKEN_KEY, true);
      } catch {
        return { outcome: "unavailable" };
      }
    }
    let renewer: Awaited<ReturnType<typeof renewal.renewal>>;
    try {
      renewer = await renewal.renewal({ journalFor: () => journal });
    } catch {
      renewal.configurationFailure(request);
      return { outcome: "unavailable" };
    }
    return renewer.renew(request);
  }
}
