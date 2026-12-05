import { limitRefusal, PLUGIN_LIMITS } from "@dxcode/plugin-api/limits";
import type { Bindings } from "../../http/types.js";
import { guard, guardHint } from "../guards.js";
import { durableNamespace } from "../hosts/durable/client.js";
import type { PluginInstallRecord } from "../worker-host/host.js";
import { refused } from "../worker-host/refusal.js";
import type { TimerList } from "./object-timers.js";

/**
 * `timers.set`, `timers.cancel`, and `timers.list`'s bindings
 * (wiki/plugin-objects-design.md, "Timers without an object"): each reaches
 * the calling install's own Durable Object, named by its install id, and no
 * other. The checks a refusal needs happen here, in the Worker; the object
 * keeps the timers and answers which guard refused one.
 */

const LIMITS = PLUGIN_LIMITS["timers.set"];
const DAY_MS = 86_400_000;

/** The calling install's object; refused for a plugin nobody installed. */
/** What the bindings read: the object host and the operator's guards. */
type TimerBindings = Pick<Bindings, "PLUGIN_DURABLE_HOST" | "DX_PLUGIN_GUARDS">;

const objectOf = (bindings: TimerBindings, install: PluginInstallRecord) => {
  if (install.scope === "repository" || install.draft !== undefined)
    throw refused(
      "wrong_context",
      "Only an installed plugin has timers: a repository's or a draft's plugin is installed for no workspace or person.",
    );
  // The grant also comes from declaring objects, whose timers fire their
  // class's onTimer; an install timer needs `timer.fired` to be heard.
  if (!install.code.permissions.hooks.includes("timer.fired"))
    throw refused(
      "not_granted",
      `${install.name} lists no timer.fired in permissions.hooks, so nothing would hear an install timer; set a timer on one of its objects with object and name instead.`,
    );
  const namespace = durableNamespace(bindings);
  if (namespace === undefined)
    throw refused(
      "unavailable",
      "This deployment has no Durable Object host for plugins (PLUGIN_DURABLE_HOST), so plugins have no timers here.",
    );
  return namespace.get(namespace.idFromName(install.pluginId));
};

/**
 * Records an install's object for the sweep: a new row, marked as having no
 * listener open (the listener sweep reopens it if the install declares
 * one), or a row a removal already destroyed made live again, which the
 * sweep destroys again if the install is gone. A live row is left as it
 * is, so a `timers.set` on it writes nothing to D1.
 */
export const objectRowStatement = (
  db: D1Database,
  installId: string,
  now: number,
) =>
  db
    .prepare(
      `INSERT INTO plugin_durable_object
         (name, install_id, thread_id, created_at, purged_at)
       VALUES (?1, ?1, NULL, ?2, ?2)
       ON CONFLICT (name) DO UPDATE SET destroyed_at = NULL
        WHERE destroyed_at IS NOT NULL`,
    )
    .bind(installId, new Date(now).toISOString());

/**
 * A timer's `at` and `data`, checked as every timer's are, an install's or
 * an object instance's (plugins/objects/timers-client.ts): its JSON data.
 */
export const checkedTimer = (
  bindings: Pick<Bindings, "DX_PLUGIN_GUARDS">,
  input: { readonly at: number; readonly data: unknown },
  now: number,
) => {
  if (!Number.isFinite(input.at))
    throw refused(
      "bad_input",
      "A timer's at is a time in milliseconds since 1970.",
    );
  const maxAheadDays = guard(bindings, "timers.maxAheadDays");
  if (input.at - now > maxAheadDays * DAY_MS)
    throw refused(
      limitRefusal(
        "limit_reached",
        maxAheadDays,
        (most) =>
          `A timer is set at most ${most} days ahead ${guardHint("timers.maxAheadDays")} Was at in seconds rather than milliseconds?`,
      ),
    );
  const dataJson = JSON.stringify(input.data ?? null);
  if (new TextEncoder().encode(dataJson).byteLength > LIMITS.dataBytes)
    throw refused(
      limitRefusal(
        "too_large",
        LIMITS.dataBytes,
        (most) =>
          `A timer's data is at most ${most} bytes of JSON; keep more in storage and name it in data.`,
      ),
    );
  return dataJson;
};

export const setInstallTimer = async (
  bindings: TimerBindings,
  db: D1Database,
  install: PluginInstallRecord,
  input: {
    readonly timer: string;
    readonly at: number;
    readonly data: unknown;
  },
  now = Date.now(),
): Promise<{ readonly replaced: boolean }> => {
  const object = objectOf(bindings, install);
  const dataJson = checkedTimer(bindings, input, now);
  // The object is recorded before it holds a timer, so removing the install
  // always finds and empties it.
  await objectRowStatement(db, install.pluginId, now).run();
  const result = await object.setTimer(
    install.pluginId,
    { timer: input.timer, at: input.at, dataJson },
    {
      perInstall: guard(bindings, "timers.perInstall"),
      failedKept: guard(bindings, "timers.failedKept"),
    },
  );
  if (!result.ok) {
    const limit = guard(bindings, result.guard);
    throw refused(
      limitRefusal("limit_reached", limit, (most) =>
        result.guard === "timers.perInstall"
          ? `This install holds ${most} pending timers, the most it may ${guardHint(result.guard)}`
          : `This install keeps ${most} failed timers, the most it may; read them with timers.list and cancel the ones it has handled before setting a new one ${guardHint(result.guard)}`,
      ),
    );
  }
  return { replaced: result.replaced };
};

export const cancelInstallTimer = (
  bindings: TimerBindings,
  install: PluginInstallRecord,
  timer: string,
): Promise<{ readonly cancelled: boolean }> =>
  objectOf(bindings, install).cancelTimer(timer);

export const listInstallTimers = (
  bindings: TimerBindings,
  install: PluginInstallRecord,
  state: "pending" | "failed" | undefined,
): Promise<TimerList> => objectOf(bindings, install).listTimers(state);
