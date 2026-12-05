import { pluginHostEntry } from "@dx/domain";
import { PLUGIN_OPERATIONS } from "@dxcode/plugin-api";
import type { PluginInstallRecord } from "../worker-host/host.js";
import {
  API_MODULE,
  apiModuleSource,
  INPUT_OF_SOURCE,
} from "../worker-host/runtime.js";
import {
  PLUGIN_WORKER_COMPATIBILITY_DATE,
  pluginWorkerId,
} from "../worker-host/worker.js";
import { loadModules } from "../worker-host/worker-calls.js";

/**
 * The Dynamic Worker a plugin's own objects load from
 * (wiki/plugin-objects-design.md, "Where a class lives"): the install's
 * stored modules, a main module that re-exports each declared class, and an
 * API module whose `PluginObject` is a Durable Object that builds `this.dx`
 * from the one binding the Worker has, `DX`. No network, no other binding.
 *
 * Its id holds the install id: a remove and a reinstall of the same version
 * have the same integrity, and the second must never get the first's warm
 * Worker, whose `DX` would still name the removed install.
 */

const OBJECT_MAIN = "dx-plugin-objects.js";

/**
 * Operations code inside an object may call, as `this.dx.<ns>.<method>`,
 * each with the table's arguments, so a method takes them as function code
 * does: `this.dx.threads.post("thr_42", "The call ended")`.
 */
const objectOperations = JSON.stringify(
  Object.entries(PLUGIN_OPERATIONS)
    .filter(
      ([, operation]) =>
        operation.form === "derived" &&
        (operation.runtimes as ReadonlyArray<string>).includes("object"),
    )
    .map(([name, operation]) => [name, { args: operation.args }]),
);

/** The function-code API module's stand-in, which an object's Worker replaces. */
const PLUGIN_OBJECT_STUB = "export class PluginObject {}";
if (!apiModuleSource.includes(PLUGIN_OBJECT_STUB))
  throw new Error(
    "The plugin API module no longer holds PluginObject's stand-in (worker-host/runtime.ts).",
  );

