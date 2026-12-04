import { env } from "cloudflare:test";
import {
  type ProjectId,
  ProjectRepository,
  ThreadRepository,
  type UserId,
} from "@dx/domain";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import app from "../../src/app.js";
import type { Bindings } from "../../src/http/types.js";
import { homeAudienceForUser } from "../../src/realtime/publication.js";
import { createManageDxTool } from "../../src/settings/manage-dx/tool.js";
import {
  SourceControl,
  sourceControlOf,
} from "../../src/source-control/source-control.js";
import { responseAuthorsOf } from "../../src/spaces/agent/response-authors.js";
import { TEST_CONFIG_ENCRYPTION_KEYS } from "../../src/testing/bindings.js";
import { project, thread } from "./fixtures.js";
import { runRepositories } from "./runtime.js";

/**
 * A `manage_dx` card shows above the open Thread's composer as soon as the
 * agent asks, and leaves as soon as it ends, with no navigation. The agent
 * writes the card at the D1 primary and the realtime hint tells the page to
 * read the Thread's plugin UI again. The page's read carries no bookmark of
 * that write, so D1 may serve it from a replica that has not applied it yet
 * (wiki/d1-request-latency.md). Nothing announces the card again during its
 * 10 minutes, so a card the replica missed stays hidden until the page reads
 * again on its own (the owner leaves the Thread and comes back).
 *
 * How it could fail, each covered below:
 * - the read after the card's hint, served by a lagging replica, has no card;
 * - the read after the owner cancels or applies, served by a lagging
 *   replica, still shows the card;
 * - the read after the agent stops waiting (the turn is stopped, or the card
 *   times out) still shows the card.
 *
 * Local D1 has no replicas. The binding below stands in for one: while it
 * lags, a read request's session (any constraint but `first-primary`) reads
 * `plugin_ui_prompt` as it was when the lag began, a copy of the table; the
 * bare binding, which the agent writes through, and a write request's
 * session read the primary.
 */

const origin = "http://dx.test";
const REPLICA_TABLE = "replica_plugin_ui_prompt";
const replica = { lagging: false };

const laggingReplicaDb = new Proxy(env.DB, {
  get(target, property) {
    if (property === "withSession")
      return (constraint?: string) => {
        const session = target.withSession(constraint);
        if (constraint === "first-primary") return session;
        return {
          prepare: (query: string) =>
            session.prepare(
              replica.lagging
                ? query.replaceAll(/\bplugin_ui_prompt\b/g, REPLICA_TABLE)
                : query,
            ),
          batch: (statements: D1PreparedStatement[]) =>
            session.batch(statements),
          getBookmark: () => session.getBookmark(),
        };
      };
    const value = Reflect.get(target, property, target);
    return typeof value === "function" ? value.bind(target) : value;
  },
});

/** The replica stops applying writes to `plugin_ui_prompt` from now on. */
const replicaLags = async () => {
  await env.DB.batch([
    env.DB.prepare(`DROP TABLE IF EXISTS ${REPLICA_TABLE}`),
    env.DB.prepare(
      `CREATE TABLE ${REPLICA_TABLE} AS SELECT * FROM plugin_ui_prompt`,
    ),
  ]);
  replica.lagging = true;
};

const replicaCatchesUp = () => {
  replica.lagging = false;
};

afterEach(replicaCatchesUp);

const bindings = {
  DB: laggingReplicaDb,
  LOADER: env.LOADER,
  REALTIME_HUB: env.REALTIME_HUB,
  DX_ENV: "local",
  DX_AUTH_URL: origin,
  DX_AUTH_TRUSTED_ORIGINS: origin,
  DX_CONFIG_ENCRYPTION_KEYS: TEST_CONFIG_ENCRYPTION_KEYS,
  BETTER_AUTH_SECRET: "live-cards-secret-00000000000000000000",
} as unknown as Bindings;

let signups = 0;

/** A signed-up owner with one Thread, as their browser sends requests. */
const owner = async () => {
  signups += 1;
  const email = `live-cards-${crypto.randomUUID()}@example.test`;
  const signedUp = await app.request(
    "/api/auth/sign-up/email",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        "cf-connecting-ip": `198.51.100.${signups + 60}`,
      },
      body: JSON.stringify({
        name: "Owner",
        email,
        password: "live-cards-password-123",
      }),
    },
    bindings,
  );
  expect(signedUp.status).toBe(200);
  // The auth cookie only: a browser whose bookmark cookie is older than the
  // agent's write reads from any replica, as one with none does.
  const cookie = signedUp.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
  const userId = (await env.DB.prepare('SELECT id FROM "user" WHERE email = ?')
    .bind(email)
    .first<string>("id")) as UserId;
  const suffix = crypto.randomUUID().slice(-12);
  const ownProject = project(
    `prj_00000000-0000-4000-8000-${suffix}`,
    userId,
    "Live cards",
  );
  const ownThread = thread(
    `thr_00000000-0000-4000-9000-${suffix}`,
    ownProject.id as ProjectId,
    userId,
  );
  await runRepositories(
    Effect.gen(function* () {
      yield* (yield* ProjectRepository).insert(ownProject);
      yield* (yield* ThreadRepository).insert(ownThread);
    }),
  );
  const threadId: string = ownThread.id;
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
  return { userId, threadId, request };
};

