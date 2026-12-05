import { Schema } from "effect";
import { defineEndpoint, FileAnswerSchema } from "../http/endpoint.js";
import { PluginScreenCallErrorResponseSchema } from "./plugin-screen-endpoints.js";

/**
 * A WebSocket from a person in dx to one instance of a plugin's own object
 * (wiki/plugin-objects-design.md, "How calls, HTTP, and WebSockets reach a
 * facet"). Core checks the person's session, the object's declared
 * `access`, and passes the upgrade through the instance's host to the
 * plugin's class, which accepts it with `this.ctx.acceptWebSocket`.
 *
 * Both are WebSocket upgrades: a client opens `pluginObjectSocketUrl` of
 * them (`@dx/client`) and never `call`s them. A refusal before the upgrade
 * answers the screen call's error body, with the operation table's code.
 *
 * Example: Huddles' panel in thr_42 opens
 * `GET /v1/threads/thr_42/plugins/plg_7/objects/Room/thr_42/socket`.
 */

export const PluginObjectSocketParamsSchema = Schema.Struct({
  installId: Schema.String,
  object: Schema.String,
  name: Schema.String,
});

export const ThreadPluginObjectSocketParamsSchema = Schema.Struct({
  threadId: Schema.String,
  installId: Schema.String,
  object: Schema.String,
  name: Schema.String,
});

const socketRefusals = [400, 401, 403, 404, 409, 413, 429, 502, 503].map(
  (status) => ({ status, schema: PluginScreenCallErrorResponseSchema }),
);

/** A socket to an `install` or `thread` object, from a page. */
export const PluginObjectSocketEndpoint = defineEndpoint({
  id: "pluginObjects.socket",
  summary: "Open a WebSocket to a plugin object's instance",
  method: "GET",
  path: "/v1/plugins/:installId/objects/:object/:name/socket",
  params: PluginObjectSocketParamsSchema,
  success: FileAnswerSchema,
  answer: "file",
  refusals: socketRefusals,
});

/**
 * The same socket from a panel in a Thread: Core also checks the viewer may
 * open the route's Thread, and a `thread` object's instance is that Thread.
 */
export const ThreadPluginObjectSocketEndpoint = defineEndpoint({
  id: "pluginObjects.threadSocket",
  summary: "Open a WebSocket to a plugin object's instance from a Thread",
  method: "GET",
  path: "/v1/threads/:threadId/plugins/:installId/objects/:object/:name/socket",
  params: ThreadPluginObjectSocketParamsSchema,
  success: FileAnswerSchema,
  answer: "file",
  refusals: socketRefusals,
});

/**
 * The subprotocol a sandboxed screen's socket carries its token in
 * (`dx-screen.<token>`), never the query string. Screen tokens do not exist
 * yet; Core refuses a socket that offers one.
 */
export const PLUGIN_SCREEN_SOCKET_PROTOCOL_PREFIX = "dx-screen.";
