import { pluginValueProblem } from "@dx/domain";
import {
  CORE_AUDIT_ACTIONS,
  DX_EVENT_EMITTER,
  limitRefusal,
  type PLUGIN_EVENTS,
  PLUGIN_LIMITS,
  RESERVED_PLUGIN_NAMES,
} from "@dxcode/plugin-api";
import { getLogger } from "@logtape/logtape";
import { insertPluginAudit } from "../audit/audit.js";
import { pluginCallLimitMs } from "../limits.js";
import {
  actingUserOf,
  loadPrincipalInstall,
  loadRunningInstall,
  type ServiceInstall,
} from "../services/installs.js";
import { installRecord } from "../services/requests.js";
import { mapPluginsLimited } from "../worker-host/concurrency.js";
import type {
  PluginHostDependencies,
  PluginInstallRecord,
} from "../worker-host/host.js";
import { refused } from "../worker-host/refusal.js";
import {
  listPrincipalCodePluginInstalls,
  listThreadCodePluginInstalls,
} from "../worker-host/resolve.js";

/**
 * Events between plugins (wiki/plugin-events-design.md): `events.emit`
 * writes an event and one delivery per subscriber into D1, and the minute
 * cron delivers them, at least once, in no set order, each subscriber as
 * itself. This folder alone writes `plugin_event` and
 * `plugin_event_delivery` (migration 0273).
 */

const LIMITS = PLUGIN_LIMITS["events.emit"];
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
/** An HTTP status from which a program's answer is a failure. */
const HTTP_FAILURE = 400;
/** What a handler call has beyond its handlers' own limit, to answer. */
const HANDLER_MARGIN_MS = 5_000;
/**
 * How long after a program answered an event's POST its emits still join
 * that event's chain: a program may emit after it answers.
 */
const AFTER_ANSWER_MS = 5 * MINUTE_MS;
/** What a handler's call refuses that no later try can change. */
const LASTING_REFUSALS: ReadonlyArray<string> = [
  "not_granted",
  "wrong_context",
  "bad_input",
];
const logger = getLogger(["dx", "plugins", "events"]);

/** What a subscriber's handler receives. */
export interface PluginEventEnvelope {
  readonly id: string;
  readonly emitter: string;
  readonly name: string;
  readonly key: string;
  readonly emittedAt: string;
  readonly data: unknown;
}

/** The install that emits, and the chain the emit runs in. */
export interface EmittingInstall {
  readonly install: PluginInstallRecord;
  /** The plugins whose emits led to this call, outermost first. */
  readonly chain: ReadonlyArray<string>;
}

/** An install's principal: its workspace, or its person. */
const principalOf = (install: PluginInstallRecord) =>
  install.scope === "workspace" || install.scope === "personal"
    ? { scope: install.scope, targetId: install.targetId }
    : undefined;

/** The installs of `principal` that subscribe to `subscription`. */
const subscribersOf = async (
  db: D1Database,
  principal: { readonly scope: "workspace" | "personal"; targetId: string },
  subscription: string,
) =>
  (await listPrincipalCodePluginInstalls(db, principal)).filter((install) =>
    (install.code.subscribes ?? []).includes(subscription),
  );

/**
 * `events.emit`: checks the name, the data, and the chain, then writes the
 * event and its deliveries in one batch. Refuses with the operation's
 * refusals; answers `repeated` for a key the emitter used before.
 */
