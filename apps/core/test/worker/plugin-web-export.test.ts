import { env } from "cloudflare:test";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import app from "../../src/app.js";
import type { Bindings } from "../../src/http/types.js";
import { pluginWebPrefix } from "../../src/settings/plugins/bundles/web-files.js";
import { readZipArchive } from "../../src/settings/plugins/bundles/zip.js";
import { buildZip } from "../../src/settings/plugins/bundles/zip-fixture.js";
import {
  TEST_CONFIG_ENCRYPTION_KEYS,
  TEST_RUNNER_PROFILE_CATALOG,
} from "../../src/testing/bindings.js";

/**
 * An export, or a copy installed from a share link, reads the install's
 * active version and then each of its web/ files from R2, through Core's
 * routes. Ways it could go wrong, each checked below:
 *
 * 1. An update switches between the two reads and frees a file only the
 *    old version named: the export, or the copy, is handed the plugin
 *    without that file, and nobody is told.
 * 2. A file of the version that is still active is gone from R2 (lost, not
 *    replaced): the person is told to try again, which fails forever.
 * 3. Asked again after an update, the read misses a file of the new
 *    version.
 * 4. The app is removed between the two reads (its objects purged): the
 *    person is told a file is lost, and a loss is logged that never was.
 */

const CHANGED = "The plugin was updated while dx read its files. Try again.";
const REMOVED = "The plugin was removed while dx read its files.";
const origin = "http://dx.test";
const endpoint = "/v1/settings/personal/plugin-bundles";

/**
 * The app's bindings with R2 wrapped: before the first read of a web file
 * after `armed` is set, it runs `armed` once (an update, a delete).
 */
const harness = () => {
  let armed: (() => Promise<void>) | undefined;
  const storage = new Proxy(env.DX_STORAGE, {
    get(target, property, receiver) {
      if (property !== "get") {
        // workerd's binding methods need the binding itself as `this`.
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      }
      return async (key: string, ...rest: Array<unknown>) => {
        if (armed !== undefined && key.startsWith("plugin-web/")) {
          const run = armed;
          armed = undefined;
          await run();
        }
        return (target.get as (...args: Array<unknown>) => unknown).call(
          target,
          key,
          ...rest,
        );
      };
    },
  });
  const bindings = {
    DB: env.DB,
    DX_STORAGE: storage,
    DX_ENV: "local",
    DX_AUTH_URL: origin,
    DX_AUTH_TRUSTED_ORIGINS: origin,
    BETTER_AUTH_SECRET: "plugin-web-export-secret-000000000000",
    DX_CONFIG_ENCRYPTION_KEYS: TEST_CONFIG_ENCRYPTION_KEYS,
    DX_RUNNER_PROFILE_CATALOG: TEST_RUNNER_PROFILE_CATALOG,
  } as unknown as Bindings;
  return {
    bindings,
    arm: (run: () => Promise<void>) => {
      armed = run;
    },
  };
};

let signups = 240;
const person = async (
  bindings: Bindings,
  email: string,
): Promise<{ cookie: string }> => {
  signups += 1;
  const response = await app.request(
    "/api/auth/sign-up/email",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        "cf-connecting-ip": `203.0.113.${signups}`,
      },
      body: JSON.stringify({
        name: "Web Export",
        email,
        password: "plugin-web-export-password",
      }),
    },
    bindings,
  );
  expect(response.status).toBe(200);
  return {
    cookie: response.headers.get("set-cookie")?.split(";", 1)[0] ?? "",
  };
};

const call = (
  bindings: Bindings,
  path: string,
  cookie: string,
  init: { method?: string; json?: unknown; zip?: Uint8Array } = {},
) =>
  app.request(
    path,
    {
      method: init.method ?? ((init.json ?? init.zip) ? "POST" : "GET"),
      headers: {
        cookie,
        origin,
        ...(init.json === undefined
          ? {}
          : { "content-type": "application/json" }),
        ...(init.zip === undefined
          ? {}
          : { "content-type": "application/zip" }),
      },
      ...(init.json === undefined ? {} : { body: JSON.stringify(init.json) }),
      ...(init.zip === undefined ? {} : { body: init.zip.slice() }),
    },
    bindings,
  );

const screen = (name: string, version: string, web: Record<string, string>) =>
  buildZip([
    {
      name: "plugin.json",
      content: JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
        name,
        version,
        extensions: {
          "dev.dxcode": {
            apiVersion: 1,
            entry: "dev.dxcode/index.js",
            views: [
              { id: "oncall", title: "On-call", module: "web/oncall.js" },
            ],
          },
        },
      }),
    },
    { name: "dev.dxcode/index.js", content: "export default () => {};\n" },
    ...Object.entries(web).map(([path, content]) => ({
      name: `web/${path}`,
      content,
    })),
  ]);

