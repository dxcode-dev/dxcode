import { env, runInDurableObject } from "cloudflare:test";
import { createModels, type Model } from "@earendil-works/pi-ai";
import { assert, describe, expect, it } from "vitest";
import type { Bindings } from "../../src/http/types.js";
import { workersAiReplyWriter } from "../../src/quick-actions/reply-writer.js";
import { DEPLOYMENT_MODEL_STUB_CONNECTION_NAME } from "../../src/runtime/model-routing-dev-defaults.js";
import { MODEL_STUB_REPLY } from "../../src/runtime/model-stub.js";
import { createDxModelRoutingProvider } from "../../src/settings/model-byok/flue-provider.js";
import { deploymentRouting } from "../../src/settings/model-routing/deployment-routing.js";
import { runSpaceModel } from "../../src/spaces/space-model.js";
import { workersAiSpaceSuggester } from "../../src/spaces/suggestions.js";
import { runClef } from "../../src/workers-ai/clef.js";

/**
 * Branch previews and staging deploy with DX_MODEL_WORKERS_AI_ENABLED=false
 * (run-alchemy-deployment.mjs). There Core never calls Workers AI: Threads
 * run on the test model stub through the same built-in connection, and the
 * features that call Workers AI directly (Clef, quick replies, Space text,
 * Space suggestions) stand down. Every case gives Core an AI binding that
 * records each call, so a path that still reached Workers AI would show.
 */

const OWNER = "workers-ai-off-owner";
const PROJECT = "workers-ai-off-project";
const THREAD = "thr_0b7c3a52-61d4-4e8f-9a1b-2c3d4e5f6a7b";
const now = "2026-11-30T00:00:00.000Z";
const BUILT_IN_MODEL = "@cf/zai-org/glm-4.7-flash";

const recordingAi = () => {
  const calls: Array<string> = [];
  const ai = {
    run: async (model: string) => {
      calls.push(model);
      return { response: "From Workers AI." };
    },
  } as unknown as Ai;
  return { ai, calls };
};

const coordinator = () =>
  env.BYOK_CREDENTIAL_COORDINATOR.get(
    env.BYOK_CREDENTIAL_COORDINATOR.idFromName(`byok-${THREAD}`),
  );

/** The coordinator runs with these deployment bindings for one case. */
const withDeployment = async <T>(
  bindings: Record<string, unknown>,
  run: () => Promise<T>,
) => {
  const original = await runInDurableObject(
    coordinator(),
    async (instance, state) => {
      await state.storage.deleteAll();
      const target = instance as unknown as { env: Record<string, unknown> };
      const previous = target.env;
      target.env = { ...previous, ...bindings };
      return previous;
    },
  );
  try {
    return await run();
  } finally {
    await runInDurableObject(coordinator(), (instance) => {
      (instance as unknown as { env: Record<string, unknown> }).env = original;
    });
  }
};

const seedThread = () =>
  env.DB.batch([
    env.DB.prepare(
      'INSERT OR IGNORE INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)',
    ).bind(OWNER, "Owner", "workers-ai-off@dx.test", now, now),
    env.DB.prepare(
      "INSERT OR IGNORE INTO projects (id, owner_user_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    ).bind(PROJECT, OWNER, "Workers AI off", now, now),
    env.DB.prepare(
      "INSERT OR IGNORE INTO threads (id, project_id, owner_user_id, model_selection, lifecycle_state, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?)",
    ).bind(
      THREAD,
      PROJECT,
      OWNER,
      JSON.stringify({ kind: "mode", profileId: "default", mode: "medium" }),
      now,
      now,
    ),
  ]);

const resolve = (submissionId: string) =>
  coordinator().fetch("https://coordinator/resolve", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ threadId: THREAD, submissionId, recovery: false }),
  });

/** One agent model call on the Thread's medium mode, as Flue makes it. */
const agentCall = async (submissionId: string, prompt: string) => {
  await seedThread();
  const resolved = await resolve(submissionId);
  if (resolved.status !== 200)
    return { status: resolved.status, body: await resolved.text() };
  const { provider, options } = createDxModelRoutingProvider("cloudflare", {
    namespace: env.BYOK_CREDENTIAL_COORDINATOR,
    identity: () => ({ name: THREAD }) as never,
    invocation: () => ({ scope: { kind: "prompt", submissionId } }) as never,
  });
  assert.exists(options.resolveModel);
  const model = await options.resolveModel(
    { providerId: "cloudflare", modelId: BUILT_IN_MODEL },
    {
      instanceId: THREAD,
      agentName: "dx-agent",
      recovery: false,
      scope: { kind: "prompt", submissionId },
      signal: new AbortController().signal,
    },
  );
  if (model === undefined) throw new Error("No model served");
  const models = createModels();
  models.setProvider(provider);
  const answer = await models
    .streamSimple(model as Model<"openai-completions">, {
      messages: [{ role: "user", content: prompt, timestamp: 0 }],
    })
    .result();
  return { status: 200, answer };
};

