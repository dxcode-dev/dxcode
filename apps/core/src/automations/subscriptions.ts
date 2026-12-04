import {
  type FilterKind,
  type Happening,
  type IssueToolProvider,
  type ItemSubject,
  issueRowsDefaultProvider,
  type SourceEvent,
  type SubscriptionFilter,
} from "../source-control/source-control.js";
import type { ThreadSelection } from "../thread-deletion/thread-selection.js";
import { sha256Hex } from "../threads/agent-tools.js";
import {
  DEFAULT_PROVIDER,
  linkingWrite,
  linkOfSubscription,
  linkThreadStatement,
  saveLinkSubjectStatement,
} from "./links.js";

/**
 * An event subscription (D1 `github_subscription`) of one source-control
 * provider's events (`provider`).
 */
export interface SubscriptionRow {
  readonly id: string;
  readonly provider: string;
  readonly owner_user_id: string;
  readonly thread_id: string;
  readonly title: string;
  readonly repository: string;
  readonly filter_kind: FilterKind;
  readonly filter_json: string;
  readonly destination: "this-thread" | "new-thread";
  readonly project_id: string | null;
  readonly agent_mode: string | null;
  readonly instructions: string | null;
  readonly automatic: number;
  readonly enabled: number;
  readonly state: "active" | "finished" | "expired" | "failed";
  readonly state_detail: string | null;
  readonly expires_at: string | null;
  readonly equivalence_key: string;
  readonly created_at: string;
  readonly updated_at: string;
  /** The member who set it up, when not the owner (creator.ts). */
  readonly created_by_user_id: string | null;
}

const COLUMNS = `id, owner_user_id, thread_id, title, repository, filter_kind,
  filter_json, destination, project_id, agent_mode, instructions, automatic,
  enabled, state, state_detail, expires_at, equivalence_key, created_at,
  updated_at, created_by_user_id, provider`;
/** CI and comment subscriptions end after this unless given an expiry. */
export const DEFAULT_LIFETIME_MS = 30 * 24 * 60 * 60_000;
/** The furthest expiry a subscription takes (#2692). */
export const MAX_LIFETIME_MS = 365 * 24 * 60 * 60_000;

export const filterOf = (row: SubscriptionRow) =>
  JSON.parse(row.filter_json) as SubscriptionFilter;

export interface SubscriptionInput {
  /** Whose events it follows; absent, `DEFAULT_PROVIDER`'s. */
  readonly provider?: string;
  readonly title: string;
  readonly repository: string;
  readonly kind: FilterKind;
  readonly filter: SubscriptionFilter;
  readonly destination: "this-thread" | "new-thread";
  readonly threadId: string;
  readonly projectId: string | null;
  readonly agentMode: string | null;
  readonly instructions: string | null;
  readonly automatic: boolean;
  readonly expiresAt: string | null;
}

/**
 * The provider whose keys name no provider: its were saved before the table
 * held the provider (migration 0271, `ownsRowsBeforeProviderColumn`), and an
 * equal subscription must still find them. Example: GitHub's.
 */
const KEYS_WITHOUT_PROVIDER = issueRowsDefaultProvider;

/**
 * Names a subscription by what it watches and where it delivers, so
 * creating it again finds the saved one. An automatic CI follow-up is
 * named by its branch instead of its commit: each push moves it on.
 *
 * The key names its provider, so the table's unique (owner, key) holds a
 * GitLab subscription beside an equal GitHub one; GitHub's keys leave it
 * out (`KEYS_WITHOUT_PROVIDER`).
 */
export const equivalenceKey = (
  ownerUserId: string,
  input: SubscriptionInput,
) => {
  const { commitSha, ...filter } = input.filter;
  const provider = input.provider ?? DEFAULT_PROVIDER;
  return sha256Hex(
    JSON.stringify([
      ownerUserId,
      input.threadId,
      input.repository.toLowerCase(),
      input.kind,
      input.automatic && input.kind === "ci" ? filter : input.filter,
      input.destination,
      input.automatic,
      input.automatic && input.kind === "ci" ? "" : (commitSha ?? ""),
      ...(provider === KEYS_WITHOUT_PROVIDER ? [] : [provider]),
    ]),
  );
};

