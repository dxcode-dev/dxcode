import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { AppEnv, Bindings } from "../../http/types.js";
import { memoryBucket } from "../../testing/plugin-web-fixture.js";
import {
  keepScreenKit,
  PLUGIN_UI_KIT_VERSION,
  screenKitRoutes,
} from "./kit.js";

/*
 * The plugin UI kit's route across a deploy (wiki/plugin-screens-design.md,
 * build order item 3's conditions). A screen's document names the kit's
 * version in its import map; a screen opened just before a deploy asks for
 * that version after it. Ways this could fail, each covered below:
 *
 * 1. After a deploy that changes the kit, the version an open screen's
 *    document names answers 404, so the screen fails to start.
 * 2. The previous version answers with the new kit's bytes, under an
 *    immutable cache, so a browser keeps the wrong code for a year.
 * 3. A version no deploy served, or one that is not a version, reaches
 *    storage or answers.
 * 4. A deployment with no file storage stops serving its own kit.
 */

const OLD = { source: "export const kit = 'old';\n", version: "a".repeat(16) };
const NEW = { source: "export const kit = 'new';\n", version: "b".repeat(16) };

const app = (
  kit: { readonly source: string; readonly version: string },
  bucket?: R2Bucket,
) => {
  const routes = new Hono<AppEnv>()
    .use(async (context, next) => {
      context.set("requestId", "req_kit");
      await next();
    })
    .route("/v1/plugins", screenKitRoutes(kit));
  return (version: string) =>
    routes.request(
      `http://dx.test/v1/plugins/screen-kit/${version}/plugin-ui.js`,
      {},
      { DX_STORAGE: bucket } as unknown as Bindings,
    );
};

describe("the plugin UI kit across a deploy", () => {
  it("answers the version an open screen's document named after a deploy changes the kit", async () => {
    const r2 = memoryBucket();
    // Before the deploy: a screen's document is written, naming OLD.
    await keepScreenKit(r2.bucket, OLD);
    const before = app(OLD, r2.bucket);
    expect(await (await before(OLD.version)).text()).toBe(OLD.source);

    // After it, the Worker bundles NEW.
    const after = app(NEW, r2.bucket);
    const current = await after(NEW.version);
    expect(current.status).toBe(200);
    expect(await current.text()).toBe(NEW.source);
    const previous = await after(OLD.version);
    expect(previous.status).toBe(200);
    expect(previous.headers.get("content-type")).toBe(
      "text/javascript; charset=utf-8",
    );
    expect(previous.headers.get("cache-control")).toBe(
      "private, max-age=31536000, immutable",
    );
    expect(previous.headers.get("x-content-type-options")).toBe("nosniff");
    // Its own bytes, never the new kit's under the old address.
    expect(await previous.text()).toBe(OLD.source);
  });

  it("keeps each version once, and keeps the one it serves", async () => {
    const r2 = memoryBucket();
    await keepScreenKit(r2.bucket, OLD);
    await keepScreenKit(r2.bucket, OLD);
    expect(r2.keys("plugin-screen-kit/")).toEqual([
      `plugin-screen-kit/${OLD.version}.js`,
    ]);
    expect(r2.calls.put).toBe(1);
    // Serving the current kit keeps it too, for the deploy after this one.
    await app(NEW, r2.bucket)(NEW.version);
    expect(r2.keys("plugin-screen-kit/")).toEqual([
      `plugin-screen-kit/${OLD.version}.js`,
      `plugin-screen-kit/${NEW.version}.js`,
    ]);
  });

  it("answers 404 for a version no deploy served and for anything that is not a version", async () => {
    const r2 = memoryBucket();
    await keepScreenKit(r2.bucket, OLD);
    const request = app(NEW, r2.bucket);
    for (const version of [
      "c".repeat(16),
      "..",
      "A".repeat(16),
      "a".repeat(17),
    ])
      expect((await request(version)).status, version).toBe(404);
  });

  it("serves its own kit when file storage fails", async () => {
    const r2 = memoryBucket();
    r2.failPutsAfter(0);
    const response = await app(NEW, r2.bucket)(NEW.version);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(NEW.source);
  });

  it("serves its own kit where there is no file storage", async () => {
    const request = app(NEW);
    expect((await request(NEW.version)).status).toBe(200);
    expect((await request(OLD.version)).status).toBe(404);
  });

  it("names its version by the bundled kit's sha256", () => {
    expect(PLUGIN_UI_KIT_VERSION).toMatch(/^[0-9a-f]{16}$/);
  });
});
