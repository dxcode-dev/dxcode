import { Schema } from "effect";
import { defineEndpoint } from "../http/endpoint.js";
import { successResponse } from "../http/response.js";

export const DeploymentReleaseResponseSchema = successResponse(
  Schema.Struct({
    /**
     * The release this deployment runs: its tag, such as `v0.2.229`, when it
     * was built from that tag, else the tag and the built commit, such as
     * `v0.2.229+fb6d386` (staging, branch previews, local development).
     */
    release: Schema.String,
  }),
);

export type DeploymentReleaseResponse =
  typeof DeploymentReleaseResponseSchema.Type;

/**
 * `GET /v1/deployment/release`: the dx release this deployment runs, as its
 * build read it from `deploy/RELEASE.json`. Any signed-in person may call it;
 * `/healthz` stays signed out and says only that the Worker is live.
 */
export const GetDeploymentReleaseEndpoint = defineEndpoint({
  id: "deployment.release",
  summary: "The dx release this deployment runs",
  method: "GET",
  path: "/v1/deployment/release",
  success: DeploymentReleaseResponseSchema,
});
