import type { SourceControlRouteGroup } from "../routes.js";
import { githubControlPlaneRoutes, githubWebhookRoutes } from "./routes.js";

/** GitHub's routes, which `app.ts` mounts through `sourceControlRoutes`. */
export const githubRoutes: ReadonlyArray<SourceControlRouteGroup> = [
  {
    path: "/v1/integrations/github",
    access: "public",
    routes: githubWebhookRoutes,
  },
  {
    path: "/v1/integrations/github",
    access: "signed-in",
    routes: githubControlPlaneRoutes,
  },
];
