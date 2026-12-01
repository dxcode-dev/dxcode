import type { Bindings } from "../http/types.js";

/**
 * Whether dx may call Workers AI on this deployment: it has the binding and
 * did not turn Workers AI off (`DX_MODEL_WORKERS_AI_ENABLED=false`). Every
 * Workers AI call checks this first. Branch previews and staging turn it
 * off, so they keep the binding but never call it.
 */
export const workersAiEnabled = (
  bindings: Pick<Bindings, "AI" | "DX_MODEL_WORKERS_AI_ENABLED">,
): boolean =>
  bindings.AI !== undefined && bindings.DX_MODEL_WORKERS_AI_ENABLED !== "false";
