import { env } from "cloudflare:test";
import {
  AppsResponseSchema,
  DOCK_PIN_LIMIT,
  type DockPin,
  DockPinsErrorResponseSchema,
  DockPinsResponseSchema,
} from "@dx/api";
import {
  PluginBundleRepository,
  type PluginId,
  type PluginTarget,
  StoredPluginBundle,
  type UserId,
} from "@dx/domain";
import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
// The dock's own logic, as every UI runs it (`@dx/client`).
import {
  canPin,
  dockApps,
  moveApp,
  pinApp,
  unpinApp,
} from "../../../../packages/client/src/apps/dock-pins.js";
import app from "../../src/app.js";
import type { Bindings } from "../../src/http/types.js";
import { readPluginBundle } from "../../src/settings/plugins/bundles/read-bundle.js";
import { PluginBundleRepositoryD1 } from "../../src/settings/plugins/bundles/repository-d1.js";
import { readZipArchive } from "../../src/settings/plugins/bundles/zip.js";
import { buildZip } from "../../src/settings/plugins/bundles/zip-fixture.js";
import {
  TEST_CONFIG_ENCRYPTION_KEYS,
  TEST_RUNNER_PROFILE_CATALOG,
} from "../../src/testing/bindings.js";

/**
 * The dock's pins (`/v1/dock/pins`, migration 0290), through dx's HTTP
 * routes with real sign-ins. Ways this could go wrong, each checked below:
 *
 * Following the person: a pin saved in one browser session is missing or
 * out of order in another; one person's pins reach another person.
 *
 * Apps that go away: a pin of an app turned off for a while is lost when
 * the person changes another pin (it must come back, in its place, when
 * the app is on again); the dock shows a hidden pin as a hole; an answer
 * leaves a hidden pin out, so the client cannot keep it.
 *
 * Who may ask: a personal API token, of any scope, reads or writes pins;
 * only a signed-in browser session may.
 *
 * The ceiling and the shape: a thirteenth pin is saved; the refusal is not
 * the closed `DOCK_PIN_LIMIT`; a refused write changes the saved pins; a
 * repeated pin or a malformed body is saved; unpinning leaves the pin.
 */

const origin = "http://dx.test";
const bindings = {
  DB: env.DB,
  LOADER: env.LOADER,
  REALTIME_HUB: env.REALTIME_HUB,
  DX_ENV: "local",
  DX_AUTH_URL: origin,
  DX_AUTH_TRUSTED_ORIGINS: origin,
  DX_CONFIG_ENCRYPTION_KEYS: TEST_CONFIG_ENCRYPTION_KEYS,
  BETTER_AUTH_SECRET: "dock-pins-secret-000000000000000000000",
  AI: { run: async () => ({}) },
  DX_RUNNER_PROFILE_CATALOG: TEST_RUNNER_PROFILE_CATALOG,
} as unknown as Bindings;

let installs = 0;
/** An installed app; `removed` or `off` as an admin would leave it. */
const install = async (target: PluginTarget, userId: UserId, name: string) => {
  installs += 1;
  const bundle = await Effect.runPromise(
    readZipArchive(
      await buildZip([
        {
          name: "plugin.json",
          content: JSON.stringify({
            $schema:
              "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
            name,
            displayName: `App ${name}`,
            version: "1.0.0",
            description: `The ${name} test plugin.`,
            extensions: {
              "dev.dxcode": {
                apiVersion: 1,
                entry: "dev.dxcode/index.js",
                permissions: { events: [] },
              },
            },
          }),
        },
        {
          name: "dev.dxcode/index.js",
          content: "export default function () {}",
        },
      ]),
      { maxArchiveBytes: 16 * 1024 * 1024, maxEntries: 1_000 },
    ).pipe(
      Effect.flatMap((archive) =>
        readPluginBundle(archive, { root: "", fallbackName: "fixture" }),
      ),
    ),
  );
  const id =
    `plg_00000000-0000-4000-8000-${String(7_200 + installs).padStart(12, "0")}` as PluginId;
  const now = "2026-12-05T12:00:00.000Z";
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* (yield* PluginBundleRepository).insert(
        Schema.decodeUnknownSync(StoredPluginBundle)({
          id,
          target,
          name: bundle.manifest.name,
          enabled: true,
          version: bundle.version,
          manifest: bundle.manifest,
          source: { type: "zip", label: "fixture.zip" },
          integrity: bundle.integrity,
          installedAt: now,
          installedByUserId: userId,
          updatedAt: now,
        }),
        bundle.codeModules,
      );
    }).pipe(
      Effect.provide(
        PluginBundleRepositoryD1(env.DB, { triggerSecret: undefined }),
      ),
    ),
  );
  return id;
};

