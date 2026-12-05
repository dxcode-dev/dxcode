import { limitRefusal, PLUGIN_LIMITS } from "@dxcode/plugin-api/limits";
import { guard, guardHint } from "../guards.js";
import type { PluginInstallRecord } from "../worker-host/host.js";
import {
  installRunsInThread,
  loadRunningInstall,
} from "../services/installs.js";
import { auditObject } from "./audit.js";
import { refused } from "../worker-host/refusal.js";
import { deploymentRunsObjects, type ObjectBindings } from "./capability.js";
import type { ObjectAnswer } from "./host.js";

/**
 * `objects.call`, `objects.list`, and `objects.delete`'s bindings
 * (wiki/plugin-objects-design.md): each reaches only the calling install's
 * own objects, named `<install>:<object>:<instance>` from the call's own
 * install, never from anything the plugin passes. This module alone writes
 * `plugin_object` (the architecture check `owned-table-writes`).
 */

const LIMITS = PLUGIN_LIMITS["objects.call"];
const LIST = PLUGIN_LIMITS["objects.list"];

/** The host of one instance: its name comes from the install, never input. */
export const hostName = (
  install: Pick<PluginInstallRecord, "pluginId">,
  object: string,
  name: string,
) => `${install.pluginId}:${object}:${name}`;

const hostOf = (
  bindings: ObjectBindings,
  install: PluginInstallRecord,
  object: string,
  name: string,
) => {
  const namespace = bindings.PLUGIN_OBJECT_HOST;
  if (namespace === undefined)
    throw refused(
      "unavailable",
      "This deployment has no plugin object host (PLUGIN_OBJECT_HOST).",
    );
  return namespace.get(namespace.idFromName(hostName(install, object, name)));
};

/** Refuses a plugin nobody installed, and a deployment that runs no objects. */
const objectsReachable = (
  bindings: ObjectBindings,
  install: PluginInstallRecord,
) => {
  if (install.scope === "repository" || install.draft !== undefined)
    throw refused(
      "wrong_context",
      "Only an installed plugin has objects: a repository's or a draft's plugin is installed for no workspace or person.",
    );
  if (!deploymentRunsObjects(bindings))
    throw refused(
      "unavailable",
      "dx does not run plugin objects on this deployment yet.",
    );
};

/** The declared object, refused for a plugin nobody installed or that declares none. */
const declaredObject = (
  bindings: ObjectBindings,
  install: PluginInstallRecord,
  object: string,
) => {
  objectsReachable(bindings, install);
  const declared = (install.code.objects ?? []).find(
    ({ name }) => name === object,
  );
  if (declared === undefined)
    throw refused(
      "not_found",
      `${install.name} declares no object ${object}; its manifest declares ${(install.code.objects ?? []).map(({ name }) => name).join(", ") || "none"}.`,
    );
  return declared;
};

/**
 * The instance's state, in one round trip: the install's activation and the
 * integrity of the code that activation runs, and whether the instance is
 * known. The instance guard is the insert's own (`recordInstance`).
 */
const objectState = async (
  db: D1Database,
  install: PluginInstallRecord,
  object: string,
  name: string,
) => {
  const row = await db
    .prepare(
      `SELECT plugin.activation AS activation, version.integrity AS integrity,
              EXISTS (SELECT 1 FROM plugin_object
                       WHERE plugin_id = ?1 AND object = ?2 AND name = ?3) AS known
         FROM trusted_plugin AS plugin
         JOIN trusted_plugin_version AS version
           ON version.plugin_id = plugin.id
          AND version.version = plugin.active_version
        WHERE plugin.id = ?1 AND plugin.removed_at IS NULL`,
    )
    .bind(install.pluginId, object, name)
    .first<{
      activation: number;
      integrity: string;
      known: number;
    }>();
  return row ?? undefined;
};

