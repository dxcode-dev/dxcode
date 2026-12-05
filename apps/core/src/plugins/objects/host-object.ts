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
      objectTimers(
        this.#facetDependencies(),
        this.env,
        async (installId, entry, ms, facet) =>
          (await this.#load()).count(installId, entry, ms, facet),
        async () => (await this.#load()).lentSockets(),
      ),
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
  ): Promise<TimerSetResult | { readonly ok: false; readonly gone: true }> {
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

  /**
   * The instance's timers' alarm; the facet has none of its own. On a
   * deployment that runs no objects (DX_PLUGIN_OBJECTS=off) no class loads
   * and no timer fires, but the alarm is set again, as for an install that
   * does not run (`timers.parkedCheckMinutes`): the platform consumed the
   * one that ran, and an instance driven only by its timers has no other
   * entry to wake it once objects run again.
   */
  override async alarm() {
    const { deploymentRunsObjects } = await import("./capability.js");
    if (!deploymentRunsObjects(this.env)) {
      await (await this.#loadTimers()).waitWhileOff();
      return;
    }
    await (await this.#loadTimers()).alarm();
  }

  /**
   * After every entry (a call, a socket opened, a socket event): the
   * timers' alarm comes back if a crash lost it. A failure here never
   * changes the entry's answer; the next entry tries again.
   */
  async #rearm() {
    try {
      await (await this.#loadTimers()).rearm();
    } catch {}
  }

  async call(entry: ObjectEntry): Promise<ObjectAnswer> {
    try {
      return await (await this.#load()).call(entry);
    } finally {
      await this.#rearm();
    }
  }

  /**
   * A person's socket, from Core's socket route only (socket-routes.ts),
   * which names the entry in a header it sets after dropping every header
   * the client sent. The host accepts the socket itself, so it hibernates;
   * a facet has no address of its own.
   */
  override async fetch(request: Request): Promise<Response> {
    const { OBJECT_SOCKET_ENTRY_HEADER } = await import("./host.js");
    const header = request.headers.get(OBJECT_SOCKET_ENTRY_HEADER);
    if (header === null) return new Response(null, { status: 404 });
    const { socketEntryFrom } = await import("./admission.js");
    const entry = socketEntryFrom(header);
    if (entry === undefined) return new Response(null, { status: 400 });
    try {
      return await (await this.#load()).socket(entry);
    } finally {
      await this.#rearm();
    }
  }

  /** A frame on a socket this host holds (`socket` in host.ts). */
  override async webSocketMessage(
    socket: WebSocket,
    message: string | ArrayBuffer,
  ) {
    await (await this.#load()).socketEvent(socket, {
      type: "message",
      data: message,
    });
    await this.#rearm();
  }

  override async webSocketClose(
    socket: WebSocket,
    code: number,
    reason: string,
    wasClean: boolean,
  ) {
    await (await this.#load()).socketEvent(socket, {
      type: "close",
      code,
      reason,
      wasClean,
    });
    await this.#rearm();
  }

  override async webSocketError(socket: WebSocket, error: unknown) {
    await (await this.#load()).socketEvent(socket, {
      type: "error",
      message: error instanceof Error ? error.message : String(error),
    });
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

  async destroy(createdAt: string) {
    await (await this.#load()).destroy(createdAt);
    // Its storage, the timers' table included, is gone: start them afresh.
    this.#timers = undefined;
  }
}
