/**
 * Requests against Core's real app (`src/app.ts`) that must refuse before
 * they reach a Thread's agent or buffer a huge body (#3175).
 *
 * Ways it could fail, each covered below:
 *  1. Someone else's Stop (`POST /v1/agents/dx/<their Thread>/abort`)
 *     reads that Thread's queue, reaching its agent, before the 404.
 *  2. The owner's own Stop no longer reaches the agent (the control).
 *  3. A create body over the inline-image cap (about 148 MiB before) is
 *     read and parsed instead of refused as too large.
 *  4. A message body over the same cap reaches admission and the agent.
 *
 * Whether a request reached the agent is observed from Flue's router
 * running (`agentInvocations`), not inferred from a status.
 */
import { env } from "cloudflare:test";
import {
  type ProjectId,
  ProjectRepository,
  ThreadRepository,
  type UserId,
} from "@dx/domain";
import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import app from "../../src/app.js";
import type { Bindings } from "../../src/http/types.js";
import { TEST_CONFIG_ENCRYPTION_KEYS } from "../../src/testing/bindings.js";
import { project, thread } from "./fixtures.js";
import { runRepositories } from "./runtime.js";

const origin = "http://dx.test";

/**
 * Each time Flue's agent router ran for a request. Flue's runtime is not
 * configured in this pool, so every invocation logs that it ran before
 * the runtime was: the log line is the observation.
 */
const agentInvocations = () =>
  consoleError.mock.calls.filter((args) =>
    args.some((arg) => String(arg).includes("Agent route invoked")),
  ).length;
const consoleError = vi.spyOn(console, "error");

const bindings = {
  DB: env.DB,
  LOADER: env.LOADER,
  REALTIME_HUB: env.REALTIME_HUB,
  DX_ENV: "local",
  DX_AUTH_URL: origin,
  DX_AUTH_TRUSTED_ORIGINS: origin,
  DX_CONFIG_ENCRYPTION_KEYS: TEST_CONFIG_ENCRYPTION_KEYS,
  BETTER_AUTH_SECRET: "foreign-thread-requests-secret-0000000",
} as unknown as Bindings;

let signups = 0;
const signUp = async () => {
  signups += 1;
  const email = `foreign-thread-${signups}@example.test`;
  const response = await app.request(
    "/api/auth/sign-up/email",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        "cf-connecting-ip": `192.0.2.${signups + 120}`,
      },
      body: JSON.stringify({
        name: "Foreign Thread",
        email,
        password: "foreign-thread-password-123",
      }),
    },
    bindings,
  );
  expect(response.status).toBe(200);
  const cookie = response.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
  const userId = (await env.DB.prepare('SELECT id FROM "user" WHERE email = ?')
    .bind(email)
    .first<string>("id")) as UserId;
  return { cookie, userId };
};

/** An owner with one private Thread, and an outsider who shares nothing. */
const ownerAndOutsider = async () => {
  const owner = await signUp();
  const outsider = await signUp();
  const n = String(3_175_000 + signups).padStart(12, "0");
  const projectId = `prj_00000000-0000-4000-8000-${n}` as ProjectId;
  const threadId = `thr_00000000-0000-4000-9000-${n}`;
  await runRepositories(
    Effect.gen(function* () {
      yield* (yield* ProjectRepository).insert(
        project(projectId, owner.userId, "Private"),
      );
      yield* (yield* ThreadRepository).insert(
        thread(threadId, projectId, owner.userId),
      );
    }),
  );
  consoleError.mockClear();
  return { owner, outsider, threadId };
};

const request = (cookie: string, path: string, body?: string) =>
  app.request(
    path,
    {
      method: "POST",
      headers: {
        cookie,
        origin,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body }),
    },
    bindings,
  );

/** The cap, written out so the same test runs against main's code. */
const CAP_BYTES = 24 * 1024 * 1024;
/**
 * Three inline images, each within Flue's per-image limit, that together
 * make the body just over the cap (24 MiB plus a few KiB).
 */
