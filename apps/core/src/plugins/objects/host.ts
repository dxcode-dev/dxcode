import { pluginValueProblem } from "@dx/domain";
import { PLUGIN_REFUSAL_STATUS } from "@dxcode/plugin-api";
import { PLUGIN_LIMITS } from "@dxcode/plugin-api/limits";
import { getLogger } from "@logtape/logtape";
import { pluginCallLimitMs } from "../limits.js";
import type { PluginInstallRecord } from "../worker-host/host.js";
import { DESTROYED_KEY, destroyedLife } from "./activation.js";
import type { AdmittedCaller, ObjectCaller } from "./admission.js";
import { auditObject } from "./audit.js";
import {
  closeFacet,
  deleteFacet,
  enterFacet,
  type FacetDependencies,
  refreshFacet,
} from "./enter.js";

/**
 * What the plugin object host does on every entry
 * (wiki/plugin-objects-design.md, "What the host does on every entry"):
 * checks the object and the method the install declares, mounts the facet
 * on the install's current code, calls the method with who caused it as
 * data, and maps a failure to a refusal. Core's dispatcher has already
 * checked the install runs and the caller's grant; the class's own `DX`
 * binding checks the install again on every call it makes.
 */

const logger = getLogger(["dx", "plugins", "objects"]);
const LIMITS = PLUGIN_LIMITS["objects.call"];
/** The refusal a facet's `setAlarm` gets, as the runtimes word it. */
/**
 * What workerd says when a facet sets an alarm: refused outright for a class
 * with an alarm() handler, and refused for lacking one otherwise (measured
 * on a branch preview).
 */
export const FACET_ALARM =
  /facets? (currently )?cannot set alarms|must have an alarm\(\) handler in order to call setAlarm/i;
const USAGE_KEY = "objects:usage";
/** At most this often a busy host reports its usage to its install. */
const USAGE_REPORT_MS = 3_600_000;

/** Who caused an entry, handed to the method as its second argument. */
export interface ObjectCallInfo {
  readonly object: string;
  readonly name: string;
  /** `server`: the plugin's own code; `screen`: a person's screen. */
  readonly via: "server" | "screen";
  /** A screen's viewer; the install acts, never them. */
  readonly caller?: ObjectCaller;
}

export interface ObjectEntry {
  readonly install: PluginInstallRecord;
  readonly activation: number;
  /** The instance row's `created_at`, read with the activation. */
  readonly createdAt: string;
  /** A screen's viewer, when a screen called, as `admitCaller` let them in. */
  readonly caller?: AdmittedCaller;
  readonly object: string;
  readonly name: string;
  readonly method: string;
  readonly args: unknown;
}

export type ObjectAnswer =
  | { readonly value: unknown }
  | {
      readonly refused:
        | "not_found"
        | "bad_input"
        | "busy"
        | "wrong_context"
        | "call_failed"
        | "timed_out";
      readonly message: string;
    };

/**
 * A person's socket, as Core's socket route hands it to the instance's host
 * (socket-routes.ts): the install and the activation the route checked, and
 * who opened it. The host loads the install itself, since an upgrade
 * reaches it only through `fetch`, and answers `busy` when the install
 * changed in between.
 */
export interface ObjectSocketEntry {
  readonly installId: string;
  readonly integrity: string;
  readonly activation: number;
  readonly object: string;
  readonly name: string;
  /** The instance row's `created_at`: which life of the instance it is. */
  readonly createdAt: string;
  /** The viewer, as `admitCaller` let them in. */
  readonly caller: AdmittedCaller;
  /** The Thread the socket was opened for, when there is one. */
  readonly thread: string | null;
}

/** One open socket, as the class's `socket` argument describes it. */
interface SocketInfo {
  readonly id: string;
  readonly object: string;
  readonly name: string;
  readonly caller: ObjectCaller;
  readonly thread: string | null;
}

/** What a socket event tells the class. */
type SocketEvent =
  | { readonly type: "open" }
  | { readonly type: "message"; readonly data: string | ArrayBuffer }
  | {
      readonly type: "close";
      readonly code: number;
      readonly reason: string;
      readonly wasClean: boolean;
    }
  | { readonly type: "error"; readonly message: string };

/** The host's sockets, lent to the class for one entry (`this.dx.sockets`). */
export interface LentSockets {
  list(): ReadonlyArray<Omit<SocketInfo, "object" | "name">>;
  send(id: string, data: string | ArrayBuffer): boolean;
  broadcast(data: string | ArrayBuffer, except: string | null): number;
  close(id: string, code: number, reason: string): boolean;
}