export const readSubscription = (db: D1Database, id: string) =>
  db
    .prepare(`SELECT ${COLUMNS} FROM github_subscription WHERE id = ?`)
    .bind(id)
    .first<SubscriptionRow>();

export const listOwnerSubscriptions = async (
  db: D1Database,
  ownerUserId: string,
  threadId?: string,
) =>
  (
    await db
      .prepare(
        `SELECT ${COLUMNS.replaceAll(/\b(\w+)\b/g, "s.$1")}, t.title AS thread_title,
           (SELECT MAX(created_at) FROM github_subscription_event AS e
             WHERE e.subscription_id = s.id) AS last_event_at,
           (SELECT summary FROM github_subscription_event AS e
             WHERE e.subscription_id = s.id
             ORDER BY created_at DESC LIMIT 1) AS last_event_summary,
           (SELECT event_key FROM github_subscription_event AS e
             WHERE e.subscription_id = s.id
               AND (event_key GLOB 'merged:*' OR event_key GLOB 'closed:*'
                    OR event_key GLOB 'reopened:*')
             ORDER BY created_at DESC LIMIT 1) AS last_lifecycle_key,
           s.subject_json
           FROM github_subscription AS s
           JOIN threads AS t ON t.id = s.thread_id
          WHERE ${
            // With a Thread, its index finds the few rows; the owner's index
            // (unary + leaves it unused) would walk all they ever had.
            threadId === undefined
              ? "s.owner_user_id = ?1"
              : "+s.owner_user_id = ?1 AND s.thread_id = ?2"
          } AND t.lifecycle_state != 'deleted'
          ORDER BY s.created_at DESC
          LIMIT 200`,
      )
      .bind(ownerUserId, ...(threadId === undefined ? [] : [threadId]))
      .all<
        SubscriptionRow & {
          thread_title: string;
          last_event_at: string | null;
          last_event_summary: string | null;
          last_lifecycle_key: string | null;
          subject_json: string | null;
        }
      >()
  ).results;

export const recentEvents = async (db: D1Database, id: string) =>
  (
    await db
      .prepare(
        `SELECT event_key, summary, url, status, delivered_thread_id, created_at
           FROM github_subscription_event WHERE subscription_id = ?
          ORDER BY created_at DESC LIMIT 20`,
      )
      .bind(id)
      .all<{
        event_key: string;
        summary: string;
        url: string | null;
        status: string;
        delivered_thread_id: string | null;
        created_at: string;
      }>()
  ).results;

/** A subscription as the tools answer it, in its provider's words. */
export const subscriptionView = (
  provider: IssueToolProvider,
  row: SubscriptionRow,
) => ({
  subscriptionId: row.id,
  title: row.title,
  repository: row.repository,
  filterKind: row.filter_kind,
  watching: provider.facts.describeTarget(row.filter_kind, filterOf(row)),
  filter: filterOf(row),
  destination: row.destination,
  threadId: row.thread_id,
  ...(row.agent_mode === null ? {} : { agentMode: row.agent_mode }),
  ...(row.instructions === null ? {} : { instructions: row.instructions }),
  automatic: row.automatic === 1,
  enabled: row.enabled === 1,
  state: row.enabled === 1 || row.state !== "active" ? row.state : "paused",
  ...(row.state_detail === null ? {} : { stateDetail: row.state_detail }),
  ...(row.expires_at === null ? {} : { expiresAt: row.expires_at }),
  createdAt: row.created_at,
});

/** A this-thread comment subscription links its Thread to its issue or PR. */
/** The item a this-thread comment subscription links its Thread to. */
const followedLink = (input: SubscriptionInput) => {
  const link = linkOfSubscription(input.kind, input.filter);
  return link === undefined || input.destination !== "this-thread"
    ? undefined
    : {
        ...(input.provider === undefined ? {} : { provider: input.provider }),
        threadId: input.threadId,
        repository: input.repository,
        ...link,
      };
};

