import type { ThreadId } from "@dx/domain";
import type { Bindings, ProviderWebhookListener } from "../http/types.js";
import { automationLogger } from "../logging.js";
import { publishRealtimeInvalidation } from "../realtime/publication.js";
import {
  builtSourceControl,
  type Happening,
  type IssueEvents,
  type IssueToolProvider,
  issueToolProviders,
  type ProviderWebhookChanges,
  type SourceControlShape,
  type SourceEvent,
  type WebhookChanges,
} from "../source-control/source-control.js";
import { spacesEnabled } from "../spaces/availability.js";
import { markMergedPullRequestShipped } from "../spaces/progress/progress.js";
import { reportShippedToSpace } from "../spaces/report-back.js";
import { type ThreadsLayer, threadsOf } from "../threads/threads.js";
import { ownerReadsRepository } from "./access.js";
import { creatorAccessEnded } from "./creator.js";
import { saveLinkSubject } from "./links.js";
import {
  automaticCiPage,
  CAP_DETAIL,
  createSubscription,
  DEFAULT_LIFETIME_MS,
  FIRST_LISTENER,
  filterOf,
  finishSubscription,
  followersPage,
  forgetEvent,
  type ListenerCursor,
  listenersPage,
  loseRepositoryAccess,
  markEvent,
  noteDeliveryFailure,
  noteUnreachedListeners,
  recordCappedEvent,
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
 * A provider's events reach subscriptions here, from its verified webhook
 * as the provider translated it (`IssueToolFacts.translate`). A webhook
 * names the repository and the commit, PR, or issue; each active
 * subscription it matches delivers once per event key, waking its Thread
 * the way a schedule does. A failed delivery is recorded on the subscription
 * and not retried. Nothing here names a provider: its words, its reads, and
 * its links come from its part (`source-control/issue-events.ts`).
 */

/** Where a delivery's work entered Core, with the services built there. */
export interface SourceEventsRun {
  readonly bindings: Bindings;
  /** The Threads service of the request that brought the webhook. */
  readonly threads: ThreadsLayer;
  /** Its source-control service, which reads as each Thread's owner. */
  readonly sourceControl: SourceControlShape;
  readonly waitUntil?: (promise: Promise<unknown>) => void;
}

/** One provider's delivery: its part, its reads, and the run's handles. */
interface Delivery {
  readonly bindings: Bindings;
  readonly threads: ThreadsLayer;
  readonly db: D1Database;
  readonly provider: IssueToolProvider;
  readonly events: IssueEvents;
}

/** The provider's part, when it has issue tools and its adapter is built. */
export const deliveryOf = (
  run: Pick<SourceEventsRun, "bindings" | "threads" | "sourceControl">,
  provider: string,
): Delivery | undefined => {
  const db = run.bindings.DB;
  const tools = issueToolProviders.find(({ id }) => id === provider);
  const events = run.sourceControl.issueEvents(provider);
  return db === undefined || tools === undefined || events === undefined
    ? undefined
    : {
        bindings: run.bindings,
        threads: run.threads,
        db,
        provider: tools,
        events,
      };
};

/** Subscriptions one read takes (#2924). */
const LISTENERS_PER_PAGE = 50;

/**
 * Runs `each` on every page `page` reads, in turns across owners, until
 * `most` rows. Answers how many it reached, and where it stopped when rows
 * were left.
 */
const inTurns = async <Row extends ListenerCursor>(
  most: number,
  page: (after: ListenerCursor, limit: number) => Promise<ReadonlyArray<Row>>,
  each: (rows: ReadonlyArray<Row>) => Promise<unknown>,
): Promise<{ reached: number; left?: ListenerCursor }> => {
  let after = FIRST_LISTENER;
  let reached = 0;
  for (;;) {
    const rows = await page(after, LISTENERS_PER_PAGE);
    await each(rows);
    reached += rows.length;
    const last = rows.at(-1);
    if (last === undefined || rows.length < LISTENERS_PER_PAGE)
      return { reached };
    after = { turn: last.turn, id: last.id };
    if (reached >= most)
      return (await page(after, 1)).length === 0
        ? { reached }
        : { reached, left: after };
  }
};

/** Why the owner's credentials no longer reach the repository. */
const lostAccessDetail = (provider: IssueToolProvider, repository: string) =>
  `The owner's ${provider.displayName} credentials no longer read ${repository}.`;

/**
 * The event this subscription delivers, or none yet. Content reaches the
 * Thread only while its owner still reads the repository; one that lost
 * access ends the subscription.
 */
const eventFor = async (
  delivery: Delivery,
  row: SubscriptionRow,
  happening: Happening,
  now: Date,
): Promise<SourceEvent | undefined> => {
  const { db, events, provider } = delivery;
  if (happening.kind !== "ci") {
    const reads = await ownerReadsRepository(
      provider.id,
      events,
      row.thread_id,
      row.owner_user_id,
      row.repository,
      now.getTime(),
    );
    if (reads === undefined)
      throw new Error(
        `No ${provider.displayName} credentials to check access to ${row.repository}: connect ${provider.displayName} in Settings → Integrations.`,
      );
    if (reads) return happening.event;
    await loseRepositoryAccess(
      db,
      provider.id,
      row.thread_id,
      row.owner_user_id,
      row.repository,
      lostAccessDetail(provider, row.repository),
      now,
    );
    automationLogger.info(
      `A ${provider.displayName} subscription's owner lost access.`,
      {
        event: `${provider.id}_subscription_access_lost`,
        subscriptionId: row.id,
      },
    );
    return undefined;
  }
  // One check settling says little: read the whole rollup as the owner.
  const reader = await events.ownerReader(row.thread_id, row.owner_user_id);
  if (reader === undefined)
    throw new Error(
      `No ${provider.displayName} credentials to read CI: connect ${provider.displayName} in Settings → Integrations.`,
    );
  return reader.ciResult(row.repository, filterOf(row));
};

const deliverTo = async (
  delivery: Delivery,
  row: SubscriptionRow,
  happening: Happening,
  now: Date,
) => {
  const { db, provider } = delivery;
  const thread = await threadState(
    db,
    row.thread_id,
    spacesEnabled(delivery.bindings),
  );
  // Deleted: the subscription ends with its Thread.
  if (thread === undefined) {
    await finishSubscription(db, row.id, "failed", "Its Thread is gone.", now);
    return;
  }
  // Archived, or its Space is: the event passes undelivered and the
  // subscription keeps listening for after the Thread is restored.
  if (thread.paused !== undefined) {
    automationLogger.info(
      `A paused Thread's ${provider.displayName} event was not delivered.`,
      {
        event: `${provider.id}_subscription_paused`,
        subscriptionId: row.id,
        reason: thread.paused,
      },
    );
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
      `A member's ${provider.displayName} subscription paused after their access ended.`,
      {
        event: `${provider.id}_subscription_creator_access_ended`,
        subscriptionId: row.id,
      },
    );
    return;
  }
  const event = await eventFor(delivery, row, happening, now);
  if (event === undefined) return;
  const finished =
    happening.kind === "ci"
      ? `CI on ${event.commit?.sha.slice(0, 7)} finished.`
      : happening.kind === "conversation" &&
          (happening.ends === "merged" || happening.ends === "closed")
        ? `${happening.pull ? "PR" : "Issue"} #${happening.number} was ${happening.ends}.`
        : undefined;
  const deliverable = await recordCappedEvent(db, row, event, now);
  if (deliverable === undefined) return;
  if (!deliverable) {
    await noteDeliveryFailure(db, row.id, CAP_DETAIL[row.destination], now);
    // A capped merge or CI result still ends what it would have.
    if (finished !== undefined)
      await finishSubscription(db, row.id, "finished", finished, now);
    automationLogger.warn(
      `A ${row.destination} subscription reached its cap.`,
      {
        event: `${provider.id}_subscription_${row.destination === "new-thread" ? "new_thread" : "this_thread"}_capped`,
        subscriptionId: row.id,
      },
    );
    return;
  }
  const target: WakeTarget = {
    threads: delivery.threads,
    ownerUserId: row.owner_user_id,
    automation: provider.facts.automation,
    // Who set it up, the owner's own included: the response acts for them.
    createdBy: row.created_by_user_id ?? row.owner_user_id,
  };
  try {
    await send(delivery, row, target, thread.projectId, event, finished);
  } catch (error) {
    // Forgotten, so redelivering the webhook delivers it.
    await forgetEvent(db, row.id, event.key);
    throw error;
  }
  if (finished !== undefined)
    await finishSubscription(db, row.id, "finished", finished, now);
  automationLogger.info(
    `${provider.displayName} subscription delivered an event.`,
    {
      event: `${provider.id}_subscription_delivered`,
      subscriptionId: row.id,
      kind: event.kind,
    },
  );
};

