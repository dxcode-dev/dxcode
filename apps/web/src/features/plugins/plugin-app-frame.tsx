import { useQuery } from "@tanstack/react-query";
import { AppWindow, RotateCw } from "lucide-react";
import { Button } from "../../shared/ui/button.js";
import { EmptyState } from "../../shared/ui/empty-state.js";
import { pluginAppUrlQueryOptions } from "./plugin-views-queries.js";

// The app is another site, served by the plugin's own program: it may run
// scripts, keep its own cookies on its Portal origin, and open popups, but
// never navigate the dx tab.
const FRAME_SANDBOX =
  "allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads";

const errorMessage = (error: unknown) =>
  typeof (error as { data?: { message?: unknown } } | null)?.data?.message ===
  "string"
    ? (error as { data: { message: string } }).data.message
    : "Its program could not start.";

/**
 * A plugin's own web app (`service.app.path`), the `app` tab of its page in
 * Apps, for a custom canvas or live media that a view described as data
 * cannot draw: its program serves it on its plugin Orb, and dx draws it in
 * a frame. Opening it can wake the Orb, so a first answer can take seconds.
 */
export function PluginAppFrame({
  plugin,
  installId,
  title,
}: {
  readonly plugin: string;
  /** The install whose program serves it. */
  readonly installId: string;
  readonly title: string;
}) {
  const app = useQuery(pluginAppUrlQueryOptions(plugin, installId));
  if (app.data !== undefined)
    return (
      <iframe
        className="plugin-app-frame"
        src={app.data.url}
        title={title}
        sandbox={FRAME_SANDBOX}
        allow="clipboard-write"
      />
    );
  if (app.isError)
    return (
      <EmptyState
        className="plugin-app-empty"
        tone="error"
        role="alert"
        icon={<AppWindow />}
        title="This app is not available"
        description={errorMessage(app.error)}
        action={
          <Button
            variant="outline"
            size="sm"
            busy={app.isFetching}
            onClick={() => void app.refetch()}
          >
            <RotateCw aria-hidden="true" />
            Try again
          </Button>
        }
      />
    );
  return (
    <EmptyState
      className="plugin-app-empty"
      busy
      icon={<AppWindow />}
      title={`Starting ${title}…`}
      description="Its program may take a few seconds to wake."
    />
  );
}