let people = 0;
const signUp = async () => {
  people += 1;
  const email = `dock-pins-${people}@example.test`;
  const password = "dock-pins-password-123";
  const ip = `203.0.113.${people + 60}`;
  const auth = (path: string, body: unknown) =>
    app.request(
      path,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin,
          "cf-connecting-ip": ip,
        },
        body: JSON.stringify(body),
      },
      bindings,
    );
  const signedUp = await auth("/api/auth/sign-up/email", {
    name: `Person ${people}`,
    email,
    password,
  });
  expect(signedUp.status).toBe(200);
  const userId = (await env.DB.prepare('SELECT id FROM "user" WHERE email = ?')
    .bind(email)
    .first<string>("id")) as UserId;
  /** A browser session: its own sign-in and cookie. */
  const session = async () => {
    const signedIn = await auth("/api/auth/sign-in/email", { email, password });
    expect(signedIn.status).toBe(200);
    const cookie = signedIn.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
    expect(cookie).not.toBe("");
    const request = (path: string, init: RequestInit = {}) =>
      app.request(
        path,
        {
          ...init,
          headers: {
            cookie,
            origin,
            ...(init.body === undefined
              ? {}
              : { "content-type": "application/json" }),
          },
        },
        bindings,
      );
    const call = (init: RequestInit = {}) => request("/v1/dock/pins", init);
    const apps = async () => {
      const answer = await request("/v1/apps");
      expect(answer.status).toBe(200);
      return Schema.decodeUnknownSync(AppsResponseSchema)(await answer.json())
        .data.apps;
    };
    const pins = async () => {
      const answer = await call();
      expect(answer.status).toBe(200);
      return Schema.decodeUnknownSync(DockPinsResponseSchema)(
        await answer.json(),
      ).data.pins;
    };
    const read = async () => {
      const answer = await call();
      expect(answer.status).toBe(200);
      expect(answer.headers.get("cache-control")).toBe("no-store");
      return Schema.decodeUnknownSync(DockPinsResponseSchema)(
        await answer.json(),
      ).data.pins.map((pin) => pin.id);
    };
    const save = (ids: ReadonlyArray<string>) =>
      call({
        method: "PUT",
        body: JSON.stringify({
          pins: ids.map((id) => ({ kind: "app", id })),
        }),
      });
    /** What the dock shows: the pins found in Apps, as `@dx/client` joins them. */
    const dock = async () =>
      dockApps(await pins(), await apps()).map((app) => app.installId);
    /** A change as the dock makes it: the whole list `@dx/client` builds. */
    const change = async (
      build: (
        current: ReadonlyArray<DockPin>,
        listed: Awaited<ReturnType<typeof apps>>,
      ) => ReadonlyArray<DockPin>,
    ) => {
      const answer = await call({
        method: "PUT",
        body: JSON.stringify({ pins: build(await pins(), await apps()) }),
      });
      expect(answer.status).toBe(200);
    };
    return { cookie, request, call, read, save, dock, change };
  };
  return { userId, session };
};

