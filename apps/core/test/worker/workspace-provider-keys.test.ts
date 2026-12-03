import { env } from "cloudflare:test";
import { Principal, UserId } from "@dx/domain";
import { createModels } from "@earendil-works/pi-ai";
import { Schema } from "effect";
import { Hono } from "hono";
import { afterEach, assert, beforeEach, describe, expect, it } from "vitest";
import { requestId } from "../../src/http/request-id.js";
import type { AppEnv } from "../../src/http/types.js";
import { createDxModelRoutingProvider } from "../../src/settings/model-byok/flue-provider.js";
import {
  upstreamDns,
  upstreamFetch,
} from "../../src/settings/model-byok/invocation.js";
import { settingsRoutes } from "../../src/settings/routes.js";
import { TEST_CONFIG_ENCRYPTION_KEYS } from "../../src/testing/bindings.js";

/**
 * A workspace shares provider API keys with its members as it shares
 * Custom URLs: an admin adds one, every member's model picker offers its
 * models, and a member's turn calls the provider with the workspace's key.
 * Subscriptions (GitHub Copilot, Claude Pro/Max) stay personal.
 */

const admin = Schema.decodeUnknownSync(UserId)("ws-keys-admin");
const member = Schema.decodeUnknownSync(UserId)("ws-keys-member");
const workspaceBase = "/settings/workspaces/keys-team/model-routing";
const personalBase = "/settings/personal/model-routing";
const KEY = "sk-or-workspace-shared-key";

const appFor = (userId: UserId) => {
  const app = new Hono<AppEnv>();
  app.use("*", requestId);
  app.use("*", async (c, next) => {
    c.set(
      "principal",
      Schema.decodeUnknownSync(Principal)({
        userId,
        credentialScopes: ["personal", "workspace"],
      }),
    );
    await next();
  });
  app.route("/settings", settingsRoutes);
  return app;
};

const bindings = {
  DB: env.DB,
  DX_CONFIG_ENCRYPTION_KEYS: TEST_CONFIG_ENCRYPTION_KEYS,
  BYOK_CREDENTIAL_COORDINATOR: env.BYOK_CREDENTIAL_COORDINATOR,
};

