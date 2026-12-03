import { env } from "cloudflare:test";
import { type PluginCapabilityInput, pluginCapabilities } from "@dx/domain";
import { afterEach, describe, expect, it, vi } from "vitest";
import app from "../../src/app.js";
import type { Bindings } from "../../src/http/types.js";
import { buildZip } from "../../src/settings/plugins/bundles/zip-fixture.js";
import { TEST_CONFIG_ENCRYPTION_KEYS } from "../../src/testing/bindings.js";

/**
 * Direct triggers (wiki/plugin-platform-direction.md, "Triggers"), through
 * the same HTTP calls the Plugins page, the Triggers page, and an outside
 * sender make, with the plugin's code on a real Dynamic Worker.
 *
 * Ways it could fail, each covered below:
 * - installing does not make the trigger, makes it for the wrong person, or
 *   lets a person make or revoke one;
 * - an update makes a second trigger, drops one still declared, or keeps one
 *   no longer declared; uninstalling leaves it answering;
 * - the URL the code reads is not the one that works, or survives a rotate;
 * - a wrong capability, a paused trigger, an install that is off, a body
 *   over the cap, or a flood reaches the code;
 * - the code sees `authorization`, cookies, or a header its manifest did not
 *   name, or not the public URL the sender signed;
 * - a reply runs script on dx's origin: HTML or XHTML without the sandbox
 *   headers, or a plugin's own security header or cookie getting through;
 * - a request leaves no history, or the history holds the capability;
 * - a queued trigger behaves differently: GET and sub-paths still 404;
 * - a reply redirects anywhere but dx's own account-link confirm page
 *   (another origin, another dx path, a relative or protocol-relative URL,
 *   a query or fragment, a malformed token), or with a status other than
 *   302 or 303, or carries a Location on any other reply.
 */

const origin = "http://dx.test";
const bindings: Bindings = {
  DB: env.DB,
  LOADER: (env as unknown as { LOADER: WorkerLoader }).LOADER,
  DX_ENV: "local",
  DX_AUTH_URL: origin,
  DX_AUTH_TRUSTED_ORIGINS: origin,
  DX_CONFIG_ENCRYPTION_KEYS: TEST_CONFIG_ENCRYPTION_KEYS,
  BETTER_AUTH_SECRET: "plugin-trigger-direct-secret-0000000",
  PLUGIN_TRIGGER_DELIVERY: env.PLUGIN_TRIGGER_DELIVERY,
};

const signUp = async () => {
  const response = await app.request(
    "/api/auth/sign-up/email",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        "cf-connecting-ip": `203.0.113.${Math.floor(Math.random() * 250) + 1}`,
      },
      body: JSON.stringify({
        name: "Direct Owner",
        email: `trigger-direct-${crypto.randomUUID()}@example.test`,
        password: "trigger-direct-password-123",
      }),
    },
    bindings,
  );
  expect(response.status).toBe(200);
  return response.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
};

interface Call {
  readonly status: number;
  readonly body: { data: Record<string, unknown> };
}

const settings =
  (cookie: string) =>
  async (
    path: string,
    init: { readonly method?: string; readonly body?: unknown } = {},
  ): Promise<Call> => {
    const response = await app.request(
      path,
      {
        method: init.method ?? "GET",
        headers: { cookie, origin, "content-type": "application/json" },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      },
      bindings,
    );
    return {
      status: response.status,
      body: (await response.json()) as { data: Record<string, unknown> },
    };
  };

const handler = `export default (dx) => {
  dx.on("trigger.request", async (event, ctx) => {
    if (event.path === "/html")
      return {
        headers: {
          "content-type": "text/html",
          "content-security-policy": "default-src *",
          "set-cookie": "taken=1",
        },
        body: "<script>alert(document.cookie)</script>",
      };
    if (event.path === "/xml")
      return {
        headers: { "content-type": "application/xhtml+xml" },
        body: '<html xmlns="http://www.w3.org/1999/xhtml"><script>alert(1)</script></html>',
      };
    if (event.path === "/nothing") return undefined;
    if (event.path === "/redirect-cached") {
      const query = new URLSearchParams(event.query);
      return {
        status: 302,
        headers: { location: query.get("to"), "cache-control": "public, max-age=3600" },
      };
    }
    if (event.path === "/redirect-number")
      return { status: 302, headers: { location: 302 } };
    if (event.path === "/redirect") {
      const query = new URLSearchParams(event.query);
      return {
        status: Number(query.get("status")),
        headers: { location: query.get("to") },
      };
    }
    if (event.path === "/205") return { status: 205, body: "reset" };
    if (event.path === "/crlf")
      return { headers: { "content-type": "text/plain\\r\\nx-injected: 1" }, body: "x" };
    if (event.path === "/log-url") {
      ctx.log.info("calling back to " + event.url, { url: event.url, nested: [event.url] });
      return { status: 200, body: "logged" };
    }
    if (event.path === "/throw-url") throw new Error("could not reach " + event.url);
    if (event.path === "/log-long") {
      // The capability straddles where the log line is cut.
      ctx.log.info("x".repeat(1911) + event.url);
      return { status: 200, body: "logged" };
    }
    if (event.path === "/throw-long") throw new Error("y".repeat(211) + event.url);
    return {
      status: 200,
      body: {
        name: event.trigger.name,
        method: event.method,
        url: event.url,
        path: event.path,
        query: event.query,
        headers: event.headers,
        body: event.body,
        own: await ctx.triggers.url(event.trigger.name),
      },
    };
  });
};`;