/**
 * Records a new instance while the install is not removed and holds fewer
 * than the guard's instances. A Thread deleted between the check and this
 * write is destroyed by the minute sweep (sweep.ts).
 */
const recordInstance = async (
  db: D1Database,
  install: PluginInstallRecord,
  input: { readonly object: string; readonly name: string },
  threadId: string | null,
  activation: number,
  most: number,
) => {
  const { meta } = await db
    .prepare(
      `INSERT INTO plugin_object
         (plugin_id, object, name, thread_id, created_at, activation)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6
         FROM trusted_plugin AS plugin
        WHERE plugin.id = ?1 AND plugin.removed_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM plugin_object
                           WHERE plugin_id = ?1 AND object = ?2 AND name = ?3)
          AND (SELECT count(*) FROM plugin_object WHERE plugin_id = ?1) < ?7`,
    )
    .bind(
      install.pluginId,
      input.object,
      input.name,
      threadId,
      new Date().toISOString(),
      activation,
      most,
    )
    .run();
  return meta.changes > 0;
};

const limitReached = (most: ReturnType<typeof guard>) =>
  refused(
    limitRefusal(
      "limit_reached",
      most,
      (limit) =>
        `This install holds ${limit} object instances, the most it may ${guardHint("objects.instancesPerInstall")}`,
    ),
  );

/**
 * The install as it runs now, for a call that loaded an older version: the
 * running install's code over the caller's record, or undefined when it no
 * longer runs.
 */
const reloaded = async (db: D1Database, install: PluginInstallRecord) => {
  const running = await loadRunningInstall(db, install.pluginId);
  return running === undefined
    ? undefined
    : {
        ...install,
        version: running.version,
        integrity: running.integrity,
        code: running.code,
      };
};

/**
 * Records a new instance, before its host is entered: refused for a
 * `thread` object named for a Thread the install does not run in, and when
 * the install holds the most instances. The host mounts no facet without a
 * row the sweep can destroy.
 */
const admitInstance = async (
  db: D1Database,
  install: PluginInstallRecord,
  declared: { readonly access: "thread" | "install" | "server" },
  input: { readonly object: string; readonly name: string },
  activation: number,
  most: ReturnType<typeof guard>,
) => {
  if (
    declared.access === "thread" &&
    !(await installRunsInThread(db, install.pluginId, input.name))
  )
    throw refused(
      "thread_not_found",
      `${input.name} is not a Thread this install runs in, so ${install.name} keeps no ${input.object} named for it.`,
    );
  const created = await recordInstance(
    db,
    install,
    input,
    declared.access === "thread" ? input.name : null,
    activation,
    most,
  );
  if (created) {
    await auditObject(db, install, {
      action: "create",
      object: input.object,
      name: input.name,
      outcome: "success",
      detail: { activation },
    });
    return;
  }
  // Not written: another call wrote it first, the install was removed, or
  // the install holds the most instances.
  const again = await objectState(db, install, input.object, input.name);
  if (again === undefined)
    throw refused("unavailable", `${install.name} was removed.`);
  if (again.known !== 1) throw limitReached(most);
};

