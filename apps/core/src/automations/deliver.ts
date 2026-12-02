import { formatGitHubDelivery } from "@dx/api";
import type { Bindings } from "../http/types.js";
import { automationLogger } from "../logging.js";
import { publishRealtimeInvalidation } from "../realtime/publication.js";
import { spacesEnabled } from "../spaces/availability.js";
import { shipFromPullRequestWebhook } from "../spaces/progress/shipped.js";
import { reportShippedToSpace } from "../spaces/report-back.js";
import type { ThreadsLayer } from "../threads/threads.js";
import { loseRepositoryAccess, ownerReadsRepository } from "./access.js";
import { creatorAccessEnded } from "./creator.js";
import {
  ciEvent,
  type FilterKind,
  fromWebhook,
  type GitHubEvent,
  type GitHubHappening,
  githubToken,
  pullSubject,
  readCi,
} from "./github.js";
import { saveLinkSubject } from "./links.js";
import {
  automaticCiOn,
  createSubscription,
  DEFAULT_LIFETIME_MS,
  filterOf,
  finishSubscription,
  listeningSubscriptions,
  markEvent,
  NEW_THREAD_CAP_DETAIL,
  noteDeliveryFailure,
  recordNewEvents,
  recordNewThreadEvent,
  type SubscriptionRow,
  savePullSubject,
  setSubscriptionEnabled,
} from "./subscriptions.js";
import { message, threadState } from "./sweep.js";
import {
  deliverMessage,
  selectionFor,
  startThread,
  type WakeTarget,
} from "./wake.js";

/**
 * GitHub events reach subscriptions here, from the dx GitHub App's verified
 * webhook (`source-control/github/webhooks.ts`). A webhook names the
 * repository and the commit, PR, or issue; each active subscription it
 * matches delivers once per event key, waking its Thread the way a schedule
 * does. A failed delivery is recorded on the subscription and not retried.
 */

const KINDS: Record<GitHubHappening["kind"], ReadonlyArray<FilterKind>> = {
  ci: ["ci"],
  conversation: ["pr-comments", "issue-comments"],
  opened: ["issue-opened", "pr-opened"],
};

const matches = (row: SubscriptionRow, happening: GitHubHappening) => {
  const filter = filterOf(row);
  switch (happening.kind) {
    case "ci":
      return filter.commitSha === happening.sha;
    case "conversation":
      return happening.pull
        ? row.filter_kind === "pr-comments" &&
            filter.prNumber === happening.number
        : row.filter_kind === "issue-comments" &&
            filter.issueNumber === happening.number;
    case "opened":
      return (
        row.filter_kind === (happening.pull ? "pr-opened" : "issue-opened") &&
        (filter.label === undefined || happening.labels.includes(filter.label))
      );
  }
};

/**
 * The event this subscription delivers, or none yet. Content reaches the
 * Thread only while its owner still reads the repository; one that lost
 * access ends the subscription.
 */
const eventFor = async (
  bindings: Bindings,
  db: D1Database,
  row: SubscriptionRow,
  happening: GitHubHappening,
  now: Date,
): Promise<GitHubEvent | undefined> => {
  if (happening.kind !== "ci") {
    const reads = await ownerReadsRepository(
      bindings,
      db,
      row.thread_id,
      row.owner_user_id,
      row.repository,
      now.getTime(),
    );
    if (reads === undefined)
      throw new Error(
        `No GitHub credentials to check access to ${row.repository}: connect GitHub in Settings → Integrations.`,
      );
    if (reads) return happening.event;
    await loseRepositoryAccess(
      db,
      row.thread_id,
      row.owner_user_id,
      row.repository,
      now,
    );
    automationLogger.info("A GitHub subscription's owner lost access.", {
      event: "github_subscription_access_lost",
      subscriptionId: row.id,
    });
    return undefined;
  }
  // One check settling says little: read the whole rollup as the owner.
  const token = await githubToken(
    bindings,
    db,
    row.thread_id,
    row.owner_user_id,
  );
  if (token === undefined)
    throw new Error(
      "No GitHub credentials to read CI: connect GitHub in Settings → Integrations.",
    );
  const filter = filterOf(row);
  const state = await readCi(token, row.repository, filter);
  return state?.done === true
    ? ciEvent(row.repository, filter, state)
    : undefined;
};

