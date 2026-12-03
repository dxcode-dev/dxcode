import type { Context } from "hono";
import type { AppEnv, Variables } from "./types.js";

/**
 * The services app.ts gives each request before any route runs, which
 * routes take from the request and never build themselves: the Threads
 * service (`provideThreads`), linked accounts (`provideLinkedAccounts`,
 * whose `linkedAccountsOf` throws where it did not run), source control
 * once something built it (`requestSourceControl`), and what hears a
 * provider's webhooks.
 */
export const REQUEST_SERVICES = [
  "threads",
  "linkedAccounts",
  "sourceControl",
  "providerWebhooks",
] as const satisfies ReadonlyArray<keyof Variables>;

/**
 * Gives an inner app's request (a Hono app a route mounts to call other
 * routes within its own request: the shell's parts, manage_dx's settings
 * client, a message sent as the editor) every service of the request it
 * runs inside, so its routes find what app.ts provided.
 * scripts/check-core-architecture.mjs (`inner-app-services`) fails an
 * inner app that mounts `/v1/` routes without it.
 */
export const inheritRequestServices = (
  parent: Context<AppEnv>,
  inner: Context<AppEnv>,
) => {
  for (const name of REQUEST_SERVICES) {
    const service = parent.get(name);
    if (service !== undefined) inner.set(name, service as never);
  }
};
