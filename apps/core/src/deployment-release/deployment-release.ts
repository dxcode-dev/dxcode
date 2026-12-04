import type { DeploymentReleaseResponse } from "@dx/api";
import { Hono } from "hono";
import type { AppEnv } from "../http/types.js";

/**
 * The release this build runs: `v0.2.229` when built from that release's
 * tag, `v0.2.229+fb6d386` from any other commit. Core's Vite builds inline it
 * from `deploy/RELEASE.json` and Git (scripts/deployed-release.mjs) and fail
 * when the field is missing, so self-host builds, staging, and branch
 * previews each report what their own checkout runs.
 */
declare const __DX_RELEASE__: string;

/**
 * `GET /v1/deployment/release` for any signed-in person, mounted after
 * `authenticate`. Signed out, it answers 401 like every `/v1` route: a
 * stranger cannot learn which deployments run an older release. `/healthz`
 * keeps answering only `live`.
 */
export const deploymentReleaseRoutes = new Hono<AppEnv>().get(
  "/release",
  (context) =>
    context.json<DeploymentReleaseResponse>({
      status: "success",
      data: { release: __DX_RELEASE__ },
    }),
);
