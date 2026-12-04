import { DurableObject } from "cloudflare:workers";
import type { Bindings } from "../../../http/types.js";
import type { ServiceInstall } from "../../services/installs.js";
import type {
  InstallTimers,
  TimerFired,
  TimerList,
  TimerSetResult,
} from "../../timers/object-timers.js";
import type { PluginListenerHost } from "./object-host.js";

/**
 * The plugin Durable Object the Worker exports: one per install, holding
 * its URL listeners open and keeping its timers (wiki/plugin-objects-design.md,
 * "Timers without an object"). Its behavior lives in object-host.ts and
 * plugins/timers/timers.ts, which this class loads on the object's first call: the Worker
 * evaluates those modules, and what they import, only inside an object that
 * runs, never at startup (Cloudflare refuses a deploy whose startup exceeds
 * its CPU limit; measure with `node internal/perf/worker-startup.mjs`).
 */
/** A program's answer from this status up is a failed try. */
const FAILED_STATUS = 400;
/** Beyond the call's limit, how long dx waits for a worker that never answers. */
const DISPATCH_GRACE_MS = 5_000;
/** When loading the timers fails, how long until the alarm tries again. */
const ALARM_RETRY_MS = 60_000;

export class PluginDurableHostObject extends DurableObject<Bindings> {
  #host: Promise<PluginListenerHost> | undefined;
  #timers: Promise<InstallTimers> | undefined;

  #load(): Promise<PluginListenerHost> {
    this.#host ??= import("./object-host.js").then(
      ({ PluginListenerHost }) => new PluginListenerHost(this.ctx, this.env),
    );
    return this.#host;
  }

  #loadTimers(): Promise<InstallTimers> {
    this.#timers ??= import("../../timers/object-timers.js").then(
      ({ InstallTimers }) =>
        new InstallTimers(this.ctx, {
          db: this.env.DB,
          guards: this.env,
          run: (install, fired) => this.#runTimer(install, fired),
        }),
    );
    return this.#timers;
  }

  /**
   * One try of a due timer: `POST /timers/<timer>` to the install's
   * program, else `timer.fired` to its function code, as the install's
   * person, as a schedule's run goes (services/schedules.ts). Answers why
   * it failed, or undefined when it worked.
   */
  async #runTimer(
    install: ServiceInstall,
    fired: TimerFired,
  ): Promise<string | undefined> {
    const [{ pluginCallLimitMs }, { actingUserOf }] = await Promise.all([
      import("../../limits.js"),
      import("../../services/installs.js"),
    ]);
    const callMs = pluginCallLimitMs(install.scope);
    if (install.code.service !== undefined) {
      const { callService } = await import("../../services/host.js");
      const outcome = await callService(this.env, install, {
        path: `/timers/${encodeURIComponent(fired.timer)}`,
        body: {
          data: fired.data,
          dueAt: fired.dueAt,
          late: fired.late,
          attempt: fired.attempt,
        },
        timeoutMs: callMs,
      });
      if (!outcome.ok) return outcome.message;
      return outcome.value.status < FAILED_STATUS
        ? undefined
        : `The program answered ${outcome.value.status}.`;
    }
    const owner = actingUserOf(install);
    if (owner === undefined) return "No person installed this plugin.";
    const [{ installRecord }, { dispatchPluginEvent }] = await Promise.all([
      import("../../services/requests.js"),
      import("../../worker-host/worker.js"),
    ]);
    if (this.env.DB === undefined) return "This deployment has no database.";
    await dispatchPluginEvent(
      {
        db: this.env.DB,
        bindings: this.env,
        install: installRecord(install),
        ownerUserId: owner,
        requestId: `timer_${crypto.randomUUID()}`,
        ...(install.scope === "workspace"
          ? { workspaceId: install.targetId }
          : {}),
      },
      "timer.fired",
      fired,
      callMs + DISPATCH_GRACE_MS,
    );
    return undefined;
  }

  /** Opens the install's URL listeners and closes ones it no longer has. */
  async ensure(installId: string) {
    return (await this.#load()).ensure(installId);
  }

  async status() {
    return (await this.#load()).status();
  }

  async setTimer(
    installId: string,
    input: {
      readonly timer: string;
      readonly at: number;
      readonly dataJson: string;
    },
    guards: { readonly perInstall: number; readonly failedKept: number },
  ): Promise<TimerSetResult> {
    return (await this.#loadTimers()).set(installId, input, guards);
  }

  /**
   * A busy instance of one of the install's objects reports its usage, at
   * most once an hour; this object writes one usage row for the install, at
   * most once an hour (plugins/objects/usage.ts).
   */
  async addObjectUsage(
    installId: string,
    usage: import("../../objects/host.js").ObjectUsageReport,
  ) {
    const { addObjectUsage } = await import("../../objects/usage.js");
    await addObjectUsage(this.ctx.storage, this.env.DB, installId, usage);
  }

  async cancelTimer(timer: string) {
    return (await this.#loadTimers()).cancel(timer);
  }

  async listTimers(
    state: "pending" | "failed" | undefined,
  ): Promise<TimerList> {
    return (await this.#loadTimers()).list(state);
  }

  /**
   * The install runs again after its timers were parked: set the alarm for
   * now, so overdue timers fire within the minute sweep that noticed.
   */
  async resumeTimers() {
    // Through the platform's alarm, which never overlaps itself.
    await this.ctx.storage.setAlarm(Date.now());
  }

  /**
   * The install is off, waiting, or no longer listens: close its listeners
   * and keep its timers. An object with no timer is emptied, as before
   * timers, which also clears what objects from before listeners kept.
   */
  async closeListeners() {
    const host = await this.#load();
    this.#host = undefined;
    await host.closeAll();
    if (await (await this.#loadTimers()).emptyIfNoTimers())
      this.#timers = undefined;
  }

  /** The install is removed: close everything and empty the object. */
  async destroy() {
    const host = await this.#load();
    this.#host = undefined;
    this.#timers = undefined;
    await host.closeAll();
    await this.ctx.storage.deleteAll();
  }

  /**
   * The timers' alarm. Objects from before listeners (with `ctx.jobs`
   * alarms) and no timer are emptied, which deletes the alarm too.
   */
  override async alarm() {
    try {
      const timers = await this.#loadTimers();
      if (await timers.emptyIfNoTimers()) {
        this.#timers = undefined;
        return;
      }
      await timers.alarm();
    } catch {
      // The timers' alarm handles its own failures; this is loading them.
      await this.ctx.storage
        .setAlarm(Date.now() + ALARM_RETRY_MS)
        .catch(() => undefined);
    }
  }
}
