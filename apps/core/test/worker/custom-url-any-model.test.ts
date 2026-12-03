import { env } from "cloudflare:test";
import { parseCustomModelLines } from "@dx/domain";
import { createModels } from "@earendil-works/pi-ai";
import type { FlueEventContext, FlueObservation } from "@flue/runtime";
import { afterEach, assert, beforeEach, describe, expect, it } from "vitest";
import app from "../../src/app.js";
import type { Bindings } from "../../src/http/types.js";
import { createDxModelRoutingProvider } from "../../src/settings/model-byok/flue-provider.js";
import {
  upstreamDns,
  upstreamFetch,
} from "../../src/settings/model-byok/invocation.js";
import { routedProviderIds } from "../../src/settings/model-routing/catalog.js";
import { recordFlueUsage } from "../../src/settings/usage/recorder.js";
import { TEST_CONFIG_ENCRYPTION_KEYS } from "../../src/testing/bindings.js";

/**
 * A Custom URL serves any model its endpoint names, listed in a catalog or
 * not: settings accept it, the pickers offer it, and a turn sends exactly
 * that name to the endpoint through the real coordinator and adapter.
 */

const origin = "http://dx.test";
const base = "/v1/settings/personal/model-routing";
const bindings: Bindings = {
  DB: env.DB,
  DX_ENV: "local",
  DX_AUTH_URL: origin,
  DX_AUTH_TRUSTED_ORIGINS: origin,
  DX_CONFIG_ENCRYPTION_KEYS: TEST_CONFIG_ENCRYPTION_KEYS,
  DX_SIGNUP_ENABLED: "true",
  BETTER_AUTH_SECRET: "custom-url-any-model-secret-0000000",
  BYOK_CREDENTIAL_COORDINATOR: env.BYOK_CREDENTIAL_COORDINATOR,
};

const realFetch = upstreamFetch.current;
const realDns = upstreamDns.current;
beforeEach(() => {
  upstreamDns.current = async () => ["8.8.8.8"];
});
afterEach(() => {
  upstreamFetch.current = realFetch;
  upstreamDns.current = realDns;
});

let signups = 0;
const signup = async (email: string) => {
  signups += 1;
  const response = await app.request(
    "/api/auth/sign-up/email",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        "cf-connecting-ip": `198.51.100.${210 + signups}`,
      },
      body: JSON.stringify({
        name: "Custom URL Owner",
        email,
        password: "custom-url-password-123",
      }),
    },
    bindings,
  );
  expect(response.status).toBe(200);
  const cookie = response.headers.get("set-cookie")?.split(";", 1)[0];
  if (cookie === undefined) throw new Error("Expected session cookie.");
  const user = await env.DB.prepare('SELECT id FROM "user" WHERE email = ?')
    .bind(email)
    .first<{ id: string }>();
  if (user === null) throw new Error("Expected the new user.");
  return { cookie, userId: user.id };
};