const linkFollowed = (
  db: D1Database,
  input: SubscriptionInput,
  now: Date,
): D1PreparedStatement[] => {
  const link = followedLink(input);
  return link === undefined ? [] : [linkThreadStatement(db, link, now)];
};

/**
 * Saves a subscription, or returns the equivalent one already saved with
 * its paused state and instructions kept. An automatic CI follow-up on the
 * same branch moves to the new commit and starts watching again. Two round
 * trips: the lookup, then the write, the link, and the read back together.
 * A new one records `createdBy` (`automationCreator`) as who set it up; a
 * saved one keeps who it records.
 */
export const createSubscription = async (
  db: D1Database,
  ownerUserId: string,
  input: SubscriptionInput,
  now = new Date(),
  createdBy?: string | null,
) => {
  const key = await equivalenceKey(ownerUserId, input);
  const at = now.toISOString();
  const existing = await db
    .prepare(
      `SELECT ${COLUMNS} FROM github_subscription
        WHERE owner_user_id = ? AND equivalence_key = ? AND provider = ?`,
    )
    .bind(ownerUserId, key, input.provider ?? DEFAULT_PROVIDER)
    .first<SubscriptionRow>();
  const read = (id: string) =>
    db
      .prepare(`SELECT ${COLUMNS} FROM github_subscription WHERE id = ?`)
      .bind(id);
  const saved = async (statements: D1PreparedStatement[]) =>
    ((
      await linkingWrite(db, followedLink(input), () => db.batch(statements))
    ).at(-1)?.results[0] ?? null) as SubscriptionRow;
  if (existing !== null) {
    const moved =
      input.automatic &&
      input.kind === "ci" &&
      filterOf(existing).commitSha !== input.filter.commitSha;
    return {
      row: await saved([
        ...(moved || existing.state !== "active"
          ? [
              db
                .prepare(
                  `UPDATE github_subscription
                      SET filter_json = ?2, state = 'active', state_detail = NULL,
                          created_at = ?3, updated_at = ?3, expires_at = ?4
                    WHERE id = ?1`,
                )
                .bind(
                  existing.id,
                  JSON.stringify(input.filter),
                  at,
                  input.expiresAt,
                ),
            ]
          : []),
        ...linkFollowed(db, input, now),
        read(existing.id),
      ]),
      existed: true,
    };
  }
  const id = `ghs_${crypto.randomUUID().replaceAll("-", "")}`;
  return {
    row: await saved([
      db
        .prepare(
          `INSERT INTO github_subscription (${COLUMNS})
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 1, 'active',
                   NULL, ?13, ?14, ?15, ?15, ?16, ?17)`,
        )
        .bind(
          id,
          ownerUserId,
          input.threadId,
          input.title,
          input.repository,
          input.kind,
          JSON.stringify(input.filter),
          input.destination,
          input.projectId,
          input.agentMode,
          input.instructions,
          input.automatic ? 1 : 0,
          input.expiresAt,
          key,
          at,
          createdBy ?? null,
          input.provider ?? DEFAULT_PROVIDER,
        ),
      ...linkFollowed(db, input, now),
      read(id),
    ]),
    existed: false,
  };
};

/**
 * Replaces a subscription's configuration and watches from now. `createdBy`
 * is who made the change (`automationCreator`); undefined keeps who is
 * recorded.
 */