const deliverTo = async (
  bindings: Bindings,
  threads: ThreadsLayer,
  db: D1Database,
  row: SubscriptionRow,
  happening: GitHubHappening,
  now: Date,
) => {
  const thread = await threadState(db, row.thread_id, spacesEnabled(bindings));
  // Deleted: the subscription ends with its Thread.
  if (thread === undefined) {
    await finishSubscription(db, row.id, "failed", "Its Thread is gone.", now);
    return;
  }
  // Archived, or its Space is: the event passes undelivered and the
  // subscription keeps listening for after the Thread is restored.
  if (thread.paused !== undefined) {
    automationLogger.info("A paused Thread's GitHub event was not delivered.", {
      event: "github_subscription_paused",
      subscriptionId: row.id,
      reason: thread.paused,
    });
    return;
  }
  // A member's subscription never outlives their Contribute access: it
  // pauses until the owner resumes it.
  const ended = await creatorAccessEnded(
    db,
    row.thread_id,
    row.created_by_user_id,
    now,
  );
  if (ended !== undefined) {
    await setSubscriptionEnabled(db, row.id, false, now);
    automationLogger.info(
      "A member's GitHub subscription paused after their access ended.",
      {
        event: "github_subscription_creator_access_ended",
        subscriptionId: row.id,
      },
    );
    return;
  }
  const event = await eventFor(bindings, db, row, happening, now);
  if (event === undefined) return;
  let fresh: GitHubEvent | undefined;
  if (row.destination === "new-thread") {
    const startable = await recordNewThreadEvent(db, row, event, now);
    if (startable === undefined) return;
    if (!startable) {
      await noteDeliveryFailure(db, row.id, NEW_THREAD_CAP_DETAIL, now);
      automationLogger.warn("A new-thread subscription reached its cap.", {
        event: "github_subscription_new_thread_capped",
        subscriptionId: row.id,
      });
      return;
    }
    fresh = event;
  } else [fresh] = await recordNewEvents(db, row.id, [event], now);
  if (fresh === undefined) return;
  const finished =
    happening.kind === "ci"
      ? `CI on ${event.commit?.sha.slice(0, 7)} finished.`
      : happening.kind === "conversation" &&
          (happening.ends === "merged" || happening.ends === "closed")
        ? `${happening.pull ? "PR" : "Issue"} #${happening.number} was ${happening.ends}.`
        : undefined;
  const target: WakeTarget = {
    threads,
    ownerUserId: row.owner_user_id,
    automation: "github",
  };
  const send = sendFor(db, row, target, thread.projectId);
  try {
    await send(fresh, finished);
  } catch (error) {
    // Forgotten, so redelivering the webhook from GitHub delivers it.
    await db
      .prepare(
        "DELETE FROM github_subscription_event WHERE subscription_id = ? AND event_key = ?",
      )
      .bind(row.id, fresh.key.slice(0, 200))
      .run();
    throw error;
  }
  if (finished !== undefined)
    await finishSubscription(db, row.id, "finished", finished, now);
  automationLogger.info("GitHub subscription delivered an event.", {
    event: "github_subscription_delivered",
    subscriptionId: row.id,
    kind: fresh.kind,
  });
};

