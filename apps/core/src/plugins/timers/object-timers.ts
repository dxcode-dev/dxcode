import { CORE_AUDIT_ACTIONS } from "@dxcode/plugin-api";
import { PLUGIN_LIMITS } from "@dxcode/plugin-api/limits";
import { getLogger } from "@logtape/logtape";
import type { Bindings } from "../../http/types.js";
import { insertPluginAudit } from "../audit/audit.js";
import { guard } from "../guards.js";
import {
  actingUserOf,
  loadInstallState,
  loadRunningInstall,
  type ServiceInstall,
} from "../services/installs.js";
import {
  afterFailure,
  claimed,
  dueTimers,
  isLate,
  nextAlarmAt,
  setAdmission,
  type TimerRow,
} from "./rules.js";

/**
 * An install's own timers (wiki/plugin-objects-design.md, "Timers without
 * an object"), kept in its `PluginDurableHostObject`'s SQLite. The object
 * holds the one alarm; when a timer is due it sends `timer.fired` to the
 * install's function code, or `POST /timers/<timer>` to its program, as a
 * schedule's run goes; the object supplies how (`TimerDependencies.run`).
 * No plugin code runs in the object.
 *
 * A timer is deleted in three places only: when its handler returned
 * (`#delivered`), by `cancel`, and with the whole object when its install
 * is removed (`destroy` in object.ts). The architecture check
 * `install-timer-deletes` holds that. The object (hosts/durable/object.ts)
 * loads this module on its first timer call.
 */

const logger = getLogger(["dx", "plugins", "hosts", "durable", "timers"]);
/** How long after an unexpected failure the alarm tries again. */
const RETRY_ALARM_MS = 60_000;
const ERROR_CHARS = 500;
const INSTALL_KEY = "timers:install";
/** What plugins/objects/usage.ts keeps here: the install's objects' usage. */
const OBJECT_USAGE_KEY = "objects:usage";

/** What `timers.set` answers, or which guard refused it. */
export type TimerSetResult =
  | { readonly ok: true; readonly replaced: boolean }
  | {
      readonly ok: false;
      readonly guard:
        | "timers.perInstall"
        | "timers.perObject"
        | "timers.failedKept";
    };

/** What `timers.list` answers: the first timers, earliest due first, and how many match. */
export interface TimerList {
  readonly timers: ReadonlyArray<ListedTimer>;
  readonly total: number;
}

/** A timer as `timers.list` returns it. */
export interface ListedTimer {
  readonly timer: string;
  readonly state: "pending" | "failed";
  readonly dueAt: number;
  readonly data: unknown;
  readonly attempts: number;
  readonly lastError?: string;
  readonly failedAt?: number;
}

interface SqlRow {
  readonly timer: string;
  readonly due_at: number;
  readonly data_json: string;
  readonly state: "pending" | "failed";
  readonly attempts: number;
  readonly first_attempt_at: number | null;
  readonly next_try_at: number;
  readonly last_error: string | null;
  readonly failed_at: number | null;
  [key: string]: SqlStorageValue;
}

const rowOf = (row: SqlRow): TimerRow => ({
  timer: row.timer,
  dueAt: row.due_at,
  dataJson: row.data_json,
  state: row.state,
  attempts: row.attempts,
  firstAttemptAt: row.first_attempt_at,
  nextTryAt: row.next_try_at,
  lastError: row.last_error,
  failedAt: row.failed_at,
});

const messageOf = (cause: unknown) =>
  (cause instanceof Error ? cause.message : String(cause)).slice(
    0,
    ERROR_CHARS,
  );

/** One try of a due timer, as `timer.fired` or `POST /timers/<timer>`. */
export interface TimerFired {
  readonly timer: string;
  readonly data: unknown;
  readonly dueAt: number;
  readonly late: boolean;
  readonly attempt: number;
}

/**
 * What the timers need from their object: D1, for the install's state and
 * the audit row; the operator's guards; and the one way to run a try, which
 * the object (hosts/durable/object.ts) supplies. A try answers why it
 * failed, or undefined when it worked.
 */
export interface TimerDependencies {
  readonly db: D1Database | undefined;
  readonly guards: Pick<Bindings, "DX_PLUGIN_GUARDS">;
  readonly run: (
    install: ServiceInstall,
    fired: TimerFired,
  ) => Promise<string | undefined>;
  /**
   * Whose timers these are: an install's own, in its `PluginDurableHostObject`
   * (the default), or one object instance's, in its `PluginObjectHost`
   * (plugins/objects/timers.ts), which says whether the running install
   * still hears them and how a wait is noted.
   */
  readonly owner?: TimerOwner;
}

