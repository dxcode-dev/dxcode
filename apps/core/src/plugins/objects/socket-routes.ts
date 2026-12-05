import { PLUGIN_SCREEN_SOCKET_PROTOCOL_PREFIX } from "@dx/api";
import type { Principal } from "@dx/domain";
import { PLUGIN_REFUSAL_STATUS, type PluginRefusal } from "@dxcode/plugin-api";
import { getLogger } from "@logtape/logtape";
import { Effect, Option } from "effect";
import { type Context, Hono } from "hono";
import { loadAuthenticationRequirements } from "../../auth/requirements.js";
import type { AppEnv } from "../../http/types.js";
import { guard } from "../guards.js";
import type { PluginInstallRecord } from "../worker-host/host.js";
import { PluginRefused, refused } from "../worker-host/refusal.js";
import {
  admitPerson,
  callerFor,
  type PersonViewer,
  personInstall,
} from "./admission.js";
import { auditObject } from "./audit.js";
import { resolveThreadCodePlugins } from "../worker-host/resolve.js";
import {
  admitInstance,
  declaredObject,
  hostOf,
  objectState,
} from "./client.js";
import {
  OBJECT_SOCKET_ENTRY_HEADER,
  OBJECT_SOCKET_REFUSED_HEADER,
  type ObjectSocketEntry,
} from "./host.js";

/**
 * A WebSocket from a person in dx to one instance of a plugin's own object
 * (`PluginObjectSocketEndpoint` and its Thread form,
 * wiki/plugin-objects-design.md, "How calls, HTTP, and WebSockets reach a
 * facet" and "Who may enter an instance"). Core checks, in order:
 *
 * 1. A WebSocket upgrade whose Origin is DX_AUTH_URL's, with the session
 *    from the cookie: no bearer token, API token, or application
 *    credential, and no screen token (`dx-screen.<token>`; see
 *    `screenSocketGrant`). Then the rate seam (`admitSocketOpen`).
 * 2. The install, as `personInstall` finds it for a screen's call too:
 *    the viewer's own or their workspace's, or in the Thread form one that
 *    runs in a Thread the viewer can open (`not_found` otherwise, saying
 *    nothing of other installs).
 * 3. The object's declared `access`, through `admitPerson` as a screen's
 *    call passes it: `server` takes no person; `install`'s instance runs
 *    for the viewer and exists already (a person's entry creates none);
 *    `thread`'s is the route's Thread in the Thread form, one the viewer
 *    may open, and one the install runs in; a View-only viewer holds no
 *    socket (`read_only`).
 * 4. The instance is recorded as a first call records it (`admitInstance`),
 *    so no facet mounts without a `plugin_object` row.
 *
 * The instance's host then accepts the socket itself (host.ts, `socket`),
 * so it hibernates, and hands each event to the class's onSocketOpen,
 * onSocketMessage, onSocketClose, and onSocketError with `socket.caller`
 * (`{ ref, name, handle }` of the viewer, set here, never from the client)
 * and `socket.thread`. The class never sees the request: no cookie, no
 * header the client sent.
 */

const logger = getLogger(["dx", "plugins", "objects", "sockets"]);

/**
 * What a sandboxed screen's socket token grants: the install it names and
 * the person who opened the screen. Screen tokens do not exist yet (step 8
 * issues them from the shell, 15 minutes each); until then no token is
 * valid and a socket that offers one is refused.
 */
export interface ScreenSocketGrant {
  readonly installId: string;
  readonly userId: string;
}

/**
 * The seam a socket rate limit fills. dx has no rate for a route today:
 * plugin rates are declared per operation in the table and counted by the
 * dispatcher (plugins/rates/), and a socket is no operation. Until one is
 * declared, every socket the checks above allow opens.
 */
export const admitSocketOpen = async (
  _userId: string,
  _installId: string,
): Promise<boolean> => true;

/** The seam step 8 fills: verifies `dx-screen.<token>`. */
export const screenSocketGrant = async (
  _token: string,
): Promise<ScreenSocketGrant | undefined> => undefined;

const refuse = (
  context: Context<AppEnv>,
  code: PluginRefusal,
  message: string,
  status: number = PLUGIN_REFUSAL_STATUS[code],
) => {
  context.header("Cache-Control", "no-store");
  return context.json(
    {
      status: "error" as const,
      data: { code, message, requestId: context.get("requestId") },
    },
    status as 400,
  );
};

/**
 * The checks after the install: the person passes the object's declared
 * access (`admitPerson`, as a screen's call does), then the instance's row.
 * Answers what the host needs to enter it.
 */
const admitSocket = async (
  context: Context<AppEnv>,
  db: D1Database,
  install: PluginInstallRecord,
  viewer: PersonViewer,
  input: { readonly object: string; readonly name: string },
): Promise<ObjectSocketEntry> => {
  const declared = declaredObject(context.env, install, input.object);
  const state = await objectState(db, install, input.object, input.name);
  if (state === undefined)
    throw refused("unavailable", `${install.name} was removed.`);
  const exists = state.known === 1 && state.createdAt !== null;
  const admitted = await admitPerson(
    db,
    viewer,
    install.pluginId,
    declared,
    input,
    exists,
    { kind: "socket" },
  );
  if (!admitted.ok) throw refused(admitted.refused, admitted.message);
  if (state.integrity !== install.integrity)
    throw refused(
      "busy",
      `${install.name} was updated while this socket opened; open it again.`,
    );
  // Only a `thread` object gets here without its row: it checks the
  // install runs in the Thread again, then records the instance.
  const createdAt =
    exists && state.createdAt !== null
      ? state.createdAt
      : await admitInstance(
          db,
          install,
          declared,
          input,
          state.activation,
          guard(context.env, "objects.instancesPerInstall"),
        );
  return {
    installId: install.pluginId,
    integrity: state.integrity,
    activation: state.activation,
    object: input.object,
    name: input.name,
    createdAt,
    caller: await callerFor(db, admitted.admission),
    thread: admitted.admission.thread?.id ?? null,
  };
};

