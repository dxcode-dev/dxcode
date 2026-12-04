import { PLUGIN_REFUSAL_CODES, type PluginRefusal } from "@dx/domain";
import { Schema } from "effect";
import { defineEndpoint } from "../http/endpoint.js";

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
  refusals: [400, 403, 404, 413, 410, 502].map((status) => ({
    status,
    schema: PluginScreenCallErrorResponseSchema,
  })),
});