export const emitPluginEvent = async (
  db: D1Database,
  { install, chain }: EmittingInstall,
  input: {
    readonly name: string;
    readonly data: unknown;
    readonly key: string;
  },
  now = Date.now(),
): Promise<{
  readonly eventId: string;
  readonly repeated: boolean;
  readonly subscribers: number;
}> => {
  const principal = principalOf(install);
  if (principal === undefined || install.draft !== undefined)
    throw refused(
      "wrong_context",
      "Only an installed plugin emits events: a repository's or a draft's plugin is installed for no workspace or person.",
    );
  // dx speaks under these names: a plugin installed with one before the
  // install refused them may not emit as dx.
  if (RESERVED_PLUGIN_NAMES.includes(install.name))
    throw refused(
      "not_granted",
      `The name ${install.name} is reserved for dx itself, so a plugin named so emits no events.`,
    );
  const declared = (install.code.events ?? []).find(
    ({ name }) => name === input.name,
  );
  if (declared === undefined)
    throw refused(
      "not_granted",
      `${install.name} does not declare the event ${input.name}; its manifest's events lists ${(install.code.events ?? []).map(({ name }) => name).join(", ") || "none"}.`,
    );
  const data = JSON.stringify(input.data ?? null);
  if (new TextEncoder().encode(data).byteLength > LIMITS.dataBytes)
    throw refused(
      limitRefusal(
        "too_large",
        LIMITS.dataBytes,
        (most) => `An event's data is at most ${most} bytes of JSON.`,
      ),
    );
  const problem = pluginValueProblem(declared.schema, input.data ?? null);
  if (problem !== undefined)
    throw refused(
      "bad_input",
      `${input.name}'s data does not fit its schema: ${problem}`,
    );
  // A chain that already holds `depth` emitters takes no more.
  const full = chain.at(LIMITS.depth - 1) !== undefined;
  if (chain.includes(install.name) || full)
    throw refused(
      "too_deep",
      chain.includes(install.name)
        ? `${install.name} already emitted in this event's chain (${chain.join(" → ")}), so this emit would loop.`
        : `An event's chain holds at most ${LIMITS.depth} plugins (${chain.join(" → ")}).`,
    );
  const subscribers = await subscribersOf(
    db,
    principal,
    `${install.name}:${input.name}`,
  );
  const id = `evt_${crypto.randomUUID()}`;
  // One batch: the event and its deliveries are written together or not
  // at all. A delivery is written only when this call's event row is, so a
  // repeated key adds none.
  const [inserted] = await db.batch([
    db
      .prepare(
        `INSERT INTO plugin_event
           (id, emitter_plugin_id, emitter, name, key, scope, target_id,
            data_json, chain_json, emitted_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
         ON CONFLICT (emitter_plugin_id, name, key) DO NOTHING
         RETURNING id`,
      )
      .bind(
        id,
        install.pluginId,
        install.name,
        input.name,
        input.key,
        principal.scope,
        principal.targetId,
        subscribers.length === 0 ? null : data,
        JSON.stringify([...chain, install.name]),
        now,
      ),
    ...subscribers.map((subscriber) =>
      db
        .prepare(
          `INSERT INTO plugin_event_delivery
             (event_id, plugin_id, state, attempts, next_attempt_at)
           SELECT ?1, ?2, 'pending', 0, ?3
            WHERE EXISTS (SELECT 1 FROM plugin_event WHERE id = ?1)`,
        )
        .bind(id, subscriber.pluginId, now),
    ),
  ]);
  if ((inserted?.results ?? []).length === 0) {
    const earlier = await db
      .prepare(
        "SELECT id FROM plugin_event WHERE emitter_plugin_id = ?1 AND name = ?2 AND key = ?3",
      )
      .bind(install.pluginId, input.name, input.key)
      .first<{ id: string }>();
    return { eventId: earlier?.id ?? id, repeated: true, subscribers: 0 };
  }
  logger.info(`Plugin ${install.name} emitted ${input.name}.`, {
    event: "plugin_event_emitted",
    installId: install.pluginId,
    plugin: install.name,
    name: input.name,
    eventId: id,
    subscribers: subscribers.length,
    depth: chain.length + 1,
  });
  return { eventId: id, repeated: false, subscribers: subscribers.length };
};

/**
 * One of dx's Thread events (`PLUGIN_EVENTS`, wiki/plugin-events-design.md,
 * "dx's own events"): written to the outbox for the installs that run in
 * the Thread and subscribe to `dx:<name>`, which hear it as the Thread's
 * owner. `key` names this occurrence, such as the request that archived.
 */
