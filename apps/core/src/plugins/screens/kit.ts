import { createHash } from "node:crypto";
import pluginUi from "@dxcode/plugin-ui/plugin-ui.js?raw";
import { Hono } from "hono";
import type { AppEnv } from "../../http/types.js";

/**
 * `@dxcode/plugin-ui` for screens (`GetPluginScreenKitEndpoint`): a screen
 * that imports `dx:plugin-ui` gets the kit Core bundles, through the import
 * map its document carries. The address names the kit's version, the start
 * of its sha256, so a deploy with a new kit has a new address.
 */

export const PLUGIN_UI_KIT_VERSION = createHash("sha256")
  .update(pluginUi, "utf8")
  .digest("hex")
  .slice(0, 16);

/** Mounted at `/v1/plugins` (item 4), behind the session. */
export const pluginScreenKitRoutes = new Hono<AppEnv>().get(
  "/screen-kit/:version/plugin-ui.js",
  (context) => {
    if (context.req.param("version") !== PLUGIN_UI_KIT_VERSION)
      return context.json(
        {
          status: "error" as const,
          data: {
            code: "not_found" as const,
            message: "No such version of the plugin UI kit.",
            requestId: context.get("requestId"),
          },
        },
        404,
      );
    return context.body(pluginUi, 200, {
      "Content-Type": "text/javascript; charset=utf-8",
      "Cache-Control": "private, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
    });
  },
);