const send = async (
  { db, provider }: Delivery,
  row: SubscriptionRow,
  target: WakeTarget,
  projectId: string,
  fresh: SourceEvent,
  finished: string | undefined,
) => {
  const subscription = {
    id: row.id,
    title: row.title,
    repository: row.repository,
  };
  const key = `${provider.id}:${row.id}:${fresh.key}`;
  if (row.destination === "this-thread") {
    await deliverMessage(
      target,
      row.thread_id,
      provider.facts.formatDelivery({
        subscription,
        events: [fresh],
        ...(finished === undefined ? {} : { finished }),
      }),
      key,
    );
    return;
  }
  const started = await startThread(target, {
    parentThreadId: row.thread_id,
    projectId: row.project_id ?? projectId,
    title:
      `${row.title}: #${fresh.subject?.number ?? ""} ${fresh.subject?.title ?? ""}`.trim(),
    prompt: [
      row.instructions ?? provider.facts.texts.newThreadTask,
      provider.facts.formatDelivery({ subscription, events: [fresh] }),
    ].join("\n\n"),
    selection: await selectionFor(db, row.thread_id, row.agent_mode),
    key,
  });
  await markEvent(db, row.id, fresh.key, "started", started);
};

const deliverSafely = (
  delivery: Delivery,
  row: SubscriptionRow,
  happening: Happening,
  now: Date,
) =>
  deliverTo(delivery, row, happening, now).catch(async (cause) => {
    automationLogger.warn(
      `${delivery.provider.displayName} subscription delivery failed.`,
      {
        event: `${delivery.provider.id}_subscription_delivery_failed`,
        subscriptionId: row.id,
        cause,
      },
    );
    await noteDeliveryFailure(delivery.db, row.id, message(cause), now).catch(
      () => undefined,
    );
  });