export const replaceSubscription = async (
  db: D1Database,
  current: SubscriptionRow,
  input: SubscriptionInput,
  enabled: boolean,
  now = new Date(),
  createdBy?: string | null,
) => {
  const at = now.toISOString();
  const key = await equivalenceKey(current.owner_user_id, input);
  const [, ...rest] = await linkingWrite(db, followedLink(input), () =>
    db.batch([
      db
        .prepare(
          `UPDATE github_subscription
          SET thread_id = ?2, title = ?3, repository = ?4, filter_kind = ?5,
              filter_json = ?6, destination = ?7, project_id = ?8,
              agent_mode = ?9, instructions = ?10, automatic = ?11,
              enabled = ?12, state = 'active', state_detail = NULL,
              expires_at = ?13, equivalence_key = ?14, created_at = ?15,
              updated_at = ?15, created_by_user_id = ?16
        WHERE id = ?1`,
        )
        .bind(
          current.id,
          input.threadId,
          input.title,
          input.repository,
          input.kind,
          JSON.stringify(input.filter),
          input.destination,
          input.projectId,
          input.agentMode,
          input.instructions,
          input.automatic ? 1 : 0,
          enabled ? 1 : 0,
          input.expiresAt,
          key,
          at,
          createdBy === undefined ? current.created_by_user_id : createdBy,
        ),
      ...linkFollowed(db, input, now),
      db
        .prepare(`SELECT ${COLUMNS} FROM github_subscription WHERE id = ?`)
        .bind(current.id),
    ]),
  );
  return (rest.at(-1)?.results[0] ?? null) as SubscriptionRow | null;
};

/**
 * Pauses or resumes. Webhooks that arrive while it is paused match nothing,
 * so resuming watches from now. `createdBy` is who made the change
 * (`automationCreator`); undefined keeps who is recorded.
 */
export const setSubscriptionEnabled = async (
  db: D1Database,
  id: string,
  enabled: boolean,
  now = new Date(),
  createdBy?: string | null,
) => {
  const at = now.toISOString();
  await db
    .prepare(
      `UPDATE github_subscription
          SET enabled = ?2, updated_at = ?3,
              created_by_user_id = CASE WHEN ?5 THEN created_by_user_id ELSE ?4 END
        WHERE id = ?1`,
    )
    .bind(
      id,
      enabled ? 1 : 0,
      at,
      createdBy ?? null,
      createdBy === undefined ? 1 : 0,
    )
    .run();
  return readSubscription(db, id);
};

export const deleteSubscription = async (db: D1Database, id: string) =>
  (
    await db
      .prepare("DELETE FROM github_subscription WHERE id = ?")
      .bind(id)
      .run()
  ).meta.changes > 0;

/**
 * Where a page of listeners starts: after this owner's turn and id. Each
 * owner's subscriptions are numbered 1, 2, … by id, and pages go turn by
 * turn, so every owner's first subscription comes before anyone's second
 * (#2924).
 */
export interface ListenerCursor {
  readonly turn: number;
  readonly id: string;
}
export const FIRST_LISTENER: ListenerCursor = { turn: 0, id: "" };

/** The filter a happening's subscriptions have, checked in SQL. */
const listenerMatch = (happening: Happening) => {
  switch (happening.kind) {
    case "ci":
      return { kind: "ci", path: "$.commitSha", value: happening.sha };
    case "conversation":
      return happening.pull
        ? { kind: "pr-comments", path: "$.prNumber", value: happening.number }
        : {
            kind: "issue-comments",
            path: "$.issueNumber",
            value: happening.number,
          };
    case "opened":
      return {
        kind: happening.pull ? "pr-opened" : "issue-opened",
        labels: JSON.stringify(happening.labels),
      };
  }
};

/**
 * The provider's subscriptions on the repository, active and unexpired,
 * that match the happening, each with its owner's turn. Binds ?1 to ?6, and
 * the provider as ?10.
 */
const LISTENERS = `SELECT ${COLUMNS},
         ROW_NUMBER() OVER (PARTITION BY owner_user_id ORDER BY id) AS turn
    FROM github_subscription
   WHERE repository = ?1 COLLATE NOCASE AND enabled = 1 AND state = 'active'
     AND filter_kind = ?2 AND (expires_at IS NULL OR expires_at > ?3)
     AND (?4 IS NULL OR json_extract(filter_json, ?4) = ?5)
     AND (?6 IS NULL OR json_extract(filter_json, '$.label') IS NULL
          OR json_extract(filter_json, '$.label') IN (SELECT value FROM json_each(?6)))
     AND provider = ?10`;

