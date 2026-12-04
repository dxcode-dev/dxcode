import type { UserId } from "@dx/domain";
import type { QueryClient } from "@tanstack/react-query";

/**
 * Apps' query key, and what `plugins.invalidated` refreshes. Kept apart
 * from `apps-queries.ts`, so the realtime client on the first load does
 * not carry Apps' endpoint.
 */

export const appsKeys = {
  all: ["apps"] as const,
};

/** The roots of the plugin views catalog's and plugin apps' keys. */
export const pluginViewsRoot = ["plugin-views"] as const;
export const pluginAppsRoot = ["plugin-apps"] as const;

/**
 * An install that runs for the person changed (installed, updated, turned
 * on or off, removed): Apps, the plugin views catalog, plugin apps, and the
 * Plugins settings lists read again.
 */
export const invalidatePluginInstalls = (
  queryClient: QueryClient,
  userId: UserId,
) =>
  Promise.all([
    queryClient.invalidateQueries({ queryKey: appsKeys.all }),
    queryClient.invalidateQueries({ queryKey: pluginViewsRoot }),
    queryClient.invalidateQueries({ queryKey: pluginAppsRoot }),
    queryClient.invalidateQueries({ queryKey: ["plugin-bundles", userId] }),
  ]);
