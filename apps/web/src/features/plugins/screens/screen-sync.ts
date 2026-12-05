import type { AppEntry } from "@dx/api";
import type { QueryClient } from "@tanstack/react-query";
import { appsKeys } from "../launcher/apps-cache-queries.js";
import type { ScreenViewer } from "@dxcode/plugin/web/protocol";
import { updateLiveScreen } from "./screen-host.js";
import {
  closeScreen,
  type ScreenDescriptor,
  screenStore,
} from "./screen-store.js";

/**
 * Live screens follow the person's apps (wiki/plugin-screens-design.md,
 * "Which version runs after an update"): when `plugins.invalidated` makes
 * the shell read the Apps list again, each live screen whose install is
 * still there moves to the active version (a busy one waits), and one
 * whose install or tab is gone ends, its tab saying so.
 *
 * Example: an admin updates Log Watch to 1.7.1 while Priya has the
 * schedule open. Her shell hears `plugins.invalidated`, reads Apps, and
 * `syncLiveScreens` reloads her frame on 1.7.1 with "Updated to 1.7.1".
 */

/** A screen tab of an app, as the screen layer opens it. */
export const screenDescriptorOf = (
  app: AppEntry,
  view: string,
  viewer: Omit<ScreenViewer, "role">,
): ScreenDescriptor | undefined => {
  const tab = app.tabs.find(
    (each) => each.id === view && each.kind === "screen",
  );
  const screen = tab?.screen;
  if (tab === undefined || screen === undefined) return undefined;
  return {
    key: `${app.installId}/${view}`,
    installId: app.installId,
    plugin: app.plugin,
    pluginTitle: app.title,
    view,
    title: tab.title,
    tree: screen.tree,
    version: app.version,
    document: screen.document,
    places: screen.places,
    ...(screen.dock === undefined ? {} : { dock: screen.dock }),
    allow: screen.allow,
    ...(screen.minWidth === undefined ? {} : { minWidth: screen.minWidth }),
    viewer: { ...viewer, role: app.role },
    readySeconds: screen.readySeconds,
    draftBytes: screen.draftBytes,
    watchesPerScreen: screen.watchesPerScreen,
  };
};

/** Moves every live screen to what `apps` says runs now. */
export const syncLiveScreens = (apps: ReadonlyArray<AppEntry>) => {
  for (const entry of screenStore.snapshot().screens) {
    const { descriptor } = entry;
    const app = apps.find(
      ({ installId }) => installId === descriptor.installId,
    );
    const next =
      app === undefined
        ? undefined
        : screenDescriptorOf(app, descriptor.view, {
            name: descriptor.viewer.name,
            ...(descriptor.viewer.handle === undefined
              ? {}
              : { handle: descriptor.viewer.handle }),
          });
    if (next === undefined) closeScreen(descriptor.key, "unavailable");
    else updateLiveScreen(next);
  }
};

/**
 * Follows the person's apps for as long as the screen layer lives: each
 * time the Apps list reads again (as `plugins.invalidated` makes it, while
 * the layer keeps it read), live screens move to what runs now. Nothing of
 * this loads before the layer's own chunk. Returns the unsubscribe.
 */
export const followApps = (queryClient: QueryClient) =>
  queryClient.getQueryCache().subscribe((event) => {
    if (
      event.type === "updated" &&
      event.action.type === "success" &&
      event.query.queryKey.length === appsKeys.all.length &&
      event.query.queryKey[0] === appsKeys.all[0]
    )
      syncLiveScreens(event.query.state.data as ReadonlyArray<AppEntry>);
  });
