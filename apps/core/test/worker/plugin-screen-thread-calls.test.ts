import { env } from "cloudflare:test";
import { Principal, type UserId } from "@dx/domain";
import { SCREEN_CALL_HEADER } from "@dxcode/plugin/web/protocol";
import { Schema } from "effect";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { requestId } from "../../src/http/request-id.js";
import type { AppEnv, Bindings } from "../../src/http/types.js";
import {
  pluginScreenCallRoutes,
  pluginThreadScreenCallRoutes,
} from "../../src/plugins/screens/call-routes.js";
import { bindings as codeBindings, install } from "./plugin-code-fixture.js";
import {
  member,
  owner,
  seedThreadSharing,
  share,
  sharedThread,
} from "./thread-sharing-fixture.js";

/**
 * A screen's calls through the Thread form of the call route
 * (`POST /v1/threads/:threadId/plugins/:installId/calls/:operation`), for
 * every operation a screen may call, not only `objects.call`
 * (the architecture verdict on #3191, item 3). The Thread form reaches the
 * installs that run in the Thread, its owner's; a person the Thread is
 * shared with must not reach the owner's personal install through it.
 * Ways it could fail:
 * - a View member runs the owner's personal install's function
 *   (`exports.call`) or reads its view (`views.get`);
 * - the refusal names the install, so the member learns it exists;
 * - the owner's own call through the same route is refused too.
 */

const notes = {
  name: "notes",
  block: {
    views: [{ id: "panel", title: "Notes", module: "web/panel.js" }],
    exports: [{ name: "read", description: "Reads the notes." }],
  },
  code: `export default (dx) => {
  dx.expose({ read: async () => ({ notes: ["ada's"] }) });
};`,
  files: [{ name: "web/panel.js", content: "export default {};\n" }],
};

/** The deployment's own origin, which a screen's call comes from. */
const ORIGIN = "https://dx.test";

const bindings = {
  ...codeBindings,
  PLUGIN_OBJECT_HOST: env.PLUGIN_OBJECT_HOST,
  DX_AUTH_URL: ORIGIN,
  DX_AUTH_TRUSTED_ORIGINS: ORIGIN,
} as Bindings;

/** The two forms of the call route, mounted as step 8 mounts them, for one person. */
const appFor = (userId: UserId) => {
  const app = new Hono<AppEnv>();
  app.use("*", requestId);
  app.use("*", async (context, next) => {
    context.set(
      "principal",
      Schema.decodeUnknownSync(Principal)({
        userId,
        credentialScopes: ["personal", "workspace"],
      }),
    );
    // A screen's call comes from the signed-in browser (screenCallChecks).
    context.set("browserSession", {
      sessionId: "ses_screen",
      userId,
      expiresAt: 0,
    } as never);
    await next();
  });
  app.route("/v1/plugins", pluginScreenCallRoutes);
  app.route("/v1/threads", pluginThreadScreenCallRoutes);
  return app;
};

const call = async (userId: UserId, path: string, body: unknown) => {
  const response = await appFor(userId).request(
    `${ORIGIN}${path}`,
    {
      method: "POST",
      // What a screen's SDK sends from its frame on dx's origin.
      headers: {
        "content-type": "application/json",
        origin: ORIGIN,
        "sec-fetch-site": "same-origin",
        [SCREEN_CALL_HEADER]: "1",
      },
      body: JSON.stringify(body),
    },
    bindings,
  );
  const json = await response.json<{
    result?: unknown;
    data?: { code: string; message: string };
  }>();
  return {
    status: response.status,
    ...(json.data === undefined
      ? { result: json.result }
      : { code: json.data.code, message: json.data.message }),
  };
};

describe("a screen's calls in a Thread's form of the route", () => {
  it("answer not_found to a View member calling the owner's personal install, and run for the owner", async () => {
    await seedThreadSharing();
    const pluginId = await install(
      notes,
      { scope: "personal", id: owner as never },
      owner,
    );
    // Ben, a member of Ada's workspace, may view Ada's Thread.
    expect((await share({ workspaceAccess: "view" })).status).toBe(200);
    const panel = (operation: string) =>
      `/v1/threads/${sharedThread.id}/plugins/${pluginId}/calls/${operation}`;

    // Ada, the owner, through her own Thread's panel.
    expect(await call(owner, panel("exports.call"), { fn: "read" })).toEqual({
      status: 200,
      result: { notes: ["ada's"] },
    });

    // Ben, through the same Thread: the install is Ada's personal one,
    // which does not run for him.
    const exportsRefused = await call(member, panel("exports.call"), {
      fn: "read",
    });
    const viewRefused = await call(member, panel("views.get"), {
      view: "panel",
    });
    for (const refused of [exportsRefused, viewRefused]) {
      expect(refused).toMatchObject({ status: 404, code: "not_found" });
      // Nothing in the answer names the install.
      expect(refused.message).not.toContain("notes");
      expect(refused.message).not.toContain(pluginId);
    }
    // The page form finds nothing for him either.
    expect(
      await call(member, `/v1/plugins/${pluginId}/calls/exports.call`, {
        fn: "read",
      }),
    ).toMatchObject({ status: 404, code: "not_found" });
  });
});