const call = (
  userId: UserId,
  path: string,
  method: "GET" | "POST" = "GET",
  body?: unknown,
) =>
  appFor(userId).request(
    path,
    {
      method,
      ...(body === undefined
        ? {}
        : {
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
    },
    bindings,
  );

const upstream: Array<{ url: string; authorization: string | null }> = [];
const realFetch = upstreamFetch.current;
const realDns = upstreamDns.current;

beforeEach(async () => {
  upstream.length = 0;
  upstreamDns.current = async () => ["8.8.8.8"];
  upstreamFetch.current = (async (input: unknown, init?: RequestInit) => {
    const request = new Request(input as never, init as never);
    upstream.push({
      url: request.url,
      authorization: request.headers.get("authorization"),
    });
    if (request.method === "GET") return Response.json({ data: {} });
    const chunk = (delta: object, finish: string | null) =>
      `data: ${JSON.stringify({
        id: "chat-ws",
        object: "chat.completion.chunk",
        created: 0,
        model: "routed",
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`;
    return new Response(
      `${chunk({ role: "assistant", content: "from the workspace key" }, null)}${chunk({}, "stop")}data: [DONE]\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    );
  }) as never;
  await env.DB.batch([
    ...[admin, member].map((id, index) =>
      env.DB.prepare(
        'INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, 1, 1)',
      ).bind(id, `Keys ${index}`, `ws-keys-${index}@example.com`),
    ),
    env.DB.prepare(
      "INSERT INTO organization (id, name, slug, createdAt) VALUES ('keys-workspace', 'Keys Team', 'keys-team', 1)",
    ),
    env.DB.prepare(
      "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES ('keys-admin-membership', 'keys-workspace', ?, 'admin', 1)",
    ).bind(admin),
    env.DB.prepare(
      "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES ('keys-member-membership', 'keys-workspace', ?, 'member', 1)",
    ).bind(member),
  ]);
});

afterEach(() => {
  upstreamFetch.current = realFetch;
  upstreamDns.current = realDns;
});

describe("workspace provider API keys", () => {
  it("lets an admin share a provider key that serves every member's turns", async () => {
    // The workspace's Add offers API-key providers, never subscriptions.
    const catalog = (
      (await (await call(admin, `${workspaceBase}/catalog`)).json()) as {
        data: {
          providers: Array<{
            id: string;
            connectionKind: string;
            models: Array<{ id: string }>;
          }>;
        };
      }
    ).data.providers;
    expect(catalog.some(({ id }) => id === "openrouter")).toBe(true);
    expect(
      catalog.some(({ connectionKind }) => connectionKind === "subscription"),
    ).toBe(false);
    const model = catalog
      .find(({ id }) => id === "openrouter")
      // A model OpenRouter serves over Chat Completions, as the stub answers.
      ?.models.find(({ id }) =>
        /^openrouter\/(deepseek|qwen|mistralai|meta-llama)\//.test(id),
      )?.id;
    assert.isString(model);
    // Catalog ids are canonical: `openrouter/anthropic/...`.
    const canonical = model;
    const modelId = canonical.slice("openrouter/".length);

    const providerKey = {
      kind: "provider",
      name: "Team OpenRouter",
      providerId: "openrouter",
      apiKey: KEY,
      enabled: true,
    };
    // Only an admin changes the workspace's routing.
    expect(
      (await call(member, `${workspaceBase}/connections`, "POST", providerKey))
        .status,
    ).toBe(403);
    const created = await call(
      admin,
      `${workspaceBase}/connections`,
      "POST",
      providerKey,
    );
    expect(created.status, await created.clone().text()).toBe(200);
    const connection = (
      (await created.json()) as {
        data: {
          id: string;
          kind: string;
          serves: string;
          credential?: { present: boolean };
        };
      }
    ).data;
    expect(connection).toMatchObject({
      kind: "provider",
      serves: "catalog",
      credential: { present: true },
    });

    // Check Access calls the provider with the workspace's key.
    const checked = await call(
      admin,
      `${workspaceBase}/connections/${connection.id}/check-access`,
      "POST",
    );
    expect(checked.status, await checked.clone().text()).toBe(200);
    expect(
      ((await checked.json()) as { data: { health: { state: string } } }).data
        .health.state,
    ).toBe("healthy");
    expect(upstream.at(-1)).toEqual({
      url: "https://openrouter.ai/api/v1/key",
      authorization: `Bearer ${KEY}`,
    });

    // A member with no connection of their own gets its models.
    const choices = (
      (await (await call(member, `${personalBase}/choices`)).json()) as {
        data: {
          models: Array<{
            canonical: string;
            connectionId: string;
            connectionScope: string;
          }>;
        };
      }
    ).data.models;
    expect(choices.find((choice) => choice.canonical === canonical)).toEqual(
      expect.objectContaining({
        connectionId: connection.id,
        connectionScope: "workspace",
      }),
    );

    // The member's turn on that model calls OpenRouter with the shared key.
    const now = new Date().toISOString();
    const thread = `thr_${crypto.randomUUID()}`;
    const project = `prj_${crypto.randomUUID()}`;
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO projects (id, owner_user_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      ).bind(project, member, project, now, now),
      env.DB.prepare(
        "INSERT INTO threads (id, project_id, owner_user_id, model_selection, lifecycle_state, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?)",
      ).bind(
        thread,
        project,
        member,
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
    const { provider, options } = createDxModelRoutingProvider("openrouter", {
      namespace: env.BYOK_CREDENTIAL_COORDINATOR,
      identity: () => ({ name: thread }) as never,
      invocation: () =>
        ({ scope: { kind: "prompt", submissionId: "sub-1" } }) as never,
    });
    assert.exists(options.resolveModel);
    const resolved = await options.resolveModel(
      { providerId: "openrouter", modelId },
      {
        instanceId: thread,
        agentName: "dx-agent",
        recovery: false,
        scope: { kind: "prompt", submissionId: "sub-1" },
        signal: new AbortController().signal,
      },
    );
    if (resolved === undefined) throw new Error("Missing resolved model");
    const models = createModels();
    models.setProvider(provider);
    const result = await models
      .streamSimple(
        resolved,
        { messages: [{ role: "user", content: "Hello", timestamp: 0 }] },
        { reasoning: "low" },
      )
      .result();
    expect(result.content).toContainEqual({
      type: "text",
      text: "from the workspace key",
    });
    expect(upstream.at(-1)).toEqual({
      url: "https://openrouter.ai/api/v1/chat/completions",
      authorization: `Bearer ${KEY}`,
    });
  });

  it("keeps subscriptions personal", async () => {
    const claudePlan = await call(
      admin,
      `${workspaceBase}/connections`,
      "POST",
      {
        kind: "provider",
        name: "Team Claude plan",
        providerId: "claude-code",
        apiKey: "sk-ant-oat01-workspace-plan-token",
        enabled: true,
      },
    );
    expect(claudePlan.status).toBe(400);
    expect(await claudePlan.text()).toContain(
      "Claude Pro/Max and GitHub Copilot",
    );
  });
});
