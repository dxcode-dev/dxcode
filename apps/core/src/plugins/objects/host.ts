import { PLUGIN_LIMITS } from "@dxcode/plugin-api/limits";
import { pluginValueProblem } from "@dx/domain";
import { getLogger } from "@logtape/logtape";
import { pluginCallLimitMs } from "../limits.js";
import type { PluginInstallRecord } from "../worker-host/host.js";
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
const FACET_ALARM =
  /facets? (currently )?cannot set alarms|must have an alarm\(\) handler in order to call setAlarm/i;
const USAGE_KEY = "objects:usage";
/** At most this often a busy host reports its usage to its install. */
const USAGE_REPORT_MS = 3_600_000;

/** Who caused an entry, handed to the method as its second argument. */
export interface ObjectCallInfo {
  readonly object: string;
  readonly name: string;
  /** `server`: the plugin's own code; a screen and a socket come later. */
  readonly via: "server";
}

export interface ObjectEntry {
  readonly install: PluginInstallRecord;
  readonly activation: number;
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

interface Usage {
  entries: number;
  callMs: number;
  since: number;
  reportedAt: number;
}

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
      via: "server",
    };
    const started = Date.now();
    const limit = pluginCallLimitMs(install.scope);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Through the class's base (the SDK's PluginObject), which learns
      // which instance it is before the method runs, so its this.dx.timers
      // names it. The method was checked against the manifest above.
      const value = await Promise.race([
        (
          facet as unknown as {
            __dxCall(
              method: string,
              args: unknown,
              info: ObjectCallInfo,
            ): Promise<unknown>;
          }
        ).__dxCall(entry.method, entry.args ?? null, info),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new TimedOut()), limit);
        }),
      ]);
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
      await this.#count(install.pluginId, entry, Date.now() - started, facet);
    }
  }

  /** Counts the entry; at most once an hour, reports to the install's host. */
  async #count(
    installId: string,
    entry: ObjectEntry,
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
  }

  /**
   * The install was updated: stop the facet if it runs older code, so the
   * next entry mounts the new version over the same data.
   */
  async refresh(activation: number) {
    await refreshFacet(this.#dependencies.state, activation);
  }

  /** The install or the instance was removed: delete everything. */
  async destroy() {
    deleteFacet(this.#dependencies.state);
    await this.#dependencies.state.storage.deleteAlarm();
    await this.#dependencies.state.storage.deleteAll();
  }
}

class TimedOut extends Error {}
