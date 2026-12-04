import { defineEndpoint } from "../http/endpoint.js";
import { AppsErrorResponseSchema, AppsResponseSchema } from "./apps.js";

/**
 * Apps, the launcher's list. In their own module, so the Thread page's
 * first load does not carry them (wiki/headless-client.md).
 */

/** Every install that runs for the caller, as an app. */
export const ListAppsEndpoint = defineEndpoint({
  id: "apps.list",
  method: "GET",
  path: "/v1/apps",
  summary: "List the caller's apps: every plugin install that runs for them",
  success: AppsResponseSchema,
  refusals: [{ status: 503, schema: AppsErrorResponseSchema }],
});
