import {
  type FilterKind,
  type ItemKind,
  type ItemSubject,
  issueRowsDefaultProvider,
  type SubscriptionFilter,
} from "../source-control/source-control.js";
import type { ThreadSelection } from "../thread-deletion/thread-selection.js";

/**
 * The issues and pull requests a Thread works on (D1 `thread_github_link`).
 * A comment subscription links its issue or PR, and so does the agent's
 * `link_<provider>_issue`; the link outlives the subscription. Webhooks keep
 * each link's title and state, so the header never reads the provider.
 *
 * Both read GitHub with the owner's credentials before linking, so a link
 * saved now is `verified`. Webhooks and other Threads' reads write only
 * verified links, and only their title and state are shown: an older link
 * saved without credentials names an item its owner may not see. Before a
 * webhook writes, each linked Thread's owner must still read the repository
 * (`access.ts`); one who lost access loses the link's verification.
 */
export type LinkKind = ItemKind;

/**
 * The provider of a row written without one: every row from before the
 * tables held the provider (migration 0271) is the provider's whose facts
 * say so (`ownsRowsBeforeProviderColumn`, GitHub's), and so is a write whose
 * caller names none. Each provider's tools name their own.
 */
export const DEFAULT_PROVIDER = issueRowsDefaultProvider;

export interface LinkRow {
  readonly provider: string;
  readonly repository: string;
  readonly number: number;
  readonly kind: LinkKind;
  readonly subject_json: string | null;
  readonly created_at: string;
}

/** The issue or PR a comment subscription follows, if it follows one. */
export const linkOfSubscription = (
  kind: FilterKind,
  filter: SubscriptionFilter,
): { readonly number: number; readonly kind: LinkKind } | undefined =>
  kind === "pr-comments" && filter.prNumber !== undefined
    ? { number: filter.prNumber, kind: "pull" }
    : kind === "issue-comments" && filter.issueNumber !== undefined
      ? { number: filter.issueNumber, kind: "issue" }
      : undefined;

/**
 * Links the Thread to an issue or PR the owner's credentials read. Linking
 * it again keeps the saved title; a known kind or subject replaces the
 * saved one.
 */
export const linkThreadStatement = (
  db: D1Database,
  link: {
    /** Whose item it is; absent, the provider the tables hold. */
    readonly provider?: string;
    readonly threadId: string;
    readonly repository: string;
    readonly number: number;
    readonly kind: LinkKind;
    readonly subject?: ItemSubject | undefined;
  },
  now = new Date(),
) =>
  db
    .prepare(
      `INSERT INTO thread_github_link (
         thread_id, repository, repository_key, number, kind, subject_json,
         created_at, verified, provider
       ) VALUES (?1, ?2, lower(?2), ?3, ?4, ?5, ?6, 1, ?7)
       ON CONFLICT (thread_id, provider, repository_key, number) DO UPDATE SET
         kind = excluded.kind,
         verified = 1,
         subject_json = COALESCE(excluded.subject_json,
                                 thread_github_link.subject_json)`,
    )
    .bind(
      link.threadId,
      link.repository,
      link.number,
      link.kind,
      link.subject === undefined ? null : JSON.stringify(link.subject),
      now.toISOString(),
      link.provider ?? DEFAULT_PROVIDER,
    );

/** Links the Thread to an issue or PR; see `linkThreadStatement`. */
export const linkThread = (
  db: D1Database,
  link: Parameters<typeof linkThreadStatement>[1],
  now = new Date(),
) => linkThreadStatement(db, link, now).run();

/** The item a write links the Thread to. */
export interface LinkTarget {
  readonly provider?: string;
  readonly threadId: string;
  readonly repository: string;
  readonly number: number;
}

/**
 * Runs a write that links the Thread to `link`, and says why when another
 * provider's item holds the link's place. The table's primary key is still
 * (Thread, repository, number) until a rebuild drops it (migration 0271), so
 * a Thread links one provider's item per repository name and number; D1
 * refuses the second with a constraint error, which this turns into a
 * sentence. Example: GitHub's acme/app#5 on a Thread that links GitLab's
 * acme/app!5. Only a refused write reads D1 again.
 */
export const linkingWrite = async <A>(
  db: D1Database,
  link: LinkTarget | undefined,
  write: () => Promise<A>,
): Promise<A> => {
  try {
    return await write();
  } catch (error) {
    if (link === undefined) throw error;
    const other = await db
      .prepare(
        `SELECT provider FROM thread_github_link
          WHERE thread_id = ?1 AND repository_key = lower(?2) AND number = ?3
            AND provider != ?4
          LIMIT 1`,
      )
      .bind(
        link.threadId,
        link.repository,
        link.number,
        link.provider ?? DEFAULT_PROVIDER,
      )
      .first<string>("provider")
      .catch(() => null);
    if (other === null) throw error;
    throw new Error(
      `This Thread already links ${link.repository}#${link.number} from ${other}; a Thread links one provider's item per repository name and number until the link table is rebuilt.`,
    );
  }
};

/** Links the Thread and returns its links, in one round trip. */
export const linkThreadAndList = async (
  db: D1Database,
  link: Parameters<typeof linkThreadStatement>[1],
  now = new Date(),
) => {
  const [, links] = await linkingWrite(db, link, () =>
    db.batch([
      linkThreadStatement(db, link, now),
      threadLinksStatement(db, link.threadId),
    ]),
  );
  return (links?.results ?? []) as LinkRow[];
};

/**
 * A webhook's title and state for the verified links to the provider's
 * item on the Threads given: those whose owner's access was just confirmed.
 */
export const saveLinkSubjectStatement = (
  db: D1Database,
  provider: string,
  repository: string,
  number: number,
  kind: LinkKind,
  subject: ItemSubject,
  threadIds: ReadonlyArray<string>,
) =>
  db
    .prepare(
      `UPDATE thread_github_link SET kind = ?3, subject_json = ?4
        WHERE repository_key = lower(?1) AND number = ?2 AND verified = 1
          AND provider = ?6
          AND thread_id IN (SELECT value FROM json_each(?5))`,
    )
    .bind(
      repository,
      number,
      kind,
      JSON.stringify(subject),
      JSON.stringify(threadIds),
      provider,
    );

/** See `saveLinkSubjectStatement`. */
export const saveLinkSubject = (
  db: D1Database,
  provider: string,
  repository: string,
  number: number,
  kind: LinkKind,
  subject: ItemSubject,
  threadIds: ReadonlyArray<string>,
) =>
  saveLinkSubjectStatement(
    db,
    provider,
    repository,
    number,
    kind,
    subject,
    threadIds,
  ).run();

const threadLinksStatement = (db: D1Database, threadId: string) =>
  db
    .prepare(
      `SELECT provider, repository, number, kind,
              CASE verified WHEN 1 THEN subject_json END AS subject_json,
              created_at
         FROM thread_github_link WHERE thread_id = ?1
        ORDER BY created_at DESC, repository_key, number
        LIMIT 50`,
    )
    .bind(threadId);

/** The Thread's links, newest first. */
export const threadLinks = async (db: D1Database, threadId: string) =>
  (await threadLinksStatement(db, threadId).all<LinkRow>()).results;

/**
 * The statement that removes the issue and PR links of the Threads `threads` selects, for
 * the caller's D1 batch. Example: Thread deletion passes
 * `tombstonedThreads(ids, ownerUserId)`.
 */
export const deleteLinksOfThreads = (
  db: D1Database,
  threads: ThreadSelection,
) =>
  db
    .prepare(
      `DELETE FROM thread_github_link WHERE thread_id IN (${threads.sql})`,
    )
    .bind(...threads.params);
