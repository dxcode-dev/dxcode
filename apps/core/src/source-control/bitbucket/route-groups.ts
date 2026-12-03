import type { SourceControlRouteGroup } from "../routes.js";
import { bitbucketGitGatewayRoutes } from "./git-gateway.js";
import { bitbucketControlPlaneRoutes } from "./routes.js";

/** Bitbucket's routes, which `app.ts` mounts through `sourceControlRoutes`. */
export const bitbucketRoutes: ReadonlyArray<SourceControlRouteGroup> = [
  {
    path: "/api/source/bitbucket/git",
    access: "public",
    routes: bitbucketGitGatewayRoutes,
  },
  {
    path: "/v1/integrations/bitbucket",
    access: "signed-in",
    routes: bitbucketControlPlaneRoutes,
  },
];
