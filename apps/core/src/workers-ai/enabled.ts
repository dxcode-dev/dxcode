import type { Bindings } from "../http/types.js";
import { loadOffCloudflareSettings } from "../off-cloudflare/settings.js";
import { type WorkersAiRest, workersAiRest } from "./rest.js";

const restClients = new Map<string, WorkersAiRest>();

/**
 * The Workers AI every call in Core uses. On Cloudflare it is the `AI`
 * binding. Off Cloudflare, with `DX_WORKERS_AI_URL` and
 * `DX_WORKERS_AI_API_TOKEN` set, it is Cloudflare's REST API with the same
 * `run()` (wiki/running-dx-off-cloudflare.md); otherwise OpenOrange's own
 * `AI` binding.
 */
export const workersAi = (
  bindings: Pick<
    Bindings,
    | "AI"
    | "DX_PLATFORM"
    | "DX_CLIENT_ADDRESS_HEADER"
    | "DX_EGRESS_ALLOWED_HOSTS"
    | "DX_WORKERS_AI_URL"
    | "DX_WORKERS_AI_API_TOKEN"
  >,
): Bindings["AI"] => {
  if (bindings.AI === undefined) return undefined;
  const settings = loadOffCloudflareSettings(bindings);
  if (!settings.valid || settings.workersAiRest === undefined)
    return bindings.AI;
  const { url, token } = settings.workersAiRest;
  const key = `${url}\n${token}`;
  let client = restClients.get(key);
  if (client === undefined) {
    client = workersAiRest(url, token);
    restClients.set(key, client);
  }
  return client as unknown as Bindings["AI"];
};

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