const sendFor =
  (
    db: D1Database,
    row: SubscriptionRow,
    target: WakeTarget,
    projectId: string,
  ) =>
  async (fresh: GitHubEvent, finished: string | undefined) => {
    if (row.destination === "this-thread")
      await deliverMessage(
        target,
        row.thread_id,
        formatGitHubDelivery({
          subscription: {
            id: row.id,
            title: row.title,
            repository: row.repository,
          },
          events: [fresh],
          ...(finished === undefined ? {} : { finished }),
        }),
        `github:${row.id}:${fresh.key}`,
      );
    else {
      const started = await startThread(target, {
        parentThreadId: row.thread_id,
        projectId: row.project_id ?? projectId,
        title:
          `${row.title}: #${fresh.subject?.number ?? ""} ${fresh.subject?.title ?? ""}`.trim(),
        prompt: [
          row.instructions ??
            "Fetch the linked GitHub issue or pull request with gh and summarize it.",
          formatGitHubDelivery({
            subscription: {
              id: row.id,
              title: row.title,
              repository: row.repository,
            },
            events: [fresh],
          }),
        ].join("\n\n"),
        selection: await selectionFor(db, row.thread_id, row.agent_mode),
        key: `github:${row.id}:${fresh.key}`,
      });
      await markEvent(db, row.id, fresh.key, "started", started);
    }
  };

const deliverSafely = (
  bindings: Bindings,
  threads: ThreadsLayer,
  db: D1Database,
  row: SubscriptionRow,
  happening: GitHubHappening,
  now: Date,
) =>
  deliverTo(bindings, threads, db, row, happening, now).catch(async (cause) => {
    automationLogger.warn("GitHub subscription delivery failed.", {
      event: "github_subscription_delivery_failed",
      subscriptionId: row.id,
      cause,
    });
    await noteDeliveryFailure(db, row.id, message(cause), now).catch(
      () => undefined,
    );
  });

/**
 * Reads a CI subscription's commit once when it starts watching: its checks
 * may have finished before it existed, and no webhook comes again for them.
 */
export const catchUpCi = async (
  bindings: Bindings,
  /** The Threads service where the subscription's work entered Core. */
  threads: ThreadsLayer,
  row: SubscriptionRow,
) => {
  const sha = filterOf(row).commitSha;
  const db = bindings.DB;
  if (
    db === undefined ||
    row.filter_kind !== "ci" ||
    row.enabled !== 1 ||
    row.state !== "active" ||
    sha === undefined
  )
    return;
  // A webhook delivers it later if this read fails; nothing to note.
  await deliverTo(
    bindings,
    threads,
    db,
    row,
    { kind: "ci", repository: row.repository, sha },
    new Date(),
  ).catch((cause) =>
    automationLogger.info("Reading a new CI subscription's checks failed.", {
      event: "github_subscription_catch_up_failed",
      subscriptionId: row.id,
      cause,
    }),
  );
};

/** How long after its last activity a Thread may still have opened a PR. */
const OPENER_WINDOW_MS = 10 * 60_000;

/**
 * The Thread that opened a PR: the one active Thread of the dx person whose
 * GitHub login authored it, in a Project bound to its repository or naming it
 * by a Git remote alias, working
 * now or active within the window. A Thread's `gh` runs as its owner, so
 * nothing else names it. Ambiguous or none: no Thread.
 */
const openingThread = async (
  db: D1Database,
  repository: string,
  author: string,
  now: Date,
) => {
  const rows = (
    await db
      .prepare(
        `SELECT t.id, t.owner_user_id, t.project_id, t.activity_status
           FROM threads AS t
           JOIN github_user_authorization AS g
             ON g.user_id = t.owner_user_id
            AND g.provider_account_login = ?2 COLLATE NOCASE AND g.status = 'active'
          WHERE t.lifecycle_state = 'active'
            -- A Space's agent starts threads to do the work; it opens no PRs,
            -- so a working Space never hides which of its threads did.
            AND t.kind != 'space'
            AND (EXISTS (SELECT 1 FROM project_repository AS r
                   WHERE r.project_id = t.project_id AND r.provider = 'github'
                     AND r.full_name = ?1 COLLATE NOCASE)
              -- A Git remote alias names the repository by another URL.
              OR EXISTS (SELECT 1 FROM project_remote_alias AS a
                   WHERE a.project_id = t.project_id
                     AND a.web_url = 'https://github.com/' || ?1 COLLATE NOCASE))
            AND (t.activity_status = 'working' OR t.last_activity_at >= ?3)
          LIMIT 10`,
      )
      .bind(
        repository,
        author,
        new Date(now.getTime() - OPENER_WINDOW_MS).toISOString(),
      )
      .all<{
        id: string;
        owner_user_id: string;
        project_id: string;
        activity_status: string;
      }>()
  ).results;
  const working = rows.filter((row) => row.activity_status === "working");
  const chosen =
    working.length === 1 ? working[0] : rows.length === 1 ? rows[0] : undefined;
  if (chosen === undefined && rows.length > 1)
    automationLogger.info(
      "A new PR matched several Threads; none follows it.",
      {
        event: "github_pull_request_unclaimed",
        candidates: rows.length,
      },
    );
  return chosen;
};

