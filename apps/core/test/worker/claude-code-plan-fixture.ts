import { env } from "cloudflare:test";
import { expect, vi } from "vitest";
import app from "../../src/app.js";
import type { Bindings } from "../../src/http/types.js";
import { TEST_CONFIG_ENCRYPTION_KEYS } from "../../src/testing/bindings.js";

/**
 * Claude Pro/Max plans through the settings API and the credential
 * coordinator: what claude-code-plan.test.ts and
 * claude-plan-backfill-migration.test.ts share.
 */

export const origin = "http://dx.test";
const password = "claude-plan-password-1234";
export const bindings: Bindings = {
  DB: env.DB,
  DX_ENV: "local",
  DX_AUTH_URL: origin,
  DX_AUTH_TRUSTED_ORIGINS: origin,
  DX_CONFIG_ENCRYPTION_KEYS: TEST_CONFIG_ENCRYPTION_KEYS,
  DX_SIGNUP_ENABLED: "true",
  BETTER_AUTH_SECRET: "claude-plan-secret-000000000000000000",
  BYOK_CREDENTIAL_COORDINATOR: env.BYOK_CREDENTIAL_COORDINATOR,
};

export const TOKEN = `sk-ant-oat01-${"p".repeat(48)}`;
export const NEW_TOKEN = `sk-ant-oat01-${"n".repeat(48)}`;
export const MODEL = "claude-code/claude-opus-5-5";
export const hour = 3_600;
export const now = () => Math.floor(Date.now() / 1000);

const anthropicCalls: string[] = [];

/** Answers the model list check a saved plan makes; records any other Anthropic call. */
export const mockAnthropic = () => {
  const real = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    if (!new URL(request.url).hostname.endsWith("anthropic.com"))
      return real(input, init);
    // Saving a plan asks the model list whether the token is valid.
    if (request.url === "https://api.anthropic.com/v1/models?limit=1000")
      return Response.json({ data: [{ id: "claude-haiku-5-5" }] });
    anthropicCalls.push(request.url);
    return Response.json({ type: "error" }, { status: 500 });
  });
};

/** Fails a test that called Anthropic beyond the model list check. */
export const expectNoAnthropicCalls = () => {
  vi.restoreAllMocks();
  expect(anthropicCalls).toEqual([]);
  anthropicCalls.length = 0;
};

export const signup = async (email: string, index: number) => {
  const response = await app.request(
    "/api/auth/sign-up/email",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        "cf-connecting-ip": `198.51.100.${index}`,
      },
      body: JSON.stringify({ name: "Plan Owner", email, password }),
    },
    bindings,
  );
  expect(response.status).toBe(200);
  const cookie = response.headers.get("set-cookie")?.split(";", 1)[0];
  if (cookie === undefined) throw new Error("Expected session cookie.");
  const user = await env.DB.prepare('SELECT id FROM "user" WHERE email = ?')
    .bind(email)
    .first<{ id: string }>();
  if (user === null) throw new Error("Expected user row.");
  return { cookie, userId: user.id };
};

export const call = (
  path: string,
  cookie: string,
  method = "GET",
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

export const base = "/v1/settings/personal/model-routing";

export interface Plan {
  allowExtraUsage: boolean;
  usage?: {
    status: string;
    limit?: { id: string; resetsAt: number };
    windows: { id: string; utilization: number; resetsAt: number }[];
    extraUsage: {
      status?: string;
      resetsAt?: number;
      inUse: boolean;
      disabledReason?: string;
    };
    observedAt: number;
  };
}

export const claudeConnection = async (cookie: string) => {
  const body = (await (await call(`${base}/connections`, cookie)).json()) as {
    data: {
      connections: { id: string; providerId: string; claudePlan?: Plan }[];
    };
  };
  const connection = body.data.connections.find(
    ({ providerId }) => providerId === "claude-code",
  );
  if (connection === undefined) throw new Error("Expected Claude connection.");
  return connection;
};

export const coordinator = (threadId: string) =>
  env.BYOK_CREDENTIAL_COORDINATOR.get(
    env.BYOK_CREDENTIAL_COORDINATOR.idFromName(`byok-${threadId}`),
  );

export const post = async (threadId: string, path: string, body: unknown) => {
  const response = await coordinator(threadId).fetch(
    `https://coordinator${path}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  );
  return { status: response.status, body: (await response.json()) as never };
};

export const seedThread = async (
  userId: string,
  threadId: string,
  model = MODEL,
) => {
  const at = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO projects (id, owner_user_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    ).bind(`${threadId}-project`, userId, `Plan ${threadId}`, at, at),
    env.DB.prepare(
      "INSERT INTO threads (id, project_id, owner_user_id, model_selection, lifecycle_state, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?)",
    ).bind(
      threadId,
      `${threadId}-project`,
      userId,
      JSON.stringify({ kind: "model", model, thinking: "high" }),
      at,
      at,
    ),
  ]);
};

export const title = (threadId: string, userId: string) =>
  post(threadId, "/complete", {
    threadId,
    ownerUserId: userId,
    selection: { kind: "model", model: MODEL, thinking: "high" },
    systemPrompt: "Title the message.",
    message: "<user_message>\nShow plan usage\n</user_message>",
    maxTokens: 64,
  });