export const emitThreadEvent = async (
  db: D1Database,
  input: {
    readonly name: keyof typeof PLUGIN_EVENTS;
    readonly threadId: string;
    readonly ownerUserId: string;
    readonly key: string;
  },
  now = Date.now(),
): Promise<{ readonly eventId: string; readonly subscribers: number }> => {
  const subscription = `${DX_EVENT_EMITTER}:${input.name}`;
  const subscribers = (
    await listThreadCodePluginInstalls(db, input.threadId)
  ).filter((install) => (install.code.subscribes ?? []).includes(subscription));
  const id = `evt_${crypto.randomUUID()}`;
  if (subscribers.length === 0) return { eventId: id, subscribers: 0 };
  await db.batch([
    db
      .prepare(
        `INSERT INTO plugin_event
           (id, emitter_plugin_id, emitter, name, key, scope, target_id,
            data_json, chain_json, emitted_at, origin)
         VALUES (?1, ?2, ?2, ?3, ?4, 'personal', ?5, ?6, '[]', ?7, 'dx')
         ON CONFLICT (emitter_plugin_id, name, key) DO NOTHING`,
      )
      .bind(
        id,
        DX_EVENT_EMITTER,
        input.name,
        input.key,
        input.ownerUserId,
        JSON.stringify({ threadId: input.threadId }),
        now,
      ),
    ...subscribers.map((subscriber) =>
      db
        .prepare(
          `INSERT INTO plugin_event_delivery
             (event_id, plugin_id, state, attempts, next_attempt_at)
           SELECT ?1, ?2, 'pending', 0, ?3
            WHERE EXISTS (SELECT 1 FROM plugin_event WHERE id = ?1)`,
        )
        .bind(id, subscriber.pluginId, now),
    ),
  ]);
  logger.info(`dx emitted ${input.name}.`, {
    event: "plugin_event_emitted",
    plugin: DX_EVENT_EMITTER,
    name: input.name,
    eventId: id,
    threadId: input.threadId,
    subscribers: subscribers.length,
  });
  return { eventId: id, subscribers: subscribers.length };
};

/**
 * The chain a program's emit joins: a program on a plugin Orb has no host
 * that carries one, so an emit while one of its deliveries runs takes the
 * longest chain among them, and among those it answered in the last
 * minutes, since a program may emit after it answers (wiki/plugin-events-
 * design.md, "Loops"). It may count an unrelated emit as part of the chain;
 * it never shortens one.
 */
export const runningChainOf = async (
  db: D1Database,
  pluginId: string,
  now = Date.now(),
): Promise<ReadonlyArray<string>> => {
  const { results } = await db
    .prepare(
      `SELECT event.chain_json FROM plugin_event_delivery delivery
         JOIN plugin_event event ON event.id = delivery.event_id
        WHERE delivery.plugin_id = ?1
          AND delivery.state IN ('pending', 'running')
          AND delivery.state = 'running' AND delivery.next_attempt_at > ?2
       UNION ALL
       SELECT event.chain_json FROM plugin_event_delivery delivery
         JOIN plugin_event event ON event.id = delivery.event_id
        WHERE delivery.plugin_id = ?1 AND delivery.state = 'delivered'
          AND delivery.finished_at > ?3`,
    )
    .bind(pluginId, now, now - AFTER_ANSWER_MS)
    .all<{ chain_json: string }>();
  // The longest first.
  return (
    results
      .map((row) => JSON.parse(row.chain_json) as ReadonlyArray<string>)
      .sort((a, b) => b.length - a.length)[0] ?? []
  );
};

/** When to try a delivery again after `attempts` that did not deliver it. */
const nextAttemptAt = (now: number, attempts: number) =>
  now +
  Math.min(
    MINUTE_MS * 2 ** Math.max(0, attempts - 1),
    LIMITS.maxBackoffMinutes * MINUTE_MS,
  );

