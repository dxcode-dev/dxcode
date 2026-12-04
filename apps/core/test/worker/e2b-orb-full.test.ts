import { env } from "cloudflare:test";
import {
  type ProjectId,
  ProjectRepository,
  ThreadRepository,
  type UserId,
} from "@dx/domain";
import { RateLimitError, SandboxError } from "e2b";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { makeExecutionActivation } from "../../src/execution/activation.js";
import {
  type E2BBindings,
  makeE2BExecutionProvider,
} from "../../src/execution/e2b/provider.js";
import type { E2BResolverApi } from "../../src/execution/e2b/resolver.js";
import { noOrbBilling } from "../../src/execution/orb-billing.js";
import type { Bindings } from "../../src/http/types.js";
import { composeExecutionWorkspaces } from "../../src/plugins/execution/provider.js";
import { TEST_RUNNER_PROFILE_CATALOG } from "../../src/testing/bindings.js";
import { project, thread } from "./fixtures.js";
import { activationDeployment, runRepositories } from "./runtime.js";

/**
 * A server with no room for an Orb: a self-hosted E2B-compatible server
 * answers `503: node full …` when its nodes cannot fit the sandbox. The
 * Thread says the server is full for its size (`orb_full`), and the
 * workspace stays ready to create once room frees up. E2B Cloud's 429 (its
 * concurrency limit) is not called full. The real composition, activation
 * pipeline, and E2B provider run over real D1; only the control plane is
 * faked.
 */

const owner = "orb-full-owner" as UserId;
const ownerProject = project(
  "prj_00000000-0000-4000-8000-000000002867",
  owner,
  "orb-full-owner-personal",
);
const workerEnv = env as unknown as Record<string, unknown>;

/** A server that refuses every create with `refusal`. */
const refusingE2B = (creates: Array<string>, refusal: () => Error) =>
  ({
    list: () => ({ hasNext: false, nextItems: async () => [] }),
    getInfo: async () => {
      throw new Error("no sandbox");
    },
    connect: async () => {
      throw new Error("no sandbox");
    },
    create: async (options: { readonly template?: string }) => {
      creates.push(options.template ?? "");
      throw refusal();
    },
    kill: async () => true,
    pause: async () => true,
    isNotFound: () => false,
  }) as unknown as E2BResolverApi;

const startTurn = async (
  threadId: string,
  creates: Array<string>,
  refusal: () => Error,
) => {
  Object.assign(workerEnv, {
    E2B_API_KEY: "test-e2b-key",
    DX_ENV: "test",
    DX_RUNNER_PROFILE_CATALOG: TEST_RUNNER_PROFILE_CATALOG,
    THREAD_EXECUTION: undefined,
    DX_STORAGE: undefined,
  });
  await env.DB.prepare(
    'INSERT OR IGNORE INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, 1, 1)',
  )
    .bind(owner, "Ada Owner", `${owner}@example.com`)
    .run();
  await runRepositories(
    Effect.gen(function* () {
      yield* (yield* ProjectRepository).insert(ownerProject);
      yield* (yield* ThreadRepository).insert(
        thread(threadId, ownerProject.id as ProjectId, owner),
      );
    }),
  );
  await env.DB.prepare(
    "UPDATE projects SET runner_profile_id = 'a1.medium'",
  ).run();
  const workspaces = composeExecutionWorkspaces(
    workerEnv as unknown as Bindings,
    {
      e2b: makeE2BExecutionProvider(
        { bindings: env as unknown as E2BBindings },
        refusingE2B(creates, refusal),
      ),
    },
    makeExecutionActivation(
      { orbBilling: noOrbBilling },
      activationDeployment(),
    ),
    noOrbBilling,
  );
  return workspaces.sandboxFactory.createSandbox({ id: threadId }).then(
    () => {
      throw new Error("The Orb started on a full server.");
    },
    (error: unknown) => error,
  );
};

describe("An Orb server with no room", () => {
  it("fails the turn as full for the size, and leaves the workspace ready to create", async () => {
    const threadId = "thr_00000000-0000-4000-8000-000000286701";
    const creates: Array<string> = [];
    const error = await startTurn(
      threadId,
      creates,
      () =>
        new SandboxError(
          "503: node full: the sandbox's node cannot fit its CPU and memory",
        ),
    );
    // Tried again after 3 s and 6 s, as the server's scheduler may not
    // have seen a freed Orb yet; only then is the size full.
    expect(creates).toHaveLength(3);
    expect(error).toMatchObject({
      type: "orb_full",
      meta: { code: "ORB_FULL", size: "a1.medium" },
    });
    expect((error as { readonly message: string }).message).toMatch(
      /full for a1\.medium/,
    );
    const workspace = await env.DB.prepare(
      "SELECT state, provider_sandbox_id FROM execution_workspace WHERE thread_id = ?",
    )
      .bind(threadId)
      .first();
    expect(workspace).toMatchObject({
      state: "uninitialized",
      provider_sandbox_id: null,
    });
  }, 30_000);

  it("does not call E2B Cloud's concurrency limit full", async () => {
    const threadId = "thr_00000000-0000-4000-8000-000000286702";
    const error = await startTurn(
      threadId,
      [],
      () => new RateLimitError("429: rate limit exceeded"),
    );
    expect(error).not.toMatchObject({ type: "orb_full" });
  });
});