/**
 * The install a host's sockets run on, kept when the first socket opens: a
 * frame enters the facet without Core, so the host needs the record.
 */
const SOCKETS_KEY = "objects:sockets";

interface SocketsRecord {
  readonly install: PluginInstallRecord;
  readonly activation: number;
}

/** The close code a socket gets when its plugin stops or is updated. */
const GOING_AWAY = 1001;
const RESTARTING = 1012;

/** The header that carries an `ObjectSocketEntry`; the class never sees it. */
export const OBJECT_SOCKET_ENTRY_HEADER = "dx-object-entry";

/** Set on a refusal the host answers instead of the class's upgrade. */
export const OBJECT_SOCKET_REFUSED_HEADER = "dx-object-refused";

interface SocketRefusal {
  readonly refused:
    | Extract<ObjectAnswer, { refused: unknown }>["refused"]
    | "unavailable";
  readonly message: string;
}

const socketRefusal = (refusal: SocketRefusal) =>
  Response.json(refusal, {
    status: PLUGIN_REFUSAL_STATUS[refusal.refused],
    headers: { [OBJECT_SOCKET_REFUSED_HEADER]: "1" },
  });

interface Usage {
  entries: number;
  callMs: number;
  since: number;
  reportedAt: number;
}

/**
 * Whether this host is the entry's instance: the name Core gave it, from
 * the install's own id (`hostName` in client.ts), so an entry carrying
 * another install or instance is refused.
 */
export const hostedHere = (
  state: Pick<DurableObjectState, "id">,
  entry: Pick<ObjectEntry, "object" | "name"> & {
    readonly install: Pick<PluginInstallRecord, "pluginId">;
  },
) =>
  state.id.name === `${entry.install.pluginId}:${entry.object}:${entry.name}`;

const byteLength = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value ?? null)).byteLength;

/** One busy instance's usage, reported to its install's host. */
export interface ObjectUsageReport {
  readonly instance: string;
  readonly entries: number;
  readonly callMs: number;
  readonly databaseBytes: number | undefined;
}