/**
 * A PR its Thread opened is followed without the agent asking: its
 * comments, reviews, and merge, and CI on its head, which each push to the
 * branch moves on.
 */
const followPullRequest = async (
  bindings: Bindings,
  threads: ThreadsLayer,
  db: D1Database,
  action: string,
  payload: Record<string, unknown>,
  now: Date,
) => {
  const pull = (payload.pull_request ?? {}) as {
    number?: number;
    user?: { login?: string };
    head?: { sha?: string; ref?: string; repo?: { full_name?: string } | null };
  };
  const repository = (payload.repository as { full_name?: string } | undefined)
    ?.full_name;
  const sha = pull.head?.sha;
  const branch = pull.head?.ref;
  if (
    repository === undefined ||
    typeof pull.number !== "number" ||
    sha === undefined ||
    branch === undefined
  )
    return;
  // A branch names a CI follow-up only within its repository: a fork's
  // branch is the fork author's to name, so a fork PR never moves or makes
  // one (#2665).
  const sameRepository =
    pull.head?.repo?.full_name?.toLowerCase() === repository.toLowerCase();
  const ciFrom = (
    row: SubscriptionRow | undefined,
    thread: {
      threadId: string;
      ownerUserId: string;
    },
  ) =>
    createSubscription(
      db,
      thread.ownerUserId,
      {
        title: row?.title ?? `PR #${pull.number} CI`,
        repository,
        kind: "ci",
        filter: {
          ...(row === undefined ? {} : filterOf(row)),
          commitSha: sha,
          branch,
        },
        destination: "this-thread",
        threadId: thread.threadId,
        projectId: null,
        agentMode: null,
        instructions: null,
        automatic: true,
        expiresAt:
          row?.expires_at ??
          new Date(now.getTime() + DEFAULT_LIFETIME_MS).toISOString(),
      },
      now,
    );
  if (action === "synchronize") {
    if (!sameRepository) return;
    // Each automatic CI follow-up on this branch moves to the new head.
    for (const row of await automaticCiOn(db, repository, branch, now)) {
      const { row: moved } = await ciFrom(row, {
        threadId: row.thread_id,
        ownerUserId: row.owner_user_id,
      });
      await catchUpCi(bindings, threads, moved);
    }
    return;
  }
  if (action !== "opened" && action !== "reopened") return;
  const author = pull.user?.login;
  if (author === undefined) return;
  const thread = await openingThread(db, repository, author, now);
  if (thread === undefined) return;
  const owner = { threadId: thread.id, ownerUserId: thread.owner_user_id };
  await createSubscription(
    db,
    owner.ownerUserId,
    {
      title: `PR #${pull.number} comments and reviews`,
      repository,
      kind: "pr-comments",
      filter: { prNumber: pull.number },
      destination: "this-thread",
      threadId: owner.threadId,
      projectId: null,
      agentMode: null,
      instructions: null,
      automatic: true,
      expiresAt: new Date(now.getTime() + DEFAULT_LIFETIME_MS).toISOString(),
    },
    now,
  );
  automationLogger.info("A Thread follows the PR it opened.", {
    event: "github_pull_request_followed",
    threadId: owner.threadId,
  });
  if (!sameRepository) return;
  const { row: ci } = await ciFrom(undefined, owner);
  await catchUpCi(bindings, threads, ci);
};