/**
 * Reads a CI subscription's commit once when it starts watching: its checks
 * may have finished before it existed, and no webhook comes again for them.
 */
export const catchUpCi = async (
  delivery: Delivery | undefined,
  row: SubscriptionRow,
) => {
  const sha = filterOf(row).commitSha;
  if (
    delivery === undefined ||
    row.filter_kind !== "ci" ||
    row.enabled !== 1 ||
    row.state !== "active" ||
    sha === undefined
  )
    return;
  // A webhook delivers it later if this read fails; nothing to note.
  await deliverTo(
    delivery,
    row,
    { kind: "ci", repository: row.repository, sha },
    new Date(),
  ).catch((cause) =>
    automationLogger.info("Reading a new CI subscription's checks failed.", {
      event: `${delivery.provider.id}_subscription_catch_up_failed`,
      subscriptionId: row.id,
      cause,
    }),
  );
};

/** The most automatic CI follow-ups one push moves (#2924). */
const CI_MOVES_PER_PUSH = 100;

/** How long after its last activity a Thread may still have opened a PR. */
const OPENER_WINDOW_MS = 10 * 60_000;

/**
 * The Thread that opened a pull request: the one active Thread of the dx
 * people whose login authored it (`loginUsers`), in a Project bound to its
 * repository or naming it by a Git remote alias, working now or active
 * within the window. A Thread's command-line tool runs as its owner, so
 * nothing else names it. Ambiguous or none: no `thread`, with how many
 * matched.
 */
