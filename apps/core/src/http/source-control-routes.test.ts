import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {},
  RpcTarget: class {},
  WorkerEntrypoint: class {},
  env: { DX_RUNTIME_MODE: "deployed" },
}));

import app from "../app.js";
import { authenticate } from "../auth/authenticate.js";

/**
 * Every source-control route Core serves, as main served it before the
 * routes came from the source-control registry: method, path, and whether
 * dx authentication runs before the route. GitHub calls the webhook and
 * OAuth paths, and Orbs call the Git gateway, so none may move.
 */
const SOURCE_CONTROL_PREFIXES = [
  "/v1/integrations/github",
  "/v1/integrations/bitbucket",
  "/api/source/bitbucket/git",
];

const authenticateIndex = app.routes.findIndex(
  (route) => route.handler === authenticate,
);
/** Where `authenticate` is mounted, such as `/v1/*`. */
const authenticatePath = app.routes[authenticateIndex]?.path ?? "";
/** Whether a request to `path` reaches `authenticate`'s mount. */
const authenticateMatches = (path: string) =>
  authenticatePath.endsWith("/*")
    ? path === authenticatePath.slice(0, -2) ||
      path.startsWith(authenticatePath.slice(0, -1))
    : path === authenticatePath;

/**
 * Each prefix's routes in registration order, which is the order Hono runs
 * a request's matching handlers in, so a group mounted ahead of another at
 * the same path fails too. A route is `signed-in` when `authenticate` is
 * registered before it and matches its path.
 */
const inventory = SOURCE_CONTROL_PREFIXES.flatMap((prefix) =>
  app.routes
    .map((route, index) => ({ route, index }))
    .filter(
      ({ route }) =>
        route.path === prefix || route.path.startsWith(`${prefix}/`),
    )
    .map(({ route, index }) => {
      const signedIn =
        authenticateIndex !== -1 &&
        index > authenticateIndex &&
        authenticateMatches(route.path);
      return `${route.method} ${route.path} ${signedIn ? "signed-in" : "public"}`;
    }),
);

describe("source-control routes", () => {
  it("serves each route at its path, method, and authentication", () => {
    expect(authenticateIndex).toBeGreaterThan(-1);
    expect(inventory).toEqual(MAIN_INVENTORY);
  });
});

const MAIN_INVENTORY: ReadonlyArray<string> = [
  "POST /v1/integrations/github/webhooks public",
  "POST /v1/integrations/github/personal/authorize signed-in",
  "GET /v1/integrations/github/oauth/callback signed-in",
  "GET /v1/integrations/github/setup signed-in",
  "GET /v1/integrations/github/personal/grants signed-in",
  "POST /v1/integrations/github/personal/install signed-in",
  "POST /v1/integrations/github/personal/refresh signed-in",
  "POST /v1/integrations/github/personal/grants/:grantId/reconcile signed-in",
  "DELETE /v1/integrations/github/personal/grants/:grantId signed-in",
  "DELETE /v1/integrations/github/personal/authorization signed-in",
  "ALL /v1/integrations/bitbucket/* signed-in",
  "GET /v1/integrations/bitbucket/personal/connection signed-in",
  "POST /v1/integrations/bitbucket/personal/refresh signed-in",
  "POST /v1/integrations/bitbucket/personal/authorize signed-in",
  "GET /v1/integrations/bitbucket/oauth/callback signed-in",
  "GET /v1/integrations/bitbucket/personal/repositories signed-in",
  "DELETE /v1/integrations/bitbucket/personal/connection signed-in",
  "ALL /api/source/bitbucket/git/* public",
];
