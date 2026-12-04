import { ListAppsEndpoint } from "@dx/api";
import { queryOptions } from "@tanstack/react-query";
import { dxClient } from "../../../shared/api/client.js";
import { appsKeys } from "./apps-cache-queries.js";

/**
 * The person's apps (`apps.list`): every install that runs for them. Read
 * by the launcher, an app's page, the palette, and the old plugin
 * addresses' redirect; read again when `plugins.invalidated` arrives.
 */
export const appsQueryOptions = () =>
  queryOptions({
    queryKey: appsKeys.all,
    queryFn: async ({ signal }) =>
      (await dxClient.call(ListAppsEndpoint, undefined, { signal })).data.apps,
    staleTime: 30_000,
    retry: 1,
  });