const pluginZip = (
  name: string,
  triggers: ReadonlyArray<{ name: string; headers: ReadonlyArray<string> }>,
  version = "1.0.0",
) =>
  buildZip([
    {
      name: "plugin.json",
      content: JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
        name,
        displayName: "Caller",
        version,
        extensions: {
          "dev.dxcode": {
            apiVersion: 1,
            entry: "dev.dxcode/index.js",
            triggers: triggers.map((trigger) => ({
              ...trigger,
              delivery: "direct",
            })),
            permissions: {},
          },
        },
      }),
    },
    { name: "dev.dxcode/index.js", content: handler },
  ]);

const zipCall = (cookie: string, path: string, zip: Uint8Array) =>
  app.request(
    path,
    {
      method: "POST",
      headers: { cookie, origin, "content-type": "application/zip" },
      body: zip.slice(),
    },
    bindings,
  );

const install = async (cookie: string, zip: Uint8Array) => {
  const preview = await zipCall(
    cookie,
    "/v1/settings/personal/plugin-bundles/preview?name=p.zip",
    zip,
  );
  expect(preview.status).toBe(200);
  const { data } = await preview.json<{ data: { integrity: string } }>();
  const installed = await zipCall(
    cookie,
    `/v1/settings/personal/plugin-bundles?name=p.zip&integrity=${data.integrity}`,
    zip,
  );
  expect(installed.status).toBe(201);
  return (await installed.json<{ data: { id: string } }>()).data.id;
};

const update = async (cookie: string, pluginId: string, zip: Uint8Array) => {
  const base = `/v1/settings/personal/plugin-bundles/${pluginId}/update`;
  const preview = await zipCall(cookie, `${base}/preview?name=p.zip`, zip);
  expect(preview.status).toBe(200);
  const { data } = await preview.json<{ data: { integrity: string } }>();
  const updated = await zipCall(
    cookie,
    `${base}?name=p.zip&integrity=${data.integrity}&acceptPermissions=1`,
    zip,
  );
  expect(updated.status).toBe(200);
};

interface TriggerRow {
  readonly id: string;
  readonly owner_user_id: string;
  readonly capability_name: string;
  readonly plugin_version: string;
  readonly status: string;
  readonly delivery: string;
}

const rows = async (pluginId: string) =>
  (
    await env.DB.prepare(
      `SELECT id, owner_user_id, capability_name, plugin_version, status, delivery
         FROM plugin_trigger WHERE plugin_id = ? ORDER BY capability_name, created_at`,
    )
      .bind(pluginId)
      .all<TriggerRow>()
  ).results;

/** What the plugin's code reads as its trigger's URL. */
const ownUrl = async (base: string) => {
  const response = await app.request(base, { method: "GET" }, bindings);
  expect(response.status).toBe(200);
  return ((await response.json()) as { own: string }).own;
};

const setup = async (
  triggers: ReadonlyArray<{ name: string; headers: ReadonlyArray<string> }> = [
    { name: "calls", headers: ["x-vobiz-signature-v3"] },
  ],
) => {
  const cookie = await signUp();
  const name = `com.example.caller-${crypto.randomUUID().slice(0, 8)}`;
  const pluginId = await install(cookie, await pluginZip(name, triggers));
  const [trigger] = await rows(pluginId);
  if (trigger === undefined) throw new Error("Expected a direct trigger.");
  // The URL comes from the plugin's own code; the test learns it by
  // asking the code, as an author would log it.
  const { directTriggerUrl } = await import(
    "../../src/settings/triggers/direct.js"
  );
  const base = await directTriggerUrl(
    bindings,
    env.DB,
    pluginId,
    trigger.capability_name,
  );
  if (base === undefined) throw new Error("Expected a URL.");
  return { cookie, name, pluginId, trigger, base };
};

