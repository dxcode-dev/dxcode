import type { Principal } from "@dx/domain";
import type { PlainRefusal, WebOperationName } from "@dxcode/plugin-api";
import { Effect } from "effect";
import { authorizeThreadRequest } from "../../auth/authorize-thread.js";
import { installRunsInThread } from "../services/installs.js";
import type { PluginInstallRecord } from "../worker-host/host.js";
import { findOwnerCodePluginInstall } from "../worker-host/resolve.js";
import type { ObjectSocketEntry } from "./host.js";

/**
 * Who may enter an instance when a person causes the entry: a screen's
 * call (runtime `"web"`) or a socket (wiki/plugin-objects-design.md, "Who
 * may enter an instance"). `admitCaller` is the one check, a pure function
 * over facts the routes read; the host is reached for a person only with
 * the `CallerAdmission` it makes, or the `AdmittedCaller` made from one.
 * Ways it could fail:
 * - a screen creates an `install` instance, so a member's devtools fill the
 *   install's instance guard (`Incident "x1"` to `"x10000"`);
 * - an `install` object reached by someone the install does not run for,
 *   such as a View member of another person's shared Thread reading that
 *   person's personal install's data;
 * - a `server` object reached by a person at all;
 * - a `thread` object reached for a Thread the viewer cannot open, a Thread
 *   the install does not run in, or another Thread than a panel's own;
 * - a View-only viewer calls a writing method or holds a socket, whose
 *   frames pass no check;
 * - the socket route and the screen route answer the same entry with
 *   different refusals.
 */

declare const admitted: unique symbol;

/** A viewer's access to a Thread, as authorizeThreadRequest answers it. */
export type ThreadAccess = "owner" | "contribute" | "view";

/** What a person's entry is: a socket, or a call of one method. */
export type PersonEntry =
  | { readonly kind: "socket" }
  | { readonly kind: "call"; readonly method: string };

/** What the routes read before the check; the check reads nothing. */
export interface CallerFacts {
  readonly userId: string;
  /** The install is the viewer's own or their workspace's. */
  readonly runsForViewer: boolean;
  /**
   * The route's Thread, in a Thread form, with the viewer's access to it;
   * `access` undefined when they cannot open it.
   */
  readonly route?: {
    readonly id: string;
    readonly access: ThreadAccess | undefined;
  };
  /** A `thread` object's: the install runs in the Thread it is named for. */
  readonly runsInNamedThread: boolean;
  /** The instance has its `plugin_object` row already. */
  readonly exists: boolean;
}

/** The object as its manifest declares it, as far as the check reads it. */
export interface DeclaredAccess {
  readonly access: "thread" | "install" | "server";
  readonly methods: ReadonlyArray<{
    readonly name: string;
    readonly web?: boolean;
    readonly writes?: boolean;
  }>;
}

/** A person's entry `admitCaller` let through; nothing else makes one. */
export interface CallerAdmission {
  readonly [admitted]: true;
  readonly userId: string;
  /** The entry records the instance first (only a `thread` object). */
  readonly creates: boolean;
  /** The Thread the entry is for, and whether the viewer only views it. */
  readonly thread: { readonly id: string; readonly readOnly: boolean } | null;
}

/** The viewer, as an object's class reads them: data, never authority. */
export interface ObjectCaller {
  /** An opaque id dx resolves; the plugin cannot forge it. */
  readonly ref: string;
  readonly name: string;
  readonly handle?: string;
}

/** The viewer of an admitted entry, as the host hands them to the class. */
export type AdmittedCaller = ObjectCaller & { readonly [admitted]: true };

export type Admitted =
  | { readonly ok: true; readonly admission: CallerAdmission }
  | {
      readonly ok: false;
      readonly refused: PlainRefusal;
      readonly message: string;
    };

const no = (refused: PlainRefusal, message: string): Admitted => ({
  ok: false,
  refused,
  message,
});

