import {
  MAX_WEB_PATH_CHARS,
  PluginId,
  PluginViewId,
  PluginWebTree,
} from "@dx/domain";
import { Schema } from "effect";
import { defineEndpoint, FileAnswerSchema } from "../http/endpoint.js";
import { errorResponse } from "../http/response.js";

/**
 * A plugin screen's files on dx's own origin (wiki/plugin-screens-design.md,
 * "How the code reaches the browser"): the frame's document, which Core
 * writes for the install's active version, and each file under the
 * plugin's `web/` folder. Both answer only for a person the install runs
 * for, an install an admin or the operator made (or a personal install its
 * person accepted), and the active version's tree; anything else is 404.
 *
 * Not in `dxEndpoints` yet: Core does not serve them until the screen host
 * that loads them ships (step 8, build item 4).
 */

export const PluginWebNotFoundResponseSchema = errorResponse(
  "NOT_FOUND",
  "No such screen or file.",
);

/** A view id has no dot; every file under `web/` has one in its name. */
const VIEW_PATTERN = "[a-z][a-z0-9-]*";

export const PluginScreenDocumentParamsSchema = Schema.Struct({
  installId: PluginId,
  tree: PluginWebTree,
  view: PluginViewId,
});

/** The screen's sub-path, which the document hands it as `dx.location`. */
export const PluginScreenDocumentQuerySchema = Schema.Struct({
  path: Schema.optional(Schema.String.check(Schema.isMaxLength(2_048))),
});

/** The frame's document: HTML, `no-store`. */
export const GetPluginScreenDocumentEndpoint = defineEndpoint({
  id: "plugins.web.document",
  summary: "Read a plugin screen's frame document",
  method: "GET",
  path: `/v1/plugins/:installId/web/:tree/:view{${VIEW_PATTERN}}`,
  params: PluginScreenDocumentParamsSchema,
  query: PluginScreenDocumentQuerySchema,
  success: FileAnswerSchema,
  answer: "file",
  refusals: [{ status: 404, schema: PluginWebNotFoundResponseSchema }],
});

export const PluginWebFileParamsSchema = Schema.Struct({
  installId: PluginId,
  tree: PluginWebTree,
  /** The path below `web/`: `oncall.js` for `web/oncall.js`. */
  path: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(MAX_WEB_PATH_CHARS - "web/".length),
  ),
});

/**
 * One file under `web/`: its stored media type, `nosniff`, and
 * `private, max-age=31536000, immutable`, since a tree never changes.
 */
export const GetPluginWebFileEndpoint = defineEndpoint({
  id: "plugins.web.file",
  summary: "Read a file of a plugin screen",
  method: "GET",
  path: "/v1/plugins/:installId/web/:tree/:path{.+}",
  params: PluginWebFileParamsSchema,
  success: FileAnswerSchema,
  answer: "file",
  refusals: [{ status: 404, schema: PluginWebNotFoundResponseSchema }],
});

/**
 * The URL of a file under `web/` in a tree, from the endpoint's path, each
 * segment encoded: `{ path: "img/a b.png" }` gives
 * `/v1/plugins/plg_7/web/9f2c…/img/a%20b.png`. `path` is relative to
 * `web/`; a leading `web/` is taken off.
 */
export const pluginWebFilePath = (input: {
  readonly installId: string;
  readonly tree: string;
  readonly path: string;
}) =>
  GetPluginWebFileEndpoint.path
    .replace(":installId", encodeURIComponent(input.installId))
    .replace(":tree", encodeURIComponent(input.tree))
    .replace(
      ":path{.+}",
      input.path
        .replace(/^web\//, "")
        .split("/")
        .map(encodeURIComponent)
        .join("/"),
    );

/** The URL of a screen's document in a tree. */
export const pluginScreenDocumentPath = (input: {
  readonly installId: string;
  readonly tree: string;
  readonly view: string;
}) =>
  GetPluginScreenDocumentEndpoint.path
    .replace(":installId", encodeURIComponent(input.installId))
    .replace(":tree", encodeURIComponent(input.tree))
    .replace(`:view{${VIEW_PATTERN}}`, encodeURIComponent(input.view));
