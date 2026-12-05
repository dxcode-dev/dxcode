import { env, runDurableObjectAlarm } from "cloudflare:test";
import { Principal, type UserId } from "@dx/domain";
import { Schema } from "effect";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import app from "../../src/app.js";
import { TEST_CONFIG_ENCRYPTION_KEYS } from "../../src/testing/bindings.js";
import { requestId } from "../../src/http/request-id.js";
import type { AppEnv, Bindings } from "../../src/http/types.js";
import { hostName } from "../../src/plugins/objects/client.js";
import {
  pluginObjectSocketRoutes,
  threadPluginObjectSocketRoutes,
} from "../../src/plugins/objects/socket-routes.js";
import {
  bindings as codeBindings,
  install,
  recordOf,
} from "./plugin-code-fixture.js";
import {
  lonerThread,
  member,
  outsider,
  owner,
  seedThreadSharing,
  share,
  sharedThread,
  workspaceId,
} from "./thread-sharing-fixture.js";

/**
 * A person's WebSocket to an instance of a plugin's own object
 * (wiki/plugin-objects-design.md, "How calls, HTTP, and WebSockets reach a
 * facet" and "Who may enter an instance"), through Core's socket routes,
 * the instance's PluginObjectHost, and the plugin's class in a real Dynamic
 * Worker. The host holds the socket (so it hibernates) and hands its events
 * to the class's onSocketOpen, onSocketMessage, and onSocketClose. Ways it
 * could fail, each checked below:
 *
 * - a `server` object, a person without a session or with an API token, a
 *   page on another site, or a person the install does not run for, gets
 *   a socket;
 * - a View-only viewer gets a socket, though its frames could write;
 * - a viewer reaches a `thread` object named for a Thread they cannot
 *   open, or a panel reaches another Thread's object;
 * - a person's socket creates an `install` object;
 * - the class reads a caller or an entry the client forged;
 * - a facet mounts without a `plugin_object` row;
 * - frames do not reach the class, this.dx.sockets does not reach the
 *   instance's other sockets, or onSocketClose never runs.
 */

const sockets = {
  name: "sockets",
  block: {
    objects: [
      {
        name: "Room",
        export: "Room",
        access: "thread",
        methods: [{ name: "closes", writes: false }],
      },
      {
        name: "Board",
        export: "Room",
        access: "install",
        methods: [{ name: "closes", writes: false }],
      },
      {
        name: "Vault",
        export: "Room",
        access: "server",
        methods: [{ name: "closes", writes: false }],
      },
    ],
  },
  code: `import { PluginObject } from "@dxcode/plugin";
export class Room extends PluginObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS closed (code INTEGER, reason TEXT)");
  }
  onSocketOpen(socket) { socket.send("welcome " + socket.caller.name); }
  async onSocketMessage(socket, data) {
    if (data === "who")
      socket.send(JSON.stringify({ caller: socket.caller, thread: socket.thread, open: (await this.dx.sockets.list()).length }));
    else if (data === "remind") {
      await this.dx.timers.set({ timer: "ping", at: Date.now() + 50 });
      socket.send("reminder set");
    }
    else if (data.startsWith("all:"))
      socket.send("sent to " + await this.dx.sockets.broadcast(data.slice(4), { except: socket.id }));
    else socket.send("echo:" + data);
  }
  async onTimer(fired) {
    await this.dx.sockets.broadcast("timer:" + fired.timer);
  }
  onSocketClose(socket, code, reason) {
    this.ctx.storage.sql.exec("INSERT INTO closed VALUES (?, ?)", code, reason);
  }
  closes() { return this.ctx.storage.sql.exec("SELECT code, reason FROM closed").toArray(); }
}
export default () => {};`,
};

const bindings = {
  ...codeBindings,
  PLUGIN_OBJECT_HOST: env.PLUGIN_OBJECT_HOST,
  PLUGIN_DURABLE_HOST: env.PLUGIN_DURABLE_HOST,
} as Bindings;

type As = UserId | "nobody" | { readonly token: UserId };

