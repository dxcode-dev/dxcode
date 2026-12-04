import type { UserId } from "@dx/domain";
import type { Bindings } from "../../http/types.js";
import { callPluginService } from "../services/call.js";
import type { PluginInstallRecord } from "../worker-host/host.js";
import { TOOL_TIMEOUT_MS } from "../worker-host/runtime.js";
import { callPluginExport } from "../worker-host/worker.js";

/**
 * Runs one of a plugin's functions for a person in the browser: a data
 * view's `call` button, and `exports.call` from a screen, the same way
 * (wiki/plugin-screens-design.md, "How a screen calls dx"). The function is
 * an export its code `expose`s, or, for a plugin with a program, its
 * program's `POST /calls/<fn>` when the code exports no such name.
 *
 * Example: Priya presses Acknowledge; `incident_action({ id: "inc_9" })`
 * runs with Priya as the call's owner, so `ctx.caller.userId` is hers.
 */

export interface ViewFunctionCall {
  readonly db: D1Database;
  readonly bindings: Bindings;
  readonly install: PluginInstallRecord;
  readonly fn: string;
  readonly args: unknown;
  /** Whom the call runs as: the viewer on a page, a Thread's owner in one. */
  readonly ownerUserId: string;
  /** The member whose click started it, when not the owner. */
  readonly actorUserId?: string;
  readonly threadId?: string;
  readonly requestId?: string;
  readonly waitUntil?: (promise: Promise<unknown>) => void;
}

export type ViewFunctionAnswer =
  | { readonly ok: true; readonly value: unknown }
  | {
      readonly ok: false;
      /** `not-exported`: neither the code nor a program offers `fn`. */
      readonly code: "not-exported" | "failed";
      readonly message: string;
      /** What the log and audit record: the program's code, or the error. */
      readonly reason?: string;
      readonly runtime?: "service";
    };

/** Whether `fn` is one the plugin offers, and where it runs. */
export const viewFunctionOf = (
  install: PluginInstallRecord,
  fn: string,
): "export" | "service" | undefined => {
  if ((install.code.exports ?? []).some(({ name }) => name === fn))
    return "export";
  return (install.code as { readonly service?: unknown }).service !== undefined
    ? "service"
    : undefined;
};

/** The sentence for a function the plugin does not offer. */
export const notExportedMessage = (install: PluginInstallRecord, fn: string) =>
  `${install.name} does not expose ${fn}; its manifest's exports lists ${(install.code.exports ?? []).map(({ name }) => name).join(", ") || "nothing"}.`;

export const runViewFunction = async (
  call: ViewFunctionCall,
): Promise<ViewFunctionAnswer> => {
  const { db, bindings, install, fn } = call;
  const where = viewFunctionOf(install, fn);
  if (where === undefined)
    return {
      ok: false,
      code: "not-exported",
      message: notExportedMessage(install, fn),
    };
  if (where === "service") {
    const served = await callPluginService(bindings, {
      install,
      kind: "call",
      name: fn,
      args: call.args ?? {},
      actorUserId: call.actorUserId ?? call.ownerUserId,
      ...(call.threadId === undefined ? {} : { threadId: call.threadId }),
    });
    return served.ok
      ? { ok: true, value: served.value }
      : {
          ok: false,
          code: "failed",
          message: served.message,
          reason: served.code,
          runtime: "service",
        };
  }
  try {
    return {
      ok: true,
      value: await callPluginExport(
        {
          db,
          bindings,
          install,
          ...(call.threadId === undefined ? {} : { threadId: call.threadId }),
          ownerUserId: call.ownerUserId as UserId,
          // The person's own click: `ctx.caller.role` is theirs.
          personActed: true,
          ...(call.actorUserId === undefined
            ? {}
            : { actorUserId: call.actorUserId }),
          ...(call.requestId === undefined
            ? {}
            : { requestId: call.requestId }),
          ...(call.waitUntil === undefined
            ? {}
            : { waitUntil: call.waitUntil }),
        },
        fn,
        call.args ?? {},
        TOOL_TIMEOUT_MS,
      ),
    };
  } catch (error) {
    const reason =
      error instanceof Error ? error.message.slice(0, 300) : "unknown";
    return { ok: false, code: "failed", message: reason, reason };
  }
};