const listenerBindings = (happening: Happening, now: Date) => {
  const match = listenerMatch(happening);
  return [
    happening.repository,
    match.kind,
    now.toISOString(),
    "path" in match ? match.path : null,
    "value" in match ? match.value : null,
    "labels" in match ? match.labels : null,
  ];
};

/**
 * A page of the subscriptions a webhook's happening reaches, in turns across
 * owners (`ListenerCursor`), after `after`.
 */
export const listenersPage = async (
  db: D1Database,
  provider: string,
  happening: Happening,
  after: ListenerCursor,
  limit: number,
  now: Date,
) =>
  (
    await db
      .prepare(
        `SELECT * FROM (${LISTENERS}) WHERE (turn, id) > (?7, ?8)
          ORDER BY turn, id LIMIT ?9`,
      )
      .bind(
        ...listenerBindings(happening, now),
        after.turn,
        after.id,
        limit,
        provider,
      )
      .all<SubscriptionRow & { readonly turn: number }>()
  ).results;

/**
 * Notes `detail` on each subscription the happening reaches after `after`,
 * which one webhook had no room to deliver to. Returns how many.
 */
export const noteUnreachedListeners = async (
  db: D1Database,
  provider: string,
  happening: Happening,
  after: ListenerCursor,
  detail: string,
  now: Date,
) =>
  (
    await db
      .prepare(
        `UPDATE github_subscription SET state_detail = ?9, updated_at = ?3
          WHERE id IN (SELECT id FROM (${LISTENERS})
                        WHERE (turn, id) > (?7, ?8))`,
      )
      .bind(
        ...listenerBindings(happening, now),
        after.turn,
        after.id,
        detail.slice(0, 500),
        provider,
      )
      .run()
  ).meta.changes;

/**
 * A page of the automatic CI follow-ups on a branch of the repository,
 * finished ones too, in turns across owners like `listenersPage`: a new
 * push to it starts them watching its new head. Expired ones stay ended.
 * The caller makes sure the push is to this repository's branch.
 */
export const automaticCiPage = async (
  db: D1Database,
  provider: string,
  repository: string,
  branch: string,
  after: ListenerCursor,
  limit: number,
  now: Date,
) =>
  (
    await db
      .prepare(
        `SELECT * FROM (
           SELECT ${COLUMNS},
                  ROW_NUMBER() OVER (PARTITION BY owner_user_id ORDER BY id) AS turn
             FROM github_subscription
            WHERE repository = ?1 COLLATE NOCASE AND filter_kind = 'ci'
              AND automatic = 1 AND state IN ('active', 'finished')
              AND json_extract(filter_json, '$.branch') = ?2
              AND (expires_at IS NULL OR expires_at > ?3)
              AND provider = ?7)
          WHERE (turn, id) > (?4, ?5)
          ORDER BY turn, id LIMIT ?6`,
      )
      .bind(
        repository,
        branch,
        now.toISOString(),
        after.turn,
        after.id,
        limit,
        provider,
      )
      .all<SubscriptionRow & { readonly turn: number }>()
  ).results;

/**
 * Saves what the header shows of a provider's pull request on every
 * subscription and Thread link that follows it: one write each per pull_request webhook, so
 * no view reads GitHub. Writes only to the Threads given, whose owner's
 * access was just confirmed, and never to subscriptions that failed, such
 * as on lost access.
 */