const expectSandboxed = (response: Response) => {
  expect(response.headers.get("content-security-policy")).toBe(
    "default-src 'none'; sandbox",
  );
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  expect(response.headers.get("set-cookie")).toBeNull();
};

afterEach(() => {
  vi.restoreAllMocks();
});

/** Every line Core's logger writes while `run` runs, as text. */
const loggedDuring = async (run: () => Promise<unknown>) => {
  const lines: Array<string> = [];
  for (const level of ["debug", "info", "warn", "error", "log"] as const)
    vi.spyOn(console, level).mockImplementation((...values: unknown[]) => {
      lines.push(
        values.map((value) => JSON.stringify(value) ?? String(value)).join(" "),
      );
    });
  await run();
  vi.restoreAllMocks();
  return lines.join("\n");
};

const capabilityOf = (url: string) => url.split("/").at(-1) ?? "";

const historyOf = async (cookie: string, triggerId: string) =>
  (
    (await settings(cookie)("/v1/settings/personal/triggers")).body.data
      .items as Array<{
      id: string;
      requests?: Array<{ method: string; path: string; status: number }>;
    }>
  ).find(({ id }) => id === triggerId)?.requests ?? [];

describe("direct triggers", () => {
  it("are made with the install, kept across updates, and revoked on uninstall", async () => {
    const { cookie, name, pluginId, trigger, base } = await setup();
    const call = settings(cookie);
    const user = (await call("/v1/settings/personal/triggers")).body.data;
    // Made for the installer, shown as the plugin's, never offered to make.
    expect(trigger).toMatchObject({
      capability_name: "calls",
      status: "active",
      delivery: "direct",
    });
    const items = user.items as Array<{
      id: string;
      deliveryMode?: string;
      pluginDisplayName: string;
    }>;
    expect(items).toContainEqual(
      expect.objectContaining({
        id: trigger.id,
        deliveryMode: "direct",
        pluginDisplayName: "Caller",
      }),
    );
    const offered = user.availableCapabilities as Array<{
      pluginId: string;
      capabilityName: string;
      version: string;
      deliveryMode?: string;
    }>;
    const direct = offered.find(
      (capability) => capability.pluginId === pluginId,
    );
    expect(direct?.deliveryMode).toBe("direct");
    const made = await call("/v1/settings/personal/triggers", {
      method: "POST",
      body: {
        pluginId,
        pluginVersion: direct?.version,
        capabilityName: "calls",
      },
    });
    expect(made.status).toBe(403);
    // A person pauses it; revoking goes with the install.
    expect(
      (
        await call(`/v1/settings/personal/triggers/${trigger.id}`, {
          method: "DELETE",
        })
      ).status,
    ).toBe(409);

    // An update that adds a header and a trigger keeps the first one.
    await update(
      cookie,
      pluginId,
      await pluginZip(
        name,
        [
          { name: "calls", headers: ["x-vobiz-signature-v3", "x-extra"] },
          { name: "other", headers: [] },
        ],
        "1.1.0",
      ),
    );
    const afterUpdate = await rows(pluginId);
    expect(
      afterUpdate.map(({ capability_name, status }) => [
        capability_name,
        status,
      ]),
    ).toEqual([
      ["calls", "active"],
      ["other", "active"],
    ]);
    expect(afterUpdate[0]?.id).toBe(trigger.id);
    expect(afterUpdate[0]?.plugin_version).not.toBe(trigger.plugin_version);
    expect(await ownUrl(base)).toBe(base);

    // An update that drops one revokes it.
    await update(
      cookie,
      pluginId,
      await pluginZip(name, [{ name: "calls", headers: [] }], "1.2.0"),
    );
    expect(
      (await rows(pluginId)).map(({ capability_name, status }) => [
        capability_name,
        status,
      ]),
    ).toEqual([
      ["calls", "active"],
      ["other", "revoked"],
    ]);

    const removed = await app.request(
      `/v1/settings/personal/plugin-bundles/${pluginId}`,
      { method: "DELETE", headers: { cookie, origin } },
      bindings,
    );
    expect(removed.status).toBeLessThan(300);
    expect(
      (await rows(pluginId)).every(({ status }) => status === "revoked"),
    ).toBe(true);
    expect((await app.request(base, { method: "GET" }, bindings)).status).toBe(
      403,
    );
  });

  it("hands the code the request as it arrived, minus credentials, and returns its reply", async () => {
    const { base } = await setup();
    const response = await app.request(
      `${base}/answer/c_0123456789abcdef?leg=a`,
      {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "x-vobiz-signature-v3": "c2lnbmF0dXJl",
          "x-not-declared": "hidden",
          authorization: "Bearer stolen",
          cookie: "better-auth.session_token=stolen",
        },
        body: "CallUUID=abc&Event=StartApp",
      },
      bindings,
    );
    expect(response.status).toBe(200);
    expectSandboxed(response);
    const seen = (await response.json()) as Record<string, unknown>;
    expect(seen).toEqual({
      name: "calls",
      method: "POST",
      url: `${base}/answer/c_0123456789abcdef`,
      path: "/answer/c_0123456789abcdef",
      query: "leg=a",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-vobiz-signature-v3": "c2lnbmF0dXJl",
      },
      body: "CallUUID=abc&Event=StartApp",
      own: base,
    });
    // The trigger's own URL, by GET, with nothing after it.
    const root = await app.request(base, { method: "GET" }, bindings);
    expect(((await root.json()) as { path: string }).path).toBe("/");
    // No reply is a 404.
    expect(
      (await app.request(`${base}/nothing`, { method: "POST" }, bindings))
        .status,
    ).toBe(404);
  });

  it("sandboxes HTML and XHTML replies and drops the plugin's own security headers and cookies", async () => {
    const { base } = await setup();
    for (const path of ["/html", "/xml"]) {
      const response = await app.request(`${base}${path}`, {}, bindings);
      expect(response.status).toBe(200);
      expectSandboxed(response);
      expect(await response.text()).toContain("<script>");
    }
  });

  it("refuses a wrong capability, a paused trigger, an install that is off, a large body, and a flood", {
    timeout: 60_000,
  }, async () => {
    const { cookie, pluginId, trigger, base } = await setup();
    const call = settings(cookie);
    const wrong = base.replace(
      /dxt_[A-Za-z0-9_-]{43}$/,
      `dxt_${"A".repeat(43)}`,
    );
    expect((await app.request(wrong, {}, bindings)).status).toBe(403);

    const large = await app.request(
      base,
      { method: "POST", body: "x".repeat(65_537) },
      bindings,
    );
    expect(large.status).toBe(413);

    expect(
      (
        await call(`/v1/settings/personal/triggers/${trigger.id}`, {
          method: "PATCH",
          body: { status: "paused" },
        })
      ).status,
    ).toBe(200);
    expect((await app.request(base, {}, bindings)).status).toBe(403);
    expect(
      (
        await call(`/v1/settings/personal/triggers/${trigger.id}`, {
          method: "PATCH",
          body: { status: "active" },
        })
      ).status,
    ).toBe(200);
    expect((await app.request(base, {}, bindings)).status).toBe(200);

    await env.DB.prepare("UPDATE trusted_plugin SET enabled = 0 WHERE id = ?")
      .bind(pluginId)
      .run();
    expect((await app.request(base, {}, bindings)).status).toBe(403);
    await env.DB.prepare("UPDATE trusted_plugin SET enabled = 1 WHERE id = ?")
      .bind(pluginId)
      .run();

    // A burst of 60 answers; past it the trigger answers 429. The bucket
    // refills one a second, so the clock stands still for the burst: on a
    // loaded machine 70 requests take seconds and would earn more.
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const statuses: Array<number> = [];
    for (let index = 0; index < 70; index += 1)
      statuses.push(
        (await app.request(`${base}/nothing`, { method: "POST" }, bindings))
          .status,
      );
    expect(statuses).toContain(429);
    expect(
      statuses.filter((status) => status === 404).length,
    ).toBeLessThanOrEqual(60);
    // A second later, one more is let through.
    vi.spyOn(Date, "now").mockReturnValue(now + 1_000);
    expect(
      (await app.request(`${base}/nothing`, { method: "POST" }, bindings))
        .status,
    ).toBe(404);
    expect(
      (await app.request(`${base}/nothing`, { method: "POST" }, bindings))
        .status,
    ).toBe(429);
  });

  it("rotates: the old URL stops and the code reads the new one", async () => {
    const { cookie, pluginId, trigger, base } = await setup();
    const rotated = await settings(cookie)(
      `/v1/settings/personal/triggers/${trigger.id}/rotate`,
      { method: "POST" },
    );
    expect(rotated.status).toBe(200);
    expect((await app.request(base, {}, bindings)).status).toBe(403);
    const { directTriggerUrl } = await import(
      "../../src/settings/triggers/direct.js"
    );
    const next = await directTriggerUrl(bindings, env.DB, pluginId, "calls");
    expect(next).toBeDefined();
    expect(next).not.toBe(base);
    expect(await ownUrl(next ?? "")).toBe(next);
  });

  it("keeps each request in the Triggers page's history, without the capability", async () => {
    const { cookie, trigger, base } = await setup();
    await app.request(
      `${base}/answer/c_00000000000000aa`,
      { method: "POST" },
      bindings,
    );
    await app.request(`${base}/nothing`, { method: "GET" }, bindings);
    const listed = await settings(cookie)("/v1/settings/personal/triggers");
    const item = (
      listed.body.data.items as Array<{
        id: string;
        requests?: Array<{ method: string; path: string; status: number }>;
      }>
    ).find(({ id }) => id === trigger.id);
    expect(
      item?.requests?.map(({ method, path, status }) => [method, path, status]),
    ).toEqual([
      ["GET", "/nothing", 404],
      ["POST", "/answer/c_00000000000000aa", 200],
    ]);
    const capability = base.split("/").at(-1) ?? "";
    expect(JSON.stringify(listed.body)).not.toContain(capability);
  });

  it("says so in the install review, and refuses credentials as declared headers", async () => {
    const cookie = await signUp();
    const preview = async (headers: ReadonlyArray<string>) => {
      const response = await zipCall(
        cookie,
        "/v1/settings/personal/plugin-bundles/preview?name=p.zip",
        await pluginZip(
          `com.example.review-${crypto.randomUUID().slice(0, 8)}`,
          [{ name: "calls", headers }],
        ),
      );
      return { status: response.status, text: await response.text() };
    };
    // The review is drawn from the manifest dx read, as the Plugins page does.
    const accepted = await preview(["x-vobiz-signature-v3"]);
    expect(accepted.status).toBe(200);
    const reviewed = JSON.parse(accepted.text) as {
      data: { manifest: { code: PluginCapabilityInput["code"] } };
    };
    expect(
      pluginCapabilities({
        skills: [],
        remoteServers: [],
        localServers: [],
        code: reviewed.data.manifest.code,
      }).map(({ text }) => text),
    ).toContain(
      "Has a URL on the internet that answers callers (calls), and reads the request header x-vobiz-signature-v3",
    );
    // A plugin whose only code layer asks for a credential does not install.
    for (const header of [
      "authorization",
      "cookie",
      "x-dx-daemon-key",
      "cf-access-jwt-assertion",
    ]) {
      const refused = await preview([header]);
      expect(refused.status).toBe(400);
      expect(refused.text).toContain("a plugin never reads it");
    }
  });

  it("sandboxes every refusal on a trigger URL and sets no cookie, a paused trigger's included", async () => {
    const { cookie, trigger, base } = await setup();
    await settings(cookie)(`/v1/settings/personal/triggers/${trigger.id}`, {
      method: "PATCH",
      body: { status: "paused" },
    });
    const wrong = base.replace(
      /dxt_[A-Za-z0-9_-]{43}$/,
      `dxt_${"B".repeat(43)}`,
    );
    const unknown = base.replace(
      /trg_[0-9a-f-]+/,
      "trg_00000000-0000-4000-8000-00000000dead",
    );
    for (const url of [
      base,
      `${base}/answer/c_0`,
      wrong,
      unknown,
      `${origin}/api/triggers/nope/nope`,
    ]) {
      const response = await app.request(
        url,
        { method: "POST", body: "x" },
        bindings,
      );
      expect(response.status).toBeGreaterThanOrEqual(400);
      expectSandboxed(response);
    }
  });

  it("answers a bad reply with a sandboxed 502, and a 205 with no body", async () => {
    const { base } = await setup();
    const reset = await app.request(
      `${base}/205`,
      { method: "POST" },
      bindings,
    );
    expect(reset.status).toBe(205);
    expectSandboxed(reset);
    expect(await reset.text()).toBe("");
    const injected = await app.request(
      `${base}/crlf`,
      { method: "POST" },
      bindings,
    );
    expect(injected.status).toBe(502);
    expectSandboxed(injected);
    expect(injected.headers.get("x-injected")).toBeNull();
  });

  it("redirects only to dx's own account-link confirm page, with 302 or 303", async () => {
    const { base } = await setup();
    const redirect = (status: number, to: string) =>
      app.request(
        `${base}/redirect?status=${status}&to=${encodeURIComponent(to)}`,
        { method: "GET", redirect: "manual" },
        bindings,
      );
    const token = "a".repeat(64);
    const confirmUrl = `${origin}/link-account/${token}`;
    for (const status of [302, 303]) {
      const sent = await redirect(status, confirmUrl);
      expect(sent.status).toBe(status);
      expect(sent.headers.get("location")).toBe(confirmUrl);
      // Never cached, whatever the plugin says (its handler sets none here;
      // the one below sets public caching).
      expect(sent.headers.get("cache-control")).toBe("no-store");
      expectSandboxed(sent);
    }
    const cached = await app.request(
      `${base}/redirect-cached?to=${encodeURIComponent(confirmUrl)}`,
      { method: "GET", redirect: "manual" },
      bindings,
    );
    expect(cached.status).toBe(302);
    expect(cached.headers.get("cache-control")).toBe("no-store");
    // A location that is not a string.
    const notText = await app.request(
      `${base}/redirect-number`,
      { method: "GET", redirect: "manual" },
      bindings,
    );
    expect(notText.status).toBe(502);
    expect(notText.headers.get("location")).toBeNull();
    for (const [status, to] of [
      [302, "https://elsewhere.test/link-account/" + token],
      [302, `${origin}/settings/notifications`],
      [302, `/link-account/${token}`],
      [302, `//elsewhere.test/link-account/${token}`],
      [302, `${confirmUrl}?next=https://elsewhere.test`],
      [302, `${confirmUrl}#x`],
      [302, `${origin}/link-account/${"A".repeat(64)}`],
      [302, `${origin}/link-account/${token.slice(1)}`],
      [302, `${origin}/link-account/${token}/../../settings`],
      [302, `${origin.replace("http:", "https:")}/link-account/${token}`],
      [302, `http://user:pass@dx.test/link-account/${token}`],
      [302, `http://DX.TEST/link-account/${token}`],
      [302, `http://dx.test:80/link-account/${token}`],
      [302, `http://dx.test:8080/link-account/${token}`],
      [302, `${origin}/link-account/${token.slice(2)}\r\nx`],
      [302, `${origin}/link-account/\n${token}`],
      [302, `${origin}\\link-account\\${token}`],
      [302, ` ${confirmUrl}`],
      [301, confirmUrl],
      [307, confirmUrl],
      [200, confirmUrl],
    ] as const) {
      const refused = await redirect(status, to);
      expect(refused.status, `${status} ${to}`).toBe(502);
      expect(refused.headers.get("location")).toBeNull();
      expectSandboxed(refused);
      expect(
        ((await refused.json()) as { error: { code: string } }).error.code,
      ).toBe("bad-reply");
    }
  });

  it("keeps the capability out of Core's logs, whatever the plugin logs or throws", async () => {
    const { base } = await setup();
    const capability = capabilityOf(base);
    const logs = await loggedDuring(async () => {
      expect(
        (await app.request(`${base}/log-url`, { method: "POST" }, bindings))
          .status,
      ).toBe(200);
      expect(
        (await app.request(`${base}/throw-url`, { method: "POST" }, bindings))
          .status,
      ).toBe(502);
    });
    expect(logs).toContain("calling back to");
    expect(logs).toContain("could not reach");
    expect(logs).not.toContain(capability);
  });

  it("finds the sub-path after a percent-encoded capability, and keeps the queued route exact", async () => {
    const { base } = await setup();
    const capability = capabilityOf(base);
    const encoded = base.replace(
      capability,
      `${capability.slice(0, 5)}%${capability.charCodeAt(5).toString(16).toUpperCase()}${capability.slice(6)}`,
    );
    const response = await app.request(
      `${encoded}/answer/c_1`,
      { method: "POST" },
      bindings,
    );
    expect(response.status).toBe(200);
    expect(((await response.json()) as { path: string }).path).toBe(
      "/answer/c_1",
    );
  });

  it("says to rotate when the deployment's secret changed, instead of handing out a dead URL", async () => {
    const { pluginId, base } = await setup();
    const { directTriggerUrl } = await import(
      "../../src/settings/triggers/direct.js"
    );
    await expect(
      directTriggerUrl(
        {
          ...bindings,
          BETTER_AUTH_SECRET: "a-new-deployment-secret-000000000",
        },
        env.DB,
        pluginId,
        "calls",
      ),
    ).rejects.toThrow(/New URL/);
    expect(await directTriggerUrl(bindings, env.DB, pluginId, "calls")).toBe(
      base,
    );
  });

  it("keeps 429s out of the trigger's history", {
    timeout: 60_000,
  }, async () => {
    const { cookie, trigger, base } = await setup();
    // The clock stands still, so the burst runs out however slow the run.
    vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const statuses: Array<number> = [];
    for (let index = 0; index < 70; index += 1)
      statuses.push(
        (await app.request(`${base}/nothing`, { method: "POST" }, bindings))
          .status,
      );
    expect(statuses).toContain(429);
    vi.restoreAllMocks();
    const history = await historyOf(cookie, trigger.id);
    expect(history.some(({ status }) => status === 429)).toBe(false);
  });

  it("re-checks a stored manifest's headers at ingress", async () => {
    const { pluginId, base } = await setup();
    // A stored version that names a credential, as an older reader might
    // have kept it.
    const row = await env.DB.prepare(
      `SELECT version.version, version.manifest_json FROM trusted_plugin plugin
         JOIN trusted_plugin_version version
           ON version.plugin_id = plugin.id AND version.version = plugin.active_version
        WHERE plugin.id = ?`,
    )
      .bind(pluginId)
      .first<{ version: string; manifest_json: string }>();
    const manifest = JSON.parse(row?.manifest_json ?? "{}");
    manifest.code.triggers[0].headers.push("authorization", "cookie");
    // Versions are immutable: store it as a new active version.
    const version = "9.9.9";
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO trusted_plugin_version (plugin_id, version, manifest_json,
           grants_json, source_json, integrity, trusted, trusted_at,
           trusted_by_user_id)
         SELECT plugin_id, ?, ?, grants_json, source_json, ?, 1, trusted_at,
                trusted_by_user_id
           FROM trusted_plugin_version WHERE plugin_id = ? AND version = ?`,
      ).bind(
        version,
        JSON.stringify(manifest),
        "c".repeat(64),
        pluginId,
        row?.version,
      ),
      env.DB.prepare(
        `INSERT INTO trusted_plugin_file (plugin_id, version, path, media_type,
           content, size_bytes, integrity)
         SELECT plugin_id, ?, path, media_type, content, size_bytes, integrity
           FROM trusted_plugin_file WHERE plugin_id = ? AND version = ?`,
      ).bind(version, pluginId, row?.version),
      env.DB.prepare(
        "UPDATE trusted_plugin SET active_version = ? WHERE id = ?",
      ).bind(version, pluginId),
    ]);
    const response = await app.request(
      `${base}/answer/c_2`,
      {
        method: "POST",
        headers: {
          authorization: "Bearer stolen",
          cookie: "a=b",
          "x-vobiz-signature-v3": "s",
        },
      },
      bindings,
    );
    const seen = (await response.json()) as { headers: Record<string, string> };
    expect(Object.keys(seen.headers).sort()).toEqual(["x-vobiz-signature-v3"]);
  });

  it("refuses a queued trigger whose plugin no longer takes trigger.received", async () => {
    const cookie = await signUp();
    const call = settings(cookie);
    const name = `com.example.both-${crypto.randomUUID().slice(0, 8)}`;
    const both = (events: ReadonlyArray<string>, version: string) =>
      buildZip([
        {
          name: "plugin.json",
          content: JSON.stringify({
            $schema:
              "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
            name,
            displayName: "Both",
            version,
            extensions: {
              "dev.dxcode": {
                apiVersion: 1,
                entry: "dev.dxcode/index.js",
                triggers: [{ name: "calls", delivery: "direct", headers: [] }],
                permissions: { events },
              },
            },
          }),
        },
        {
          name: "dev.dxcode/index.js",
          content: `export default (dx) => { dx.on("trigger.request", () => ({ body: "ok" })); ${events.length > 0 ? 'dx.on("trigger.received", () => {});' : ""} };`,
        },
      ]);
    const pluginId = await install(
      cookie,
      await both(["trigger.received"], "1.0.0"),
    );
    const offered = (
      (await call("/v1/settings/personal/triggers")).body.data
        .availableCapabilities as Array<{
        pluginId: string;
        version: string;
        capabilityName: string;
      }>
    ).find(
      (capability) =>
        capability.pluginId === pluginId &&
        capability.capabilityName === "webhook",
    );
    const created = await call("/v1/settings/personal/triggers", {
      method: "POST",
      body: {
        pluginId,
        pluginVersion: offered?.version,
        capabilityName: "webhook",
      },
    });
    expect(created.status).toBe(201);
    const path = new URL(
      (created.body.data.capability as { capabilityUrl: string }).capabilityUrl,
    ).pathname;
    await update(cookie, pluginId, await both([], "1.1.0"));
    const eventId = `evt-${crypto.randomUUID()}`;
    const webhook = await app.request(
      path,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-dx-timestamp": String(Date.now()),
          "x-dx-event-id": eventId,
          "x-dx-idempotency-key": eventId,
        },
        body: JSON.stringify({ event: "trigger.received", data: {} }),
      },
      bindings,
    );
    expect(webhook.status).toBe(403);
  });

  it("masks a capability that a cut log line or error would split", async () => {
    const { base } = await setup();
    const capability = capabilityOf(base);
    const logs = await loggedDuring(async () => {
      expect(
        (await app.request(`${base}/log-long`, { method: "POST" }, bindings))
          .status,
      ).toBe(200);
      expect(
        (await app.request(`${base}/throw-long`, { method: "POST" }, bindings))
          .status,
      ).toBe(502);
    });
    expect(logs).toContain("xxxxxxxx");
    expect(logs).toContain("yyyyyyyy");
    // No run of the capability long enough to matter, whole or cut.
    for (let at = 0; at + 12 <= capability.length; at += 4)
      expect(logs).not.toContain(capability.slice(at, at + 12));
  });

  it("finds the sub-path when the route's own segment is percent-encoded", async () => {
    const { cookie, trigger, base } = await setup();
    const capability = capabilityOf(base);
    const encoded = base.replace("/api/triggers/", "/api/%74riggers/");
    const response = await app.request(
      `${encoded}/answer/c_3`,
      { method: "POST" },
      bindings,
    );
    expect(response.status).toBe(200);
    expect(((await response.json()) as { path: string }).path).toBe(
      "/answer/c_3",
    );
    const history = await historyOf(cookie, trigger.id);
    expect(JSON.stringify(history)).not.toContain(capability);
  });

  it("logs what the catch-all caught, by route and request, without the capability", async () => {
    const { base } = await setup();
    const capability = capabilityOf(base);
    let response: Response | undefined;
    const logs = await loggedDuring(async () => {
      // A body that fails while it streams in.
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.error(new Error(`stream broke at ${base}`));
        },
      });
      response = await app.request(
        `${base}/answer/c_4`,
        { method: "POST", body, duplex: "half" } as RequestInit,
        bindings,
      );
    });
    expect(response?.status).toBe(500);
    if (response !== undefined) expectSandboxed(response);
    expect(logs).toContain("plugin_trigger_ingress_failed");
    expect(logs).toContain("/api/triggers/:triggerId/:capability/*");
    expect(logs).toContain("stream broke at");
    expect(logs).not.toContain(capability);
  });

  it("leaves a queued trigger as it was: GET and sub-paths are not found", async () => {
    const cookie = await signUp();
    const call = settings(cookie);
    const zip = await buildZip([
      {
        name: "plugin.json",
        content: JSON.stringify({
          $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
          name: `com.example.queued-${crypto.randomUUID().slice(0, 8)}`,
          displayName: "Queued",
          version: "1.0.0",
          extensions: {
            "dev.dxcode": {
              apiVersion: 1,
              entry: "dev.dxcode/index.js",
              permissions: { events: ["trigger.received"] },
            },
          },
        }),
      },
      {
        name: "dev.dxcode/index.js",
        content: "export default (dx) => dx.on('trigger.received', () => {});",
      },
    ]);
    const pluginId = await install(cookie, zip);
    expect(await rows(pluginId)).toEqual([]);
    const offered = (
      (await call("/v1/settings/personal/triggers")).body.data
        .availableCapabilities as Array<{ pluginId: string; version: string }>
    ).find((capability) => capability.pluginId === pluginId);
    const created = await call("/v1/settings/personal/triggers", {
      method: "POST",
      body: {
        pluginId,
        pluginVersion: offered?.version,
        capabilityName: "webhook",
      },
    });
    expect(created.status).toBe(201);
    const url = (created.body.data.capability as { capabilityUrl: string })
      .capabilityUrl;
    const path = new URL(url).pathname;
    expect((await app.request(path, { method: "GET" }, bindings)).status).toBe(
      404,
    );
    expect(
      (await app.request(`${path}/more`, { method: "POST" }, bindings)).status,
    ).toBe(404);
    // A percent-encoded capability is still the queued URL itself, exactly.
    const capability = path.split("/").at(-1) ?? "";
    const encoded = path.replace(
      capability,
      `${capability.slice(0, 5)}%${capability.charCodeAt(5).toString(16).toUpperCase()}${capability.slice(6)}`,
    );
    expect(
      (await app.request(`${encoded}/more`, { method: "POST" }, bindings))
        .status,
    ).toBe(404);
    const eventId = `evt-${crypto.randomUUID()}`;
    const accepted = await app.request(
      path,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-dx-timestamp": String(Date.now()),
          "x-dx-event-id": eventId,
          "x-dx-idempotency-key": eventId,
        },
        body: JSON.stringify({ event: "trigger.received", data: {} }),
      },
      bindings,
    );
    expect(accepted.status).toBe(202);
    // The route's own segment percent-encoded still reaches the queued URL.
    const again = `evt-${crypto.randomUUID()}`;
    expect(
      (
        await app.request(
          path.replace("/api/triggers/", "/api/%74riggers/"),
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-dx-timestamp": String(Date.now()),
              "x-dx-event-id": again,
              "x-dx-idempotency-key": again,
            },
            body: JSON.stringify({ event: "trigger.received", data: {} }),
          },
          bindings,
        )
      ).status,
    ).toBe(202);
    // Every answer on a trigger URL is sandboxed now, a queued one's too.
    expect(accepted.headers.get("content-security-policy")).toBe(
      "default-src 'none'; sandbox",
    );
  });
});
