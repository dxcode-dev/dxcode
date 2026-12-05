import { CORE_AUDIT_ACTIONS } from "@dxcode/plugin-api";
import { getLogger } from "@logtape/logtape";
import { insertPluginAudit } from "../audit/audit.js";
import { pluginCallLimitMs } from "../limits.js";
import {
  actingUserOf,
  type InstallIdentity,
  type InstallNotRunning,
  loadInstallState,
  type ServiceInstall,
} from "../services/installs.js";
import {
  InstallTimers,
  type TimerFired,
  type TimerSetResult,
} from "../timers/object-timers.js";
import { destroyedLife } from "./activation.js";
import { auditObject } from "./audit.js";
import { FACET_ALARM, hostedHere, type LentSockets } from "./host.js";
import type { TimerRow } from "../timers/rules.js";
import { enterFacet, type FacetDependencies } from "./enter.js";

/**
 * An object instance's own timers (wiki/plugin-objects-design.md, "Timers"),
 * kept in its `PluginObjectHost`'s SQLite on the same rules as an install's
 * (plugins/timers/object-timers.ts): the host holds the one alarm, re-arms
 * first and never throws, delivers at least once with backoff, and keeps a
 * timer it gave up on as `failed`. A due timer enters the facet on the
 * install's current code and calls its class's `onTimer({ timer, data,
 * dueAt, late, attempt })`. While the install does not run, or no longer
 * declares the object, its timers wait: the host notes it once with an
 * audit row, and the minute sweep wakes it when the install runs again
 * (sweep.ts, `resumeTimers`).
 */

const logger = getLogger(["dx", "plugins", "objects", "timers"]);
/** Who the host is: the install, object, and instance its timers belong to. */
const IDENTITY_KEY = "objects:identity";
/** Set while due timers wait, so a wait writes one audit row, not one an hour. */
const PARKED_KEY = "objects:timers-parked";

/**
 * Why an instance's timers wait, as their one audit row says: why the
 * install does not run, or `object-not-declared` when it runs a version
 * that no longer declares the object.
 */
export type ObjectTimerWait = InstallNotRunning | "object-not-declared";

/** A wait's mark in the host's storage: since when, and why. */
interface Parked {
  readonly at: number;
  readonly reason: ObjectTimerWait;
}

export interface ObjectIdentity {
  readonly installId: string;
  readonly object: string;
  readonly name: string;
  /** The instance row's `created_at`: which life of the instance it is. */
  readonly createdAt: string;
}

/** What an audit row names: `Object:name:timer`. */
const instanceTarget = (who: ObjectIdentity | undefined, timer: string) =>
  `${who?.object ?? ""}:${who?.name ?? ""}:${timer}`;

/** The record Core's dispatcher and the facet read, from a running install. */
const recordOf = async (install: ServiceInstall) =>
  (await import("../services/requests.js")).installRecord(install);

/** Counts a timer's entry into the facet, as a call's (host.ts, `count`). */
export type CountEntry = (
  installId: string,
  entry: { readonly object: string; readonly name: string },
  ms: number,
  facet: Fetcher,
) => Promise<void>;

