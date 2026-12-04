import {
  GetPluginAppUrlEndpoint,
  GetPluginViewsCatalogEndpoint,
} from "@dx/api";
import { queryOptions } from "@tanstack/react-query";
import { dxClient } from "../../shared/api/client.js";
import {
  pluginAppsRoot,
  pluginViewsRoot,
} from "./launcher/apps-cache-queries.js";

/**
 * The person's plugin views and Thread types (`pluginViews.catalog`).
 * Loaded only by a page, the new Thread type menu, or the command palette.
 */

export const pluginViewsKeys = {
  all: pluginViewsRoot,
  catalog: () => [...pluginViewsKeys.all, "catalog"] as const,
};

export const pluginViewsCatalogQueryOptions = () =>
  queryOptions({
    queryKey: pluginViewsKeys.catalog(),
    queryFn: async ({ signal }) =>
      (
        await dxClient.call(GetPluginViewsCatalogEndpoint, undefined, {
          signal,
        })
      ).data,
    staleTime: 60_000,
    retry: 1,
  });

/**
 * A plugin's own web app: where a frame loads one now, for its tab in
 * Apps. The list of apps is `apps-queries.ts`.
 */

export const pluginAppKeys = {
  all: pluginAppsRoot,
  url: (plugin: string, installId: string) =>
    [...pluginAppKeys.all, "url", plugin, installId] as const,
};

/**
 * The app's frame URL. Starting the program can wake its plugin Orb, so a
 * first answer can take seconds; the URL is offered for a few minutes and
 * the Portal session it opens lasts longer, so it is not read again while
 * the page stays open.
 */
export const pluginAppUrlQueryOptions = (plugin: string, installId: string) =>
  queryOptions({
    queryKey: pluginAppKeys.url(plugin, installId),
    queryFn: async ({ signal }) =>
      (
        await dxClient.call(
          GetPluginAppUrlEndpoint,
          { params: { plugin }, query: { installId } },
          { signal },
        )
      ).data,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
    retry: false,
  });
