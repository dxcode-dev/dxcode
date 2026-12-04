import { GetDeploymentReleaseEndpoint } from "@dx/api";
import { queryOptions } from "@tanstack/react-query";
import { dxClient } from "../../../shared/api/client.js";

/** The dx release this deployment runs, such as `v0.2.229`. */
export const deploymentReleaseQueryOptions = () =>
  queryOptions({
    queryKey: ["deployment", "release"] as const,
    queryFn: async ({ signal }) =>
      (await dxClient.call(GetDeploymentReleaseEndpoint, {}, { signal })).data
        .release,
    // A deployment changes its release only when it is redeployed.
    staleTime: 5 * 60_000,
  });