export class ObjectHost {
  readonly #dependencies: FacetDependencies;
  readonly #report: (
    installId: string,
    usage: ObjectUsageReport,
  ) => Promise<void>;

  constructor(
    dependencies: FacetDependencies,
    report: (installId: string, usage: ObjectUsageReport) => Promise<void>,
  ) {
    this.#dependencies = dependencies;
    this.#report = report;
  }

  async call(entry: ObjectEntry): Promise<ObjectAnswer> {
    const { install } = entry;
    if (!hostedHere(this.#dependencies.state, entry))
      return {
        refused: "wrong_context",
        message: `This host is not ${entry.object} "${entry.name}" of ${install.name}.`,
      };
    const declared = (install.code.objects ?? []).find(
      (object) => object.name === entry.object,
    );
    if (declared === undefined)
      return {
        refused: "not_found",
        message: `${install.name} declares no object ${entry.object}.`,
      };
    const method = declared.methods.find(({ name }) => name === entry.method);
    if (method === undefined)
      return {
        refused: "not_found",
        message: `${install.name}'s ${entry.object} lists no method ${entry.method}; its manifest lists ${declared.methods.map(({ name }) => name).join(", ")}.`,
      };
    if (method.input !== undefined) {
      const problem = pluginValueProblem(method.input, entry.args ?? null);
      if (problem !== undefined)
        return {
          refused: "bad_input",
          message: `${entry.object}.${entry.method}'s arguments do not fit its input: ${problem}`,
        };
    }
    if (await destroyedLife(this.#dependencies.state.storage, entry.createdAt))
      return {
        refused: "not_found",
        message: `${entry.object} "${entry.name}" was deleted while this call started.`,
      };
    let facet: Awaited<ReturnType<typeof enterFacet>>;
    try {
      facet = await enterFacet(
        this.#dependencies,
        install,
        entry.activation,
        declared.export,
      );
    } catch (cause) {
      // The class did not load: a missing export, a module that throws.
      return {
        refused: "call_failed",
        message: `${install.name}'s ${entry.object} did not load: ${(cause instanceof Error ? cause.message : String(cause)).slice(0, 500)}`,
      };
    }
    if (facet === "stale")
      return {
        refused: "busy",
        message: `${install.name} was updated while this call started; try it again.`,
      };
    const info: ObjectCallInfo = {
      object: entry.object,
      name: entry.name,
      via: entry.caller === undefined ? "server" : "screen",
      ...(entry.caller === undefined ? {} : { caller: entry.caller }),
    };
    const started = Date.now();
    const limit = pluginCallLimitMs(install.scope);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Through the class's base (the SDK's PluginObject), which learns
      // which instance it is before the method runs, so its this.dx.timers
      // names it. The method was checked against the manifest above.
      const returned = await Promise.race([
        (
          facet as unknown as {
            __dxCall(
              method: string,
              args: unknown,
              info: ObjectCallInfo,
              sockets: LentSockets,
            ): Promise<unknown>;
          }
        ).__dxCall(entry.method, entry.args ?? null, info, this.lentSockets()),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new TimedOut()), limit);
        }),
      ]);
      // The answer leaves as JSON, whatever the method returned: a Date
      // becomes its string, undefined becomes null, and a value JSON cannot
      // hold (a BigInt, a cycle) fails the call.
      let value: unknown;
      try {
        value = JSON.parse(JSON.stringify(returned ?? null)) as unknown;
      } catch {
        return {
          refused: "call_failed",
          message: `${entry.object}.${entry.method} answered a value JSON cannot hold.`,
        };
      }
      if (byteLength(value) > LIMITS.answerBytes)
        return {
          refused: "call_failed",
          message: `${entry.object}.${entry.method} answered more than ${LIMITS.answerBytes.toLocaleString("en-US")} bytes of JSON.`,
        };
      if (method.output !== undefined) {
        const problem = pluginValueProblem(method.output, value ?? null);
        if (problem !== undefined)
          logger.warn(
            `${install.name}'s ${entry.object}.${entry.method} answered outside its output schema: ${problem}`,
            {
              event: "plugin_object_output_mismatch",
              installId: install.pluginId,
              object: entry.object,
              method: entry.method,
            },
          );
      }
      return { value: value ?? null };
    } catch (cause) {
      if (cause instanceof TimedOut)
        return {
          refused: "timed_out",
          message: `${entry.object}.${entry.method} did not answer within the call's limit.`,
        };
      const message = cause instanceof Error ? cause.message : String(cause);
      if (FACET_ALARM.test(message))
        return {
          refused: "wrong_context",
          message:
            "Use this.dx.timers: a plugin object cannot set an alarm (ctx.storage.setAlarm); dx holds its alarm.",
        };
      return {
        refused: "call_failed",
        message: `${entry.object}.${entry.method} threw: ${message.slice(0, 500)}`,
      };
    } finally {
      clearTimeout(timer);
      await this.count(install.pluginId, entry, Date.now() - started, facet);
    }
  }

  /**
   * A person's socket (wiki/plugin-objects-design.md, "How calls, HTTP, and
   * WebSockets reach a facet", the fallback form). The host, not the facet,
   * accepts it with `acceptWebSocket`, so it hibernates: a facet's own
   * hibernatable sockets were lost while idle in 4 of 8 runs on a branch
   * preview (apps/core/test/preview/plugin-object-sockets-preview-proof.mjs),
   * when the facet was evicted. Each event enters the facet on the install's
   * current code and calls the class's onSocketOpen, onSocketMessage,
   * onSocketClose, or onSocketError. Core's route already checked the viewer,
   * the object's access, and recorded the instance.
   */
  async socket(entry: ObjectSocketEntry): Promise<Response> {
    // The same checks as a call's: this host is the entry's instance, and
    // not a life of it that was destroyed.
    if (
      !hostedHere(this.#dependencies.state, {
        install: { pluginId: entry.installId },
        object: entry.object,
        name: entry.name,
      })
    )
      return socketRefusal({
        refused: "wrong_context",
        message: `This host is not ${entry.object} "${entry.name}".`,
      });
    if (await destroyedLife(this.#dependencies.state.storage, entry.createdAt))
      return socketRefusal({
        refused: "not_found",
        message: `${entry.object} "${entry.name}" was deleted while this socket opened.`,
      });
    const { loadRunningInstall } = await import("../services/installs.js");
    const { installRecord } = await import("../services/requests.js");
    const running = await loadRunningInstall(
      this.#dependencies.db,
      entry.installId,
    );
    if (running === undefined)
      return socketRefusal({
        refused: "unavailable",
        message: "The plugin no longer runs: it was turned off or removed.",
      });
    const install = installRecord(running);
    if (running.integrity !== entry.integrity)
      return socketRefusal({
        refused: "busy",
        message: `${install.name} was updated while this socket opened; open it again.`,
      });
    const { state } = this.#dependencies;
    const kept = await state.storage.get<SocketsRecord>(SOCKETS_KEY);
    // Sockets open on an older version close; their clients reconnect.
    if (kept !== undefined && kept.activation < entry.activation)
      this.#closeSockets(RESTARTING, `${install.name} was updated.`);
    if (kept === undefined || kept.activation <= entry.activation)
      await state.storage.put(SOCKETS_KEY, {
        install,
        activation: entry.activation,
      } satisfies SocketsRecord);
    const { 0: client, 1: server } = new WebSocketPair();
    const info: SocketInfo = {
      id: crypto.randomUUID(),
      object: entry.object,
      name: entry.name,
      caller: entry.caller,
      thread: entry.thread,
    };
    state.acceptWebSocket(server, [info.id]);
    server.serializeAttachment(info);
    const opened = await this.#socketEvent(server, info, { type: "open" });
    if (opened !== undefined) {
      try {
        server.close(1011, opened.message.slice(0, 120));
      } catch {}
      return socketRefusal(opened);
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  /** A frame, a close, or an error on one of the host's sockets. */
  async socketEvent(
    socket: WebSocket,
    event: Exclude<SocketEvent, { type: "open" }>,
  ) {
    const info = socket.deserializeAttachment() as SocketInfo | null;
    if (info === null) return;
    const refusal = await this.#socketEvent(socket, info, event);
    if (event.type === "close" || event.type === "error") {
      try {
        socket.close(event.type === "close" ? event.code : 1011, "");
      } catch {}
      return;
    }
    if (refusal !== undefined)
      logger.warn(`A plugin object's socket frame failed: ${refusal.message}`, {
        event: "plugin_object_socket_frame_failed",
        object: info.object,
        refused: refusal.refused,
      });
  }

  /** Enters the facet and hands it the event; a refusal when it failed. */
  async #socketEvent(
    socket: WebSocket,
    info: SocketInfo,
    event: SocketEvent,
  ): Promise<SocketRefusal | undefined> {
    const { state } = this.#dependencies;
    const kept = await state.storage.get<SocketsRecord>(SOCKETS_KEY);
    const declared = (kept?.install.code.objects ?? []).find(
      (object) => object.name === info.object,
    );
    if (kept === undefined || declared === undefined) {
      this.#closeOne(
        socket,
        GOING_AWAY,
        "The plugin no longer has this object.",
      );
      return {
        refused: "not_found",
        message: `This host no longer runs ${info.object}.`,
      };
    }
    const { install, activation } = kept;
    let facet: Awaited<ReturnType<typeof enterFacet>>;
    try {
      facet = await enterFacet(
        this.#dependencies,
        install,
        activation,
        declared.export,
      );
    } catch (cause) {
      return {
        refused: "call_failed",
        message: `${install.name}'s ${info.object} did not load: ${(cause instanceof Error ? cause.message : String(cause)).slice(0, 500)}`,
      };
    }
    if (facet === "stale") {
      // The facet runs a newer version than these sockets opened on.
      this.#closeSockets(RESTARTING, `${install.name} was updated.`);
      return {
        refused: "busy",
        message: `${install.name} was updated; open the socket again.`,
      };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const started = Date.now();
    try {
      await Promise.race([
        (
          facet as unknown as {
            __dxSocket(
              event: SocketEvent,
              info: SocketInfo,
              sockets: LentSockets,
            ): Promise<unknown>;
          }
        ).__dxSocket(event, info, this.lentSockets()),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new TimedOut()),
            pluginCallLimitMs(install.scope),
          );
        }),
      ]);
      return undefined;
    } catch (cause) {
      if (cause instanceof TimedOut)
        return {
          refused: "timed_out",
          message: `${info.object}'s socket ${event.type} did not finish within the call's limit.`,
        };
      const message = cause instanceof Error ? cause.message : String(cause);
      if (FACET_ALARM.test(message)) {
        await auditObject(this.#dependencies.db, install, {
          action: "call",
          object: info.object,
          name: info.name,
          outcome: "rejected",
          detail: { socket: event.type, refused: "wrong_context" },
        }).catch(() => undefined);
        return {
          refused: "wrong_context",
          message:
            "Use this.dx.timers: a plugin object cannot set an alarm (ctx.storage.setAlarm); dx holds its alarm.",
        };
      }
      return {
        refused: "call_failed",
        message: `${info.object}'s socket ${event.type} threw: ${message.slice(0, 500)}`,
      };
    } finally {
      clearTimeout(timer);
      await this.count(install.pluginId, info, Date.now() - started, facet);
    }
  }

  /** The host's open sockets, as the class may use them during one entry. */
  /** The sockets this host holds, as a method, a socket event, or onTimer borrows them. */
  lentSockets(): LentSockets {
    const { state } = this.#dependencies;
    const open = () =>
      state
        .getWebSockets()
        .map((socket) => ({
          socket,
          info: socket.deserializeAttachment() as SocketInfo | null,
        }))
        .filter(
          (item): item is { socket: WebSocket; info: SocketInfo } =>
            item.info !== null && item.socket.readyState === WebSocket.OPEN,
        );
    const send = (socket: WebSocket, data: string | ArrayBuffer) => {
      try {
        socket.send(data);
        return true;
      } catch {
        return false;
      }
    };
    return {
      list: () =>
        open().map(({ info }) => ({
          id: info.id,
          caller: info.caller,
          thread: info.thread,
        })),
      send: (id, data) => {
        const found = open().find(({ info }) => info.id === id);
        return found === undefined ? false : send(found.socket, data);
      },
      broadcast: (data, except) =>
        open().filter(
          ({ info, socket }) => info.id !== except && send(socket, data),
        ).length,
      close: (id, code, reason) => {
        const found = open().find(({ info }) => info.id === id);
        if (found === undefined) return false;
        this.#closeOne(found.socket, code, reason);
        return true;
      },
    };
  }

  #closeOne(socket: WebSocket, code: number, reason: string) {
    try {
      socket.close(code, reason.slice(0, 120));
    } catch {}
  }

  /** Closes every socket: the plugin was updated, turned off, or removed. */
  #closeSockets(code: number, reason: string) {
    for (const socket of this.#dependencies.state.getWebSockets())
      this.#closeOne(socket, code, reason);
  }

  /**
   * Counts an entry (a call, a socket event, a timer); at most once an hour,
   * reports to the install's host.
   */
  async count(
    installId: string,
    entry: Pick<ObjectEntry, "object" | "name">,
    callMs: number,
    facet: Fetcher,
  ) {
    const storage = this.#dependencies.state.storage;
    const now = Date.now();
    const usage = (await storage.get<Usage>(USAGE_KEY)) ?? {
      entries: 0,
      callMs: 0,
      since: now,
      reportedAt: now,
    };
    usage.entries += 1;
    usage.callMs += callMs;
    if (now - usage.reportedAt >= USAGE_REPORT_MS) {
      let databaseBytes: number | undefined;
      try {
        databaseBytes = await (
          facet as unknown as { __dxDatabaseSize(): Promise<number> }
        ).__dxDatabaseSize();
      } catch {}
      await this.#report(installId, {
        instance: `${entry.object}:${entry.name}`,
        entries: usage.entries,
        callMs: usage.callMs,
        databaseBytes,
      }).catch((cause: unknown) =>
        logger.warn("A plugin object's usage was not reported.", {
          event: "plugin_object_usage_failed",
          installId,
          error: cause instanceof Error ? cause.message : String(cause),
        }),
      );
      usage.entries = 0;
      usage.callMs = 0;
      usage.since = now;
      usage.reportedAt = now;
    }
    await storage.put(USAGE_KEY, usage);
  }

  /** The install was turned off: stop the facet, keep its data. */
  async close() {
    closeFacet(this.#dependencies.state);
    // Without the record, the close events of these sockets find no
    // install and enter no facet: no plugin code runs for an install that
    // is off. The next socket opened records it again.
    await this.#dependencies.state.storage.delete(SOCKETS_KEY);
    this.#closeSockets(GOING_AWAY, "The plugin was turned off.");
  }

  /**
   * The install was updated: stop the facet if it runs older code, so the
   * next entry mounts the new version over the same data.
   */
  async refresh(activation: number) {
    await refreshFacet(this.#dependencies.state, activation);
    const kept =
      await this.#dependencies.state.storage.get<SocketsRecord>(SOCKETS_KEY);
    if (kept !== undefined && kept.activation < activation)
      this.#closeSockets(RESTARTING, "The plugin was updated.");
  }

  /**
   * The install or the instance was removed: close its sockets, delete
   * everything, and keep which life of the instance this was (its row's
   * `created_at`), so an entry that read the row before its delete mounts
   * no facet.
   */
  async destroy(createdAt: string) {
    this.#closeSockets(GOING_AWAY, "The plugin's object was removed.");
    deleteFacet(this.#dependencies.state);
    await this.#dependencies.state.storage.deleteAlarm();
    await this.#dependencies.state.storage.deleteAll();
    await this.#dependencies.state.storage.put(DESTROYED_KEY, createdAt);
  }
}

class TimedOut extends Error {}
