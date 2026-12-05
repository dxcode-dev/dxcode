import type { DatabaseSync } from "node:sqlite";
import { pluginScreenDocumentPath, pluginWebFilePath } from "@dx/api";
import {
  type PluginTarget,
  SCREEN_FEATURES_OFF,
  screenFrameAllow,
  screenPermissionsPolicy,
} from "@dx/domain";
import { Hono } from "hono";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { AppEnv, Bindings } from "../../http/types.js";
import {
  memoryBucket,
  migratedTemplate,
  pluginService,
  screenPackage,
  seedPeople,
  sqliteD1,
} from "../../testing/plugin-web-fixture.js";
import { PLUGIN_UI_KIT_VERSION } from "./kit.js";
import { pluginWebRoutes } from "./web-routes.js";

/*
 * The screen document and file routes (wiki/plugin-screens-design.md, "The
 * URLs"), in the form of threads/terminal-route.test.ts, on the real
 * migrations and the real install service. Ways they could fail, each
 * covered below:
 *
 * 1. A draft, or a personal install its person has not accepted, is
 *    served from dx's origin.
 * 2. A tree that is not the active version's answers, so an old screen
 *    keeps loading after an update.
 * 3. A person the install does not run for (another workspace's, someone
 *    who left, the owner of another personal install) is served.
 * 4. An install turned off or removed still answers.
 * 5. The document is cacheable, or a file is served without its media
 *    type, `nosniff`, or the immutable cache, or an SVG opened by itself
 *    runs with dx's origin.
 * 6. A view or path outside the tree answers, by name or by `..`.
 */

const template = migratedTemplate();
afterEach(() => template.close());
afterAll(() => template.remove());

const ACME: PluginTarget = { scope: "workspace", id: "org_acme" } as never;
const ADA_PERSONAL: PluginTarget = {
  scope: "personal",
  id: "usr_ada",
} as never;

/** What a browser sends for a document a frame loads. */
const FRAME = { "sec-fetch-dest": "iframe" };

const web = [
  { name: "web/oncall.js", content: "export default {};\n" },
  {
    name: "web/img/logo.svg",
    content: "<svg xmlns='http://www.w3.org/2000/svg'/>",
  },
];

const setup = async () => {
  const sqlite = template.copy();
  seedPeople(sqlite);
  const db = sqliteD1(sqlite);
  const r2 = memoryBucket();
  const plugins = pluginService(db, r2.bucket);
  const workspace = await plugins.install(
    ACME,
    await screenPackage(web),
    "usr_ada",
  );
  const personal = await plugins.install(
    ADA_PERSONAL,
    await screenPackage(web, { name: "acme.personal" }),
    "usr_ada",
  );
  const as = (userId: string) => {
    const app = new Hono<AppEnv>()
      .use(async (context, next) => {
        context.set("requestId", "req_test");
        context.set("principal", { userId } as never);
        await next();
      })
      .route("/v1/plugins", pluginWebRoutes);
    // A browser loading the document in a frame, as the screen layer does.
    return (path: string, headers: Record<string, string> = FRAME) =>
      app.request(`http://dx.test${path}`, { headers }, {
        DB: db,
        DX_STORAGE: r2.bucket,
      } as unknown as Bindings);
  };
  const urls = (
    install: { id: string; manifest: { code?: { webTree?: string } } },
    tree?: string,
  ) => {
    const at = {
      installId: install.id,
      tree: tree ?? install.manifest.code?.webTree ?? "",
    };
    return {
      document: pluginScreenDocumentPath({ ...at, view: "oncall" }),
      module: pluginWebFilePath({ ...at, path: "web/oncall.js" }),
      svg: pluginWebFilePath({ ...at, path: "img/logo.svg" }),
    };
  };
  return { sqlite, db, r2, plugins, workspace, personal, as, urls };
};

const statuses = async (
  request: (path: string) => Promise<Response> | Response,
  paths: ReadonlyArray<string>,
) => Promise.all(paths.map(async (path) => (await request(path)).status));

const accept = (sqlite: DatabaseSync, id: string) =>
  sqlite
    .prepare(
      "UPDATE trusted_plugin SET screens_accepted_at = '2026-12-04T11:00:00.000Z' WHERE id = ?",
    )
    .run(id);