export const callObject = async (
  bindings: ObjectBindings,
  db: D1Database,
  install: PluginInstallRecord,
  input: {
    readonly object: string;
    readonly name: string;
    readonly method: string;
    readonly args: unknown;
  },
): Promise<unknown> => {
  if (
    new TextEncoder().encode(JSON.stringify(input.args ?? null)).byteLength >
    LIMITS.argsBytes
  )
    throw refused(
      limitRefusal(
        "too_large",
        LIMITS.argsBytes,
        (most) =>
          `An object call's arguments are at most ${most} bytes of JSON.`,
      ),
    );
  const most = guard(bindings, "objects.instancesPerInstall");
  // A call that loaded an older version than the install runs now is
  // retried once on the running version (the design's "busy, then reload
  // the install and retry once"), so old code never mounts under a newer
  // activation.
  let current = install;
  for (const last of [false, true]) {
    const declared = declaredObject(bindings, current, input.object);
    const state = await objectState(db, current, input.object, input.name);
    if (state === undefined)
      throw refused("unavailable", `${install.name} was removed.`);
    const stale = state.integrity !== current.integrity;
    if (!stale) {
      if (state.known !== 1)
        await admitInstance(
          db,
          current,
          declared,
          input,
          state.activation,
          most,
        );
      const answer: ObjectAnswer = await hostOf(
        bindings,
        current,
        input.object,
        input.name,
      ).call({
        install: current,
        activation: state.activation,
        object: input.object,
        name: input.name,
        method: input.method,
        args: input.args ?? null,
      });
      if ("value" in answer) return answer.value;
      if (answer.refused !== "busy" || last) {
        // A refusal is audited; a call that works writes no row.
        await auditObject(db, current, {
          action: "call",
          object: input.object,
          name: input.name,
          outcome: answer.refused === "call_failed" ? "failed" : "rejected",
          detail: { method: input.method, refused: answer.refused },
        });
        throw refused(answer.refused, answer.message);
      }
    } else if (last)
      throw refused(
        "busy",
        `${install.name} was updated while this call ran; call again.`,
      );
    const next = await reloaded(db, current);
    if (next === undefined)
      throw refused(
        "unavailable",
        `${install.name} no longer runs: it was turned off, removed, or waits for something it needs.`,
      );
    current = next;
  }
  throw refused(
    "busy",
    `${install.name} was updated while this call ran; call again.`,
  );
};

export const listObjects = async (
  bindings: ObjectBindings,
  db: D1Database,
  install: PluginInstallRecord,
  input: {
    readonly object: string;
    readonly prefix: string | undefined;
    readonly cursor: string | undefined;
  },
) => {
  // An update that dropped the class leaves its instances listable and
  // deletable until the plugin is removed ("Loading and versions").
  objectsReachable(bindings, install);
  const prefix = input.prefix ?? "";
  const { results } = await db
    .prepare(
      `SELECT name, created_at FROM plugin_object
        WHERE plugin_id = ?1 AND object = ?2 AND name > ?3
          AND substr(name, 1, length(?4)) = ?4
        ORDER BY name LIMIT ?5`,
    )
    .bind(
      install.pluginId,
      input.object,
      input.cursor ?? "",
      prefix,
      LIST.instances + 1,
    )
    .all<{ name: string; created_at: string }>();
  // One row past the page, read only to know that another page follows.
  const page = results.slice(0, LIST.instances);
  const more = results.slice(LIST.instances).length > 0;
  return {
    instances: page.map(({ name, created_at }) => ({
      name,
      createdAt: created_at,
    })),
    ...(more ? { cursor: page.at(-1)?.name ?? "" } : {}),
  };
};

export const deleteObject = async (
  bindings: ObjectBindings,
  db: D1Database,
  install: PluginInstallRecord,
  input: { readonly object: string; readonly name: string },
) => {
  // An update that dropped the class leaves its instances listable and
  // deletable until the plugin is removed ("Loading and versions").
  objectsReachable(bindings, install);
  // Only an instance with a row: its object was a declared identifier when
  // it was created, so no other text (such as "Room:a" for Room "a:b")
  // reaches a host, and a name never created starts no host.
  const known = await db
    .prepare(
      "SELECT 1 AS known FROM plugin_object WHERE plugin_id = ?1 AND object = ?2 AND name = ?3",
    )
    .bind(install.pluginId, input.object, input.name)
    .first<{ known: number }>();
  if (known === null) return { deleted: false };
  await hostOf(bindings, install, input.object, input.name).destroy();
  const { meta } = await db
    .prepare(
      "DELETE FROM plugin_object WHERE plugin_id = ?1 AND object = ?2 AND name = ?3",
    )
    .bind(install.pluginId, input.object, input.name)
    .run();
  if (meta.changes > 0)
    await auditObject(db, install, {
      action: "destroy",
      object: input.object,
      name: input.name,
      outcome: "success",
      detail: { reason: "objects.delete" },
    });
  return { deleted: meta.changes > 0 };
};

