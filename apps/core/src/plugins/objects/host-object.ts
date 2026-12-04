import { DurableObject } from "cloudflare:workers";
import type { Bindings } from "../../http/types.js";
import type { ObjectAnswer, ObjectEntry, ObjectHost } from "./host.js";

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

  #load(): Promise<ObjectHost> {
    this.#host ??= Promise.all([
      import("./host.js"),
      import("../hosts/durable/client.js"),
    ]).then(([{ ObjectHost }, { durableStub }]) => {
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
      return new ObjectHost(
        {
          state: this.ctx,
          db,
          loader,
          dx: (props) => {
            const loopback = exports.PluginObjectCalls;
            if (loopback === undefined)
              throw new Error("This Worker exports no PluginObjectCalls.");
            return loopback({ props });
          },
        },
        (installId, usage) =>
          durableStub(this.env, installId).addObjectUsage(installId, usage),
      );
    });
    return this.#host;
  }

  async call(entry: ObjectEntry): Promise<ObjectAnswer> {
    return (await this.#load()).call(entry);
  }

  async refresh(activation: number) {
    await (await this.#load()).refresh(activation);
  }

  async close() {
    await (await this.#load()).close();
  }

  async destroy() {
    await (await this.#load()).destroy();
  }
}
