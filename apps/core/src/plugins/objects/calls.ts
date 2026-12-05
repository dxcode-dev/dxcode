import { WorkerEntrypoint } from "cloudflare:workers";
import type { Layer } from "effect";
import type { Bindings } from "../../http/types.js";
import { Threads, type ThreadsLayer } from "../../threads/threads.js";
import { PluginStore } from "../store/store.js";

/**
 * The one binding a plugin's object class gets, `DX`
 * (wiki/plugin-objects-design.md, "Where a class lives"): a loopback into
 * this Worker whose props name the install, which only Core sets. Each call
 * loads the install again, so a frame on a socket of an install that was
 * turned off or removed reaches nothing outside the object
 * (services/requests.ts, `handleObjectOperation`).
 */
export class PluginObjectCalls extends WorkerEntrypoint<
  Bindings,
  { readonly installId: string }
> {
  #threads: ThreadsLayer | undefined;
  #store: Layer.Layer<PluginStore> | undefined;

  async call(name: unknown, input: unknown) {
    const { handleObjectOperation } = await import("../services/requests.js");
    // The Threads service, built once where this call enters Core.
    this.#threads ??= Threads.fromEnv(this.env, {
      waitUntil: (promise) => this.ctx.waitUntil(promise),
    });
    const db = this.env.DB;
    if (db !== undefined) this.#store ??= PluginStore.layer(db);
    return handleObjectOperation(
      { bindings: this.env, threads: this.#threads, store: this.#store },
      { installId: this.ctx.props.installId, name, input },
    );
  }
}
