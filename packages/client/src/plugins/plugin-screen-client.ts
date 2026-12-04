import { CallPluginScreenOperationEndpoint } from "@dx/api";
import type { WebOperationName } from "@dx/domain";
import type { DxClient } from "../dx-client.js";

/**
 * A plugin screen's calls into its own plugin, for any UI that hosts a
 * screen: the web shell's screen host now, a native pane later
 * (wiki/plugin-screens-design.md, "How a screen calls dx"). Each goes to
 * `POST /v1/plugins/:installId/calls/:operation` and answers the
 * operation's `result`; a refusal throws `ApiError` with the operation
 * table's code (`not_found`, `not_granted`, `bad_input`, `call_failed`).
 *
 * Example: `pluginScreenClient(dxClient, "plg_7").exports("incident_action",
 * { id: "inc_9" })`.
 */

/** The operations a screen may call: the table's `WebOperationName`. */
export type PluginScreenOperation = WebOperationName;

export interface PluginScreenClient {
  /** Any operation a screen may call, with the operation's input. */
  readonly call: (
    operation: PluginScreenOperation,
    input: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ) => Promise<unknown>;
  /** One of the plugin's exported functions, as a view's call button runs it. */
  readonly exports: (
    fn: string,
    args?: unknown,
    signal?: AbortSignal,
  ) => Promise<unknown>;
  /** A declared view's state, or the value at a dotted path in it. */
  readonly viewState: (
    viewId: string,
    path?: string,
    signal?: AbortSignal,
  ) => Promise<unknown>;
}

export const pluginScreenClient = (
  client: DxClient,
  installId: string,
): PluginScreenClient => {
  const call: PluginScreenClient["call"] = async (operation, input, signal) =>
    (
      await client.call(
        CallPluginScreenOperationEndpoint,
        { params: { installId, operation }, body: input },
        signal === undefined ? {} : { signal },
      )
    ).result;
  return {
    call,
    exports: (fn, args, signal) =>
      call("exports.call", args === undefined ? { fn } : { fn, args }, signal),
    viewState: (viewId, path = "", signal) =>
      call("views.get", { viewId, path }, signal),
  };
};