/**
 * Core's two socket routes, as app.ts mounts them, for one principal: a
 * cookie's session sets browserSession as authenticate.ts does; an API
 * token sets none.
 */
const appFor = (as: As) => {
  const app = new Hono<AppEnv>();
  app.use("*", requestId);
  app.use("*", async (context, next) => {
    if (as !== "nobody")
      context.set(
        "principal",
        Schema.decodeUnknownSync(Principal)(
          typeof as === "string"
            ? { userId: as, credentialScopes: ["personal", "workspace"] }
            : {
                userId: as.token,
                credentialScopes: ["personal"],
                apiTokenScopes: ["threads:read"],
              },
        ),
      );
    if (typeof as === "string" && as !== "nobody")
      context.set("browserSession", {
        sessionId: `ses_${as}`,
        userId: as,
        expiresAt: 0,
      });
    await next();
  });
  app.route("/v1/plugins", pluginObjectSocketRoutes);
  app.route("/v1/threads", threadPluginObjectSocketRoutes);
  return app;
};

const open = (
  as: As,
  path: string,
  headers: Readonly<Record<string, string>> = {},
) =>
  appFor(as).request(
    path,
    {
      headers: {
        upgrade: "websocket",
        // DX_AUTH_URL's origin in the fixture's bindings.
        origin: "http://dx.test",
        cookie: "better-auth.session_token=secret",
        ...headers,
      },
    },
    bindings,
  );

const refusalOf = async (response: Response) => ({
  status: response.status,
  code: (await response.json<{ data: { code: string } }>()).data.code,
});

/** A socket's messages in order: each call answers the next one. */
const messages = (socket: WebSocket) => {
  const arrived: Array<string> = [];
  const waiting: Array<(message: string) => void> = [];
  socket.addEventListener("message", (event) => {
    const message = String(event.data);
    const wake = waiting.shift();
    if (wake === undefined) arrived.push(message);
    else wake(message);
  });
  return () => {
    const message = arrived.shift();
    return message === undefined
      ? new Promise<string>((resolve) => waiting.push(resolve))
      : Promise.resolve(message);
  };
};

