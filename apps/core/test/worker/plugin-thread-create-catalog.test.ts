import { env } from "cloudflare:test";
import type { UserId } from "@dx/domain";
import { describe, expect, it } from "vitest";
import app from "../../src/app.js";
import type { Bindings } from "../../src/http/types.js";
import { statementShape } from "../../src/observability/boundaries.js";
import { deliverCodePluginTrigger } from "../../src/plugins/worker-host/triggers.js";
import {
  TEST_CONFIG_ENCRYPTION_KEYS,
  TEST_RUNNER_PROFILE_CATALOG,
} from "../../src/testing/bindings.js";
import { countD1Calls } from "./d1-call-counter.js";
import { install, recordOf } from "./plugin-code-fixture.js";

/**
 * A plugin's `ctx.threads.create` reads the live model catalog itself when
 * its isolate has not: a call that is its own entry into Core, or a screen
 * call that skips app.ts's catalog middleware, still resolves the new
 * Thread's model against what D1 holds, not only the pinned catalog. A
 * loaded isolate reads nothing more (architecture verdict on #3225).
 *
 * This file's isolate makes no /v1/ request, so its first Thread is the
 * isolate's first need for the catalog. Ways it could fail: the Thread
 * opens with the catalog unread; or every Thread reads it again.
 */

const origin = "http://dx.test";
const counter = countD1Calls(env.DB);
const bindings = {
  DB: counter.db,
  LOADER: (env as unknown as { LOADER: WorkerLoader }).LOADER,
  REALTIME_HUB: env.REALTIME_HUB,
  DX_ENV: "local",
  DX_AUTH_URL: origin,
  DX_AUTH_TRUSTED_ORIGINS: origin,
  DX_CONFIG_ENCRYPTION_KEYS: TEST_CONFIG_ENCRYPTION_KEYS,
  BETTER_AUTH_SECRET: "thread-create-catalog-secret-0000000",
  // A blank Thread's model routing: Workers AI serves the default mode.
  AI: { run: async () => ({}) },
  DX_RUNNER_PROFILE_CATALOG: TEST_RUNNER_PROFILE_CATALOG,
} as unknown as Bindings;

const pager = {
  name: "pager",
  block: {
    permissions: { events: ["trigger.received"], threads: ["create"] },
  },
  code: `export default (dx) => {
  dx.on("trigger.received", (event, ctx) =>
    ctx.threads.create({ prompt: "Page " + event.deliveryId, title: "Page " + event.deliveryId }),
  );
};`,
};

const signUp = async (): Promise<UserId> => {
  const email = `pager-${crypto.randomUUID()}@example.test`;
  // /api/auth/ is not /v1/: no catalog read on the way.
  const response = await app.request(
    "/api/auth/sign-up/email",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        "cf-connecting-ip": "198.51.100.77",
      },
      body: JSON.stringify({
        name: "Pager Owner",
        email,
        password: "pager-password-123",
      }),
    },
    bindings,
  );
  expect(response.status).toBe(200);
  return (await env.DB.prepare('SELECT id FROM "user" WHERE email = ?')
    .bind(email)
    .first<string>("id")) as UserId;
};

const catalogReads = () =>
  counter.calls
    .flatMap((call) => call.sql)
    .filter((sql) => statementShape(sql).table === "model_catalog_source")
    .length;

describe("a plugin's ctx.threads.create", () => {
  it("reads the live catalog once in an isolate that had not, and never again", async () => {
    const ownerUserId = await signUp();
    await install(pager, { scope: "personal", id: ownerUserId }, ownerUserId);
    const pagerInstall = await recordOf(
      { scope: "personal", targetId: ownerUserId },
      "pager",
    );
    const deliver = (deliveryId: string) =>
      deliverCodePluginTrigger(bindings, counter.db, {
        install: pagerInstall,
        ownerUserId,
        triggerId: "trg_pager",
        deliveryId,
        eventId: `evt_${deliveryId}`,
        idempotencyKey: `key_${deliveryId}`,
        attempt: 1,
        payload: {},
      });
    const opened = () =>
      env.DB.prepare(
        "SELECT count(*) AS n FROM threads WHERE owner_user_id = ? AND title LIKE 'Page dlv_%'",
      )
        .bind(ownerUserId)
        .first<number>("n");

    counter.reset();
    await deliver("dlv_first");
    expect(await opened()).toBe(1);
    expect(catalogReads()).toBe(1);

    counter.reset();
    await deliver("dlv_second");
    expect(await opened()).toBe(2);
    expect(catalogReads()).toBe(0);
  });
});