interface DueRow {
  readonly event_id: string;
  readonly plugin_id: string;
}

interface EventRow {
  readonly id: string;
  readonly emitter: string;
  readonly name: string;
  readonly key: string;
  readonly scope: "workspace" | "personal";
  readonly target_id: string;
  readonly data_json: string | null;
  readonly chain_json: string;
  readonly emitted_at: number;
  /** `dx` only for a row Core wrote for one of dx's own events. */
  readonly origin: "plugin" | "dx";
}

/** What one sweep did, and what it read, for its log line and the proof. */
export interface PluginEventSweep {
  readonly rowsRead: number;
  readonly claimed: number;
  readonly delivered: number;
  readonly retried: number;
  readonly failed: number;
  readonly dropped: number;
  /** Claimed, but another sweep claimed it again before its try started. */
  readonly skipped: number;
  /** For each delivery's first try: ms from its emit to the try. */
  readonly firstTryWaitsMs: ReadonlyArray<number>;
}

/** How one subscriber is run: overridable in tests. */
export type RunPluginEvent = (
  install: ServiceInstall,
  envelope: PluginEventEnvelope,
  chain: ReadonlyArray<string>,
  /**
   * For one of dx's Thread events: the Thread and its owner, whom the
   * handler runs as, in the Thread's context, as the hook it replaced did.
   */
  thread?: { readonly threadId: string; readonly ownerUserId: string },
) => Promise<void>;

/**
 * How the cron reaches a subscriber's code, built where the cron starts so
 * this folder takes no `Bindings`: `dispatch` runs function code
 * (`dispatchPluginEvent` with the deployment's database and bindings), and
 * `callProgram` posts to a program on its plugin Orb (`callService`).
 */
export interface PluginEventCalls {
  readonly dispatch: (
    dependencies: Omit<PluginHostDependencies, "db" | "bindings">,
    name: `${string}:${string}`,
    /** With `threadId` at the top for one of dx's Thread events. */
    envelope: PluginEventEnvelope & { readonly threadId?: string },
    timeoutMs: number,
  ) => Promise<unknown>;
  readonly callProgram: (
    install: ServiceInstall,
    request: {
      readonly path: string;
      readonly body: unknown;
      readonly timeoutMs: number;
    },
  ) => Promise<
    | { readonly ok: true; readonly value: { readonly status: number } }
    | { readonly ok: false; readonly message: string }
  >;
}

/**
 * Runs a subscriber's handlers for an event: its program on its plugin Orb
 * when it has one (`POST /events/<emitter>:<name>`, waking the Orb as a
 * schedule does), else its function code, as the install, in the
 * background context `job.run` has. A handler's `plugins.call` and emits
 * reach only the installs of its own principal.
 */
export const runPluginEvent =
  (db: D1Database, calls: PluginEventCalls): RunPluginEvent =>
  async (install, envelope, chain, thread) => {
    const name = `${envelope.emitter}:${envelope.name}` as const;
    // dx's own events reach function code when the plugin has some: a
    // plugin installed with them as hooks registered its handler there
    // (wiki/plugin-events-design.md, "dx's own events").
    const toProgram =
      install.code.service !== undefined &&
      (thread === undefined || install.code.entry === undefined);
    if (toProgram) {
      const answered = await calls.callProgram(install, {
        path: `/events/${encodeURIComponent(name)}`,
        body: envelope,
        timeoutMs: pluginCallLimitMs(install.scope),
      });
      if (!answered.ok) throw new Error(answered.message);
      if (answered.value.status >= HTTP_FAILURE)
        throw new Error(`The program answered ${answered.value.status}.`);
      return;
    }
    if (thread !== undefined) {
      // dx's Thread event: the handler runs in the Thread as its owner and
      // reaches the Thread's installs, as the hook did. Its payload keeps
      // `threadId` at the top, so a handler written for the hook reads it.
      await calls.dispatch(
        {
          install: installRecord(install),
          ownerUserId: thread.ownerUserId,
          threadId: thread.threadId,
          requestId: `event_${envelope.id}`,
          ...(install.scope === "workspace"
            ? { workspaceId: install.targetId }
            : {}),
          eventChain: chain,
        },
        name,
        { ...envelope, threadId: thread.threadId },
        pluginCallLimitMs(install.scope) + HANDLER_MARGIN_MS,
      );
      return;
    }
    const owner = actingUserOf(install);
    if (owner === undefined)
      throw new Error("No person installed this plugin.");
    const principal = {
      scope: install.scope === "workspace" ? "workspace" : "personal",
      targetId: install.targetId,
    } as const;
    await calls.dispatch(
      {
        install: installRecord(install),
        ownerUserId: owner,
        requestId: `event_${envelope.id}`,
        ...(install.scope === "workspace"
          ? { workspaceId: install.targetId }
          : {}),
        eventChain: chain,
        // The principal rule binds the handler too: no call into another
        // principal's installs (wiki/plugin-events-design.md).
        peers: () => listPrincipalCodePluginInstalls(db, principal),
      },
      name,
      envelope,
      pluginCallLimitMs(install.scope) + HANDLER_MARGIN_MS,
    );
  };

