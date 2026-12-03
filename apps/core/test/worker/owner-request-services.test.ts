import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Bindings } from "../../src/http/types.js";
import { TEST_RUNNER_PROFILE_CATALOG } from "../../src/testing/bindings.js";
import { ownerRequest } from "../../src/threads/owner-request.js";

/**
 * A request `ownerRequest` makes (agent tools, automations, plugins) is a
 * request of its own, with none of the services app.ts gives a browser's:
 * it must build them itself. Ways it could fail: a route that takes a
 * request service (linked accounts, which `linkedAccountsOf` reads and
 * throws without) answers 500 when an agent tool calls it. The other inner
 * apps copy the services from the request they run inside
 * (`inheritRequestServices`), and none of them can reach this path today;
 * scripts/check-core-architecture.mjs (`inner-app-services`) holds every
 * one of them to it.
 *
 * The artifact of a run is each answer's status and body.
 */

const OWNER = "usr_owner_request_services";

const bindings: Bindings = {
  DB: env.DB,
  AI: { run: async () => ({}) } as unknown as Ai,
  DX_RUNNER_PROFILE_CATALOG: TEST_RUNNER_PROFILE_CATALOG,
  BYOK_CREDENTIAL_COORDINATOR: env.BYOK_CREDENTIAL_COORDINATOR,
  DX_AUTH_URL: "https://dx.example.com",
};

beforeEach(async () => {
  await env.DB.prepare(
    `INSERT OR IGNORE INTO "user" (id, name, email, emailVerified, createdAt, updatedAt)
     VALUES (?1, 'Ada', 'ada@owner-request.test', 1, 1, 1)`,
  )
    .bind(OWNER)
    .run();
});

describe("ownerRequest", () => {
  it("reads notification settings, which take the request's linked accounts", async () => {
    const context = { bindings, ownerUserId: OWNER as never };
    const read = await ownerRequest(
      context,
      "GET",
      "/v1/settings/personal/notifications",
    );
    expect(read.response.status, JSON.stringify(read.payload)).toBe(200);
    expect(read.payload).toMatchObject({
      status: "success",
      data: { subscriptions: expect.any(Array) },
    });
  });
});