/**
 * Before a webhook's title and state reach the Threads that follow an issue
 * or PR, each must still read its repository (#2666, #2692). Returns the
 * Threads whose owner's access GitHub just confirmed: only those get the
 * write. One whose owner lost access (GitHub says 404) loses its links and
 * subscriptions there. No credentials to check with, or any other failure,
 * such as a bad token, an SSO block, or an outage, says nothing of access:
 * that Thread keeps them, so a merge still ships it, but gets no new content.
 */
const FOLLOWERS_PER_PAGE = 50;
const confirmedFollowers = async (
  bindings: Bindings,
  db: D1Database,
  repository: string,
  number: number,
  now: Date,
) => {
  const confirmed = new Set<string>();
  const unconfirmed = new Set<string>();
  let after = { thread_id: "", owner_user_id: "" };
  for (;;) {
    const page = (
      await db
        .prepare(
          `SELECT thread_id, owner_user_id FROM (
             SELECT l.thread_id, t.owner_user_id
               FROM thread_github_link AS l JOIN threads AS t ON t.id = l.thread_id
              WHERE l.repository_key = lower(?1) AND l.number = ?2 AND l.verified = 1
             UNION
             SELECT thread_id, owner_user_id FROM github_subscription
              WHERE repository = ?1 COLLATE NOCASE AND filter_kind = 'pr-comments'
                AND json_extract(filter_json, '$.prNumber') = ?2
                AND state != 'failed')
            WHERE (thread_id, owner_user_id) > (?3, ?4)
            ORDER BY thread_id, owner_user_id
            LIMIT ?5`,
        )
        .bind(
          repository,
          number,
          after.thread_id,
          after.owner_user_id,
          FOLLOWERS_PER_PAGE,
        )
        .all<{ thread_id: string; owner_user_id: string }>()
    ).results;
    await Promise.all(
      page.map(async (follower) => {
        const reads = await ownerReadsRepository(
          bindings,
          db,
          follower.thread_id,
          follower.owner_user_id,
          repository,
          now.getTime(),
        ).catch((cause) => {
          automationLogger.info("Checking a linked Thread's access failed.", {
            event: "github_link_access_check_failed",
            threadId: follower.thread_id,
            cause,
          });
          return "unknown" as const;
        });
        if (reads === true) {
          confirmed.add(follower.thread_id);
          return;
        }
        unconfirmed.add(follower.thread_id);
        if (reads !== false) return;
        await loseRepositoryAccess(
          db,
          follower.thread_id,
          follower.owner_user_id,
          repository,
          now,
        );
        automationLogger.info("A linked Thread's owner lost GitHub access.", {
          event: "github_link_access_lost",
          threadId: follower.thread_id,
        });
      }),
    );
    const last = page.at(-1);
    if (last === undefined || page.length < FOLLOWERS_PER_PAGE) break;
    after = last;
  }
  return [...confirmed].filter((threadId) => !unconfirmed.has(threadId));
};

/** Keeps the header's title, description, and state of a followed PR. */
const savePullFromWebhook = async (
  bindings: Bindings,
  db: D1Database,
  action: string,
  payload: Record<string, unknown>,
  now: Date,
) => {
  if (!["opened", "edited", "closed", "reopened"].includes(action)) return;
  const pull = payload.pull_request as { number?: unknown } | undefined;
  const repository = (payload.repository as { full_name?: string } | undefined)
    ?.full_name;
  const subject = pullSubject(pull);
  if (
    repository === undefined ||
    typeof pull?.number !== "number" ||
    subject === undefined
  )
    return;
  const number = pull.number;
  await confirmedFollowers(bindings, db, repository, number, now)
    .then((confirmed) =>
      savePullSubject(db, repository, number, subject, confirmed),
    )
    .catch((cause) =>
      automationLogger.warn("Saving a PR's title failed.", {
        event: "github_pull_request_save_failed",
        cause,
      }),
    );
};

/**
 * A merged PR ships every thread linked to it; their viewers, and the Spaces
 * that started them, refresh.
 */