describe("Dock pins", () => {
  it("follows the person from one browser session to another, in order, and nobody else", async () => {
    const ben = await signUp();
    const priya = await signUp();
    const logWatch = await install(
      { scope: "personal", id: ben.userId },
      ben.userId,
      "log-watch",
    );
    const calls = await install(
      { scope: "personal", id: ben.userId },
      ben.userId,
      "phone-calls",
    );
    const laptop = await ben.session();
    const phone = await ben.session();
    expect(laptop.cookie).not.toBe(phone.cookie);
    expect(await phone.read()).toEqual([]);

    const saved = await laptop.save([calls, logWatch]);
    expect(saved.status).toBe(200);
    expect(await phone.read()).toEqual([calls, logWatch]);

    // Moving and unpinning send the new list; the other session reads it.
    expect((await phone.save([logWatch, calls])).status).toBe(200);
    expect(await laptop.read()).toEqual([logWatch, calls]);
    expect((await laptop.save([logWatch])).status).toBe(200);
    expect(await phone.read()).toEqual([logWatch]);

    // Priya's dock is her own: Ben's pins never reach her.
    expect(await (await priya.session()).read()).toEqual([]);
  });

  it("keeps a hidden pin through changes to other pins, and shows no hole", async () => {
    const ben = await signUp();
    const admin = await signUp();
    const workspaceId = `org_dock_${people}`;
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, 'Acme', ?, 1)",
      ).bind(workspaceId, `dock-acme-${people}`),
      env.DB.prepare(
        "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', 1)",
      ).bind(`${workspaceId}-ben`, workspaceId, ben.userId),
      env.DB.prepare(
        "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'owner', 1)",
      ).bind(`${workspaceId}-admin`, workspaceId, admin.userId),
    ]);
    const workspace = { scope: "workspace", id: workspaceId } as const;
    const logWatch = await install(workspace, admin.userId, "log-watch-ws");
    const slack = await install(workspace, admin.userId, "slack-ws");
    const calls = await install(workspace, admin.userId, "calls-ws");
    const mail = await install(workspace, admin.userId, "mail-ws");
    // An app only the admin has: it never runs for Ben.
    const adminOnly = await install(
      { scope: "personal", id: admin.userId },
      admin.userId,
      "admin-own",
    );
    const browser = await ben.session();
    await browser.change(() => [
      { kind: "app", id: logWatch },
      { kind: "app", id: slack },
      { kind: "app", id: adminOnly },
      { kind: "app", id: calls },
    ]);
    expect(await browser.dock()).toEqual([logWatch, slack, calls]);

    // The admin turns Slack off for a while.
    await env.DB.prepare("UPDATE trusted_plugin SET enabled = 0 WHERE id = ?1")
      .bind(slack)
      .run();
    // Every pin comes back; the dock shows no hole.
    expect(await browser.read()).toEqual([logWatch, slack, adminOnly, calls]);
    expect(await browser.dock()).toEqual([logWatch, calls]);

    // Ben pins Mail and moves Phone Calls up, as the dock does.
    await browser.change((current, listed) => pinApp(current, mail, listed));
    await browser.change((current, listed) =>
      moveApp(current, calls, -1, listed),
    );
    expect(await browser.dock()).toEqual([calls, logWatch, mail]);
    // Slack is still pinned, in its place.
    expect(await browser.read()).toContain(slack);

    // Slack is on again: back where it was.
    await env.DB.prepare("UPDATE trusted_plugin SET enabled = 1 WHERE id = ?1")
      .bind(slack)
      .run();
    expect(await browser.dock()).toEqual([calls, logWatch, slack, mail]);

    // Unpinning another app keeps Slack too.
    await browser.change((current) => unpinApp(current, mail));
    expect(await browser.dock()).toEqual([calls, logWatch, slack]);

    // Ben leaves Acme: its apps leave his dock, and their pins stay.
    await env.DB.prepare("DELETE FROM member WHERE id = ?1")
      .bind(`${workspaceId}-ben`)
      .run();
    expect(await browser.dock()).toEqual([]);
    expect(await browser.read()).toHaveLength(4);
  });

  it("drops hidden pins only when a new pin would pass twelve", async () => {
    const ben = await signUp();
    const browser = await ben.session();
    const own = { scope: "personal", id: ben.userId } as const;
    const shown: Array<PluginId> = [];
    for (let index = 0; index < 11; index += 1)
      shown.push(await install(own, ben.userId, `full-${people}-${index}`));
    // Eleven shown and one hidden: twelve rows.
    const hidden = await install(own, ben.userId, `full-${people}-hidden`);
    await browser.save([...shown.slice(0, 5), hidden, ...shown.slice(5)]);
    await env.DB.prepare("UPDATE trusted_plugin SET enabled = 0 WHERE id = ?1")
      .bind(hidden)
      .run();
    const twelfth = await install(own, ben.userId, `full-${people}-12`);
    await browser.change((current, listed) => {
      expect(canPin(current, listed)).toBe(true);
      return pinApp(current, twelfth, listed);
    });
    // The hidden pin made room; twelve shown.
    expect(await browser.read()).toEqual([...shown, twelfth]);
    expect(await browser.dock()).toHaveLength(12);
  });

  it("refuses a personal API token on both endpoints, whatever its scopes", async () => {
    const ben = await signUp();
    const browser = await ben.session();
    const logWatch = await install(
      { scope: "personal", id: ben.userId },
      ben.userId,
      `token-${people}`,
    );
    await browser.save([logWatch]);
    // Made the way Settings → Security makes one, with every scope.
    const created = await browser.request(
      "/v1/settings/personal/security/tokens",
      {
        method: "POST",
        body: JSON.stringify({
          name: "every scope",
          scopes: [
            "projects:read",
            "projects:write",
            "threads:read",
            "threads:write",
            "agents:access",
            "settings:read",
            "settings:write",
          ],
        }),
      },
    );
    expect(created.status).toBe(201);
    const key = ((await created.json()) as { data: { plaintext: string } }).data
      .plaintext;
    const withToken = (init: RequestInit = {}) =>
      app.request(
        "/v1/dock/pins",
        {
          ...init,
          headers: {
            authorization: `Bearer ${key}`,
            ...(init.body === undefined
              ? {}
              : { "content-type": "application/json" }),
          },
        },
        bindings,
      );
    const read = await withToken();
    expect(read.status).toBe(403);
    expect(await read.text()).not.toContain(logWatch);
    const write = await withToken({
      method: "PUT",
      body: JSON.stringify({ pins: [] }),
    });
    expect(write.status).toBe(403);
    // Nothing changed.
    expect(await browser.read()).toEqual([logWatch]);
  });

  it("refuses a thirteenth pin with DOCK_PIN_LIMIT and keeps the twelve", async () => {
    const ben = await signUp();
    const browser = await ben.session();
    // One at a time: installs share their code's stored modules.
    const twelve: Array<PluginId> = [];
    for (let index = 0; index < DOCK_PIN_LIMIT; index += 1)
      twelve.push(
        await install(
          { scope: "personal", id: ben.userId },
          ben.userId,
          `app-${people}-${index}`,
        ),
      );
    expect(DOCK_PIN_LIMIT).toBe(12);
    expect((await browser.save(twelve)).status).toBe(200);
    expect(await browser.read()).toEqual(twelve);

    const thirteenth = await install(
      { scope: "personal", id: ben.userId },
      ben.userId,
      `app-${people}-12`,
    );
    const refused = await browser.save([...twelve, thirteenth]);
    expect(refused.status).toBe(409);
    const body = Schema.decodeUnknownSync(DockPinsErrorResponseSchema)(
      await refused.json(),
    );
    expect(body.data.code).toBe("DOCK_PIN_LIMIT");
    expect(await browser.read()).toEqual(twelve);

    // A repeated pin and a malformed body are refused too, and change nothing.
    for (const body of [
      JSON.stringify({
        pins: [
          { kind: "app", id: twelve[0] },
          { kind: "app", id: twelve[0] },
        ],
      }),
      JSON.stringify({ pins: [{ kind: "page", id: "x" }] }),
      "not json",
    ]) {
      const answer = await browser.call({ method: "PUT", body });
      expect(answer.status).toBe(400);
      expect(
        Schema.decodeUnknownSync(DockPinsErrorResponseSchema)(
          await answer.json(),
        ).data.code,
      ).toBe("INVALID_REQUEST");
    }
    expect(await browser.read()).toEqual(twelve);
  });
});