/**
 * The check, in order: the route's Thread opens for the viewer; a `server`
 * object takes no person; a call names a `web: true` method; an `install`
 * object runs for the viewer and exists already; a `thread` object is
 * reached only from its own Thread's form of the route (a panel in that
 * Thread, which the viewer opened) and only in a Thread the install runs
 * in; a View-only viewer neither writes nor holds a socket.
 */
export const admitCaller = (
  declared: DeclaredAccess,
  facts: CallerFacts,
  object: string,
  name: string,
  entry: PersonEntry,
): Admitted => {
  const { route } = facts;
  if (route !== undefined && route.access === undefined)
    return no("thread_not_found", "No Thread you can open has that id.");
  if (declared.access === "server")
    return no(
      "not_granted",
      `${object} is reached only by the plugin's own code, never by a person.`,
    );
  const method =
    entry.kind === "call"
      ? declared.methods.find(({ name: listed }) => listed === entry.method)
      : undefined;
  if (entry.kind === "call" && method?.web !== true)
    return no(
      "not_granted",
      `${object} lists no method ${entry.method} a screen may call; a screen calls only methods marked web: true.`,
    );
  let thread: CallerAdmission["thread"] = null;
  if (declared.access === "install") {
    // Saying nothing of an install that does not run for the viewer.
    if (!facts.runsForViewer || !facts.exists)
      return no(
        "not_found",
        `There is no ${object} named ${name} for you; the plugin's own code creates them.`,
      );
    if (route !== undefined)
      thread = { id: route.id, readOnly: route.access === "view" };
  } else {
    if (route === undefined || name !== route.id)
      return no(
        "thread_not_found",
        `${object} "${name}" is reached only from a panel in that Thread.`,
      );
    if (!facts.runsInNamedThread)
      return no(
        "thread_not_found",
        `The plugin does not run in ${name}, so it keeps no ${object} for it.`,
      );
    thread = { id: name, readOnly: route.access === "view" };
  }
  if (thread?.readOnly === true) {
    if (entry.kind === "socket")
      return no(
        "read_only",
        "You can view this Thread, so its plugins' sockets stay closed to you; ask its owner for Contribute access.",
      );
    if (method?.writes === true)
      return no(
        "read_only",
        `${object}.${entry.kind === "call" ? entry.method : ""} changes the instance, and this Thread is shared with you for viewing only.`,
      );
  }
  return {
    ok: true,
    admission: {
      userId: facts.userId,
      creates: !facts.exists,
      thread,
    } as CallerAdmission,
  };
};

/**
 * The viewer's access to a Thread through authorizeThreadRequest (owned,
 * shared, a Space's, workspace-visible), or undefined when they cannot
 * open it. A Thread in a deleted Project stays readable, so every viewer
 * reaches it as View only.
 */
const threadAccessOf = async (
  db: D1Database,
  principal: Principal,
  threadId: string,
): Promise<ThreadAccess | undefined> => {
  const result = await Effect.runPromise(
    authorizeThreadRequest(threadId, principal, db),
  );
  if (!result.authorized) return undefined;
  const projectDeleted = await db
    .prepare(
      `SELECT 1 AS gone FROM threads
         JOIN projects ON projects.id = threads.project_id
        WHERE threads.id = ?1 AND projects.deleted_at IS NOT NULL`,
    )
    .bind(threadId)
    .first<number>("gone");
  return projectDeleted === 1 ? "view" : (result.access ?? "owner");
};

/**
 * The person behind an entry, as a route found them: their principal,
 * whether the install runs for them, and the route's Thread in a Thread
 * form (one they can open; the route refuses one they cannot).
 */
export interface PersonViewer {
  readonly principal: Principal;
  readonly runsForViewer: boolean;
  readonly route?: { readonly id: string; readonly access: ThreadAccess };
}