// ─── An object instance's timers ───────────────────────────────────────────

/** The instance a timer belongs to: `object` and `name` go together. */
const timerInstance = (
  bindings: ObjectBindings,
  install: PluginInstallRecord,
  input: { readonly object: string; readonly name: string },
) => {
  if (input.name === "")
    throw refused(
      "bad_input",
      "A timer of an object names its instance: object and name go together.",
    );
  return declaredObject(bindings, install, input.object);
};

/**
 * `timers.set` with `object` and `name` (wiki/plugin-objects-design.md,
 * "Timers"): the instance's host keeps the timer and fires its class's
 * `onTimer`. The instance's first timer creates it, as a first call does.
 */
export const setObjectTimer = async (
  bindings: ObjectBindings,
  db: D1Database,
  install: PluginInstallRecord,
  input: {
    readonly object: string;
    readonly name: string;
    readonly timer: string;
    readonly at: number;
    readonly data: unknown;
  },
  now = Date.now(),
): Promise<{ readonly replaced: boolean }> => {
  const declared = timerInstance(bindings, install, input);
  const { checkedTimer } = await import("../timers/client.js");
  const dataJson = checkedTimer(bindings, input, now);
  const state = await objectState(db, install, input.object, input.name);
  if (state === undefined)
    throw refused("unavailable", `${install.name} was removed.`);
  if (state.known !== 1)
    await admitInstance(
      db,
      install,
      declared,
      input,
      state.activation,
      guard(bindings, "objects.instancesPerInstall"),
    );
  const result = await hostOf(
    bindings,
    install,
    input.object,
    input.name,
  ).setTimer(
    { installId: install.pluginId, object: input.object, name: input.name },
    { timer: input.timer, at: input.at, dataJson },
    {
      perInstall: guard(bindings, "timers.perObject"),
      failedKept: guard(bindings, "timers.failedKept"),
    },
  );
  if (result.ok) return { replaced: result.replaced };
  const limit = guard(bindings, result.guard);
  throw refused(
    limitRefusal("limit_reached", limit, (most) =>
      result.guard === "timers.failedKept"
        ? `${input.object} "${input.name}" keeps ${most} failed timers, the most it may; read them with timers.list and cancel the ones it has handled before setting a new one ${guardHint(result.guard)}`
        : `${input.object} "${input.name}" holds ${most} pending timers, the most it may ${guardHint(result.guard)}`,
    ),
  );
};

/** `timers.cancel` with `object` and `name`; an instance never created has none. */
export const cancelObjectTimer = async (
  bindings: ObjectBindings,
  db: D1Database,
  install: PluginInstallRecord,
  input: {
    readonly object: string;
    readonly name: string;
    readonly timer: string;
  },
): Promise<{ readonly cancelled: boolean }> => {
  timerInstance(bindings, install, input);
  const state = await objectState(db, install, input.object, input.name);
  if (state?.known !== 1) return { cancelled: false };
  return hostOf(bindings, install, input.object, input.name).cancelTimer(
    input.timer,
  );
};

/** `timers.list` with `object` and `name`; an instance never created has none. */
export const listObjectTimers = async (
  bindings: ObjectBindings,
  db: D1Database,
  install: PluginInstallRecord,
  input: {
    readonly object: string;
    readonly name: string;
    readonly state: "pending" | "failed" | undefined;
  },
) => {
  timerInstance(bindings, install, input);
  const state = await objectState(db, install, input.object, input.name);
  if (state?.known !== 1) return { timers: [], total: 0 };
  return hostOf(bindings, install, input.object, input.name).listTimers(
    input.state,
  );
};
