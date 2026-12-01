import {
  ModelId,
  ModelProviderId,
  type Profile,
  type StoredModelConnection,
  type Timestamp,
} from "@dx/domain";
import { Schema } from "effect";

/**
 * Dev/preview-only routing defaults (decision 20): when the runtime composes
 * the built-in `deployment` connection — the local model preview, and branch
 * previews and staging, where the test model stub answers in its place — all
 * four modes point at the bundled GLM route so end-to-end runs stay free.
 */
export const DEV_WORKERS_AI_MODEL = Schema.decodeUnknownSync(ModelId)(
  "cloudflare/@cf/zai-org/glm-4.7-flash",
);

export const DEV_PROFILE: Profile = {
  id: "default",
  modes: {
    low: { agent: { model: DEV_WORKERS_AI_MODEL, thinking: "max" } },
    medium: { agent: { model: DEV_WORKERS_AI_MODEL, thinking: "high" } },
    high: { agent: { model: DEV_WORKERS_AI_MODEL, thinking: "medium" } },
    ultra: { agent: { model: DEV_WORKERS_AI_MODEL, thinking: "high" } },
  },
};

export const DEV_WORKERS_AI_CONNECTION_ID =
  "deployment-workers-ai" as StoredModelConnection["id"];

/**
 * Whether the bundled Workers AI deployment path is enabled: enabled in
 * dev and on deployments that keep Workers AI on, and off in production
 * (`DX_ENV=production`) and wherever `DX_MODEL_WORKERS_AI_ENABLED="false"`
 * (decision 19/20), which branch previews and staging set.
 */
export const workersAiDeploymentEnabled = (env: {
  readonly AI?: unknown;
  readonly DX_RUNTIME_MODE?: string;
  readonly DX_ENV?: string;
  readonly DX_MODEL_WORKERS_AI_ENABLED?: string;
}): boolean =>
  env.DX_ENV !== "production" &&
  env.AI !== undefined &&
  env.DX_MODEL_WORKERS_AI_ENABLED !== "false";

/**
 * Branch previews and staging turn Workers AI off, so the same built-in
 * connection there streams the deterministic test model stub
 * (`model-stub.ts`) instead: Threads keep a model and journeys keep
 * passing, and no paid model is called. Never on any other deployment.
 */
export const deploymentModelStubEnabled = (env: {
  readonly DX_ENV?: string;
  readonly DX_MODEL_WORKERS_AI_ENABLED?: string;
}): boolean =>
  (env.DX_ENV === "preview" || env.DX_ENV === "staging") &&
  env.DX_MODEL_WORKERS_AI_ENABLED === "false";

/** Whether the built-in dev connection serves: Workers AI or the stub. */
export const builtInDeploymentModelEnabled = (env: {
  readonly AI?: unknown;
  readonly DX_RUNTIME_MODE?: string;
  readonly DX_ENV?: string;
  readonly DX_MODEL_WORKERS_AI_ENABLED?: string;
}): boolean =>
  workersAiDeploymentEnabled(env) || deploymentModelStubEnabled(env);

export const DEPLOYMENT_MODEL_STUB_CONNECTION_NAME =
  "Test model stub (Workers AI off)" as StoredModelConnection["name"];

/**
 * Synthetic deployment-scope connection composed when the AI binding exists,
 * or the test model stub stands in for it. `target` is a nominal deployment
 * scope; it serves every user's graph in dev, previews, and staging only.
 */
export const devWorkersAiConnection = (
  now: Timestamp,
  options: { readonly stub?: boolean } = {},
): StoredModelConnection => ({
  id: DEV_WORKERS_AI_CONNECTION_ID,
  target: { scope: "workspace", id: "deployment" as never },
  name: options.stub
    ? DEPLOYMENT_MODEL_STUB_CONNECTION_NAME
    : ("Cloudflare Workers AI" as StoredModelConnection["name"]),
  kind: "deployment",
  providerId: Schema.decodeUnknownSync(ModelProviderId)("cloudflare"),
  fields: {},
  headers: [],
  models: [],
  enabled: true,
  priority: Number.MAX_SAFE_INTEGER,
  health: { state: "untested", code: "BINDING_CONFIGURED" },
  createdAt: now,
  updatedAt: now,
});
