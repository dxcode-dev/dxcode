import { createHash } from "node:crypto";
import pluginUi from "@dxcode/plugin-ui/plugin-ui.js?raw";
import { type Context, Hono } from "hono";
import type { AppEnv } from "../../http/types.js";

/**
 * `@dxcode/plugin-ui` for screens (`GetPluginScreenKitEndpoint`): a screen
 * that imports `dx:plugin-ui` gets the kit Core bundles, through the import
 * map its document carries. The address names the kit's version, the start
 * of its sha256, so a deploy with a new kit has a new address.
 *
 * A screen opened just before a deploy asks for the version its document
 * named, which the new Worker no longer bundles. So Core keeps each version
 * it serves in file storage (`plugin-screen-kit/<version>.js`, written once,
 * when a document naming it is written or the kit is first served) and
 * answers an earlier version from there with its own bytes. Example: deploy
 * N writes Log Watch's document with kit `a1b2…`; deploy N+1 bundles
 * `c3d4…`; the open screen's request for `a1b2…` still gets `a1b2…`.
 */

export interface ScreenKit {
  /** The kit's JavaScript. */
  readonly source: string;
  /** The start of its sha256, in hex: its address. */
  readonly version: string;
}

export const PLUGIN_UI_KIT_VERSION = createHash("sha256")
  .update(pluginUi, "utf8")
  .digest("hex")
  .slice(0, 16);

/** The kit this Worker bundles. */
export const BUNDLED_SCREEN_KIT: ScreenKit = {
  source: pluginUi,
  version: PLUGIN_UI_KIT_VERSION,
};

const VERSION = /^[0-9a-f]{16}$/;

const keyOf = (version: string) => `plugin-screen-kit/${version}.js`;

/** Versions this isolate already knows are kept, per bucket. */
const kept = new WeakMap<R2Bucket, Set<string>>();

/**
 * Keeps a kit's version in file storage, once: what a later deploy answers
 * for a screen that names it.
 */
export const keepScreenKit = async (
  bucket: R2Bucket,
  kit: ScreenKit = BUNDLED_SCREEN_KIT,
) => {
  const known = kept.get(bucket) ?? new Set<string>();
  kept.set(bucket, known);
  if (known.has(kit.version)) return;
  const key = keyOf(kit.version);
  if ((await bucket.head(key)) === null)
    await bucket.put(key, new TextEncoder().encode(kit.source), {
      httpMetadata: { contentType: "text/javascript; charset=utf-8" },
    });
  known.add(kit.version);
};

const waitUntilOf = (context: Context<AppEnv>) => {
  try {
    const execution = context.executionCtx;
    return (promise: Promise<unknown>) =>
      execution.waitUntil(promise.catch(() => undefined));
  } catch {
    return (promise: Promise<unknown>) => promise.catch(() => undefined);
  }
};

/**
 * Keeps the bundled kit without making the request wait: the document
 * route calls it, since its import map names the kit.
 */
export const keepBundledScreenKit = (context: Context<AppEnv>) => {
  const bucket = context.env.DX_STORAGE;
  if (bucket !== undefined) waitUntilOf(context)(keepScreenKit(bucket));
};

const KIT_HEADERS = {
  "Content-Type": "text/javascript; charset=utf-8",
  "Cache-Control": "private, max-age=31536000, immutable",
  "X-Content-Type-Options": "nosniff",
} as const;

/** The kit's routes for a Worker that bundles `kit`. */
export const screenKitRoutes = (kit: ScreenKit) =>
  new Hono<AppEnv>().get(
    "/screen-kit/:version/plugin-ui.js",
    async (context) => {
      const version = context.req.param("version");
      const bucket = context.env.DX_STORAGE;
      if (version === kit.version) {
        // Keeping it is for the next deploy; a storage failure never
        // keeps a screen from its kit now.
        if (bucket !== undefined)
          await keepScreenKit(bucket, kit).catch(() => undefined);
        return context.body(kit.source, 200, KIT_HEADERS);
      }
      // An earlier deploy's kit, as it kept it.
      const object =
        VERSION.test(version) && bucket !== undefined
          ? await bucket.get(keyOf(version))
          : null;
      if (object !== null) return context.body(object.body, 200, KIT_HEADERS);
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
    },
  );

/** Mounted at `/v1/plugins` (item 4), behind the session. */
export const pluginScreenKitRoutes = screenKitRoutes(BUNDLED_SCREEN_KIT);
