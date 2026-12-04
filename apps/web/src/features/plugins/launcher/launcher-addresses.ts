import { appForPluginAddress, appLandingTab, appPageTab } from "@dx/client";
import type { QueryClient } from "@tanstack/react-query";
import { appsQueryOptions } from "./apps-queries.js";

/**
 * Where an address under `/launcher` or an old `/plugins/…` address lands,
 * read from the person's apps. The router loads this module only when one
 * opens, so the first load carries none of it, redirects included.
 */

/** An app's tab, as the router's params name it. */
export interface AppAddress {
  readonly installId: string;
  readonly tab: string;
}

const appOf = async (queryClient: QueryClient, installId: string) =>
  (await queryClient.ensureQueryData(appsQueryOptions())).find(
    (entry) => entry.installId === installId,
  );

/**
 * `/launcher/<installId>/<tab>`: its first tab when the app has no such tab;
 * undefined when the address stands (or the app page says it is gone).
 */
export const correctedAddress = async (
  queryClient: QueryClient,
  installId: string,
  tab: string,
): Promise<AppAddress | undefined> => {
  const app = await appOf(queryClient, installId);
  return app === undefined || appPageTab(app, tab) !== undefined
    ? undefined
    : { installId: app.installId, tab: appLandingTab(app) };
};

/** `/plugins/<name>/<view>`: the app's tab when one install matches. */
export const pluginAddress = async (
  queryClient: QueryClient,
  name: string,
  view: string,
): Promise<AppAddress | undefined> =>
  appForPluginAddress(
    await queryClient.ensureQueryData(appsQueryOptions()),
    name,
    view,
  );

/** A redirect to an app's tab, or to the launcher when there is none. */
const toApp = (target: AppAddress | undefined) =>
  target === undefined
    ? ({ to: "/launcher", replace: true } as const)
    : ({
        to: "/launcher/$installId/$tab",
        params: target,
        replace: true,
      } as const);

/** For an app's tab: the redirect when the app lacks that tab. */
export const appTabRedirect = async (
  queryClient: QueryClient,
  installId: string,
  tab: string,
) => {
  const target = await correctedAddress(queryClient, installId, tab);
  return target === undefined ? undefined : toApp(target);
};

/** For `/plugins/<name>/<view>`: where it redirects. */
export const pluginAddressRedirect = async (
  queryClient: QueryClient,
  name: string,
  view: string,
) => toApp(await pluginAddress(queryClient, name, view));
