import { PLUGIN_REFUSAL_CODES, type PluginRefusal } from "@dx/domain";
import { Schema } from "effect";
import { defineEndpoint, FileAnswerSchema } from "../http/endpoint.js";

/**
 * How a plugin's screen calls its own plugin (wiki/plugin-screens-design.md,
 * "How a screen calls dx"): one endpoint, with the person's session, for
 * the operations whose `runtimes` list `"web"` (`WebOperationName` in
 * `@dxcode/plugin-api`): `exports.call` and `views.get`. The body is the
 * operation's input; the answer is `{ result }`, as a program's
 * `POST $DX_API/<operation>` answers.
 *
 * Example: `POST /v1/plugins/plg_7/calls/exports.call` with
 * `{ "fn": "incident_action", "args": { "id": "inc_9" } }` answers
 * `{ "result": { "acknowledged": true } }`.
 *
 * Not in `dxEndpoints` and not mounted until a screen can open (step 8,
 * build order item 4).
 */

/**
 * Why Core refused a screen's call: a code from the operation table's one
 * vocabulary (`PLUGIN_REFUSALS`); each operation lists the ones it answers.
 */
export type PluginScreenCallRefusalCode = PluginRefusal;

export const PluginScreenCallErrorResponseSchema = Schema.Struct({
  status: Schema.Literal("error"),
  data: Schema.Struct({
    code: Schema.Literals(PLUGIN_REFUSAL_CODES),
    message: Schema.String,
    requestId: Schema.String,
  }),
});

export const PluginScreenCallParamsSchema = Schema.Struct({
  installId: Schema.String,
  operation: Schema.String,
});

/** The operation's input; Core decodes it with the operation's schema. */
export const PluginScreenCallRequestSchema = Schema.Record(
  Schema.String,
  Schema.Unknown,
);

export const PluginScreenCallResponseSchema = Schema.Struct({
  result: Schema.Unknown,
});

export const CallPluginScreenOperationEndpoint = defineEndpoint({
  id: "pluginScreens.call",
  summary: "Call an operation of a plugin's screen",
  method: "POST",
  path: "/v1/plugins/:installId/calls/:operation",
  params: PluginScreenCallParamsSchema,
  body: PluginScreenCallRequestSchema,
  success: PluginScreenCallResponseSchema,
  refusals: [400, 403, 404, 413, 410, 429, 502].map((status) => ({
    status,
    schema: PluginScreenCallErrorResponseSchema,
  })),
});

export const PluginThreadScreenCallParamsSchema = Schema.Struct({
  threadId: Schema.String,
  installId: Schema.String,
  operation: Schema.String,
});

/**
 * The Thread form, for a panel in a Thread (wiki/plugin-objects-design.md,
 * "A plugin's screen"): the install must run in the Thread and the viewer
 * must be able to open it; a View-only viewer reaches no method that
 * writes. Example: `POST /v1/threads/thr_42/plugins/plg_7/calls/objects.call`
 * with `{ "object": "Room", "name": "thr_42", "method": "join", "args": {} }`.
 * Not mounted until a screen can open (step 8, build order item 4).
 */
export const CallPluginThreadScreenOperationEndpoint = defineEndpoint({
  id: "pluginScreens.callInThread",
  summary: "Call an operation of a plugin's screen in a Thread",
  method: "POST",
  path: "/v1/threads/:threadId/plugins/:installId/calls/:operation",
  params: PluginThreadScreenCallParamsSchema,
  body: PluginScreenCallRequestSchema,
  success: PluginScreenCallResponseSchema,
  refusals: [400, 403, 404, 409, 413, 410, 429, 502].map((status) => ({
    status,
    schema: PluginScreenCallErrorResponseSchema,
  })),
});

/** The URL a screen's SDK calls operations under, ending in `/`. */
export const pluginScreenCallsPath = (installId: string) =>
  CallPluginScreenOperationEndpoint.path
    .replace(":installId", encodeURIComponent(installId))
    .replace(":operation", "");

/**
 * The install's own path, ending in `/`: the start its calls and its `web/`
 * files share (`/v1/plugins/plg_7/`). A screen's document lets it connect
 * to this path on dx's origin, never to the whole origin.
 */
export const pluginScreenInstallScope = (installId: string) => {
  const calls = pluginScreenCallsPath(installId);
  return calls.slice(0, calls.lastIndexOf("/", calls.length - 2) + 1);
};

export const PluginScreenKitParamsSchema = Schema.Struct({
  version: Schema.String.check(Schema.isPattern(/^[0-9a-f]{16}$/)),
});

/**
 * `@dxcode/plugin-ui` for a screen that imports `dx:plugin-ui`: the kit's
 * code as Core bundles it, at an address that names its version (the start
 * of its sha256), so the browser keeps it for a year. The screen's document
 * maps the specifier to it.
 */
export const GetPluginScreenKitEndpoint = defineEndpoint({
  id: "pluginScreens.kit",
  summary: "Read the plugin UI kit a screen imports",
  method: "GET",
  path: "/v1/plugins/screen-kit/:version/plugin-ui.js",
  params: PluginScreenKitParamsSchema,
  success: FileAnswerSchema,
  answer: "file",
  refusals: [{ status: 404, schema: PluginScreenCallErrorResponseSchema }],
});

/** The kit's address for a version. */
export const pluginScreenKitPath = (version: string) =>
  GetPluginScreenKitEndpoint.path.replace(":version", version);