const imagesOverTheCap = () => {
  const image = (bytes: number) => ({
    type: "image",
    data: "A".repeat(bytes),
    mimeType: "image/png",
  });
  const half = CAP_BYTES / 2;
  return [image(half), image(half), image(4 * 1024)];
};

describe("requests for a Thread through Core's app", () => {
  it("answers someone else's Stop with 404 before reaching that Thread's agent", async () => {
    const { owner, outsider, threadId } = await ownerAndOutsider();

    const stop = await request(
      outsider.cookie,
      `/v1/agents/dx/${threadId}/abort`,
    );
    expect(stop.status).toBe(404);
    expect(await stop.json()).toMatchObject({
      data: { code: "THREAD_NOT_FOUND" },
    });
    expect(agentInvocations()).toBe(0);

    // The control: the owner's own Stop does reach the agent.
    await request(owner.cookie, `/v1/agents/dx/${threadId}/abort`);
    expect(agentInvocations()).toBeGreaterThan(0);
  });

  it("refuses a create body over the inline-image cap before parsing it", async () => {
    const { owner } = await ownerAndOutsider();
    const create = (attachments: ReadonlyArray<unknown>) =>
      request(
        owner.cookie,
        "/v1/threads",
        JSON.stringify({
          // Not a Project id: refused once the body is parsed, whatever
          // models the deployment serves.
          projectId: "not-a-project",
          threadId: "thr_00000000-0000-4000-8000-0000031759ff",
          initialMessage: { body: "Look at these", attachments },
        }),
      );
    // The control: the same body with a small image is parsed and refused
    // for its malformed Project id. (A missing Project is refused only
    // after the model is resolved, and the public export serves no model
    // here, so it would answer MODEL_NOT_SERVED instead: Release on f4daef9.)
    const small = await create(imagesOverTheCap().slice(2));
    const smallBody = await small.json();
    expect(small.status, JSON.stringify(smallBody)).toBe(400);
    expect(smallBody).toMatchObject({
      data: { code: "INVALID_REQUEST", message: "Request validation failed." },
    });
    // Over the cap, it is refused before that: never parsed.
    const created = await create(imagesOverTheCap());
    expect(created.status).toBe(413);
    expect(await created.json()).toMatchObject({
      data: { code: "INITIAL_MESSAGE_TOO_LARGE" },
    });
  });

  it("refuses a message body over the inline-image cap before the agent, and admits one just under it", async () => {
    const { owner, threadId } = await ownerAndOutsider();
    const send = (body: string) =>
      request(owner.cookie, `/v1/agents/dx/${threadId}`, body);
    /** A send body exactly `bytes` long: two images of base64 "A"s. */
    const bodyOf = (bytes: number) => {
      const shape = (a: number, b: number) =>
        JSON.stringify({
          kind: "user",
          body: "Look at this",
          attachments: [a, b].map((length) => ({
            type: "image",
            data: "A".repeat(length),
            mimeType: "image/png",
          })),
        });
      const data = bytes - shape(0, 0).length;
      const first = Math.floor(data / 2 / 4) * 4;
      const json = shape(first, Math.floor((data - first) / 4) * 4);
      return `${json.slice(0, -1)}${" ".repeat(bytes - json.length)}}`;
    };

    const over = bodyOf(CAP_BYTES + 16);
    expect(over.length).toBe(CAP_BYTES + 16);
    const sent = await send(over);
    expect(sent.status).toBe(413);
    expect(await sent.json()).toMatchObject({
      data: {
        code: "MESSAGE_TOO_LARGE",
        message: "This message is too large to send.",
      },
    });
    expect(agentInvocations()).toBe(0);

    // Just under the cap, the same message reaches the agent.
    const under = bodyOf(CAP_BYTES - 16);
    expect(under.length).toBe(CAP_BYTES - 16);
    await send(under);
    expect(agentInvocations()).toBeGreaterThan(0);
  });
});
