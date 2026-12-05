import {
  PluginBundleCode,
  PluginId,
  PluginViewId,
  PluginWebTree,
} from "@dx/domain";
import { getLogger } from "@logtape/logtape";
import { Option, Schema } from "effect";
import { type Context, Hono } from "hono";
import type { AppEnv } from "../../http/types.js";
import {
  servableScreenInstall,
  servableWebFile,
} from "../../settings/plugins/bundles/web-files.js";
import { screenDocument } from "./document.js";
import { keepBundledScreenKit } from "./kit.js";

/**
 * A screen's document and files on dx's own origin
 * (wiki/plugin-screens-design.md, "How the code reaches the browser"), at
 * `/v1/plugins/:installId/web/:tree/…` (`GetPluginScreenDocumentEndpoint`,
 * `GetPluginWebFileEndpoint` in `@dx/api`).
 *
 * Each answers only when the signed-in person is one the install runs for,
 * the install is a workspace's (an admin made it) or a personal one its
 * person accepted, and `:tree` is the active version's `webTree`; anything
 * else, a draft included, is the same 404, so a URL says nothing about an
 * install the caller may not load. The document is `no-store,
 * no-transform`, so no proxy adds a script to it; a file is
 * `private, max-age=31536000, immutable`, since a tree never changes.
 *
 * The document answers only a frame (`Sec-Fetch-Dest: iframe`), so its URL
 * opened as a page, or fetched by a script, is the same 404: a screen runs
 * only where the shell drew its frame, with the frame's `allow`. It carries
 * a `Permissions-Policy` from the same record as that `allow`.
 *
 * Not mounted yet: the screen host that loads them ships in build item 4.
 */

const logger = getLogger(["dx", "plugins", "screens"]);

/** A view id has no dot; every file under `web/` has one in its name. */
const VIEW = ":view{[a-z][a-z0-9-]*}";

const decodeId = Schema.decodeUnknownOption(PluginId);
const decodeTree = Schema.decodeUnknownOption(PluginWebTree);
const decodeView = Schema.decodeUnknownOption(PluginViewId);
const decodeCode = Schema.decodeUnknownOption(PluginBundleCode);

const notFound = (context: Context<AppEnv>) => {
  context.header("Cache-Control", "no-store");
  return context.json(
    {
      status: "error" as const,
      data: {
        code: "NOT_FOUND",
        message: "No such screen or file.",
        requestId: context.get("requestId"),
      },
    },
    404,
  );
};

/** The install, tree, and person a request names, when each is well formed. */
const requestOf = (context: Context<AppEnv>) => {
  const installId = decodeId(context.req.param("installId"));
  const tree = decodeTree(context.req.param("tree"));
  // The signed-in person, as Core's authentication sets it for /v1/*
  // (`actor` is set only under a Thread's routes).
  const userId = context.get("principal")?.userId;
  return Option.isNone(installId) || Option.isNone(tree) || !userId
    ? undefined
    : { installId: installId.value, tree: tree.value, userId };
};

/**
 * A file's own policy: a screen's script or style loaded by the document
 * runs under the document's policy, so this applies only when its URL is
 * opened by itself, where an SVG would otherwise run script as dx.
 */
const FILE_CONTENT_SECURITY_POLICY =
  "default-src 'none'; style-src 'unsafe-inline'; sandbox";

export const pluginWebRoutes = new Hono<AppEnv>()
  .get(`/:installId/web/:tree/${VIEW}`, async (context) => {
    const request = requestOf(context);
    const view = decodeView(context.req.param("view"));
    const db = context.env.DB;
    if (
      request === undefined ||
      Option.isNone(view) ||
      db === undefined ||
      context.req.header("sec-fetch-dest") !== "iframe"
    )
      return notFound(context);
    const install = await servableScreenInstall(db, request);
    const code =
      install === undefined
        ? Option.none()
        : decodeCode(JSON.parse(install.codeJson) as unknown);
    const screen = Option.isNone(code)
      ? undefined
      : code.value.screens?.find(({ id }) => id === view.value);
    if (Option.isNone(code) || screen === undefined) {
      logger.info("A plugin screen was not served.", {
        event: "plugin_screen_document",
        requestId: context.get("requestId"),
        installId: request.installId,
        outcome: "not-found",
      });
      return notFound(context);
    }
    // Its import map names the bundled kit: kept, for the deploy after.
    keepBundledScreenKit(context);
    const document = screenDocument({
      installId: request.installId,
      tree: request.tree,
      screen,
      code: code.value,
      path: context.req.query("path") ?? "/",
      origin: new URL(context.req.url).origin,
    });
    return context.body(document.html, 200, {
      "Content-Type": "text/html; charset=utf-8",
      // `no-transform`: a proxy, such as Cloudflare's Web Analytics, must
      // not add its own script to a screen's document.
      "Cache-Control": "no-store, no-transform",
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin",
      "X-Request-Id": context.get("requestId") ?? "",
      "Content-Security-Policy": document.contentSecurityPolicy,
      "Permissions-Policy": document.permissionsPolicy,
    });
  })
  .get("/:installId/web/:tree/:path{.+}", async (context) => {
    const request = requestOf(context);
    const relative = context.req.param("path");
    const db = context.env.DB;
    const bucket = context.env.DX_STORAGE;
    if (
      request === undefined ||
      db === undefined ||
      bucket === undefined ||
      relative.length === 0
    )
      return notFound(context);
    const file = await servableWebFile(db, {
      ...request,
      path: `web/${relative}`,
    });
    // A removed install's objects are gone; its rows stay.
    const object = file === undefined ? null : await bucket.get(file.key);
    if (file === undefined || object === null) return notFound(context);
    return new Response(object.body, {
      status: 200,
      headers: {
        "Content-Type": file.mediaType,
        "Content-Length": String(file.bytes),
        "Cache-Control": "private, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
        "Cross-Origin-Resource-Policy": "same-origin",
        "X-Request-Id": context.get("requestId") ?? "",
        ETag: `"${file.integrity}"`,
        ...(file.mediaType === "image/svg+xml"
          ? { "Content-Security-Policy": FILE_CONTENT_SECURITY_POLICY }
          : {}),
      },
    });
  });