const rowsReadOf = (result: { meta?: { rows_read?: number } }) =>
  result.meta?.rows_read ?? 0;

/**
 * The minute cron's sweep: claims due deliveries through the partial index
 * on due rows, at most `inFlightPerSubscriber` per subscriber, so one
 * subscriber's backlog never fills the sweep; runs each claimed one; and
 * settles it as delivered, pending again with backoff, or failed after
 * `giveUpMinutes`. With nothing due it is one statement, which D1 counts as
 * one row read (the index probe that finds nothing), however many finished
 * rows the table holds.
 */
export const sweepPluginEvents = async (
  db: D1Database,
  run: RunPluginEvent,
  now = Date.now(),
  /** The time a try starts and settles; a test moves it. */
  clock: () => number = Date.now,
): Promise<PluginEventSweep> => {
  let rowsRead = 0;
  // One index probe first: with nothing due, the sweep stops here.
  const any = await db
    .prepare(
      `SELECT 1 AS due FROM plugin_event_delivery
        WHERE state IN ('pending', 'running') AND next_attempt_at <= ?1
        LIMIT 1`,
    )
    .bind(now)
    .all<{ due: number }>();
  rowsRead += rowsReadOf(any);
  const due =
    any.results.length === 0
      ? { results: [] as Array<DueRow> }
      : await db
          .prepare(
            `SELECT event_id, plugin_id FROM (
               SELECT event_id, plugin_id, next_attempt_at,
                      row_number() OVER (PARTITION BY plugin_id
                                         ORDER BY next_attempt_at) AS place
                 FROM plugin_event_delivery
                WHERE state IN ('pending', 'running')
                  AND next_attempt_at <= ?1)
              WHERE place <= ?3
              ORDER BY next_attempt_at LIMIT ?2`,
          )
          .bind(now, LIMITS.perSweep, LIMITS.inFlightPerSubscriber)
          .all<DueRow>();
  if ("meta" in due) rowsRead += rowsReadOf(due);
  const stats = {
    claimed: 0,
    delivered: 0,
    retried: 0,
    failed: 0,
    dropped: 0,
    skipped: 0,
    firstTryWaitsMs: [] as Array<number>,
  };
  const lease = now + pluginCallLimitMs("workspace") + MINUTE_MS;
  const claimed: Array<DueRow & { readonly attempts: number }> = [];
  for (const row of due.results) {
    // The claim counts what the subscriber already runs in the same
    // statement, so overlapping sweeps cannot both take its last slot.
    const claim = await db
      .prepare(
        `UPDATE plugin_event_delivery
            SET state = 'running', attempts = attempts + 1,
                next_attempt_at = ?3,
                first_attempt_at = coalesce(first_attempt_at, ?4)
          WHERE event_id = ?1 AND plugin_id = ?2
            AND state IN ('pending', 'running') AND next_attempt_at <= ?4
            AND (SELECT count(*) FROM plugin_event_delivery
                  WHERE plugin_id = ?2 AND state IN ('pending', 'running')
                    AND state = 'running' AND next_attempt_at > ?4) < ?5
          RETURNING attempts`,
      )
      .bind(
        row.event_id,
        row.plugin_id,
        lease,
        now,
        LIMITS.inFlightPerSubscriber,
      )
      .first<{ attempts: number }>();
    if (claim !== null) claimed.push({ ...row, attempts: claim.attempts });
  }
  stats.claimed = claimed.length;
  // Under the per-request Dynamic Worker limit the cron's call shares.
  await mapPluginsLimited(claimed, async (delivery) => {
    const outcome = await deliverOne(db, run, delivery, now, clock);
    stats[outcome.kind] += 1;
    if (outcome.firstTryWaitMs !== undefined)
      stats.firstTryWaitsMs.push(outcome.firstTryWaitMs);
  });
  const sweep = { rowsRead, ...stats };
  if (stats.claimed > 0)
    logger.info("Plugin event sweep ran.", {
      event: "plugin_event_sweep",
      ...sweep,
    });
  return sweep;
};