type Owner = Awaited<ReturnType<typeof owner>>;

/** The owner's realtime socket, as their open Thread page holds it. */
const hints = async (who: Owner) => {
  const audience = await homeAudienceForUser(env.DB, who.userId);
  const response = await env.REALTIME_HUB.getByName(audience).fetch(
    "https://realtime.internal/subscribe",
    {
      headers: {
        upgrade: "websocket",
        "x-dx-realtime-audience": audience,
        "x-dx-realtime-participant": who.userId,
        "x-dx-realtime-client": crypto.randomUUID(),
      },
    },
  );
  const socket = response.webSocket;
  if (socket === null) throw new Error("Expected a realtime WebSocket.");
  const frames: Array<{ type?: string; threadId?: string }> = [];
  socket.addEventListener("message", (event) => {
    frames.push(JSON.parse(event.data as string));
  });
  socket.accept();
  /** Waits for the Thread's next plugin UI hint, as the page does. */
  const next = async () => {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const index = frames.findIndex(
        (frame) =>
          frame.type === "plugin-ui.invalidated" &&
          frame.threadId === who.threadId,
      );
      if (index !== -1) {
        frames.splice(0, index + 1);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("No plugin UI hint arrived.");
  };
  return { next, close: () => socket.close() };
};

/** The cards the Thread page reads above the composer. */
const cards = async (who: Owner) => {
  const response = await who.request(`/v1/threads/${who.threadId}/plugin-ui`);
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    data: { prompts: ReadonlyArray<{ id: string; kind: string }> };
  };
  return body.data.prompts;
};

/** The agent's `manage_dx` call, writing through the bare binding. */
const manageDx = (
  who: Owner,
  data: Record<string, unknown>,
  signal?: AbortSignal,
) => {
  const tool = createManageDxTool(
    who.threadId,
    () =>
      ({
        db: env.DB,
        bindings: { ...bindings, DB: env.DB },
        waitUntil: () => undefined,
        // As the agent's Durable Object builds it where it starts (#2826).
        sourceControl: sourceControlOf(
          SourceControl.fromEnv({ ...bindings, DB: env.DB }),
        ),
      }) as never,
    responseAuthorsOf([who.userId]),
  );
  return tool
    .run({
      data,
      toolCallId: "call",
      ...(signal === undefined ? {} : { signal }),
      log: { info() {}, warn() {}, error() {}, debug() {} },
    } as never)
    .then((result: unknown) =>
      typeof result === "string"
        ? result
        : String((result as { output?: unknown }).output ?? result),
    );
};

const setRegion = { topic: "variables", operation: "set", name: "REGION" };

describe("A manage_dx card on the open Thread, read through a lagging replica", () => {
  it("shows on the read that follows its hint, and leaves on the read that follows the owner's answer", async () => {
    const who = await owner();
    const socket = await hints(who);
    try {
      await replicaLags();
      const call = manageDx(who, { ...setRegion, value: "eu" });
      await socket.next();
      const shown = await cards(who);
      expect(shown.map(({ kind }) => kind)).toEqual(["change"]);

      // The replica applies the card, then lags again before the answer.
      replicaCatchesUp();
      await replicaLags();
      const [card] = shown;
      const answered = await who.request(
        `/v1/threads/${who.threadId}/plugin-ui/prompts/${card?.id}`,
        { method: "POST", body: JSON.stringify({ answer: false }) },
      );
      expect(answered.status).toBe(200);
      expect(await call).toContain("cancelled");
      expect(await cards(who)).toEqual([]);
    } finally {
      socket.close();
    }
  });

  it("leaves on the read that follows the agent giving up on it", async () => {
    const who = await owner();
    const socket = await hints(who);
    try {
      const stop = new AbortController();
      const call = manageDx(who, { ...setRegion, value: "us" }, stop.signal);
      await socket.next();
      expect((await cards(who)).map(({ kind }) => kind)).toEqual(["change"]);

      // The turn stops (or the card times out): the agent expires the card.
      await replicaLags();
      stop.abort();
      expect(await call).toContain("did not answer the card");
      await socket.next();
      expect(await cards(who)).toEqual([]);
    } finally {
      socket.close();
    }
  });
});