/** Previews and installs, or updates, a ZIP; answers the install's id. */
const send = async (
  bindings: Bindings,
  cookie: string,
  bytes: Uint8Array,
  id?: string,
) => {
  const base = id === undefined ? endpoint : `${endpoint}/${id}/update`;
  const preview = await call(bindings, `${base}/preview?name=p.zip`, cookie, {
    zip: bytes,
  });
  expect(preview.status).toBe(200);
  const { integrity } = (await preview.json<{ data: { integrity: string } }>())
    .data;
  const applied = await call(
    bindings,
    `${base}?name=p.zip&integrity=${integrity}&acceptPermissions=1`,
    cookie,
    { zip: bytes },
  );
  expect(applied.status, await applied.clone().text()).toBeLessThan(300);
  return ((await applied.json()) as { data: { id: string } }).data.id;
};

/** The web/ paths an exported ZIP carries, sorted. */
const webPaths = async (response: Response) => {
  const bytes = new Uint8Array(await response.arrayBuffer());
  const archive = await Effect.runPromise(
    readZipArchive(bytes, { maxArchiveBytes: 1 << 24, maxEntries: 1_000 }),
  );
  return archive.entries
    .map(({ path }) => path)
    .filter((path) => path.includes("web/"))
    .map((path) => path.slice(path.indexOf("web/")))
    .sort();
};

const messageOf = async (response: Response) =>
  ((await response.json()) as { data?: { message?: string } }).data?.message;

describe("an export during an update", () => {
  it("fails with the update's sentence when an update frees a file between its reads, and reads the new version whole next time", async () => {
    const { bindings, arm } = harness();
    const { cookie } = await person(bindings, "web-export-changed@example.com");
    const id = await send(
      bindings,
      cookie,
      await screen("acme.export-changed", "1.0.0", {
        "oncall.js": "export default 1;",
        "x.css": "x{}",
      }),
    );
    const next = await screen("acme.export-changed", "1.1.0", {
      "oncall.js": "export default 2;",
      "y.css": "y{}",
    });
    // The export read version 1.0.0; the update switches and frees x.css
    // before the export reads the files.
    arm(async () => {
      await send(bindings, cookie, next, id);
    });
    const exported = await call(bindings, `${endpoint}/${id}/export`, cookie);
    expect(exported.status).toBeGreaterThanOrEqual(400);
    expect(await messageOf(exported)).toBe(CHANGED);
    const again = await call(bindings, `${endpoint}/${id}/export`, cookie);
    expect(again.status).toBe(200);
    expect(await webPaths(again)).toEqual(["web/oncall.js", "web/y.css"]);
  });

  it("fails without asking to try again when a file of the active version is lost", async () => {
    const { bindings } = harness();
    const { cookie } = await person(bindings, "web-export-lost@example.com");
    const id = await send(
      bindings,
      cookie,
      await screen("acme.export-lost", "1.0.0", {
        "oncall.js": "export default 1;",
        "x.css": "x{}",
      }),
    );
    const keys = (
      await env.DX_STORAGE.list({ prefix: pluginWebPrefix(id) })
    ).objects.map(({ key }) => key);
    expect(keys).toHaveLength(2);
    await env.DX_STORAGE.delete(keys[0] as string);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const exported = await call(bindings, `${endpoint}/${id}/export`, cookie);
      expect(exported.status).toBeGreaterThanOrEqual(400);
      const message = await messageOf(exported);
      expect(message).toBe("dx could not read the plugin's files.");
      expect(message).not.toMatch(/try again/i);
    }
  });

  it("fails with the removal's sentence when the app is removed between its reads", async () => {
    const { bindings, arm } = harness();
    const { cookie } = await person(bindings, "web-export-removed@example.com");
    const id = await send(
      bindings,
      cookie,
      await screen("acme.export-removed", "1.0.0", {
        "oncall.js": "export default 1;",
        "x.css": "x{}",
      }),
    );
    // The export read the active version; the app is removed (its objects
    // purged) before the export reads the first file.
    arm(async () => {
      const removed = await call(bindings, `${endpoint}/${id}`, cookie, {
        method: "DELETE",
      });
      expect(removed.status).toBeLessThan(300);
    });
    const exported = await call(bindings, `${endpoint}/${id}/export`, cookie);
    expect(exported.status).toBeGreaterThanOrEqual(400);
    expect(await messageOf(exported)).toBe(REMOVED);
    expect(
      (await env.DX_STORAGE.list({ prefix: pluginWebPrefix(id) })).objects,
    ).toEqual([]);
  });
});