/** How an object instance's host differs from an install's own timers. */
export interface TimerOwner {
  /** The guard on how many pending timers it holds. */
  readonly pendingGuard: "timers.perInstall" | "timers.perObject";
  /** Whether the running install hears these timers. */
  readonly hears: (install: ServiceInstall) => boolean;
  /**
   * Notes that due timers wait because the install does not hear them:
   * `running` is the install when it runs and only does not hear them (it
   * no longer declares the object), undefined when it does not run.
   */
  readonly park: (
    db: D1Database,
    installId: string,
    due: ReadonlyArray<TimerRow>,
    now: number,
    running: ServiceInstall | undefined,
  ) => Promise<void>;
  /** What the give-up audit row names: the timer, or the instance's timer. */
  readonly target?: (timer: string) => string;
}

export class InstallTimers {
  readonly #state: DurableObjectState;
  readonly #dependencies: TimerDependencies;
  #ready = false;

  constructor(state: DurableObjectState, dependencies: TimerDependencies) {
    this.#state = state;
    this.#dependencies = dependencies;
  }

  get #sql() {
    const sql = this.#state.storage.sql;
    if (!this.#ready) {
      sql.exec(`CREATE TABLE IF NOT EXISTS install_timer (
        timer TEXT PRIMARY KEY,
        due_at INTEGER NOT NULL,
        data_json TEXT NOT NULL,
        state TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        first_attempt_at INTEGER,
        next_try_at INTEGER NOT NULL,
        last_error TEXT,
        failed_at INTEGER
      )`);
      this.#ready = true;
    }
    return sql;
  }

  #rows(): ReadonlyArray<TimerRow> {
    return this.#sql
      .exec<SqlRow>("SELECT * FROM install_timer ORDER BY next_try_at")
      .toArray()
      .map(rowOf);
  }

  #write(row: TimerRow) {
    this.#sql.exec(
      `INSERT INTO install_timer (timer, due_at, data_json, state, attempts,
         first_attempt_at, next_try_at, last_error, failed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (timer) DO UPDATE SET due_at = excluded.due_at,
         data_json = excluded.data_json, state = excluded.state,
         attempts = excluded.attempts,
         first_attempt_at = excluded.first_attempt_at,
         next_try_at = excluded.next_try_at,
         last_error = excluded.last_error, failed_at = excluded.failed_at`,
      row.timer,
      row.dueAt,
      row.dataJson,
      row.state,
      row.attempts,
      row.firstAttemptAt,
      row.nextTryAt,
      row.lastError,
      row.failedAt,
    );
  }

  /**
   * Empties the whole object when it holds no timer and nothing else, as an object with no
   * listener and no timer was emptied before timers (which also clears what
   * objects from before listeners kept); answers whether it did. With a
   * timer, nothing is deleted: only a removed install's `destroy` empties
   * it (object.ts). The architecture check `install-timer-deletes` holds
   * `deleteAll` to these two.
   */
  async emptyIfNoTimers(): Promise<boolean> {
    if (this.hasTimers()) return false;
    // An object holding the install's objects' usage (plugins/objects/usage.ts)
    // keeps it; anything else, such as keys left from before listeners, goes.
    if ((await this.#state.storage.get(OBJECT_USAGE_KEY)) !== undefined)
      return false;
    await this.#state.storage.deleteAll();
    this.#ready = false;
    return true;
  }

  /** Whether the object holds any timer, pending or failed. */
  hasTimers(): boolean {
    return (
      this.#sql
        .exec<{ n: number }>("SELECT count(*) AS n FROM install_timer")
        .one().n > 0
    );
  }

  /**
   * Sets the alarm for the next try, or clears it. Every entry calls it, so
   * an alarm lost to a crash comes back with the next call.
   */
  async #arm(now: number, installRuns: boolean) {
    const at = nextAlarmAt(this.#rows(), now, installRuns);
    if (at === undefined) await this.#state.storage.deleteAlarm();
    else await this.#state.storage.setAlarm(Math.max(at, now));
  }

  /**
   * Its alarm ran where its code cannot run now (a deployment that switched
   * plugin objects off): the timers stay as they are, and the alarm looks
   * again as for an install that does not run, so a timer that came due
   * meanwhile fires once its code runs again, with no other entry to wake
   * it. Holding no timer, it sets none.
   */
  async waitWhileOff(): Promise<void> {
    if (!this.hasTimers()) return;
    await this.#arm(Date.now(), false);
  }

  /**
   * An entry into the object (a call, a socket event): sets the alarm again
   * when the object holds timers and has none, so an alarm lost to a crash
   * comes back with the next entry. An object with no alarm and no timers
   * stays as it is.
   */
  async rearm(): Promise<void> {
    if ((await this.#state.storage.getAlarm()) !== null) return;
    if ((await this.#state.storage.get(INSTALL_KEY)) === undefined) return;
    if (!this.hasTimers()) return;
    await this.#arm(Date.now(), true);
  }

  /**
   * Whether the object was emptied while the alarm waited on a handler (an
   * object instance destroyed, a removed install's object): it then writes
   * nothing more and sets no alarm, so a destroy leaves nothing behind.
   */
  async #gone(): Promise<boolean> {
    if ((await this.#state.storage.get(INSTALL_KEY)) !== undefined)
      return false;
    this.#ready = false;
    return true;
  }

  async set(
    installId: string,
    input: {
      readonly timer: string;
      readonly at: number;
      readonly dataJson: string;
    },
    guards: { readonly perInstall: number; readonly failedKept: number },
  ): Promise<TimerSetResult> {
    await this.#state.storage.put(INSTALL_KEY, installId);
    const rows = this.#rows();
    const admission = setAdmission(rows, input.timer, guards);
    if (admission !== "ok")
      return {
        ok: false,
        guard:
          admission === "perInstall"
            ? (this.#dependencies.owner?.pendingGuard ?? "timers.perInstall")
            : "timers.failedKept",
      };
    const existing = rows.find((row) => row.timer === input.timer);
    this.#write({
      timer: input.timer,
      dueAt: input.at,
      dataJson: input.dataJson,
      state: "pending",
      attempts: 0,
      firstAttemptAt: null,
      nextTryAt: input.at,
      lastError: null,
      failedAt: null,
    });
    await this.#arm(Date.now(), true);
    return { ok: true, replaced: existing?.state === "pending" };
  }

  async cancel(timer: string): Promise<{ readonly cancelled: boolean }> {
    const { rowsWritten } = this.#sql.exec(
      "DELETE FROM install_timer WHERE timer = ?",
      timer,
    );
    await this.#arm(Date.now(), true);
    return { cancelled: rowsWritten > 0 };
  }

  async list(state: "pending" | "failed" | undefined): Promise<TimerList> {
    await this.#arm(Date.now(), true);
    const matching = this.#rows()
      .filter((row) => state === undefined || row.state === state)
      .sort((a, b) => a.dueAt - b.dueAt);
    return {
      total: matching.length,
      timers: matching
        .slice(0, PLUGIN_LIMITS["timers.list"].timers)
        .map((row) => ({
          timer: row.timer,
          state: row.state,
          dueAt: row.dueAt,
          data: JSON.parse(row.dataJson) as unknown,
          attempts: row.attempts,
          ...(row.lastError === null ? {} : { lastError: row.lastError }),
          ...(row.failedAt === null ? {} : { failedAt: row.failedAt }),
        })),
    };
  }

  /**
   * Notes that due timers wait because the install does not run, so the
   * minute sweep wakes the object once it runs again, and leaves one audit
   * row for that park, not one an hour: why the timers did not run. Not
   * noted when D1 fails: the alarm's own look within the hour still finds
   * them.
   */
  async #park(
    db: D1Database,
    installId: string,
    due: ReadonlyArray<TimerRow>,
    now: number,
  ) {
    try {
      const parked = await db
        .prepare(
          `UPDATE plugin_durable_object SET parked_at = ?1
            WHERE name = ?2 AND parked_at IS NULL`,
        )
        .bind(new Date(now).toISOString(), installId)
        .run();
      if (parked.meta.changes === 0) return;
      const state = await loadInstallState(db, installId);
      if (state === undefined) return;
      const owner = actingUserOf(state.install);
      if (owner === undefined) return;
      await insertPluginAudit(db, {
        pluginId: state.install.pluginId,
        pluginName: state.install.name,
        pluginVersion: state.install.version,
        scope: state.install.scope,
        ownerUserId: owner,
        action: CORE_AUDIT_ACTIONS.timerFire.action,
        target: due[0]?.timer ?? "",
        // The audit's outcomes are success, rejected, and failed (0177's
        // CHECK); a timer dx holds back because its install does not run
        // is a rejection, marked skipped in its detail.
        outcome: "rejected",
        detail: {
          skipped: true,
          reason: state.reason,
          due: due.map(({ timer }) => timer).slice(0, 20),
        },
      });
    } catch (cause) {
      logger.warn("A plugin's parked timers were not noted.", {
        event: "plugin_timers_park_failed",
        installId,
        error: messageOf(cause),
      });
    }
  }

  /** Deletes a timer whose handler returned, unless it was set again since. */
  #delivered(row: TimerRow) {
    this.#sql.exec(
      "DELETE FROM install_timer WHERE timer = ? AND attempts = ? AND due_at = ?",
      row.timer,
      row.attempts,
      row.dueAt,
    );
  }

  /**
   * The alarm. It never throws: a failure it did not expect sets the alarm
   * again a minute later. Due timers are claimed (one more try, the next
   * try set) and the alarm set for the next one before any handler runs.
   */
  async alarm(): Promise<void> {
    const now = Date.now();
    try {
      const installId = await this.#state.storage.get<string>(INSTALL_KEY);
      const db = this.#dependencies.db;
      if (installId === undefined || db === undefined) {
        await this.#arm(now, false);
        return;
      }
      const running = await loadRunningInstall(db, installId);
      // An update that dropped `timer.fired` leaves nothing to hear a timer:
      // its timers wait, as an install that does not run, with that reason.
      // An object's timers are heard while the install declares the object.
      const hears =
        this.#dependencies.owner?.hears ??
        ((candidate: ServiceInstall) =>
          candidate.code.permissions.hooks.includes("timer.fired"));
      const install =
        running !== undefined && hears(running) ? running : undefined;
      if (install === undefined) {
        // Off, waiting, or removed: overdue timers wait, the alarm looks
        // again later, and the object is marked parked so the minute sweep
        // wakes it as soon as the install runs again. Removal deletes this
        // whole object.
        await this.#arm(now, false);
        const due = dueTimers(this.#rows(), now);
        if (due.length > 0) {
          const owner = this.#dependencies.owner;
          if (owner === undefined) await this.#park(db, installId, due, now);
          else await owner.park(db, installId, due, now, running);
        }
        return;
      }
      const due = dueTimers(this.#rows(), now).map((row) => claimed(row, now));
      for (const row of due) this.#write(row);
      await this.#arm(now, true);
      await Promise.all(due.map((row) => this.#fire(db, install, row)));
      if (await this.#gone()) return;
      await this.#arm(Date.now(), true);
    } catch (cause) {
      logger.error("A plugin's timer alarm failed; it runs again shortly.", {
        event: "plugin_timer_alarm_failed",
        error: messageOf(cause),
      });
      if (await this.#gone().catch(() => false)) return;
      await this.#state.storage
        .setAlarm(Date.now() + RETRY_ALARM_MS)
        .catch(() => undefined);
    }
  }

  async #fire(db: D1Database, install: ServiceInstall, row: TimerRow) {
    const started = Date.now();
    const payload: TimerFired = {
      timer: row.timer,
      data: JSON.parse(row.dataJson) as unknown,
      dueAt: row.dueAt,
      late: isLate(row.dueAt, started),
      attempt: row.attempts,
    };
    let failure: string | undefined;
    try {
      failure = await this.#dependencies.run(install, payload);
    } catch (cause) {
      failure = messageOf(cause);
    }
    // Emptied while the handler ran: nothing is left to mark.
    if (await this.#gone()) return;
    if (failure === undefined) {
      this.#delivered(row);
      logger.info("A plugin timer fired.", {
        event: "plugin_timer_fired",
        installId: install.pluginId,
        plugin: install.name,
        timer: row.timer,
        attempt: row.attempts,
        ms: Date.now() - started,
      });
      return;
    }
    // Set again while it ran: the new timer stands.
    const current = this.#rows().find((stored) => stored.timer === row.timer);
    if (current === undefined || current.attempts !== row.attempts) return;
    const next = afterFailure(
      current,
      Date.now(),
      failure,
      guard(this.#dependencies.guards, "timers.giveUpMinutes"),
    );
    this.#write(next);
    logger.warn(
      `Plugin ${install.name}'s timer ${row.timer} failed${next.state === "failed" ? "; dx gave up and kept it as failed" : ""}.`,
      {
        event:
          next.state === "failed"
            ? "plugin_timer_given_up"
            : "plugin_timer_retry",
        installId: install.pluginId,
        plugin: install.name,
        timer: row.timer,
        attempt: row.attempts,
        error: failure,
      },
    );
    const owner = actingUserOf(install);
    if (next.state === "failed" && owner !== undefined)
      await insertPluginAudit(db, {
        pluginId: install.pluginId,
        pluginName: install.name,
        pluginVersion: install.version,
        scope: install.scope,
        ownerUserId: owner,
        action: CORE_AUDIT_ACTIONS.timerFire.action,
        target: this.#dependencies.owner?.target?.(row.timer) ?? row.timer,
        outcome: "failed",
        detail: { attempts: row.attempts, reason: failure.slice(0, 300) },
      }).catch(() => undefined);
  }
}