/** The API module as an object's Worker sees it: `PluginObject` has a body. */
const objectApiModuleSource = `${apiModuleSource.replace(PLUGIN_OBJECT_STUB, "")}
import { DurableObject } from "cloudflare:workers";
const OPERATIONS = new Map(${objectOperations});
const plain = (value) => {
  if (value === undefined) return undefined;
  const text = JSON.stringify(value);
  return text === undefined ? undefined : JSON.parse(text);
};
${INPUT_OF_SOURCE}
// dx answers { value } or { refused, message }: a refusal reaches the
// object's code as an Error whose code is the refusal.
const answered = (answer) => {
  if (answer !== null && typeof answer === "object" && typeof answer.refused === "string") {
    const error = new Error(answer.message);
    error.name = "PluginRefused";
    error.code = answer.refused;
    throw error;
  }
  return answer?.value;
};
export class PluginObject extends DurableObject {
  // Which instance this is: dx says so with every method call and timer.
  #identity;
  constructor(ctx, env) {
    super(ctx, env);
    const call = async (name, input) => answered(await env.DX.call(name, input ?? {}));
    const dx = { call };
    for (const name of OPERATIONS.keys()) {
      const [space, method] = name.split(".");
      dx[space] ??= {};
      dx[space][method] = (...values) => call(name, inputOf(name, values));
    }
    // this.dx.timers are this instance's own: dx fills in the object and
    // instance, so an object sets, cancels, and lists only its timers.
    const own = (name) => (input) => {
      if (this.#identity === undefined)
        throw new Error("this.dx.timers works inside a method or onTimer, once dx has called this object.");
      return call(name, { ...plain(input ?? {}), object: this.#identity.object, name: this.#identity.name });
    };
    dx.timers = Object.freeze({ set: own("timers.set"), cancel: own("timers.cancel"), list: own("timers.list") });
    // this.dx.sockets: the sockets people hold open to this instance. dx's
    // host holds them (so they hibernate) and lends this object a handle on
    // them for each socket event, method call, and onTimer.
    const sockets = () => {
      const lent = this.#lent.at(-1);
      if (lent === undefined)
        throw new Error("this.dx.sockets works inside a socket event, a method dx called, or onTimer.");
      return lent;
    };
    dx.sockets = Object.freeze({
      list: () => sockets().list(),
      send: (id, data) => sockets().send(id, data),
      broadcast: (data, options) => sockets().broadcast(data, options?.except ?? null),
    });
    this.dx = Object.freeze(dx);
  }
  // The host's sockets, lent for the calls in flight (calls interleave).
  #lent = [];
  async #lending(sockets, run) {
    if (sockets === undefined) return run();
    this.#lent.push(sockets);
    try { return await run(); }
    finally { this.#lent.splice(this.#lent.indexOf(sockets), 1); }
  }
  // dx calls a method the manifest lists through here, saying which
  // instance this is first.
  __dxCall(method, args, call, sockets) {
    this.#identity = { object: call.object, name: call.name };
    return this.#lending(sockets, () => this[method](args, call));
  }
  // A socket event, from the host that holds the socket: the class's
  // onSocketOpen(socket), onSocketMessage(socket, data),
  // onSocketClose(socket, code, reason, wasClean), onSocketError(socket, message).
  __dxSocket(event, info, sockets) {
    this.#identity = { object: info.object, name: info.name };
    const socket = Object.freeze({
      id: info.id,
      caller: info.caller,
      thread: info.thread,
      send: (data) => sockets.send(info.id, data),
      close: (code, reason) => sockets.close(info.id, code ?? 1000, reason ?? ""),
    });
    return this.#lending(sockets, () => {
      if (event.type === "open")
        return typeof this.onSocketOpen === "function" ? this.onSocketOpen(socket) : undefined;
      if (event.type === "message") {
        if (typeof this.onSocketMessage !== "function")
          throw new Error(info.object + " has no onSocketMessage method, so its sockets cannot hear frames.");
        return this.onSocketMessage(socket, event.data);
      }
      if (event.type === "close")
        return typeof this.onSocketClose === "function" ? this.onSocketClose(socket, event.code, event.reason, event.wasClean) : undefined;
      return typeof this.onSocketError === "function" ? this.onSocketError(socket, event.message) : undefined;
    });
  }
  // A due timer: the class's onTimer({ timer, data, dueAt, late, attempt }).
  __dxTimer(fired, identity, sockets) {
    this.#identity = { object: identity.object, name: identity.name };
    if (typeof this.onTimer !== "function")
      throw new Error(identity.object + " has no onTimer method, so its timers cannot fire.");
    return this.#lending(sockets, () => this.onTimer(fired));
  }
  // dx reads the size of the object's own database for its usage row.
  __dxDatabaseSize() {
    return this.ctx.storage.sql.databaseSize;
  }
}
`;

/** The main module: each declared class, re-exported from the entry. */
const objectMainSource = (entry: string, exports: ReadonlyArray<string>) =>
  `${[...new Set(exports)]
    .map((name) => `export { ${name} } from ${JSON.stringify(`./${entry}`)};`)
    .join("\n")}\n`;

export const objectWorkerId = (install: PluginInstallRecord) =>
  `${pluginWorkerId(install, "worker")}:object:${install.pluginId}`;

/** What `LOADER.get` loads for the install's objects. */
export const objectWorkerCode = async (
  db: D1Database,
  install: PluginInstallRecord,
  dx: unknown,
) => {
  const entry = pluginHostEntry(install.code, "worker");
  if (entry === undefined)
    throw new Error(`${install.name} has no entry module for its objects.`);
  const modules = await loadModules(db, install);
  return {
    compatibilityDate: PLUGIN_WORKER_COMPATIBILITY_DATE,
    mainModule: OBJECT_MAIN,
    modules: {
      [OBJECT_MAIN]: {
        js: objectMainSource(
          entry,
          (install.code.objects ?? []).map((object) => object.export),
        ),
      },
      [API_MODULE]: { js: objectApiModuleSource },
      ...modules,
    },
    env: { DX: dx },
    globalOutbound: null,
  };
};