/**
 * The hourly prune, from the minute cron: deliveries still waiting well
 * past `giveUpMinutes`, which no sweep could claim, fail with a log line;
 * events older than `keyDays`, whose keys may repeat again, go with their
 * deliveries. Hourly, so the minute sweep stays one statement.
 */
export const prunePluginEvents = async (db: D1Database, now = Date.now()) => {
  const old = now - LIMITS.keyDays * DAY_MS;
  const stale =
    now - (LIMITS.giveUpMinutes + LIMITS.maxBackoffMinutes) * MINUTE_MS;
  const [unclaimed, deliveries, events] = await db.batch([
    db
      .prepare(
        `UPDATE plugin_event_delivery
            SET state = 'failed', finished_at = ?2,
                last_error = 'dx could not deliver it in time'
          WHERE state IN ('pending', 'running') AND next_attempt_at <= ?2
            AND event_id IN (SELECT id FROM plugin_event WHERE emitted_at < ?1)`,
      )
      .bind(stale, now),
    db
      .prepare(
        `DELETE FROM plugin_event_delivery WHERE event_id IN
           (SELECT id FROM plugin_event WHERE emitted_at < ?1)`,
      )
      .bind(old),
    db.prepare("DELETE FROM plugin_event WHERE emitted_at < ?1").bind(old),
  ]);
  const pruned = {
    unclaimed: unclaimed?.meta.changes ?? 0,
    deliveries: deliveries?.meta.changes ?? 0,
    events: events?.meta.changes ?? 0,
  };
  if (pruned.unclaimed > 0)
    logger.warn("Plugin event deliveries no sweep claimed in time failed.", {
      event: "plugin_event_unclaimed",
      ...pruned,
    });
  return pruned;
};

type Outcome = {
  readonly kind: "delivered" | "retried" | "failed" | "dropped" | "skipped";
  readonly firstTryWaitMs?: number;
};