/**
 * How each operation a screen may call is admitted once its install is
 * found. Every operation in `WebOperationName` is listed, so one added to
 * the web set fails to compile until it decides.
 * - `object`: `objects.call`, admitted per object by `admitCaller` (an
 *   `install` object needs the install to run for the viewer; a `thread`
 *   object only that it runs in the panel's Thread).
 * - `reads`: answers what the install shows and changes nothing.
 * - `may-write`: runs one of the plugin's own functions, which declares no
 *   `writes` and may change anything its grants allow.
 */
const SCREEN_OPERATIONS: Record<
  WebOperationName,
  "object" | "reads" | "may-write"
> = {
  "objects.call": "object",
  "views.get": "reads",
  "exports.call": "may-write",
  // A person's upload, dispatched by the install's files route (which a
  // read-only viewer never reaches); the screen call route refuses it.
  "files.upload": "may-write",
};

export type ScreenAdmitted =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly refused: PlainRefusal;
      readonly message: string;
    };

/**
 * A screen's operation, once `personInstall` found the install. Outside
 * `objects.call`, the install must run for the viewer: in a Thread's form
 * of the route the install is the Thread's (its owner's), and a person the
 * Thread is shared with must not reach the owner's personal install
 * through it (`not_found`, saying nothing of that install). A viewer who
 * only views the route's Thread runs none of the plugin's functions
 * (`exports.call`, `read_only`): a function declares no `writes`, so it may
 * change anything, as a socket's frames may.
 */
export const admitScreenOperation = (
  viewer: Pick<PersonViewer, "runsForViewer" | "route">,
  operation: WebOperationName,
): ScreenAdmitted => {
  const kind = SCREEN_OPERATIONS[operation];
  if (kind === "object") return { ok: true };
  if (!viewer.runsForViewer)
    return {
      ok: false,
      refused: "not_found",
      message:
        "No plugin installed for you here has that id. It may be off or removed.",
    };
  if (kind === "may-write" && viewer.route?.access === "view")
    return {
      ok: false,
      refused: "read_only",
      message:
        "You can view this Thread, so its plugins' functions stay closed to you; ask its owner for Contribute access.",
    };
  return { ok: true };
};

/** An install a person's screen or socket may name: not a repository's or a draft. */
const reachable = (install: PluginInstallRecord | undefined, id: string) =>
  install !== undefined &&
  install.pluginId === id &&
  install.scope !== "repository" &&
  install.draft === undefined
    ? install
    : undefined;

/**
 * The install a person's entry names, and the viewer as `admitPerson`
 * takes them, for both routes. The page form reaches the viewer's own and
 * their workspaces' installs. The Thread form first needs a Thread the
 * viewer can open, then reaches the installs that run in it (its owner's),
 * and says whether the install also runs for the viewer, which an
 * `install` object needs. `thread` when the route's Thread does not open
 * for the viewer (`thread_not_found`, before any install is looked for);
 * undefined, said as `not_found`, when no install matches.
 */
export const personInstall = async (
  /** The installs that run in a Thread (`resolveThreadCodePlugins`). */
  threadInstalls: (
    threadId: string,
  ) => Promise<ReadonlyArray<PluginInstallRecord>>,
  db: D1Database,
  principal: Principal,
  installId: string,
  routeThread: string | undefined,
): Promise<
  | { readonly install: PluginInstallRecord; readonly viewer: PersonViewer }
  | "thread"
  | undefined
> => {
  const own = reachable(
    await findOwnerCodePluginInstall(db, principal.userId, installId),
    installId,
  );
  if (routeThread === undefined)
    return own === undefined
      ? undefined
      : { install: own, viewer: { principal, runsForViewer: true } };
  const access = await threadAccessOf(db, principal, routeThread);
  if (access === undefined) return "thread";
  const install = (await threadInstalls(routeThread)).find(
    (candidate) => reachable(candidate, installId) !== undefined,
  );
  return install === undefined
    ? undefined
    : {
        install,
        viewer: {
          principal,
          runsForViewer: own !== undefined,
          route: { id: routeThread, access },
        },
      };
};