export const savePullSubject = async (
  db: D1Database,
  provider: string,
  repository: string,
  number: number,
  subject: ItemSubject,
  threadIds: ReadonlyArray<string>,
) => {
  if (threadIds.length === 0) return;
  await db.batch([
    db
      .prepare(
        `UPDATE github_subscription SET subject_json = ?3
          WHERE repository = ?1 COLLATE NOCASE AND filter_kind = 'pr-comments'
            AND json_extract(filter_json, '$.prNumber') = ?2
            AND state != 'failed' AND provider = ?5
            AND thread_id IN (SELECT value FROM json_each(?4))`,
      )
      .bind(
        repository,
        number,
        JSON.stringify(subject),
        JSON.stringify(threadIds),
        provider,
      ),
    saveLinkSubjectStatement(
      db,
      provider,
      repository,
      number,
      "pull",
      subject,
      threadIds,
    ),
  ]);
};

/** The Thread's delivered CI results with their checks, newest first. */
export const threadCiResults = async (
  db: D1Database,
  ownerUserId: string,
  threadId: string,
) =>
  (
    await db
      .prepare(
        `SELECT s.provider, s.repository, e.url,
                e.detail_json, e.created_at
           FROM github_subscription_event AS e
           JOIN github_subscription AS s ON s.id = e.subscription_id
          WHERE s.thread_id = ?1 AND s.owner_user_id = ?2
            AND s.filter_kind = 'ci' AND e.detail_json IS NOT NULL
          ORDER BY e.created_at DESC
          LIMIT 30`,
      )
      .bind(threadId, ownerUserId)
      .all<{
        provider: string;
        repository: string;
        url: string | null;
        detail_json: string;
        created_at: string;
      }>()
  ).results;

/** Ends what passed its expiry. Returns how many. */
export const expireSubscriptions = async (db: D1Database, now: Date) =>
  (
    await db
      .prepare(
        `UPDATE github_subscription SET state = 'expired', updated_at = ?1
          WHERE state = 'active' AND expires_at IS NOT NULL AND expires_at <= ?1`,
      )
      .bind(now.toISOString())
      .run()
  ).meta.changes;

/**
 * The most events subscriptions deliver in an hour, for one subscription and
 * across its owner's of the same destination: on a public repository anyone
 * may open the issues and PRs, and write the comments, that wake a Thread or
 * start one, on the owner's bill (#2694, #2925). Waking a Thread it already
 * has takes looser limits than starting one.
 */
export const DELIVERIES_PER_HOUR = {
  "new-thread": { subscription: 10, owner: 20 },
  "this-thread": { subscription: 30, owner: 120 },
} as const;
export const NEW_THREADS_PER_HOUR = DELIVERIES_PER_HOUR["new-thread"];

/**
 * Records an event not seen before, as failed once its subscription or its
 * owner's of that destination reached `DELIVERIES_PER_HOUR`. One statement
 * counts and inserts, so deliveries racing for the last slot never pass a
 * cap together. Returns whether it may be delivered, or undefined for an
 * event seen before.
 */
export const recordCappedEvent = async (
  db: D1Database,
  row: Pick<SubscriptionRow, "id" | "owner_user_id" | "destination">,
  event: SourceEvent,
  now: Date,
) => {
  const caps = DELIVERIES_PER_HOUR[row.destination];
  // CROSS JOIN fixes the order: the last hour's events through
  // github_subscription_event_recent_idx, then each one's subscription.
  // Starting from the owner's subscriptions read every event of every
  // subscription they ever had (17,142 rows a run in production).
  const recorded = await db
    .prepare(
      `INSERT INTO github_subscription_event
         (subscription_id, event_key, summary, url, status, created_at,
          detail_json)
       SELECT ?1, ?2, ?3, ?4,
              CASE WHEN sent.subscription >= ?8 OR sent.owner >= ?9
                   THEN 'failed' ELSE 'delivered' END,
              ?5, ?6
         FROM (SELECT COUNT(*) AS owner,
                      COALESCE(SUM(e.subscription_id = ?1), 0) AS subscription
                 FROM github_subscription_event AS e
                 CROSS JOIN github_subscription AS s
                   ON s.id = e.subscription_id
                WHERE s.owner_user_id = ?7 AND s.destination = ?11
                  AND e.status != 'failed' AND e.created_at > ?10) AS sent
        WHERE true
       ON CONFLICT DO NOTHING RETURNING status`,
    )
    .bind(
      row.id,
      event.key.slice(0, 200),
      event.label.slice(0, 500),
      event.url?.slice(0, 2000) ?? null,
      now.toISOString(),
      event.detail === undefined ? null : JSON.stringify(event.detail),
      row.owner_user_id,
      caps.subscription,
      caps.owner,
      new Date(now.getTime() - 3_600_000).toISOString(),
      row.destination,
    )
    .first<{ status: string }>();
  return recorded === null ? undefined : recorded.status !== "failed";
};

