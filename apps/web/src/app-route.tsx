import type { PluginId } from "@dx/domain";
import { useParams } from "@tanstack/react-router";
import { NewShellPinAction } from "./features/navigation/dock-pin-button.js";
import {
  type AppDrawnParts,
  AppPage,
} from "./features/plugins/launcher/app-page.js";
import { appTarget } from "./features/plugins/launcher/app-source.js";
import { ChannelAddress } from "./features/settings/channels/channel-addresses.js";
import { PluginBundleSettingsForm } from "./features/settings/plugins/plugin-bundle-settings-form.js";

/**
 * Settings' two parts for an app's Settings tab: the viewer's address for
 * a channel kind, and the install's settings form, which those who may
 * change the plugin edit and everyone else reads.
 */
const drawn: AppDrawnParts = (app) => ({
  address: (kind) => <ChannelAddress kind={kind} />,
  settings: () => (
    <PluginBundleSettingsForm
      target={appTarget(app)}
      pluginId={app.installId as PluginId}
      canMutate={app.role !== "member"}
    />
  ),
});

/** `/launcher/<installId>/<tab>`: one app's page. */
export function AppRoute() {
  const { installId, tab } = useParams({
    from: "/_product/launcher/$installId/$tab",
  });
  return (
    <AppPage
      key={installId}
      installId={installId}
      tab={tab}
      drawn={drawn}
      actions={(app) => <NewShellPinAction app={app} />}
    />
  );
}