const openingThread = async (
  { db, provider }: Delivery,
  repository: string,
  owners: ReadonlyArray<string>,
  now: Date,
) => {
  const rows =
    owners.length === 0
      ? []
      : (
          await db
            .prepare(
              `SELECT t.id, t.owner_user_id, t.activity_status
                 FROM threads AS t
                WHERE t.owner_user_id IN (SELECT value FROM json_each(?2))
                  AND t.lifecycle_state = 'active'
                  -- A Space's agent starts threads to do the work; it opens no
                  -- PRs, so a working Space never hides which of its threads did.
                  AND t.kind != 'space'
                  AND (EXISTS (SELECT 1 FROM project_repository AS r
                         WHERE r.project_id = t.project_id AND r.provider = ?4
                           AND r.full_name = ?1 COLLATE NOCASE)
                    -- A Git remote alias names the repository by another URL.
                    OR EXISTS (SELECT 1 FROM project_remote_alias AS a
                         WHERE a.project_id = t.project_id
                           AND a.web_url = ?5 COLLATE NOCASE))
                  AND (t.activity_status = 'working' OR t.last_activity_at >= ?3)
                LIMIT 10`,
            )
            .bind(
              repository,
              JSON.stringify(owners),
              new Date(now.getTime() - OPENER_WINDOW_MS).toISOString(),
              provider.id,
              provider.facts.urls.repository(repository),
            )
            .all<{
              id: string;
              owner_user_id: string;
              activity_status: string;
            }>()
        ).results;
  const working = rows.filter((row) => row.activity_status === "working");
  const chosen =
    working.length === 1 ? working[0] : rows.length === 1 ? rows[0] : undefined;
  return {
    ...(chosen === undefined
      ? {}
      : { thread: { id: chosen.id, ownerUserId: chosen.owner_user_id } }),
    candidates: rows.length,
  };
};

/**
 * A PR its Thread opened is followed without the agent asking: its
 * comments, reviews, and merge, and CI on its head, which each push to the
 * branch moves on.
 */