/** Why a subscription's event was not delivered. */
export const CAP_DETAIL = {
  "new-thread": `New-thread subscriptions start at most ${DELIVERIES_PER_HOUR["new-thread"].subscription} Threads an hour each, and ${DELIVERIES_PER_HOUR["new-thread"].owner} an hour for the owner; an event past that starts none.`,
  "this-thread": `Subscriptions wake their Thread at most ${DELIVERIES_PER_HOUR["this-thread"].subscription} times an hour each, and ${DELIVERIES_PER_HOUR["this-thread"].owner} an hour for the owner; an event past that is not delivered.`,
} as const;

export const markEvent = (
  db: D1Database,
  id: string,
  key: string,
  status: "delivered" | "started" | "failed",
  threadId?: string,
) =>
  db
    .prepare(
      `UPDATE github_subscription_event SET status = ?3, delivered_thread_id = ?4
        WHERE subscription_id = ?1 AND event_key = ?2`,
    )
    .bind(id, key.slice(0, 200), status, threadId ?? null)
    .run();

/** Ends a subscription with why: its PR merged, its CI finished. */
export const finishSubscription = (
  db: D1Database,
  id: string,
  state: "finished" | "failed",
  detail: string,
  now: Date,
) =>
  db
    .prepare(
      `UPDATE github_subscription
          SET state = ?2, state_detail = ?3, updated_at = ?4
        WHERE id = ?1 AND state = 'active'`,
    )
    .bind(id, state, detail.slice(0, 500), now.toISOString())
    .run();

/** Records why the last delivery failed, keeping the subscription active. */
export const noteDeliveryFailure = (
  db: D1Database,
  id: string,
  detail: string,
  now: Date,
) =>
  db
    .prepare(
      "UPDATE github_subscription SET state_detail = ?2, updated_at = ?3 WHERE id = ?1",
    )
    .bind(id, detail.slice(0, 500), now.toISOString())
    .run();

/**
 * Deletes the subscriptions of a deleted workspace: each one of a Thread in
 * its Projects, or of one of its Projects. Run in the workspace's deletion
 * batch.
 */
export const deleteWorkspaceSubscriptions = (
  db: D1Database,
  workspaceId: string,
) =>
  db
    .prepare(
      `DELETE FROM github_subscription
        WHERE thread_id IN (
                SELECT id FROM threads WHERE project_id IN (
                  SELECT id FROM projects WHERE workspace_id = ?1))
           OR project_id IN (SELECT id FROM projects WHERE workspace_id = ?1)`,
    )
    .bind(workspaceId);

/** Renames a subscription. */
export const setSubscriptionTitle = (
  db: D1Database,
  id: string,
  title: string,
) =>
  db
    .prepare("UPDATE github_subscription SET title = ?2 WHERE id = ?1")
    .bind(id, title)
    .run();

/** Forgets a recorded event, so a redelivered webhook delivers it again. */
export const forgetEvent = (db: D1Database, id: string, key: string) =>
  db
    .prepare(
      "DELETE FROM github_subscription_event WHERE subscription_id = ? AND event_key = ?",
    )
    .bind(id, key.slice(0, 200))
    .run();

/**
 * One page of the Threads that follow an issue or PR, with their owners:
 * its verified links, and its PR comment subscriptions that did not fail.
 * In turns across owners (`ListenerCursor`), after `after`, so one owner's
 * many Threads never crowd out another's (#2989). Turns count every link
 * and subscription, live or not, so a follower that loses access mid-walk
 * does not renumber the rest.
 */
