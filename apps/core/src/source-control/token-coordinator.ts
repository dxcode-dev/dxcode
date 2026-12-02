import { DurableObject } from "cloudflare:workers";
import type { Bindings } from "../http/types.js";
import { sourceControlProvider } from "./provider-registry.js";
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
    const db = this.env.DB;
    const renewal = sourceControlProvider(provider)?.tokenRenewal;
    if (db === undefined || renewal === undefined)
      return { outcome: "unavailable" };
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
        const legacy = await renewal.takeLegacyJournal(
          this.env,
          request.subjectId,
        );
        if (legacy !== undefined && (await journal.read()) === undefined)
          await journal.write(legacy);
        await storage.put(LEGACY_TAKEN_KEY, true);
      } catch {
        return { outcome: "unavailable" };
      }
    }
    let renewer: Awaited<ReturnType<typeof renewal.renewal>>;
    try {
      renewer = await renewal.renewal({
        bindings: this.env,
        db,
        journalFor: () => journal,
      });
    } catch {
      renewal.configurationFailure(request);
      return { outcome: "unavailable" };
    }
    return renewer.renew(request);
  }
}
