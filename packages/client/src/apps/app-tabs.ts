import type { AppEntry, AppTab } from "@dx/api";

/**
 * An app's page, the same for every UI (wiki/plugin-screens-design.md,
 * "Apps"): its tabs are the install's `page` views in manifest order, its
 * framed app, then Settings, or About for a plugin with nothing to set. A
 * plugin with no other tab opens straight on Settings (or About) with no
 * tab bar.
 *
 * Example: Log Watch's page is `dashboard` then `settings`; Slack's is
 * `settings` alone, with no tab bar.
 */

/** One tab of an app's page, dx's own Settings and About included. */
export type AppPageTab =
  | AppTab
  | {
      readonly id: "settings" | "about";
      readonly title: string;
      readonly kind: "settings" | "about";
    };

/** The tab dx adds last: Settings, or About. */
export const appSettingsTab = (app: Pick<AppEntry, "settings">): AppPageTab =>
  app.settings === "about"
    ? { id: "about", title: "About", kind: "about" }
    : { id: "settings", title: "Settings", kind: "settings" };

/** Every tab, in order. A view named like dx's tab comes first and wins. */
export const appPageTabs = (
  app: Pick<AppEntry, "tabs" | "settings">,
): ReadonlyArray<AppPageTab> => [...app.tabs, appSettingsTab(app)];

/** Whether the page shows a tab bar: only when it has a tab besides dx's. */
export const appShowsTabBar = (app: Pick<AppEntry, "tabs">) =>
  app.tabs.length > 0;

/** The tab an app opens on: its first view, else Settings or About. */
export const appLandingTab = (app: Pick<AppEntry, "tabs" | "settings">) =>
  app.tabs[0]?.id ?? appSettingsTab(app).id;

/** The tab at `id`, or undefined when the app has none by that id. */
export const appPageTab = (
  app: Pick<AppEntry, "tabs" | "settings">,
  id: string,
): AppPageTab | undefined => appPageTabs(app).find((tab) => tab.id === id);

/**
 * Where an old plugin address lands (`/plugins/<name>/<view>` and
 * `/plugins/<name>/app`): the app's tab when exactly one install of that
 * plugin is the person's, its first tab when the view is not one of its
 * tabs, and undefined (the launcher) when none or several match.
 *
 * Example: `log-watch`, `dashboard` → `{ installId: "plg_7…", tab:
 * "dashboard" }`; a plugin two workspaces install → undefined.
 */
export const appForPluginAddress = (
  apps: ReadonlyArray<
    Pick<AppEntry, "installId" | "plugin" | "tabs" | "settings">
  >,
  plugin: string,
  view: string,
): { readonly installId: string; readonly tab: string } | undefined => {
  const matches = apps.filter((app) => app.plugin === plugin);
  const app = matches.length === 1 ? matches[0] : undefined;
  if (app === undefined) return undefined;
  return {
    installId: app.installId,
    tab: app.tabs.some((tab) => tab.id === view) ? view : appLandingTab(app),
  };
};
