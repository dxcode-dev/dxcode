import { env } from "cloudflare:test";
import { pluginScreenDocumentPath, pluginWebFilePath } from "@dx/api";
import type { UserId } from "@dx/domain";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import app from "../../src/app.js";
import type { AppEnv, Bindings } from "../../src/http/types.js";
import { pluginWebRoutes } from "../../src/plugins/screens/web-routes.js";
import { buildZip } from "../../src/settings/plugins/bundles/zip-fixture.js";
import {
  TEST_CONFIG_ENCRYPTION_KEYS,
  TEST_RUNNER_PROFILE_CATALOG,
} from "../../src/testing/bindings.js";

/**
 * The screen document and file routes stay off Core's app until the screen
 * host ships (wiki/plugin-screens-design.md, build item 4). Ways this could
 * go wrong, each checked below:
 *
 * 1. Core's app serves either route before item 4 mounts it, so a plugin's
 *    files answer from dx's origin without the host's frame and policy.
 * 2. The test asks for URLs that would 404 anyway (a wrong tree, view, or
 *    path), so a mounted route would pass it: the same URLs answer 200 from
 *    the routes mounted beside the app, for the same install and person,
 *    and the app's answer is its own "Route not found.", not a route's.
 * 3. The routes read who is asking from something Core's app does not set
 *    for /v1/plugins (`actor` is set only under a Thread's routes), so
 *    once mounted they refuse everyone: the control sets only `principal`.
 */

const origin = "http://dx.test";
const bindings = {
  DB: env.DB,
  DX_STORAGE: env.DX_STORAGE,
  LOADER: env.LOADER,
  REALTIME_HUB: env.REALTIME_HUB,
  DX_ENV: "local",
  DX_AUTH_URL: origin,
  DX_AUTH_TRUSTED_ORIGINS: origin,
  DX_CONFIG_ENCRYPTION_KEYS: TEST_CONFIG_ENCRYPTION_KEYS,
  BETTER_AUTH_SECRET: "web-routes-unmounted-secret-0000000000",
  AI: { run: async () => ({}) },
  DX_RUNNER_PROFILE_CATALOG: TEST_RUNNER_PROFILE_CATALOG,
} as unknown as Bindings;

const screenPlugin = () =>
  buildZip([
    {
      name: "plugin.json",
      content: JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
        name: "acme.oncall",
        version: "1.5.0",
        extensions: {
          "dev.dxcode": {
            apiVersion: 1,
            entry: "dev.dxcode/index.js",
            views: [
              {
                id: "oncall",
                title: "On-call schedule",
                module: "web/oncall.js",
              },
            ],
          },
        },
      }),
    },
    { name: "dev.dxcode/index.js", content: "export default () => {};\n" },
    { name: "web/oncall.js", content: "export default {};\n" },
  ]);

describe("the screen document and file routes before the screen host", () => {
  it("answer 404 from Core's app for URLs the routes themselves serve", async () => {
    const email = "web-routes-unmounted@example.test";
    const signedUp = await app.request(
      "/api/auth/sign-up/email",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin,
          "cf-connecting-ip": "203.0.113.211",
        },
        body: JSON.stringify({
          name: "Ada",
          email,
          password: "web-routes-unmounted-password",
        }),
      },
      bindings,
    );
    expect(signedUp.status).toBe(200);
    const cookie = signedUp.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
    const call = (path: string, init: RequestInit = {}) =>
      app.request(
        path,
        { ...init, headers: { cookie, origin, ...(init.headers ?? {}) } },
        bindings,
      );

    // A personal screen plugin, installed through Core's install routes.
    const bytes = await screenPlugin();
    const upload = {
      method: "POST",
      headers: { "content-type": "application/zip" },
      body: bytes,
    };
    const bundles = "/v1/settings/personal/plugin-bundles";
    const preview = await call(`${bundles}/preview?name=oncall.zip`, upload);
    expect(preview.status).toBe(200);
    const { integrity } = (
      (await preview.json()) as { data: { integrity: string } }
    ).data;
    const installed = await call(
      `${bundles}?name=oncall.zip&integrity=${integrity}&acceptPermissions=1`,
      upload,
    );
    expect(installed.status).toBe(201);
    const installId = ((await installed.json()) as { data: { id: string } })
      .data.id;
    const row = await env.DB.prepare(
      `SELECT plugin.target_id AS userId,
              json_extract(version.manifest_json, '$.code.webTree') AS tree
         FROM trusted_plugin plugin JOIN trusted_plugin_version version
           ON version.plugin_id = plugin.id AND version.version = plugin.active_version
        WHERE plugin.id = ?`,
    )
      .bind(installId)
      .first<{ userId: UserId; tree: string }>();
    expect(row?.tree).toMatch(/^[0-9a-f]{64}$/);
    const tree = row?.tree as string;
    // Accepted, so a mounted route would serve the person.
    await env.DB.prepare(
      "UPDATE trusted_plugin SET screens_accepted_at = ? WHERE id = ?",
    )
      .bind(new Date().toISOString(), installId)
      .run();

    const urls = [
      pluginScreenDocumentPath({ installId, tree, view: "oncall" }),
      pluginWebFilePath({ installId, tree, path: "web/oncall.js" }),
    ];

    // The control: the routes, mounted, serve these URLs to this person.
    const mounted = new Hono<AppEnv>()
      .use(async (context, next) => {
        context.set("requestId", "req_unmounted");
        // What Core's authentication sets for /v1/* (no `actor` here).
        context.set("principal", { userId: row?.userId } as never);
        await next();
      })
      .route("/v1/plugins", pluginWebRoutes);
    for (const url of urls)
      expect(
        (
          await mounted.request(
            `${origin}${url}`,
            // A frame loads the document; the routes refuse anything else.
            { headers: { "sec-fetch-dest": "iframe" } },
            bindings,
          )
        ).status,
        url,
      ).toBe(200);

    // Core's app, signed in as the same person: no route matches, so the
    // app's own 404 answers, not a route's refusal.
    for (const url of urls) {
      const response = await call(url, {
        headers: { "sec-fetch-dest": "iframe" },
      });
      expect(response.status, url).toBe(404);
      expect(await response.json(), url).toMatchObject({
        status: "error",
        data: { code: "NOT_FOUND", message: "Route not found." },
      });
    }
  });
});
