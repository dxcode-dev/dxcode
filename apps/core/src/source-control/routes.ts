import type { Hono } from "hono";
import type { AppEnv } from "../http/types.js";
import { bitbucketRoutes } from "./bitbucket/route-groups.js";
import { githubRoutes } from "./github/route-groups.js";

/**
 * A group of HTTP routes a provider serves, which `app.ts` mounts at `path`
 * from `sourceControlRoutes`. The paths are public: the
 * provider's host and the web app call them, so a group never moves.
 * Example: GitHub's webhooks are `{ path: "/v1/integrations/github",
 * access: "public" }`, and its OAuth callback and grant routes are the same
 * path with `access: "signed-in"`.
 */
export interface SourceControlRouteGroup {
  readonly path: string;
  /**
   * `public`: mounted before dx authentication, so the group authenticates
   * each request itself (a webhook signature, a Git lease). `signed-in`:
   * mounted after it, for a person's own session or API token.
   */
  readonly access: "public" | "signed-in";
  readonly routes: Hono<AppEnv>;
}

/**
 * Each provider's route groups. Only `app.ts` imports this file: a provider's
 * routes reach most of Core, which reaches `source-control.ts`, so listing
 * them in `provider-registry.ts` would close an import cycle.
 */
const providerRoutes: ReadonlyArray<ReadonlyArray<SourceControlRouteGroup>> = [
  githubRoutes,
  bitbucketRoutes,
];

/**
 * Every provider's route groups with this `access`, which `app.ts` mounts
 * before dx authentication or after it. A provider's routes are mounted
 * whether or not its descriptor is enabled, so a provider that is not
 * configured answers with its own error.
 */
export const sourceControlRoutes = (
  access: SourceControlRouteGroup["access"],
): ReadonlyArray<SourceControlRouteGroup> =>
  providerRoutes.flatMap((routes) =>
    routes.filter((group) => group.access === access),
  );