/**
 * Reads the facts and runs `admitCaller`: the one way the socket route and
 * the `"web"` path admit a person.
 */
export const admitPerson = async (
  db: D1Database,
  viewer: PersonViewer,
  installId: string,
  declared: DeclaredAccess,
  input: { readonly object: string; readonly name: string },
  exists: boolean,
  entry: PersonEntry,
): Promise<Admitted> =>
  admitCaller(
    declared,
    {
      userId: viewer.principal.userId,
      runsForViewer: viewer.runsForViewer,
      ...(viewer.route === undefined ? {} : { route: viewer.route }),
      exists,
      // Only a `thread` object in its own Thread's form needs the read.
      runsInNamedThread:
        declared.access === "thread" &&
        viewer.route?.id === input.name &&
        (await installRunsInThread(db, installId, input.name)),
    },
    input.object,
    input.name,
    entry,
  );

/** At most this many characters of a viewer's name reach the class. */
const CALLER_NAME_CHARS = 200;

/**
 * The viewer of an admitted entry, `{ ref, name, handle }`: their handle
 * lowercased and left out when they have none, their name clipped so a
 * socket's attachment stays inside the host's size.
 */
export const callerFor = async (
  db: D1Database,
  admission: CallerAdmission,
): Promise<AdmittedCaller> => {
  const row = await db
    .prepare(
      `SELECT "user".name AS name, lower(account.username) AS handle
         FROM "user"
         LEFT JOIN personal_account AS account ON account.user_id = "user".id
        WHERE "user".id = ?1`,
    )
    .bind(admission.userId)
    .first<{ name: string | null; handle: string | null }>();
  return {
    ref: admission.userId,
    name: (row?.name ?? "").slice(0, CALLER_NAME_CHARS),
    ...(row?.handle == null ? {} : { handle: row.handle }),
  } as AdmittedCaller;
};

const isText = (value: unknown): value is string => typeof value === "string";

/**
 * A person's socket entry, as Core's socket route wrote it into the header
 * it hands the instance's host (`OBJECT_SOCKET_ENTRY_HEADER`): parsed and
 * checked here, the `AdmittedCaller` brand's owner, so no other file casts
 * JSON to it. Undefined for anything malformed (not URI-encoded JSON, a
 * field missing or of the wrong type, a negative or fractional
 * activation), and only the fields the entry has are kept.
 */
export const socketEntryFrom = (
  header: string,
): ObjectSocketEntry | undefined => {
  let raw: unknown;
  try {
    raw = JSON.parse(decodeURIComponent(header));
  } catch {
    return undefined;
  }
  if (typeof raw !== "object" || raw === null) return undefined;
  const entry = raw as Record<string, unknown>;
  const caller = entry.caller as Record<string, unknown> | null | undefined;
  if (
    !isText(entry.installId) ||
    !isText(entry.integrity) ||
    !Number.isSafeInteger(entry.activation) ||
    (entry.activation as number) < 0 ||
    !isText(entry.object) ||
    !isText(entry.name) ||
    !isText(entry.createdAt) ||
    !(entry.thread === null || isText(entry.thread)) ||
    typeof caller !== "object" ||
    caller === null ||
    !isText(caller.ref) ||
    !isText(caller.name) ||
    !(caller.handle === undefined || isText(caller.handle))
  )
    return undefined;
  return {
    installId: entry.installId,
    integrity: entry.integrity,
    activation: entry.activation as number,
    object: entry.object,
    name: entry.name,
    createdAt: entry.createdAt,
    caller: {
      ref: caller.ref,
      name: caller.name,
      ...(isText(caller.handle) ? { handle: caller.handle } : {}),
    } as AdmittedCaller,
    thread: entry.thread,
  };
};