export const objectTimers = (
  dependencies: FacetDependencies,
  guards: {
    readonly DX_PLUGIN_GUARDS?: string;
  },
  count: CountEntry,
  /** The host's sockets, lent to onTimer as to a method (`this.dx.sockets`). */
  sockets: () => Promise<LentSockets>,
) => {
  const { state, db } = dependencies;
  const identity = () => state.storage.get<ObjectIdentity>(IDENTITY_KEY);
  const timers: InstallTimers = new InstallTimers(state, {
    db,
    guards,
    run: (install, fired) => fire(dependencies, install, fired),
    owner: {
      pendingGuard: "timers.perObject",
      // Heard while the install still declares the object; an update that
      // dropped the class leaves its timers waiting with its data.
      hears: (install) => {
        const object = identityCache?.object;
        return (install.code.objects ?? []).some(({ name }) => name === object);
      },
      park: (database, installId, due, now, running) =>
        park(database, installId, due, now, running),
      // A give-up names the instance's timer, as a wait does.
      target: (timer) => instanceTarget(identityCache, timer),
    },
  });
  // Read once per alarm before `hears` runs (the alarm loads the install).
  let identityCache: ObjectIdentity | undefined;

  const fire = async (
    facetDependencies: FacetDependencies,
    install: ServiceInstall,
    fired: TimerFired,
  ): Promise<string | undefined> => {
    // The alarm found the install hearing this timer: the wait is over, and
    // the next one, after this fire or a failed one, writes its own row.
    await state.storage.delete(PARKED_KEY);
    const who = identityCache ?? (await identity());
    if (who === undefined)
      return "This object host does not know its instance.";
    const record = await recordOf(install);
    const declared = (record.code.objects ?? []).find(
      ({ name }) => name === who.object,
    );
    if (declared === undefined)
      return `${install.name} no longer declares ${who.object}.`;
    // The activation and the code it runs, read together, and whether the
    // instance still has its row: an update between the alarm's read of the
    // install and this one is tried again on the new code, never mounting
    // older code under a newer activation; an instance destroyed meanwhile
    // mounts no facet.
    const current = await facetDependencies.db
      .prepare(
        `SELECT plugin.activation AS activation, version.integrity AS integrity,
                EXISTS (SELECT 1 FROM plugin_object
                         WHERE plugin_id = ?1 AND object = ?2 AND name = ?3) AS known
           FROM trusted_plugin AS plugin
           JOIN trusted_plugin_version AS version
             ON version.plugin_id = plugin.id
            AND version.version = plugin.active_version
          WHERE plugin.id = ?1`,
      )
      .bind(install.pluginId, who.object, who.name)
      .first<{ activation: number; integrity: string; known: number }>();
    if (current === null || current.known !== 1)
      return `${who.object} "${who.name}" has no record, so its timer does not fire.`;
    if (current.integrity !== record.integrity)
      return "The plugin was updated while the timer fired; it is tried again.";
    const activation = current.activation;
    const facet = await enterFacet(
      facetDependencies,
      record,
      activation,
      declared.export,
    );
    if (facet === "stale")
      return "The plugin was updated while the timer fired; it is tried again.";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const started = Date.now();
    try {
      await Promise.race([
        (
          facet as unknown as {
            __dxTimer(
              fired: TimerFired,
              who: ObjectIdentity,
              sockets: LentSockets,
            ): Promise<unknown>;
          }
        ).__dxTimer(fired, who, await sockets()),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new Error(
                  `${who.object}.onTimer did not finish within the call's limit.`,
                ),
              ),
            pluginCallLimitMs(record.scope),
          );
        }),
      ]);
      return undefined;
    } catch (cause) {
      // A class that sets its own alarm in onTimer is told what to use, as
      // a call or a socket frame is, and the refusal is audited; the timer
      // is tried again until dx gives up on it.
      const message = cause instanceof Error ? cause.message : String(cause);
      if (!FACET_ALARM.test(message)) throw cause;
      await auditObject(facetDependencies.db, record, {
        action: "call",
        object: who.object,
        name: who.name,
        outcome: "rejected",
        detail: { timer: fired.timer, refused: "wrong_context" },
      }).catch(() => undefined);
      return "Use this.dx.timers: a plugin object cannot set an alarm (ctx.storage.setAlarm); dx holds its alarm.";
    } finally {
      clearTimeout(timer);
      // Not counted into an instance destroyed while onTimer ran: its
      // storage stays empty but for which life it was.
      if ((await identity()) !== undefined)
        await count(install.pluginId, who, Date.now() - started, facet).catch(
          () => undefined,
        );
    }
  };

  const park = async (
    database: D1Database,
    installId: string,
    due: ReadonlyArray<TimerRow>,
    now: number,
    running: ServiceInstall | undefined,
  ) => {
    try {
      const who = identityCache ?? (await identity());
      // Running, yet not heard: the install no longer declares the object.
      // Otherwise, why the install does not run.
      const waiting:
        | { install: InstallIdentity; reason: ObjectTimerWait }
        | undefined =
        running === undefined
          ? await loadInstallState(database, installId)
          : { install: running, reason: "object-not-declared" };
      if (waiting === undefined) return;
      // One row a wait, and one more each time its reason changes (off,
      // then removed; dropped by an update, then off), never one a look.
      const parked = await state.storage.get<Parked | number>(PARKED_KEY);
      if (typeof parked === "object" && parked.reason === waiting.reason)
        return;
      await state.storage.put(PARKED_KEY, {
        at: now,
        reason: waiting.reason,
      } satisfies Parked);
      // The minute sweep wakes it once the install runs again, even if it
      // is turned on before a sweep saw it off. A version that dropped the
      // object is woken by the refresh of the update that brings it back.
      if (running === undefined)
        await database
          .prepare(
            "UPDATE plugin_object_install SET parked_at = ?2 WHERE plugin_id = ?1",
          )
          .bind(installId, new Date(now).toISOString())
          .run();
      const acting = actingUserOf({
        scope: waiting.install.scope,
        targetId: waiting.install.targetId,
        installedByUserId: waiting.install.installedByUserId,
      });
      if (acting === undefined) return;
      await insertPluginAudit(database, {
        pluginId: waiting.install.pluginId,
        pluginName: waiting.install.name,
        pluginVersion: waiting.install.version,
        scope: waiting.install.scope,
        ownerUserId: acting,
        action: CORE_AUDIT_ACTIONS.timerFire.action,
        target: instanceTarget(who, due[0]?.timer ?? ""),
        outcome: "rejected",
        detail: {
          skipped: true,
          reason: waiting.reason,
          due: due.map(({ timer }) => timer).slice(0, 20),
        },
      });
    } catch (cause) {
      logger.warn("A plugin object's waiting timers were not noted.", {
        event: "plugin_object_timers_park_failed",
        installId,
        error: cause instanceof Error ? cause.message : String(cause),
      });
    }
  };

  return {
    /** Sets a timer, recording who the host is for its alarm. */
    async set(
      who: ObjectIdentity,
      input: Parameters<InstallTimers["set"]>[1],
      limits: Parameters<InstallTimers["set"]>[2],
    ): Promise<TimerSetResult | { readonly ok: false; readonly gone: true }> {
      // A timer for a life of the instance its host destroyed is refused,
      // so a call racing the delete leaves nothing behind.
      if (
        !hostedHere(state, {
          install: { pluginId: who.installId },
          object: who.object,
          name: who.name,
        })
      )
        throw new Error(
          `This host is not ${who.object} "${who.name}" of install ${who.installId}.`,
        );
      if (await destroyedLife(state.storage, who.createdAt))
        return { ok: false, gone: true };
      await state.storage.put(IDENTITY_KEY, who);
      identityCache = who;
      return timers.set(who.installId, input, limits);
    },
    cancel: (timer: string) => timers.cancel(timer),
    /** An entry: the alarm comes back if a crash lost it. */
    rearm: () => timers.rearm(),
    /** Objects are switched off here: look again later, fire nothing. */
    waitWhileOff: () => timers.waitWhileOff(),
    list: (only: "pending" | "failed" | undefined) => timers.list(only),
    /**
     * The install runs again, or was updated: look at once. The wait's mark
     * stays until an alarm finds the install hearing the timer (`fire`), so
     * an update that still leaves the object undeclared writes no second
     * row for the same wait.
     */
    async resume() {
      // Only a host whose timers waited is woken; any other returns before
      // it touches its SQLite.
      if ((await state.storage.get(PARKED_KEY)) === undefined) return;
      await state.storage.setAlarm(Date.now());
    },
    async alarm() {
      identityCache = await identity();
      await timers.alarm();
    },
  };
};

export type ObjectTimers = ReturnType<typeof objectTimers>;