const PREVIEW = { DX_ENV: "preview", DX_MODEL_WORKERS_AI_ENABLED: "false" };

describe("Workers AI off on previews and staging", () => {
  it("keeps the built-in mode routes, served by the test model stub", async () => {
    const { ai } = recordingAi();
    for (const environment of ["preview", "staging"]) {
      const routing = await deploymentRouting({
        DB: env.DB,
        AI: ai,
        DX_ENV: environment,
        DX_MODEL_WORKERS_AI_ENABLED: "false",
      });
      expect(routing.connections).toContainEqual(
        expect.objectContaining({
          id: "deployment-workers-ai",
          name: DEPLOYMENT_MODEL_STUB_CONNECTION_NAME,
        }),
      );
      expect(routing.profile.modes.medium.agent.model).toBe(
        `cloudflare/${BUILT_IN_MODEL}`,
      );
    }
  });

  it("completes a turn with the stub's fixed reply and never calls Workers AI", async () => {
    const { ai, calls } = recordingAi();
    for (const [submission, environment] of [
      ["sub-stub-preview", PREVIEW],
      ["sub-stub-staging", { ...PREVIEW, DX_ENV: "staging" }],
    ] as const) {
      const result = await withDeployment({ AI: ai, ...environment }, () =>
        // The staging journey's prompt (source-activation.ts).
        agentCall(
          submission,
          "Confirm that the workspace is ready without changing it.",
        ),
      );
      assert(result.status === 200 && "answer" in result);
      expect(result.answer.stopReason).toBe("stop");
      expect(result.answer.content).toContainEqual(
        expect.objectContaining({ type: "text", text: MODEL_STUB_REPLY }),
      );
    }
    expect(calls).toEqual([]);
  });

  it("serves no stub on a deployment that is neither a preview nor staging", async () => {
    const { ai, calls } = recordingAi();
    const routing = await deploymentRouting({
      DB: env.DB,
      AI: ai,
      DX_ENV: "selfhost",
      DX_MODEL_WORKERS_AI_ENABLED: "false",
    });
    expect(routing.connections.map(({ id }) => id)).not.toContain(
      "deployment-workers-ai",
    );
    const result = await withDeployment(
      { AI: ai, DX_ENV: "selfhost", DX_MODEL_WORKERS_AI_ENABLED: "false" },
      () => agentCall("sub-selfhost-off", "Hello"),
    );
    expect(result.status).not.toBe(200);
    expect(calls).toEqual([]);
  });

  it("still calls Workers AI where it stays on", async () => {
    const { ai, calls } = recordingAi();
    const routing = await deploymentRouting({
      DB: env.DB,
      AI: ai,
      DX_ENV: "preview",
    });
    expect(routing.connections).toContainEqual(
      expect.objectContaining({
        id: "deployment-workers-ai",
        name: "Cloudflare Workers AI",
      }),
    );
    await withDeployment({ AI: ai, DX_ENV: "preview" }, () =>
      agentCall("sub-workers-ai-on", "Hello").catch(() => undefined),
    );
    expect(calls).toEqual([BUILT_IN_MODEL]);
  });

  it("keeps Clef, quick replies, Space text, and Space suggestions off Workers AI", async () => {
    const { ai, calls } = recordingAi();
    const bindings = { DB: env.DB, AI: ai, ...PREVIEW } as Bindings;
    expect(
      await runClef({
        bindings,
        model: "@cf/cloudflare/clef-flash",
        selector: "clef-flash",
        state: "A finished turn.",
        questions: {},
      }),
    ).toEqual({ ok: false });
    expect(
      await workersAiReplyWriter({ bindings, message: "Shall I continue?" }),
    ).toEqual([]);
    expect(
      await runSpaceModel(bindings, {
        purpose: "status_line",
        system: "Write a status line.",
        user: "Done.",
        maxTokens: 16,
      }),
    ).toBeUndefined();
    expect(
      await workersAiSpaceSuggester({
        bindings,
        threads: [
          { title: "Fix login", projectId: "p" as never, projectName: "Web" },
          { title: "Login test", projectId: "p" as never, projectName: "Web" },
        ],
      }),
    ).toEqual([]);
    expect(calls).toEqual([]);
  });
});