const openSocket = async (
  context: Context<AppEnv>,
  routeThread: string | undefined,
) => {
  const started = Date.now();
  const installId = context.req.param("installId") ?? "";
  const object = context.req.param("object") ?? "";
  const name = context.req.param("name") ?? "";
  const request = context.req.raw;
  const log = (fields: Readonly<Record<string, unknown>>) => {
    const line = {
      event: "plugin_object_socket",
      requestId: context.get("requestId"),
      installId,
      object,
      ms: Date.now() - started,
      ...fields,
    };
    if (fields.outcome === "opened") logger.info("Plugin object socket.", line);
    else logger.warn("Plugin object socket refused.", line);
  };
  const refusal = (code: PluginRefusal, message: string, status?: number) => {
    log({ outcome: "refused", refusal: code });
    return refuse(context, code, message, status);
  };
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
    return refusal("bad_input", "Open this address as a WebSocket.");
  // A browser sends its cookie with a socket from any site (cross-site
  // WebSocket hijacking): only a page on dx's own origin, DX_AUTH_URL's,
  // may open one.
  const requirements = await Effect.runPromise(
    Effect.option(loadAuthenticationRequirements(context.env)),
  );
  if (
    Option.isNone(requirements) ||
    request.headers.get("origin") !== requirements.value.authUrl
  )
    return refusal(
      "not_granted",
      "Only dx's own pages open a plugin object's socket.",
    );
  const principal = context.get("principal") as Principal | undefined;
  if (principal === undefined)
    return refusal("not_granted", "Sign in to dx to open this socket.", 401);
  // The session comes from the cookie only: authenticate.ts sets
  // browserSession for a cookie's session and never for a bearer token, an
  // API token, or an application's credential.
  if (
    request.headers.get("authorization") !== null ||
    context.get("browserSession") === undefined ||
    principal.apiTokenScopes !== undefined ||
    principal.application !== undefined
  )
    return refusal(
      "not_granted",
      "A plugin object's socket opens with a browser session, not an API token.",
    );
  if (!(await admitSocketOpen(principal.userId, installId)))
    return refusal(
      "rate_limited",
      "Too many sockets opened; wait a moment and open it again.",
    );
  const offered = (request.headers.get("sec-websocket-protocol") ?? "")
    .split(",")
    .map((protocol) => protocol.trim())
    .filter((protocol) => protocol !== "");
  const screenToken = offered.find((protocol) =>
    protocol.startsWith(PLUGIN_SCREEN_SOCKET_PROTOCOL_PREFIX),
  );
  if (
    screenToken !== undefined &&
    (await screenSocketGrant(
      screenToken.slice(PLUGIN_SCREEN_SOCKET_PROTOCOL_PREFIX.length),
    )) === undefined
  )
    return refusal(
      "not_granted",
      "This screen's socket token is not valid.",
      401,
    );
  const db = context.env.DB;
  const found =
    db === undefined
      ? undefined
      : await personInstall(
          (thread) => resolveThreadCodePlugins(context.env, db, thread),
          db,
          principal,
          installId,
          routeThread,
        );
  if (found === "thread")
    return refusal("thread_not_found", "No Thread you can open has that id.");
  if (db === undefined || found === undefined)
    return refusal(
      "not_found",
      "No plugin installed for you here has that id. It may be off or removed.",
    );
  const { install } = found;
  let entry: ObjectSocketEntry;
  try {
    entry = await admitSocket(context, db, install, found.viewer, {
      object,
      name,
    });
  } catch (cause) {
    if (cause instanceof PluginRefused) {
      // A refusal of a known install's socket is audited, as a call's is.
      await auditObject(db, install, {
        action: "call",
        object,
        name,
        outcome: "rejected",
        detail: { socket: true, refused: cause.code },
      });
      return refusal(cause.code, cause.message);
    }
    throw cause;
  }
  // The host gets only the upgrade and the entry: the class never sees the
  // person's cookie or a header the client sent. A plugin's own
  // subprotocols are not offered to it yet.
  const headers = new Headers({
    upgrade: "websocket",
    [OBJECT_SOCKET_ENTRY_HEADER]: encodeURIComponent(JSON.stringify(entry)),
  });
  const response = await hostOf(context.env, install, object, name).fetch(
    new Request(request.url, { method: "GET", headers }),
  );
  if (response.headers.get(OBJECT_SOCKET_REFUSED_HEADER) !== null) {
    const answer = await response.json<{
      refused: PluginRefusal;
      message: string;
    }>();
    await auditObject(db, install, {
      action: "call",
      object,
      name,
      outcome: answer.refused === "call_failed" ? "failed" : "rejected",
      detail: { socket: true, refused: answer.refused },
    });
    return refusal(answer.refused, answer.message, response.status);
  }
  log({
    outcome: response.webSocket === null ? "answered" : "opened",
    status: response.status,
    plugin: install.name,
  });
  return response;
};

/** Mounted at `/v1/plugins`, behind the session. */
export const pluginObjectSocketRoutes = new Hono<AppEnv>().get(
  "/:installId/objects/:object/:name/socket",
  (context) => openSocket(context, undefined),
);

/** Mounted at `/v1/threads`: a panel's socket, under its Thread. */
export const threadPluginObjectSocketRoutes = new Hono<AppEnv>().get(
  "/:threadId/plugins/:installId/objects/:object/:name/socket",
  (context) => openSocket(context, context.req.param("threadId")),
);