const shipMergedPullRequest = async (
  bindings: Bindings,
  threads: ThreadsLayer,
  db: D1Database,
  action: string,
  payload: Record<string, unknown>,
  now: Date,
  waitUntil?: (promise: Promise<unknown>) => void,
) => {
  const repository = (payload.repository as { full_name?: unknown } | undefined)
    ?.full_name;
  const number = (payload.pull_request as { number?: unknown } | undefined)
    ?.number;
  const shipped = await shipFromPullRequestWebhook(
    db,
    action,
    payload,
    now,
  ).catch((cause) => {
    automationLogger.warn("Marking a merged PR's threads shipped failed.", {
      event: "github_pull_request_ship_failed",
      cause,
    });
    return [];
  });
  for (const threadId of shipped) {
    automationLogger.info("A thread's pull request merged.", {
      event: "thread_shipped",
      threadId,
      reason: "pull_request_merged",
    });
    const publication = Promise.all([
      publishRealtimeInvalidation(bindings, threadId, "thread.invalidated"),
      // A Space's coordinator hears it, unless the merge wakes the thread.
      reportShippedToSpace(bindings, threads, threadId, {
        reason: "pull_request_merged",
        pullRequest: `${String(repository)}#${String(number)}`,
      }),
    ]);
    if (waitUntil === undefined) await publication;
    else waitUntil(publication);
  }
};

/**
 * Keeps the header's title and state of a linked issue. An issue's own
 * events and every comment on it carry the issue.
 */
const saveIssueFromWebhook = async (
  bindings: Bindings,
  db: D1Database,
  event: string,
  action: string,
  payload: Record<string, unknown>,
  now: Date,
) => {
  if (
    !(
      (event === "issues" &&
        ["opened", "edited", "closed", "reopened"].includes(action)) ||
      (event === "issue_comment" && action === "created")
    )
  )
    return;
  const issue = payload.issue as
    | { number?: unknown; pull_request?: unknown }
    | undefined;
  const repository = (payload.repository as { full_name?: string } | undefined)
    ?.full_name;
  // A PR's comment says too little of its state; its own webhooks save it.
  if (issue?.pull_request !== undefined) return;
  const subject = pullSubject(issue);
  if (
    repository === undefined ||
    typeof issue?.number !== "number" ||
    subject === undefined
  )
    return;
  const number = issue.number;
  await confirmedFollowers(bindings, db, repository, number, now)
    .then((confirmed) =>
      saveLinkSubject(db, repository, number, "issue", subject, confirmed),
    )
    .catch((cause) =>
      automationLogger.warn("Saving an issue's title failed.", {
        event: "github_issue_save_failed",
        cause,
      }),
    );
};

/**
 * Delivers one verified webhook to the subscriptions it matches. Never
 * throws: a failure is noted on its subscription and the rest go on.
 */
export const deliverGitHubWebhook = async (
  bindings: Bindings,
  /** The Threads service of the request that brought the webhook. */
  threads: ThreadsLayer,
  event: string,
  action: string,
  payload: Record<string, unknown>,
  waitUntil?: (promise: Promise<unknown>) => void,
  now = new Date(),
) => {
  const db = bindings.DB;
  if (db === undefined) return 0;
  if (event === "pull_request") {
    await followPullRequest(bindings, threads, db, action, payload, now).catch(
      (cause) =>
        automationLogger.warn("Following a new PR failed.", {
          event: "github_pull_request_follow_failed",
          cause,
        }),
    );
    await savePullFromWebhook(bindings, db, action, payload, now);
    await shipMergedPullRequest(
      bindings,
      threads,
      db,
      action,
      payload,
      now,
      waitUntil,
    );
  }
  await saveIssueFromWebhook(bindings, db, event, action, payload, now);
  const happening = fromWebhook(event, action, payload);
  if (happening === undefined) return 0;
  const rows = (
    await listeningSubscriptions(
      db,
      happening.repository,
      KINDS[happening.kind],
      now,
    )
  ).filter((row) => matches(row, happening));
  await Promise.all(
    rows.map((row) =>
      deliverSafely(bindings, threads, db, row, happening, now),
    ),
  );
  return rows.length;
};