describe("a copy from a share link during an update", () => {
  const share = async (bindings: Bindings, cookie: string, id: string) => {
    const link = await call(bindings, `${endpoint}/${id}/share`, cookie, {
      method: "POST",
    });
    expect(link.status).toBe(201);
    return ((await link.json()) as { data: { token: string } }).data.token;
  };
  const copy = async (bindings: Bindings, cookie: string, token: string) => {
    const preview = await call(bindings, `${endpoint}/preview`, cookie, {
      json: { share: token },
    });
    expect(preview.status, await preview.clone().text()).toBe(200);
    const { integrity } = (
      await preview.json<{ data: { integrity: string } }>()
    ).data;
    return () =>
      call(bindings, endpoint, cookie, {
        json: { share: token, reviewedIntegrity: integrity },
      });
  };

  it("fails with the update's sentence when the sharer updates between its reads, and copies the new version whole next time", async () => {
    const { bindings, arm } = harness();
    const sharer = await person(bindings, "web-share-changed@example.com");
    const recipient = await person(bindings, "web-share-copy@example.com");
    const id = await send(
      bindings,
      sharer.cookie,
      await screen("acme.share-changed", "1.0.0", {
        "oncall.js": "export default 1;",
        "x.css": "x{}",
      }),
    );
    const token = await share(bindings, sharer.cookie, id);
    const install = await copy(bindings, recipient.cookie, token);
    const next = await screen("acme.share-changed", "1.1.0", {
      "oncall.js": "export default 2;",
      "y.css": "y{}",
    });
    arm(async () => {
      await send(bindings, sharer.cookie, next, id);
    });
    const copied = await install();
    expect(copied.status).toBeGreaterThanOrEqual(400);
    expect(await messageOf(copied)).toBe(CHANGED);
    // Asked again: the copy carries the new version, every file of it.
    const again = await (await copy(bindings, recipient.cookie, token))();
    expect(again.status, await again.clone().text()).toBe(201);
    const copyId = ((await again.json()) as { data: { id: string } }).data.id;
    const exported = await call(
      bindings,
      `${endpoint}/${copyId}/export`,
      recipient.cookie,
    );
    expect(await webPaths(exported)).toEqual(["web/oncall.js", "web/y.css"]);
  });

  it("fails without asking to try again when a file of the sharer's active version is lost", async () => {
    const { bindings } = harness();
    const sharer = await person(bindings, "web-share-lost@example.com");
    const recipient = await person(bindings, "web-share-lost-copy@example.com");
    const id = await send(
      bindings,
      sharer.cookie,
      await screen("acme.share-lost", "1.0.0", {
        "oncall.js": "export default 1;",
        "x.css": "x{}",
      }),
    );
    const token = await share(bindings, sharer.cookie, id);
    const install = await copy(bindings, recipient.cookie, token);
    const keys = (
      await env.DX_STORAGE.list({ prefix: pluginWebPrefix(id) })
    ).objects.map(({ key }) => key);
    await env.DX_STORAGE.delete(keys[0] as string);
    const copied = await install();
    expect(copied.status).toBeGreaterThanOrEqual(400);
    const message = await messageOf(copied);
    expect(message).toBe("dx could not read the plugin's web files.");
    expect(message).not.toMatch(/try again/i);
  });

  it("fails with the removal's sentence when the sharer removes the app between its reads", async () => {
    const { bindings, arm } = harness();
    const sharer = await person(bindings, "web-share-removed@example.com");
    const recipient = await person(
      bindings,
      "web-share-removed-copy@example.com",
    );
    const id = await send(
      bindings,
      sharer.cookie,
      await screen("acme.share-removed", "1.0.0", {
        "oncall.js": "export default 1;",
        "x.css": "x{}",
      }),
    );
    const token = await share(bindings, sharer.cookie, id);
    const install = await copy(bindings, recipient.cookie, token);
    arm(async () => {
      const removed = await call(bindings, `${endpoint}/${id}`, sharer.cookie, {
        method: "DELETE",
      });
      expect(removed.status).toBeLessThan(300);
    });
    const copied = await install();
    expect(copied.status).toBeGreaterThanOrEqual(400);
    expect(await messageOf(copied)).toBe(REMOVED);
  });
});