export const followersPage = async (
  db: D1Database,
  provider: string,
  repository: string,
  number: number,
  after: ListenerCursor,
  limit: number,
) =>
  (
    await db
      .prepare(
        `SELECT thread_id, owner_user_id, id, turn FROM (
         SELECT thread_id, owner_user_id,
                thread_id || ' ' || owner_user_id AS id, MAX(live) AS live,
                ROW_NUMBER() OVER (PARTITION BY owner_user_id
                                   ORDER BY thread_id) AS turn
           FROM (
           SELECT l.thread_id, t.owner_user_id, l.verified = 1 AS live
             FROM thread_github_link AS l JOIN threads AS t ON t.id = l.thread_id
            WHERE l.repository_key = lower(?1) AND l.number = ?2
              AND l.provider = ?6
           UNION ALL
           SELECT thread_id, owner_user_id, state != 'failed' AS live
             FROM github_subscription
            WHERE repository = ?1 COLLATE NOCASE AND filter_kind = 'pr-comments'
              AND json_extract(filter_json, '$.prNumber') = ?2
              AND provider = ?6)
          GROUP BY thread_id, owner_user_id)
          WHERE live = 1 AND (turn, id) > (?3, ?4)
          ORDER BY turn, id
          LIMIT ?5`,
      )
      .bind(repository, number, after.turn, after.id, limit, provider)
      .all<{
        thread_id: string;
        owner_user_id: string;
        id: string;
        turn: number;
      }>()
  ).results;

/**
 * The owner no longer reads the repository: the Thread's subscriptions on
 * it end with `detail`, and its links to the repository's issues and PRs
 * lose their verification and saved content, so webhooks stop writing to
 * them.
 */
export const loseRepositoryAccess = (
  db: D1Database,
  provider: string,
  threadId: string,
  ownerUserId: string,
  repository: string,
  detail: string,
  now: Date,
) =>
  db.batch([
    db
      .prepare(
        `UPDATE github_subscription
            SET state = 'failed', subject_json = NULL, updated_at = ?4,
                state_detail = ?5
          WHERE thread_id = ?1 AND owner_user_id = ?2
            AND repository = ?3 COLLATE NOCASE AND state != 'failed'
            AND provider = ?6`,
      )
      .bind(
        threadId,
        ownerUserId,
        repository,
        now.toISOString(),
        detail.slice(0, 500),
        provider,
      ),
    db
      .prepare(
        `UPDATE thread_github_link SET verified = 0, subject_json = NULL
          WHERE thread_id = ?1 AND repository_key = lower(?2) AND provider = ?3`,
      )
      .bind(threadId, repository, provider),
  ]);

/**
 * The statement that deletes the subscriptions of the Threads `threads`
 * selects, with their delivered events, for the caller's D1 batch. Example:
 * Thread deletion passes `tombstonedThreads(ids, ownerUserId)`.
 */
export const deleteSubscriptionsOfThreads = (
  db: D1Database,
  threads: ThreadSelection,
) =>
  db
    .prepare(
      `DELETE FROM github_subscription WHERE thread_id IN (${threads.sql})`,
    )
    .bind(...threads.params);

/**
 * The statement that deletes a deleted project's subscriptions: each one of
 * a Thread in it, or of the project, only once the project's deletion
 * earlier in the same batch set its `deleted_at` to `deletedAt`.
 */
export const deleteProjectSubscriptions = (
  db: D1Database,
  projectId: string,
  deletedAt: string,
) =>
  db
    .prepare(
      `DELETE FROM github_subscription
        WHERE (thread_id IN (SELECT id FROM threads WHERE project_id = ?1)
               OR project_id = ?1)
          AND EXISTS (SELECT 1 FROM projects WHERE id = ?1 AND deleted_at = ?2)`,
    )
    .bind(projectId, deletedAt);