describe("a screen's document and files", () => {
  it("serves a workspace install to its member: the document no-store, files immutable", async () => {
    const { workspace, as, urls, r2 } = await setup();
    const ben = as("usr_ben");
    const at = urls(workspace);
    expect(at.document).toMatch(
      /^\/v1\/plugins\/plg_[^/]+\/web\/[0-9a-f]{64}\/oncall$/,
    );

    const document = await ben(at.document);
    expect(document.status).toBe(200);
    expect(document.headers.get("content-type")).toBe(
      "text/html; charset=utf-8",
    );
    // No proxy may add its script to the document (Cloudflare's Web
    // Analytics beacon did on a branch preview).
    expect(document.headers.get("cache-control")).toBe(
      "no-store, no-transform",
    );
    expect(document.headers.get("x-content-type-options")).toBe("nosniff");
    expect(document.headers.get("content-security-policy")).toContain(
      "frame-ancestors 'self'",
    );
    expect(await document.text()).toContain("<title>On-call schedule</title>");
    // The kit its import map names is kept for a screen open across a deploy.
    await vi.waitFor(() =>
      expect(r2.keys("plugin-screen-kit/")).toEqual([
        `plugin-screen-kit/${PLUGIN_UI_KIT_VERSION}.js`,
      ]),
    );

    const module = await ben(at.module);
    expect(module.status).toBe(200);
    expect(module.headers.get("content-type")).toBe(
      "text/javascript; charset=utf-8",
    );
    expect(module.headers.get("cache-control")).toBe(
      "private, max-age=31536000, immutable",
    );
    expect(module.headers.get("x-content-type-options")).toBe("nosniff");
    expect(module.headers.get("content-security-policy")).toBeNull();
    expect(await module.text()).toBe("export default {};\n");

    // An SVG opened by itself is sandboxed: it never runs as dx.
    const svg = await ben(at.svg);
    expect(svg.status).toBe(200);
    expect(svg.headers.get("content-type")).toBe("image/svg+xml");
    expect(svg.headers.get("content-security-policy")).toContain("sandbox");
  });

  it("sends the document's Permissions-Policy from the same record as the frame's allow", async () => {
    const { workspace, as, urls, db, r2 } = await setup();
    const ben = as("usr_ben");
    const bare = await ben(urls(workspace).document);
    // A screen that declares nothing: every permission on the list is off.
    expect(bare.headers.get("permissions-policy")).toBe(
      screenPermissionsPolicy(screenFrameAllow([])),
    );
    expect(bare.headers.get("permissions-policy")).toMatch(
      /^camera=\(\), microphone=\(\), display-capture=\(\), clipboard-read=\(\), clipboard-write=\(\), fullscreen=\(\), geolocation=\(\), payment=\(\), usb=\(\)/,
    );
    // Every powerful feature no screen may declare is off too.
    for (const feature of SCREEN_FEATURES_OFF)
      expect(bare.headers.get("permissions-policy")).toContain(`${feature}=()`);
    // One that declares the camera gets it for its own origin, nothing more.
    const room = await pluginService(db, r2.bucket).install(
      ACME,
      await screenPackage(web, {
        name: "acme.room",
        screen: { allow: ["camera"] },
      }),
      "usr_ada",
    );
    const camera = await ben(urls(room).document);
    expect(camera.status).toBe(200);
    expect(camera.headers.get("permissions-policy")).toBe(
      screenPermissionsPolicy(screenFrameAllow(["camera"])),
    );
    expect(camera.headers.get("permissions-policy")).toContain(
      "camera=(self), microphone=()",
    );
  });

  it("refuses the document unless a frame loads it (Sec-Fetch-Dest: iframe)", async () => {
    const { workspace, as, urls } = await setup();
    const ben = as("usr_ben");
    const at = urls(workspace);
    const refused: ReadonlyArray<Record<string, string>> = [
      {},
      { "sec-fetch-dest": "document" },
      { "sec-fetch-dest": "empty" },
      { "sec-fetch-dest": "script" },
    ];
    for (const headers of refused) {
      const response = await ben(at.document, headers);
      expect(response.status, JSON.stringify(headers)).toBe(404);
      expect(await response.text()).not.toContain("<title>");
    }
    expect((await ben(at.document, FRAME)).status).toBe(200);
    // Files are fetched as scripts, styles, and images, not as frames.
    expect((await ben(at.module, { "sec-fetch-dest": "script" })).status).toBe(
      200,
    );
  });

  it("answers 404 for a person the install does not run for", async () => {
    const { workspace, personal, as, urls, sqlite } = await setup();
    accept(sqlite, personal.id);
    const cy = as("usr_cy");
    expect(await statuses(cy, Object.values(urls(workspace)))).toEqual([
      404, 404, 404,
    ]);
    // Ada's accepted personal install runs for Ada only.
    expect(
      await statuses(as("usr_ben"), Object.values(urls(personal))),
    ).toEqual([404, 404, 404]);
    expect(
      await statuses(as("usr_ada"), Object.values(urls(personal))),
    ).toEqual([200, 200, 200]);
    // A member who leaves reaches none of it.
    sqlite.prepare("DELETE FROM member WHERE userId = 'usr_ben'").run();
    expect(
      await statuses(as("usr_ben"), Object.values(urls(workspace))),
    ).toEqual([404, 404, 404]);
  });

  it("answers 404 for a personal install its person has not accepted, and for a draft", async () => {
    const { personal, as, urls } = await setup();
    const ada = as("usr_ada");
    expect(await statuses(ada, Object.values(urls(personal)))).toEqual([
      404, 404, 404,
    ]);
    // A draft is never an install row: any id answers the same.
    const draft = urls({
      id: "plg_00000000-0000-4000-8000-000000000001",
      manifest: { code: { webTree: personal.manifest.code?.webTree ?? "" } },
    });
    expect(await statuses(ada, Object.values(draft))).toEqual([404, 404, 404]);
  });

  it("answers 404 for a tree that is not the active version's, as after an update", async () => {
    const { workspace, plugins, as, urls } = await setup();
    const ben = as("usr_ben");
    const old = urls(workspace);
    expect(await statuses(ben, [old.document, old.module])).toEqual([200, 200]);
    const updated = await plugins.update(
      ACME,
      workspace.id,
      await screenPackage(
        [
          { name: "web/oncall.js", content: "export default { v: 2 };\n" },
          web[1] as never,
        ],
        {
          version: "1.5.1",
        },
      ),
      "usr_ada",
    );
    expect(await statuses(ben, [old.document, old.module, old.svg])).toEqual([
      404, 404, 404,
    ]);
    const now = urls(updated);
    expect(await statuses(ben, [now.document, now.module])).toEqual([200, 200]);
    expect(await (await ben(now.module)).text()).toBe(
      "export default { v: 2 };\n",
    );
    const forged = urls(workspace, "0".repeat(64));
    expect(await statuses(ben, Object.values(forged))).toEqual([404, 404, 404]);
  });

  it("answers 404 once the install is turned off or removed", async () => {
    const { workspace, plugins, as, urls, sqlite } = await setup();
    const ben = as("usr_ben");
    sqlite
      .prepare("UPDATE trusted_plugin SET enabled = 0 WHERE id = ?")
      .run(workspace.id);
    expect(await statuses(ben, Object.values(urls(workspace)))).toEqual([
      404, 404, 404,
    ]);
    sqlite
      .prepare("UPDATE trusted_plugin SET enabled = 1 WHERE id = ?")
      .run(workspace.id);
    expect(await statuses(ben, Object.values(urls(workspace)))).toEqual([
      200, 200, 200,
    ]);
    await plugins.remove(ACME, workspace.id, "usr_ada");
    expect(await statuses(ben, Object.values(urls(workspace)))).toEqual([
      404, 404, 404,
    ]);
  });

  it("answers 404 for a view or a file outside the tree", async () => {
    const { workspace, as } = await setup();
    const ben = as("usr_ben");
    const tree = workspace.manifest.code?.webTree ?? "";
    const base = `/v1/plugins/${workspace.id}/web/${tree}`;
    expect(
      await statuses(ben, [
        `${base}/dashboard`,
        `${base}/missing.js`,
        `${base}/../../${tree}/oncall.js`,
        `${base}/%2e%2e/dev.dxcode/index.js`,
        `${base}/web/oncall.js`,
        `/v1/plugins/not-an-id/web/${tree}/oncall`,
        `/v1/plugins/${workspace.id}/web/not-a-tree/oncall.js`,
      ]),
    ).toEqual([404, 404, 404, 404, 404, 404, 404]);
    const refused = await ben(`${base}/missing.js`);
    expect(refused.headers.get("cache-control")).toBe("no-store");
    expect(await refused.json()).toMatchObject({
      status: "error",
      data: { code: "NOT_FOUND" },
    });
  });
});
