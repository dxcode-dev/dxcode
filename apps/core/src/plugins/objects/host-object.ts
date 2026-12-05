import { DurableObject } from "cloudflare:workers";
import type { Bindings } from "../../http/types.js";
import type { TimerList, TimerSetResult } from "../timers/object-timers.js";
import type { ObjectAnswer, ObjectEntry, ObjectHost } from "./host.js";
import type { ObjectIdentity, ObjectTimers } from "./timers.js";

/**
 * The plugin object host the Worker exports (`PLUGIN_OBJECT_HOST`): one per
 * install, object, and instance, named `<install>:<object>:<instance>`,
 * mounting the plugin's class as its one facet
 * (wiki/plugin-objects-design.md, "Where a class lives"). Only Core calls
 * it; it has no route. Its behavior lives in host.ts, loaded on the
 * object's first call, so the Worker evaluates it only inside an object
 * that runs, never at startup.
 */
export class PluginObjectHost extends DurableObject<Bindings> {
  #host: Promise<ObjectHost> | undefined;
  #timers: Promise<ObjectTimers> | undefined;

  /** What entering the facet needs: this object, D1, the loader, the loopback. */
  #facetDependencies() {
    const loader = this.env.LOADER;
    const db = this.env.DB;
    if (loader === undefined || db === undefined)
      throw new Error(
        "This deployment cannot run plugin objects: it has no Dynamic Worker loader or no database.",
      );
    const exports = (
      this.ctx as unknown as {
        readonly exports: Record<string, (options: unknown) => unknown>;
      }
    ).exports;
    return {
      state: this.ctx,
      db,
      loader,
      dx: (props: { readonly installId: string }) => {
        const loopback = exports.PluginObjectCalls;
        if (loopback === undefined)
          throw new Error("This Worker exports no PluginObjectCalls.");
        return loopback({ props });
      },
    };
  }

  #load(): Promise<ObjectHost> {
    this.#host ??= Promise.all([
      import("./host.js"),
      import("../hosts/durable/client.js"),
    ]).then(
      ([{ ObjectHost }, { durableStub }]) =>
        new ObjectHost(this.#facetDependencies(), (installId, usage) =>
          durableStub(this.env, installId).addObjectUsage(installId, usage),
        ),
    );
    return this.#host;
  }

  #loadTimers(): Promise<ObjectTimers> {
    this.#timers ??= import("./timers.js").then(({ objectTimers }) =>
      objectTimers(this.#facetDependencies(), this.env),
    );
    return this.#timers;
  }

  async setTimer(
    who: ObjectIdentity,
    input: {
      readonly timer: string;
      readonly at: number;
      readonly dataJson: string;
    },
    limits: { readonly perInstall: number; readonly failedKept: number },
  ): Promise<TimerSetResult> {
    return (await this.#loadTimers()).set(who, input, limits);
  }

  async cancelTimer(timer: string): Promise<{ readonly cancelled: boolean }> {
    return (await this.#loadTimers()).cancel(timer);
  }

  async listTimers(
    state: "pending" | "failed" | undefined,
  ): Promise<TimerList> {
    return (await this.#loadTimers()).list(state);
  }

  /** The install runs again after its timers waited (sweep.ts). */
  async resumeTimers() {
    await (await this.#loadTimers()).resume();
  }

  /** The instance's timers' alarm; the facet has none of its own. */
  override async alarm() {
    await (await this.#loadTimers()).alarm();
  }

  async call(entry: ObjectEntry): Promise<ObjectAnswer> {
    return (await this.#load()).call(entry);
  }

  /**
   * The install moved to a newer version: stop a facet on older code, and
   * wake timers that waited because the old version did not declare the
   * object (a re-added class's timers fire at once, not within the hour).
   */
  async refresh(activation: number) {
    await (await this.#load()).refresh(activation);
    await (await this.#loadTimers()).resume();
  }

  async close() {
    await (await this.#load()).close();
  }

  async destroy() {
    await (await this.#load()).destroy();
    // Its storage, the timers' table included, is gone: start them afresh.
    this.#timers = undefined;
  }
}