describe("a person's socket to a plugin object", () => {
  it("refuses what the object's access and the viewer's Thread access do not allow, and passes an accepted upgrade to the class, which echoes and hears the close", async () => {
    await seedThreadSharing();
    const pluginId = await install(
      sockets,
      { scope: "workspace", id: workspaceId as never },
      owner,
    );
    // Ben can view Ada's Thread, and no more.
    expect((await share({ workspaceAccess: "view" })).status).toBe(200);
    const page = (object: string, name: string) =>
      `/v1/plugins/${pluginId}/objects/${object}/${name}/socket`;
    const panel = (thread: string, object: string, name: string) =>
      `/v1/threads/${thread}/plugins/${pluginId}/objects/${object}/${name}/socket`;

    const refusals = {
      server: await refusalOf(await open(owner, page("Vault", "v1"))),
      noSession: await refusalOf(
        await open("nobody", page("Room", sharedThread.id)),
      ),
      apiToken: await refusalOf(
        await open({ token: owner }, page("Room", sharedThread.id)),
      ),
      // The request's own host is not dx's origin: DX_AUTH_URL's is.
      requestHost: await refusalOf(
        await open(owner, page("Room", sharedThread.id), {
          origin: "http://localhost",
        }),
      ),
      noOrigin: await refusalOf(
        await open(owner, page("Room", sharedThread.id), { origin: "" }),
      ),
      // A cookie's session with a bearer token beside it.
      bearer: await refusalOf(
        await open(owner, page("Room", sharedThread.id), {
          authorization: "Bearer dxu_0123456789abcdef0123",
        }),
      ),
      otherSite: await refusalOf(
        await open(owner, page("Room", sharedThread.id), {
          origin: "https://evil.example",
        }),
      ),
      notUpgrade: await refusalOf(
        await open(owner, page("Room", sharedThread.id), { upgrade: "" }),
      ),
      screenToken: await refusalOf(
        await open(owner, page("Room", sharedThread.id), {
          "sec-websocket-protocol": "dx-screen.forged",
        }),
      ),
      // Cy is in another workspace: the install does not run for him.
      notInstalled: await refusalOf(
        await open(outsider, page("Room", sharedThread.id)),
      ),
      readOnly: await refusalOf(
        await open(member, panel(sharedThread.id, "Room", sharedThread.id)),
      ),
      // A thread object opens only from a panel in its own Thread.
      threadObjectFromPage: await refusalOf(
        await open(owner, page("Room", sharedThread.id)),
      ),
      cannotOpen: await refusalOf(
        await open(owner, panel(lonerThread.id, "Room", lonerThread.id)),
      ),
      otherThreadsRoom: await refusalOf(
        await open(owner, panel(sharedThread.id, "Room", lonerThread.id)),
      ),
      installObjectNotCreated: await refusalOf(
        await open(owner, page("Board", "standup")),
      ),
    };
    expect(refusals).toEqual({
      server: { status: 403, code: "not_granted" },
      noSession: { status: 401, code: "not_granted" },
      apiToken: { status: 403, code: "not_granted" },
      requestHost: { status: 403, code: "not_granted" },
      noOrigin: { status: 403, code: "not_granted" },
      bearer: { status: 403, code: "not_granted" },
      otherSite: { status: 403, code: "not_granted" },
      notUpgrade: { status: 400, code: "bad_input" },
      screenToken: { status: 401, code: "not_granted" },
      notInstalled: { status: 404, code: "not_found" },
      readOnly: { status: 403, code: "read_only" },
      threadObjectFromPage: { status: 404, code: "thread_not_found" },
      cannotOpen: { status: 404, code: "thread_not_found" },
      otherThreadsRoom: { status: 404, code: "thread_not_found" },
      installObjectNotCreated: { status: 404, code: "not_found" },
    });
    // No refusal recorded an instance.
    const before = await env.DB.prepare(
      "SELECT count(*) AS n FROM plugin_object WHERE plugin_id = ?1",
    )
      .bind(pluginId)
      .first<{ n: number }>();
    expect(before?.n).toBe(0);

    // Ada's panel in her Thread, with a forged caller and entry.
    const opened = async (headers: Readonly<Record<string, string>> = {}) => {
      const response = await open(
        owner,
        panel(sharedThread.id, "Room", sharedThread.id),
        headers,
      );
      expect(response.status).toBe(101);
      const socket = response.webSocket;
      if (socket === null) throw new Error("No socket.");
      const inbox = messages(socket);
      socket.accept();
      return { socket, inbox };
    };
    const { socket, inbox } = await opened({
      "dx-caller": JSON.stringify({ ref: "usr_forged", name: "Mallory" }),
      "dx-object-entry": JSON.stringify({ installId: "plg_other" }),
    });
    expect(await inbox()).toBe("welcome Ada Owner");
    socket.send("hello");
    expect(await inbox()).toBe("echo:hello");
    socket.send("who");
    expect(JSON.parse(await inbox())).toEqual({
      caller: { ref: owner, name: "Ada Owner", handle: "sharing-owner" },
      thread: sharedThread.id,
      open: 1,
    });
    // onTimer borrows the host's sockets too: a timer the class set tells
    // every open socket.
    socket.send("remind");
    expect(await inbox()).toBe("reminder set");
    await new Promise((resolve) => setTimeout(resolve, 80));
    const roomHost = env.PLUGIN_OBJECT_HOST.get(
      env.PLUGIN_OBJECT_HOST.idFromName(
        hostName(
          await recordOf(
            { scope: "workspace", targetId: workspaceId },
            "sockets",
          ),
          "Room",
          sharedThread.id,
        ),
      ),
    );
    await runDurableObjectAlarm(roomHost);
    expect(await inbox()).toBe("timer:ping");
    // A second socket to the same room hears the first's broadcast.
    const other = await opened();
    expect(await other.inbox()).toBe("welcome Ada Owner");
    socket.send("all:standup starts");
    expect(await inbox()).toBe("sent to 1");
    expect(await other.inbox()).toBe("standup starts");
    other.socket.close(1000, "other");

    // The socket recorded its instance, as a first call does.
    const rows = await env.DB.prepare(
      "SELECT object, name, thread_id FROM plugin_object WHERE plugin_id = ?1",
    )
      .bind(pluginId)
      .all();
    expect(rows.results).toEqual([
      { object: "Room", name: sharedThread.id, thread_id: sharedThread.id },
    ]);

    // Closed by the person: the class's onSocketClose runs.
    socket.close(1000, "bye");
    const record = await recordOf(
      { scope: "workspace", targetId: workspaceId },
      "sockets",
    );
    const host = env.PLUGIN_OBJECT_HOST.get(
      env.PLUGIN_OBJECT_HOST.idFromName(
        hostName(record, "Room", sharedThread.id),
      ),
    );
    const activation =
      (await env.DB.prepare(
        "SELECT activation FROM trusted_plugin WHERE id = ?1",
      )
        .bind(pluginId)
        .first<number>("activation")) ?? 0;
    let closes: unknown;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const answer = await host.call({
        install: record,
        activation,
        object: "Room",
        name: sharedThread.id,
        method: "closes",
        args: {},
      });
      closes = "value" in answer ? answer.value : answer;
      if (Array.isArray(closes) && closes.length > 1) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(closes).toEqual([
      { code: 1000, reason: "other" },
      { code: 1000, reason: "bye" },
    ]);
  });

  it("closes every socket 1001 when the install is turned off or the instance destroyed, and 1012 when it is updated or a frame races an update", async () => {
    await seedThreadSharing();
    const pluginId = await install(
      sockets,
      { scope: "workspace", id: workspaceId as never },
      owner,
    );
    const path = `/v1/threads/${sharedThread.id}/plugins/${pluginId}/objects/Room/${sharedThread.id}/socket`;
    /** Opens Ada's panel socket; answers how the server closed it. */
    const opened = async () => {
      const response = await open(owner, path);
      expect(response.status).toBe(101);
      const socket = response.webSocket;
      if (socket === null) throw new Error("No socket.");
      const inbox = messages(socket);
      const closed = new Promise<{ code: number; reason: string }>((resolve) =>
        socket.addEventListener("close", (event) =>
          resolve({ code: event.code, reason: event.reason }),
        ),
      );
      socket.accept();
      expect(await inbox()).toBe("welcome Ada Owner");
      return { socket, inbox, closed };
    };
    const record = await recordOf(
      { scope: "workspace", targetId: workspaceId },
      "sockets",
    );
    const host = env.PLUGIN_OBJECT_HOST.get(
      env.PLUGIN_OBJECT_HOST.idFromName(
        hostName(record, "Room", sharedThread.id),
      ),
    );
    const activation = async () =>
      (await env.DB.prepare(
        "SELECT activation FROM trusted_plugin WHERE id = ?1",
      )
        .bind(pluginId)
        .first<number>("activation")) ?? 0;
    const bump = async () => {
      await env.DB.prepare(
        "UPDATE trusted_plugin SET activation = activation + 1 WHERE id = ?1",
      )
        .bind(pluginId)
        .run();
      return activation();
    };

    // Turned off: 1001, and the person may open it again once it runs.
    const first = await opened();
    await host.close();
    expect((await first.closed).code).toBe(1001);
    expect((await first.closed).reason).toBe("The plugin was turned off.");
    const closesOf = async () => {
      const answer = await host.call({
        install: record,
        activation: await activation(),
        object: "Room",
        name: sharedThread.id,
        method: "closes",
        args: {},
        createdAt: (await env.DB.prepare(
          "SELECT created_at FROM plugin_object WHERE plugin_id = ?1",
        )
          .bind(pluginId)
          .first<string>("created_at")) as string,
      });
      return "value" in answer ? answer.value : answer;
    };
    // No plugin code ran for the install that was off: its close event
    // did not reach onSocketClose.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await closesOf()).toEqual([]);

    // Updated: the sweep's refresh to a higher activation closes 1012.
    const second = await opened();
    await host.refresh(await bump());
    expect(await second.closed).toEqual({
      code: 1012,
      reason: "The plugin was updated.",
    });

    // A frame racing an update: a call mounts the newer version first, and
    // the old socket's next frame closes it 1012 instead of reaching the
    // newer code.
    const third = await opened();
    const newer = await bump();
    const answer = await host.call({
      install: record,
      activation: newer,
      object: "Room",
      name: sharedThread.id,
      method: "closes",
      args: {},
      createdAt: (await env.DB.prepare(
        "SELECT created_at FROM plugin_object WHERE plugin_id = ?1",
      )
        .bind(pluginId)
        .first<string>("created_at")) as string,
    });
    expect("value" in answer).toBe(true);
    third.socket.send("hello");
    expect((await third.closed).code).toBe(1012);

    // Destroyed: 1001, and no socket opens on that life of the instance.
    const fourth = await opened();
    const createdAt = (await env.DB.prepare(
      "SELECT created_at FROM plugin_object WHERE plugin_id = ?1",
    )
      .bind(pluginId)
      .first<string>("created_at")) as string;
    await host.destroy(createdAt);
    expect(await fourth.closed).toEqual({
      code: 1001,
      reason: "The plugin's object was removed.",
    });
    const after = await open(owner, path);
    expect(after.status).not.toBe(101);
  });

  it("is not served by dx's own app yet: a signed-in person's socket answers 404 in both forms", async () => {
    // The architecture verdict on #3191: the routes mount with the PR that
    // re-checks a socket's session from the host. Until then the real app
    // answers 404, signed in or not, while the routes above still run in
    // the app this test builds.
    const appBindings = {
      ...bindings,
      DB: env.DB,
      DX_ENV: "local",
      DX_AUTH_URL: "http://dx.test",
      DX_AUTH_TRUSTED_ORIGINS: "http://dx.test",
      DX_CONFIG_ENCRYPTION_KEYS: TEST_CONFIG_ENCRYPTION_KEYS,
      BETTER_AUTH_SECRET: "plugin-object-sockets-secret-0000000000",
    } as Bindings;
    const email = `sockets-${crypto.randomUUID()}@example.com`;
    const signup = await app.request(
      "/api/auth/sign-up/email",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://dx.test",
          "cf-connecting-ip": "203.0.113.91",
        },
        body: JSON.stringify({
          name: "Socket Person",
          email,
          password: "plugin-object-sockets-password-1",
        }),
      },
      appBindings,
    );
    expect(signup.status).toBe(200);
    const cookie = signup.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
    const statusOf = async (
      path: string,
      headers: Readonly<Record<string, string>>,
    ) =>
      (
        await app.request(
          path,
          { headers: { cookie, origin: "http://dx.test", ...headers } },
          appBindings,
        )
      ).status;
    // A mounted route would answer these 400 (not an upgrade) and 403 (a
    // foreign Origin) before looking for the install; 404 is no route.
    for (const path of [
      "/v1/plugins/x/objects/y/z/socket",
      "/v1/threads/thr_00000000-0000-4000-8000-000000003191/plugins/x/objects/y/z/socket",
    ])
      expect({
        upgrade: await statusOf(path, { upgrade: "websocket" }),
        notUpgrade: await statusOf(path, {}),
        otherSite: await statusOf(path, {
          upgrade: "websocket",
          origin: "https://evil.example",
        }),
      }).toEqual({ upgrade: 404, notUpgrade: 404, otherSite: 404 });
    // The session works on a mounted route, so the 404 is the route's.
    expect(
      (
        await app.request(
          "/v1/settings/personal/environment-variables",
          { headers: { cookie, origin: "http://dx.test" } },
          appBindings,
        )
      ).status,
    ).toBe(200);
  });
});
