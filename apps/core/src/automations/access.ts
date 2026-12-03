import type { IssueEvents } from "../source-control/source-control.js";

/**
 * Whether a Thread's owner still reads a repository, checked before a
 * provider's content reaches the Thread: a subscription or link is verified
 * once when made, and its owner may lose access later (#2666). Reads as the
 * Thread's own command-line tool would (`IssueEvents.ownerReader`). A
 * repository it read is trusted for `READABLE_FOR_MS`, so a busy repository
 * costs one provider read per Thread per window.
 *
 * Answers false only when the provider says the repository is not there for
 * the owner, which is what it answers for a private repository they cannot
 * see, and undefined when the owner has no credentials to check with. Any
 * other failure throws.
 */
const READABLE_FOR_MS = 5 * 60_000;
const MAX_ENTRIES = 500;
const readable = new Map<string, number>();

export const ownerReadsRepository = async (
  provider: string,
  events: IssueEvents,
  threadId: string,
  ownerUserId: string,
  repository: string,
  now = Date.now(),
) => {
  const key = `${provider}\u0000${threadId}\u0000${ownerUserId}\u0000${repository.toLowerCase()}`;
  if ((readable.get(key) ?? 0) > now) return true;
  readable.delete(key);
  const reader = await events.ownerReader(threadId, ownerUserId);
  if (reader === undefined) return undefined;
  if (!(await reader.readsRepository(repository))) return false;
  if (readable.size >= MAX_ENTRIES) {
    const oldest = readable.keys().next().value;
    if (oldest !== undefined) readable.delete(oldest);
  }
  readable.set(key, now + READABLE_FOR_MS);
  return true;
};