const followPullRequest = async (
  delivery: Delivery,
  pull: NonNullable<WebhookChanges["pullRequest"]>,
  now: Date,
) => {
  const { db, provider } = delivery;
  const { repository, sha, branch } = pull;
  const ciFrom = (
    row: SubscriptionRow | undefined,
    thread: { threadId: string; ownerUserId: string },
  ) =>
    createSubscription(
      db,
      thread.ownerUserId,
      {
        provider: provider.id,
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
  if (pull.action === "pushed") {
    if (!pull.sameRepository) return;
    // Each automatic CI follow-up on this branch moves to the new head.
    const { left } = await inTurns(
      CI_MOVES_PER_PUSH,
      (after, limit) =>
        automaticCiPage(db, provider.id, repository, branch, after, limit, now),
      async (rows) => {
        for (const row of rows) {
          const { row: moved } = await ciFrom(row, {
            threadId: row.thread_id,
            ownerUserId: row.owner_user_id,
          });
          await catchUpCi(delivery, moved);
        }
      },
    );
    if (left !== undefined)
      automationLogger.warn(
        `A push moved only ${CI_MOVES_PER_PUSH} automatic CI follow-ups.`,
        { event: `${provider.id}_ci_follow_ups_capped` },
      );
    return;
  }
  if (pull.author === undefined) return;
  const opener = await openingThread(
    delivery,
    repository,
    await delivery.events.loginUsers(pull.author),
    now,
  );
  if (opener.thread === undefined) {
    if (opener.candidates > 1)
      automationLogger.info(
        "A new PR matched several Threads; none follows it.",
        {
          event: `${provider.id}_pull_request_unclaimed`,
          candidates: opener.candidates,
        },
      );
    return;
  }
  const owner = {
    threadId: opener.thread.id,
    ownerUserId: opener.thread.ownerUserId,
  };
  await createSubscription(
    db,
    owner.ownerUserId,
    {
      provider: provider.id,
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
    event: `${provider.id}_pull_request_followed`,
    threadId: owner.threadId,
  });
  if (!pull.sameRepository) return;
  const { row: ci } = await ciFrom(undefined, owner);
  await catchUpCi(delivery, ci);
};

/**
 * Before a webhook's title and state reach the Threads that follow an issue
 * or PR, each must still read its repository (#2666, #2692). Returns the
 * Threads whose owner's access the provider just confirmed: only those get
 * the write. One whose owner lost access (the provider says the repository
 * is not there for them) loses its links and subscriptions there. No
 * credentials to check with, or any other failure, such as a bad token, an
 * SSO block, or an outage, says nothing of access: that Thread keeps them,
 * so a merge still ships it, but gets no new content.
 *
 * Each check may cost a provider read, so one webhook checks at most
 * `FOLLOWERS_PER_WEBHOOK`, in turns across owners (#2989). Those past it
 * are unconfirmed: they keep their links but get no new content.
 */
const FOLLOWERS_PER_WEBHOOK = 200;
const confirmedFollowers = async (
  { db, events, provider }: Delivery,
  repository: string,
  number: number,
  now: Date,
) => {
  const confirmed = new Set<string>();
  const unconfirmed = new Set<string>();
  const { left } = await inTurns(
    FOLLOWERS_PER_WEBHOOK,
    (after, limit) =>
      followersPage(db, provider.id, repository, number, after, limit),
    (page) =>
      Promise.all(
        page.map(async (follower) => {
          const reads = await ownerReadsRepository(
            provider.id,
            events,
            follower.thread_id,
            follower.owner_user_id,
            repository,
            now.getTime(),
          ).catch((cause) => {
            automationLogger.info("Checking a linked Thread's access failed.", {
              event: `${provider.id}_link_access_check_failed`,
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
            provider.id,
            follower.thread_id,
            follower.owner_user_id,
            repository,
            lostAccessDetail(provider, repository),
            now,
          );
          automationLogger.info(
            `A linked Thread's owner lost ${provider.displayName} access.`,
            {
              event: `${provider.id}_link_access_lost`,
              threadId: follower.thread_id,
            },
          );
        }),
      ),
  );
  if (left !== undefined)
    automationLogger.warn(
      `A webhook checked only ${FOLLOWERS_PER_WEBHOOK} followers' access.`,
      { event: `${provider.id}_followers_capped` },
    );
  return [...confirmed].filter((threadId) => !unconfirmed.has(threadId));
};

/**
 * Keeps the header's title, description, and state of a followed PR or
 * linked issue.
 */
const saveSubject = async (
  delivery: Delivery,
  changed: NonNullable<WebhookChanges["subject"]>,
  now: Date,
) => {
  const { db, provider } = delivery;
  const { repository, number, kind, subject } = changed;
  await confirmedFollowers(delivery, repository, number, now)
    .then(async (confirmed) => {
      if (kind === "pull")
        await savePullSubject(
          db,
          provider.id,
          repository,
          number,
          subject,
          confirmed,
        );
      else
        await saveLinkSubject(
          db,
          provider.id,
          repository,
          number,
          "issue",
          subject,
          confirmed,
        );
    })
    .catch((cause) =>
      kind === "pull"
        ? automationLogger.warn("Saving a PR's title failed.", {
            event: `${provider.id}_pull_request_save_failed`,
            cause,
          })
        : automationLogger.warn("Saving an issue's title failed.", {
            event: `${provider.id}_issue_save_failed`,
            cause,
          }),
    );
};

/**
 * A merged PR ships every thread linked to it, at its merge time; their
 * viewers, and the Spaces that started them, refresh.
 */
const shipMergedPullRequest = async (
  delivery: Delivery,
  merged: NonNullable<WebhookChanges["merged"]>,
  now: Date,
  waitUntil?: (promise: Promise<unknown>) => void,
) => {
  const shipped = await markMergedPullRequestShipped(
    delivery.db,
    delivery.provider.id,
    merged.repository,
    merged.number,
    merged.at ?? now.getTime(),
  ).catch((cause): ReadonlyArray<ThreadId> => {
    automationLogger.warn("Marking a merged PR's threads shipped failed.", {
      event: `${delivery.provider.id}_pull_request_ship_failed`,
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
      publishRealtimeInvalidation(
        delivery.bindings,
        threadId,
        "thread.invalidated",
      ),
      // A Space's coordinator hears it, unless the merge wakes the thread.
      reportShippedToSpace(delivery.bindings, delivery.threads, threadId, {
        reason: "pull_request_merged",
        pullRequest: `${merged.repository}#${merged.number}`,
        provider: delivery.provider.id,
      }),
    ]);
    if (waitUntil === undefined) await publication;
    else waitUntil(publication);
  }
};

/**
 * The most subscriptions one webhook delivers to, taken in turns across
 * owners so one owner's many never crowd out another's (#2924). Those past
 * it are told on the subscription.
 */
const LISTENERS_PER_WEBHOOK = 500;
const UNREACHED_DETAIL = `An event reached more than ${LISTENERS_PER_WEBHOOK} subscriptions and was not delivered to this one.`;

/**
 * Delivers one provider's verified webhook, as it translated it: follows a
 * PR its Thread opened, keeps followed titles and states, ships merged PRs,
 * and delivers to the subscriptions it matches. Never throws: a failure is
 * noted on its subscription and the rest go on. Answers how many
 * subscriptions it matched.
 */
export const deliverProviderWebhook = async (
  run: SourceEventsRun,
  changes: ProviderWebhookChanges,
  now = new Date(),
) => {
  const delivery = deliveryOf(run, changes.provider);
  if (delivery === undefined) return 0;
  if (changes.pullRequest !== undefined)
    await followPullRequest(delivery, changes.pullRequest, now).catch((cause) =>
      automationLogger.warn("Following a new PR failed.", {
        event: `${delivery.provider.id}_pull_request_follow_failed`,
        cause,
      }),
    );
  if (changes.subject !== undefined)
    await saveSubject(delivery, changes.subject, now);
  if (changes.merged !== undefined)
    await shipMergedPullRequest(delivery, changes.merged, now, run.waitUntil);
  const happening = changes.happening;
  if (happening === undefined) return 0;
  const { reached, left } = await inTurns(
    LISTENERS_PER_WEBHOOK,
    (after, limit) =>
      listenersPage(
        delivery.db,
        delivery.provider.id,
        happening,
        after,
        limit,
        now,
      ),
    (rows) =>
      Promise.all(
        rows.map((row) => deliverSafely(delivery, row, happening, now)),
      ),
  );
  if (left !== undefined) {
    const unreached = await noteUnreachedListeners(
      delivery.db,
      delivery.provider.id,
      happening,
      left,
      UNREACHED_DETAIL,
      now,
    ).catch(() => undefined);
    automationLogger.warn(
      `A ${delivery.provider.displayName} webhook reached only ${LISTENERS_PER_WEBHOOK} subscriptions.`,
      {
        event: `${delivery.provider.id}_webhook_listeners_capped`,
        unreached,
      },
    );
  }
  return reached;
};

/**
 * The listener `app.ts` sets on each provider's public routes
 * (`providerWebhooks`): a provider's route hands it each verified webhook,
 * translated, and this feature follows it with the services built where the
 * request entered.
 */
export const hearProviderWebhook: ProviderWebhookListener = (
  context,
  changes,
  waitUntil,
) =>
  deliverProviderWebhook(
    {
      bindings: context.env,
      threads: threadsOf(context),
      sourceControl: builtSourceControl(context),
      waitUntil,
    },
    changes,
  );