const deliverOne = async (
  db: D1Database,
  run: RunPluginEvent,
  delivery: DueRow & { readonly attempts: number },
  now: number,
  clock: () => number,
): Promise<Outcome> => {
  const event = await db
    .prepare(
      `SELECT id, emitter, name, key, scope, target_id, data_json, chain_json,
              emitted_at, origin
         FROM plugin_event WHERE id = ?1`,
    )
    .bind(delivery.event_id)
    .first<EventRow>();
  const drop = async (reason: string) => {
    await db
      .prepare(
        `DELETE FROM plugin_event_delivery
          WHERE event_id = ?1 AND plugin_id = ?2 AND attempts = ?3`,
      )
      .bind(delivery.event_id, delivery.plugin_id, delivery.attempts)
      .run();
    await clearFinished(db, delivery.event_id);
    logger.info("A plugin event delivery was dropped.", {
      event: "plugin_event_dropped",
      installId: delivery.plugin_id,
      eventId: delivery.event_id,
      reason,
    });
    return { kind: "dropped" } as const;
  };
  if (event === null || event.data_json === null)
    return drop("the event is gone");
  // A row a plugin wrote under a name dx speaks under is never delivered,
  // whatever wrote it: dx's own rows say so in `origin`.
  if (event.origin !== "dx" && RESERVED_PLUGIN_NAMES.includes(event.emitter))
    return drop(`a plugin may not speak as ${event.emitter}`);
  const firstTryWaitMs =
    delivery.attempts === 1 ? now - event.emitted_at : undefined;
  const subscription = `${event.emitter}:${event.name}`;
  // Off, removed, or no longer subscribed: its deliveries go, as a
  // schedule's do.
  // By its principal: a workspace's install acts as itself, so it hears
  // events though the member who installed it left.
  const install = await loadPrincipalInstall(db, delivery.plugin_id);
  if (install === undefined) return drop("the subscriber is off or removed");
  if (!(install.code.subscribes ?? []).includes(subscription))
    return drop(`the subscriber no longer subscribes to ${subscription}`);
  // dx's Thread events go to the installs that run in the Thread; every
  // other event to its emitter's principal. Only Core writes `origin: dx`.
  const data = JSON.parse(event.data_json) as unknown;
  const thread =
    event.origin === "dx"
      ? {
          threadId: String((data as { threadId?: unknown }).threadId),
          ownerUserId: event.target_id,
        }
      : undefined;
  if (thread !== undefined) {
    const inThread = await listThreadCodePluginInstalls(db, thread.threadId);
    if (!inThread.some(({ pluginId }) => pluginId === install.pluginId))
      return drop("the subscriber no longer runs in the Thread");
  } else if (
    install.scope !== event.scope ||
    install.targetId !== event.target_id
  )
    return drop("the subscriber is another principal's");
  const envelope: PluginEventEnvelope = {
    id: event.id,
    emitter: event.emitter,
    name: event.name,
    key: event.key,
    emittedAt: new Date(event.emitted_at).toISOString(),
    data,
  };
  const chain = JSON.parse(event.chain_json) as ReadonlyArray<string>;
  const fail = async (reason: string, settled: number) => {
    await db
      .prepare(
        `UPDATE plugin_event_delivery
            SET state = 'failed', last_error = ?3, finished_at = ?4,
                next_attempt_at = ?4
          WHERE event_id = ?1 AND plugin_id = ?2 AND attempts = ?5`,
      )
      .bind(
        delivery.event_id,
        delivery.plugin_id,
        reason.slice(0, 500),
        settled,
        delivery.attempts,
      )
      .run();
    await clearFinished(db, delivery.event_id);
    // Always audited: as the person the handler ran as (the Thread's owner
    // for dx's Thread events, else the install's person, or its installer
    // while they still run it), or, when no person stands behind it, as the
    // install itself.
    const person =
      thread?.ownerUserId ??
      (install.scope === "personal" ||
      (await loadRunningInstall(db, install.pluginId)) !== undefined
        ? actingUserOf(install)
        : undefined);
    await insertPluginAudit(db, {
      pluginId: install.pluginId,
      pluginName: install.name,
      pluginVersion: install.version,
      scope: install.scope,
      ownerUserId: person ?? install.pluginId,
      action: CORE_AUDIT_ACTIONS.eventDeliver.action,
      target: subscription.slice(0, 256),
      outcome: "failed",
      detail: {
        eventId: event.id,
        attempts: delivery.attempts,
        reason: reason.slice(0, 300),
        ...(person === undefined ? { actor: "install" } : {}),
      },
    });
    logger.warn(
      `Plugin ${install.name} did not take ${subscription}; dx gave up.`,
      {
        event: "plugin_event_failed",
        installId: install.pluginId,
        plugin: install.name,
        eventId: event.id,
        attempts: delivery.attempts,
        reason: reason.slice(0, 300),
      },
    );
    return {
      kind: "failed",
      ...(firstTryWaitMs === undefined ? {} : { firstTryWaitMs }),
    } as const;
  };
  // No try starts after `giveUpMinutes`, though a sweep claimed it late.
  if (clock() - event.emitted_at >= LIMITS.giveUpMinutes * MINUTE_MS)
    return fail("dx could not deliver it in time", clock());
  // The lease, renewed as the try starts: a row that waited in the sweep's
  // queue past its first lease was claimed again by a later sweep, and then
  // this one changes nothing and does not run it.
  const renewed = await db
    .prepare(
      `UPDATE plugin_event_delivery SET next_attempt_at = ?4
        WHERE event_id = ?1 AND plugin_id = ?2 AND attempts = ?3
          AND state = 'running'`,
    )
    .bind(
      delivery.event_id,
      delivery.plugin_id,
      delivery.attempts,
      clock() + pluginCallLimitMs(install.scope) + MINUTE_MS,
    )
    .run();
  if (renewed.meta.changes === 0) return { kind: "skipped" };
  const started = clock();
  // Each settle names the attempt it claimed, so a run that outlived its
  // lease cannot overwrite the state of the run that claimed it again.
  try {
    await run(install, envelope, chain, thread);
    await db
      .prepare(
        `UPDATE plugin_event_delivery
            SET state = 'delivered', finished_at = ?3, last_error = NULL
          WHERE event_id = ?1 AND plugin_id = ?2 AND attempts = ?4`,
      )
      .bind(delivery.event_id, delivery.plugin_id, clock(), delivery.attempts)
      .run();
    await clearFinished(db, delivery.event_id);
    logger.info(`Plugin ${install.name} heard ${subscription}.`, {
      event: "plugin_event_delivered",
      installId: install.pluginId,
      plugin: install.name,
      eventId: event.id,
      attempts: delivery.attempts,
      ms: clock() - started,
    });
    return {
      kind: "delivered",
      ...(firstTryWaitMs === undefined ? {} : { firstTryWaitMs }),
    };
  } catch (cause) {
    const reason = (
      cause instanceof Error ? cause.message : String(cause)
    ).slice(0, 500);
    // From when the try ended, so a slow handler does not stretch it.
    const settled = clock();
    // A refusal no later try can change fails at once.
    const code = (cause as { readonly code?: unknown } | undefined)?.code;
    if (typeof code === "string" && LASTING_REFUSALS.includes(code))
      return fail(reason, settled);
    if (settled - event.emitted_at >= LIMITS.giveUpMinutes * MINUTE_MS)
      return fail(reason, settled);
    await db
      .prepare(
        `UPDATE plugin_event_delivery
            SET state = 'pending', next_attempt_at = ?3, last_error = ?4
          WHERE event_id = ?1 AND plugin_id = ?2 AND attempts = ?5`,
      )
      .bind(
        delivery.event_id,
        delivery.plugin_id,
        nextAttemptAt(settled, delivery.attempts),
        reason,
        delivery.attempts,
      )
      .run();
    logger.warn(`Plugin ${install.name} did not take ${subscription}.`, {
      event: "plugin_event_retry",
      installId: install.pluginId,
      plugin: install.name,
      eventId: event.id,
      attempts: delivery.attempts,
      reason: reason.slice(0, 300),
    });
    return {
      kind: "retried",
      ...(firstTryWaitMs === undefined ? {} : { firstTryWaitMs }),
    };
  }
};

/** Clears an event's data once none of its deliveries waits. */
const clearFinished = (db: D1Database, eventId: string) =>
  db
    .prepare(
      `UPDATE plugin_event SET data_json = NULL
        WHERE id = ?1 AND NOT EXISTS (
          SELECT 1 FROM plugin_event_delivery
           WHERE event_id = ?1 AND state IN ('pending', 'running'))`,
    )
    .bind(eventId)
    .run();