const call = (
  path: string,
  cookie: string,
  method: "GET" | "POST" | "PUT" = "GET",
  body?: unknown,
) =>
  app.request(
    path,
    {
      method,
      headers: {
        cookie,
        origin,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    bindings,
  );

const customConnection = (models: string) => ({
  kind: "custom",
  name: "SubQ",
  providerId: "dx-custom",
  baseUrl: "https://api.subq.ai/v1",
  format: "openai-completions",
  apiKey: "sk-subq-fixture",
  models: parseCustomModelLines(models).models,
});

/** One turn on `canonical` in a new Thread pinned to it; returns the upstream call. */
const runTurn = async (userId: string, canonical: string) => {
  const now = new Date().toISOString();
  const thread = `thr_${crypto.randomUUID()}`;
  const project = `prj-custom-${crypto.randomUUID()}`;
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO projects (id, owner_user_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    ).bind(project, userId, project, now, now),
    env.DB.prepare(
      "INSERT INTO threads (id, project_id, owner_user_id, model_selection, lifecycle_state, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?)",
    ).bind(
      thread,
      project,
      userId,
      JSON.stringify({ kind: "model", model: canonical }),
      now,
      now,
    ),
  ]);
  const coordinator = env.BYOK_CREDENTIAL_COORDINATOR.get(
    env.BYOK_CREDENTIAL_COORDINATOR.idFromName(`byok-${thread}`),
  );
  const prepared = await coordinator.fetch("https://coordinator/resolve", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      threadId: thread,
      submissionId: "sub-1",
      recovery: false,
    }),
  });
  expect(prepared.status, await prepared.clone().text()).toBe(200);
  const slash = canonical.indexOf("/");
  const providerId = canonical.slice(0, slash);
  // The Worker registers a routing provider for each of these ids.
  expect(routedProviderIds()).toContain(providerId);
  const { provider, options } = createDxModelRoutingProvider(providerId, {
    namespace: env.BYOK_CREDENTIAL_COORDINATOR,
    identity: () => ({ name: thread }) as never,
    invocation: () =>
      ({ scope: { kind: "prompt", submissionId: "sub-1" } }) as never,
  });
  assert.exists(options.resolveModel);
  const model = await options.resolveModel(
    { providerId, modelId: canonical.slice(slash + 1) },
    {
      instanceId: thread,
      agentName: "dx-agent",
      recovery: false,
      scope: { kind: "prompt", submissionId: "sub-1" },
      signal: new AbortController().signal,
    },
  );
  if (!model) throw new Error("Missing resolved model");
  const calls: { url: string; authorization: string | null; body: unknown }[] =
    [];
  upstreamFetch.current = (async (input: unknown, init?: RequestInit) => {
    const request = new Request(input as never, init as never);
    calls.push({
      url: request.url,
      authorization: request.headers.get("authorization"),
      body: await request.json(),
    });
    const chunk = (delta: object, finish: string | null) =>
      `data: ${JSON.stringify({
        id: "chat-subq",
        object: "chat.completion.chunk",
        created: 0,
        model: "subq",
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`;
    return new Response(
      `${chunk({ role: "assistant", content: "hello from the endpoint" }, null)}${chunk({}, "stop")}data: [DONE]\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    );
  }) as never;
  const models = createModels();
  models.setProvider(provider);
  const result = await models
    .streamSimple(
      model,
      { messages: [{ role: "user", content: "Say hello", timestamp: 0 }] },
      { reasoning: "low" },
    )
    .result();
  return { model, result, calls, coordinator, thread };
};

describe("Custom URL serves any model", () => {
  it("accepts subq-savant-1.4 on https://api.subq.ai/v1 and runs a turn on it", async () => {
    const { cookie, userId } = await signup("custom-url-subq@example.com");

    const created = await call(
      `${base}/connections`,
      cookie,
      "POST",
      customConnection(
        "subq-savant-1.4\nmeta-llama/Llama-3.1-70B\nopenai/gpt-6-astra -> astra",
      ),
    );
    expect(created.status, await created.clone().text()).toBe(200);
    const connection = (
      (await created.json()) as {
        data: { models: Array<{ canonical: string; upstream?: string }> };
      }
    ).data;
    expect(connection.models).toEqual([
      { canonical: "custom/subq-savant-1.4" },
      { canonical: "custom/meta-llama/Llama-3.1-70B" },
      { canonical: "openai/gpt-6-astra", upstream: "astra" },
    ]);

    // The composer's picker and the Mode Dial read these choices.
    const choices = (
      (await (await call(`${base}/choices`, cookie)).json()) as {
        data: {
          models: Array<{
            canonical: string;
            name: string;
            connectionName: string;
            contextWindow: number;
          }>;
        };
      }
    ).data.models;
    expect(
      choices.find(({ canonical }) => canonical === "custom/subq-savant-1.4"),
    ).toMatchObject({
      name: "subq-savant-1.4",
      connectionName: "SubQ",
      contextWindow: 128_000,
    });

    const mode = await call(`${base}/profile/modes/high`, cookie, "PUT", {
      agent: { model: "custom/subq-savant-1.4", thinking: "high" },
    });
    expect(mode.status, await mode.clone().text()).toBe(200);
    const graph = (
      (await (await call(`${base}/graph`, cookie)).json()) as {
        data: {
          modes: Array<{ mode: string; served: boolean; modelName: string }>;
        };
      }
    ).data.modes.find(({ mode }) => mode === "high");
    expect(graph).toMatchObject({ served: true, modelName: "subq-savant-1.4" });

    const subq = await runTurn(userId, "custom/subq-savant-1.4");
    expect(subq.model.contextWindow).toBe(128_000);
    expect(subq.result.stopReason).toBe("stop");
    expect(subq.result.content).toContainEqual({
      type: "text",
      text: "hello from the endpoint",
    });
    expect(subq.calls).toHaveLength(1);
    expect(subq.calls[0]).toMatchObject({
      url: "https://api.subq.ai/v1/chat/completions",
      authorization: "Bearer sk-subq-fixture",
      body: { model: "subq-savant-1.4" },
    });

    // A self-hosted name with a slash is sent exactly as typed.
    const llama = await runTurn(userId, "custom/meta-llama/Llama-3.1-70B");
    expect(llama.calls[0]?.body).toMatchObject({
      model: "meta-llama/Llama-3.1-70B",
    });

    // Control: a catalog model keeps its catalog limits and its mapping.
    const astra = await runTurn(userId, "openai/gpt-6-astra");
    expect(astra.model.contextWindow).not.toBe(128_000);
    expect(astra.calls[0]?.body).toMatchObject({ model: "astra" });
  });

  it("uses the limits, abilities, and price a person enters for a model", async () => {
    const { cookie, userId } = await signup("custom-url-spec@example.com");
    const spec = {
      contextWindow: 200_000,
      maxTokens: 32_000,
      reasoning: true,
      vision: true,
      price: { input: 2, output: 8, cacheRead: 0.5 },
    };
    const lines = parseCustomModelLines(
      "subq-savant-1.4\nmeta-llama/Llama-3.1-70B",
    ).models;
    const created = await call(`${base}/connections`, cookie, "POST", {
      ...customConnection(""),
      models: [{ ...lines[0], spec }, lines[1]],
    });
    expect(created.status, await created.clone().text()).toBe(200);
    expect(
      ((await created.json()) as { data: { models: unknown[] } }).data.models,
    ).toEqual([
      { canonical: "custom/subq-savant-1.4", spec },
      { canonical: "custom/meta-llama/Llama-3.1-70B" },
    ]);

    const choices = (
      (await (await call(`${base}/choices`, cookie)).json()) as {
        data: {
          models: Array<{
            canonical: string;
            contextWindow: number;
            reasoning: boolean;
            vision: boolean;
          }>;
        };
      }
    ).data.models;
    expect(
      choices.find(({ canonical }) => canonical === "custom/subq-savant-1.4"),
    ).toMatchObject({ contextWindow: 200_000, reasoning: true, vision: true });
    expect(
      choices.find(
        ({ canonical }) => canonical === "custom/meta-llama/Llama-3.1-70B",
      ),
    ).toMatchObject({ contextWindow: 128_000, reasoning: false });

    const subq = await runTurn(userId, "custom/subq-savant-1.4");
    expect(subq.model).toMatchObject({
      contextWindow: 200_000,
      maxTokens: 32_000,
      reasoning: true,
      input: ["text", "image"],
      cost: { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 2 },
    });
    expect(subq.calls[0]?.body).toMatchObject({ model: "subq-savant-1.4" });
    // The usage recorder prices the Thread's requests at this pinned price.
    const route = await subq.coordinator.fetch(
      "https://dx-byok.invalid/usage-route",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ threadId: subq.thread, submissionId: "sub-1" }),
      },
    );
    expect(route.status).toBe(200);
    expect(((await route.json()) as { price?: unknown }).price).toMatchObject({
      providerId: "custom",
      modelId: "subq-savant-1.4",
      inputMicrosPerMillion: 2_000_000,
      outputMicrosPerMillion: 8_000_000,
      cacheReadMicrosPerMillion: 500_000,
      cacheWriteMicrosPerMillion: 2_000_000,
    });

    // The recorder stores the request's cost at the entered price:
    // 1,000 input × $2 + 500 output × $8 + 2,000 cached × $0.50 per 1M.
    await recordFlueUsage(
      {
        v: 3,
        eventIndex: 0,
        timestamp: new Date().toISOString(),
        instanceId: subq.thread,
        submissionId: "sub-1",
        type: "turn",
        turnId: "turn-subq-1",
        purpose: "agent",
        durationMs: 800,
        request: {
          providerId: "custom",
          providerName: "custom",
          requestedModel: "subq-savant-1.4",
          api: "openai-completions",
        },
        response: {
          responseModel: "subq-savant-1.4",
          usage: {
            input: 1_000,
            output: 500,
            cacheRead: 2_000,
            cacheWrite: 0,
            totalTokens: 3_500,
            cost: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              total: 0,
            },
          },
        },
        isError: false,
      } as unknown as FlueObservation,
      { env: bindings } as unknown as FlueEventContext,
    );
    const usage = await env.DB.prepare(
      "SELECT estimated_cost_micros_snapshot AS cost, price_source_version AS version FROM usage_event WHERE thread_id = ?",
    )
      .bind(subq.thread)
      .first<{ cost: number; version: string }>();
    expect(usage).toEqual({
      cost: 2_000 + 4_000 + 1_000,
      version: "custom:2000000/8000000/500000/2000000",
    });

    // Control: without details, the assumed limits and no pinned price.
    const llama = await runTurn(userId, "custom/meta-llama/Llama-3.1-70B");
    expect(llama.model.contextWindow).toBe(128_000);
    const unpriced = await llama.coordinator.fetch(
      "https://dx-byok.invalid/usage-route",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ threadId: llama.thread, submissionId: "sub-1" }),
      },
    );
    expect(((await unpriced.json()) as { price?: unknown }).price).toBe(
      undefined,
    );
  });

  it("lists an endpoint's models with their limits and prices, and takes the key from a dx secret", async () => {
    const { cookie, userId } = await signup("custom-url-discover@example.com");
    const seen: Array<{ url: string; authorization: string | null }> = [];
    upstreamFetch.current = (async (input: unknown, init?: RequestInit) => {
      const request = new Request(input as never, init as never);
      seen.push({
        url: request.url,
        authorization: request.headers.get("authorization"),
      });
      if (request.headers.get("authorization") === "Bearer sk-wrong")
        return Response.json({ error: "invalid_api_key" }, { status: 401 });
      // OpenRouter's shape (per-token prices) and vLLM's (max_model_len).
      return Response.json({
        object: "list",
        data: [
          {
            id: "subq-savant-1.4",
            name: "SubQ Savant 1.4",
            context_length: 200_000,
            top_provider: { max_completion_tokens: 32_000 },
            pricing: { prompt: "0.000002", completion: "0.000008" },
          },
          { id: "meta-llama/Llama-3.1-70B", max_model_len: 32_768 },
          { id: "subq-snap-1.2", object: "model" },
        ],
      });
    }) as never;

    const discovered = await call(`${base}/discover-models`, cookie, "POST", {
      baseUrl: "https://api.subq.ai/v1",
      format: "openai-completions",
      apiKey: "sk-typed-key",
    });
    expect(discovered.status, await discovered.clone().text()).toBe(200);
    expect(
      ((await discovered.json()) as { data: { models: unknown[] } }).data
        .models,
    ).toEqual([
      { id: "meta-llama/Llama-3.1-70B", contextWindow: 32_768 },
      {
        id: "subq-savant-1.4",
        name: "SubQ Savant 1.4",
        contextWindow: 200_000,
        maxTokens: 32_000,
        price: { input: 2, output: 8 },
      },
      { id: "subq-snap-1.2" },
    ]);
    expect(seen.at(-1)).toEqual({
      url: "https://api.subq.ai/v1/models",
      authorization: "Bearer sk-typed-key",
    });

    const refused = await call(`${base}/discover-models`, cookie, "POST", {
      baseUrl: "https://api.subq.ai/v1",
      format: "openai-completions",
      apiKey: "sk-wrong",
    });
    expect(refused.status).toBe(400);
    expect(
      (
        (await refused.json()) as {
          data: { fieldErrors: Array<{ field: string; message: string }> };
        }
      ).data.fieldErrors,
    ).toEqual([{ field: "apiKey", message: "The endpoint refused the key." }]);

    // The owner types the key into a dx secret; the connection takes it
    // from there, so an agent adding it never sees the key.
    const secret = await call(
      "/v1/settings/personal/environment-variables",
      cookie,
      "POST",
      {
        scope: "personal",
        name: "SUBQ_API_KEY",
        kind: "secret",
        value: "sk-from-secret",
      },
    );
    expect(secret.status).toBe(201);
    const reference = (
      (await secret.json()) as {
        data: { reference: { version: 1; kind: string; id: string } };
      }
    ).data.reference;
    const fromSecret = await call(`${base}/discover-models`, cookie, "POST", {
      baseUrl: "https://api.subq.ai/v1",
      format: "openai-completions",
      apiKeySecret: reference,
    });
    expect(fromSecret.status).toBe(200);
    expect(seen.at(-1)?.authorization).toBe("Bearer sk-from-secret");

    const created = await call(`${base}/connections`, cookie, "POST", {
      ...customConnection("subq-savant-1.4"),
      apiKey: undefined,
      apiKeySecret: reference,
    });
    expect(created.status, await created.clone().text()).toBe(200);
    const connection = (
      (await created.json()) as {
        data: { id: string; credential?: { present: boolean } };
      }
    ).data;
    expect(connection.credential?.present).toBe(true);

    // A saved connection lists with its stored key.
    const stored = await call(`${base}/discover-models`, cookie, "POST", {
      connectionId: connection.id,
    });
    expect(stored.status).toBe(200);
    expect(seen.at(-1)?.authorization).toBe("Bearer sk-from-secret");

    const turn = await runTurn(userId, "custom/subq-savant-1.4");
    expect(turn.calls[0]?.authorization).toBe("Bearer sk-from-secret");

    const missing = await call(`${base}/connections`, cookie, "POST", {
      ...customConnection("subq-savant-1.4"),
      name: "SubQ 2",
      apiKey: undefined,
      apiKeySecret: {
        ...reference,
        id: "env_00000000-0000-4000-8000-000000000000",
      },
    });
    expect(missing.status).toBe(400);
  });

  it("refuses model details that do not fit, and on provider keys", async () => {
    const { cookie } = await signup("custom-url-spec-refused@example.com");
    const tooLong = await call(`${base}/connections`, cookie, "POST", {
      ...customConnection(""),
      models: [
        {
          canonical: "custom/subq-savant-1.4",
          spec: {
            contextWindow: 8_000,
            maxTokens: 32_000,
            reasoning: false,
            vision: false,
            price: { input: 1, output: 1 },
          },
        },
      ],
    });
    expect(tooLong.status).toBe(400);
    const provider = await call(`${base}/connections`, cookie, "POST", {
      kind: "provider",
      name: "OpenAI",
      providerId: "openai",
      apiKey: "sk-openai-fixture",
      models: [
        {
          canonical: "openai/*",
          spec: {
            contextWindow: 8_000,
            maxTokens: 1_000,
            reasoning: false,
            vision: false,
            price: { input: 1, output: 1 },
          },
        },
      ],
    });
    expect(provider.status).toBe(400);
    expect(
      (
        (await provider.json()) as {
          data: { fieldErrors: Array<{ field: string }> };
        }
      ).data.fieldErrors.map(({ field }) => field),
    ).toContain("models.0.spec");
  });

  it("still refuses Claude Code and dx models, and models no connection names", async () => {
    const { cookie } = await signup("custom-url-controls@example.com");
    const refused = await call(
      `${base}/connections`,
      cookie,
      "POST",
      customConnection("claude-code/claude-opus-5-5\ndx/glm-5.3"),
    );
    expect(refused.status).toBe(400);
    const fields = (
      (await refused.json()) as {
        data: { fieldErrors: Array<{ field: string }> };
      }
    ).data.fieldErrors.map(({ field }) => field);
    expect(fields).toEqual(["models.0.canonical", "models.1.canonical"]);

    const unnamed = await call(`${base}/profile/modes/high`, cookie, "PUT", {
      agent: { model: "custom/subq-savant-1.4", thinking: "high" },
    });
    expect(unnamed.status).toBe(400);
  });
});
