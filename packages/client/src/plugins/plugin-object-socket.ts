import {
  PluginObjectSocketEndpoint,
  ThreadPluginObjectSocketEndpoint,
} from "@dx/api";
import { endpointPath } from "../dx-client.js";

/**
 * A WebSocket from a person in dx to one instance of a plugin's own object
 * (wiki/plugin-objects-design.md, "How calls, HTTP, and WebSockets reach a
 * facet"), for any UI that hosts a plugin's screen. The socket ends in the
 * plugin's class; what its frames say is the plugin's protocol.
 *
 * Example: `openPluginObjectSocket(origin, { installId: "plg_7", object:
 * "Room", name: "thr_42", threadId: "thr_42" }, (url) => new WebSocket(url))`
 * opens `wss://…/v1/threads/thr_42/plugins/plg_7/objects/Room/thr_42/socket`.
 */

export interface PluginObjectSocketTarget {
  readonly installId: string;
  readonly object: string;
  /** The instance; for an `access: "thread"` object, a Thread id. */
  readonly name: string;
  /** The Thread a panel runs in; a page's socket has none. */
  readonly threadId?: string;
}

/** The socket's path: the Thread form when the target names a Thread. */
export const pluginObjectSocketPath = (target: PluginObjectSocketTarget) =>
  target.threadId === undefined
    ? endpointPath(PluginObjectSocketEndpoint, {
        params: {
          installId: target.installId,
          object: target.object,
          name: target.name,
        },
      })
    : endpointPath(ThreadPluginObjectSocketEndpoint, {
        params: {
          threadId: target.threadId,
          installId: target.installId,
          object: target.object,
          name: target.name,
        },
      });

/** The socket's `ws:` or `wss:` URL on dx's origin. */
export const pluginObjectSocketUrl = (
  origin: string,
  target: PluginObjectSocketTarget,
) => {
  const url = new URL(pluginObjectSocketPath(target), origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
};

/**
 * Opens the socket with the UI's own factory (a browser's `WebSocket`, a
 * native shell's), so this package holds no browser global.
 */
export const openPluginObjectSocket = <Socket>(
  origin: string,
  target: PluginObjectSocketTarget,
  createSocket: (url: string) => Socket,
): Socket => createSocket(pluginObjectSocketUrl(origin, target));
