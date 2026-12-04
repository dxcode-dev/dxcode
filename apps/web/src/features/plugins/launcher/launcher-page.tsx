import type { AppEntry } from "@dx/api";
import { appLandingTab } from "@dx/client";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Blocks } from "lucide-react";
import { PageShell } from "../../../shared/layout/page-shell.js";
import { AppTile, AppTileGrid } from "../../../shared/ui/app-tile.js";
import { Badge } from "../../../shared/ui/badge.js";
import { Button } from "../../../shared/ui/button.js";
import { EmptyState } from "../../../shared/ui/empty-state.js";
import { PluginIcon } from "../../../shared/ui/plugin-icon.js";
import { appSource } from "./app-source.js";
import { appsQueryOptions } from "./apps-queries.js";
import "./launcher.css";

/**
 * Apps, at `/launcher` (wiki/plugin-screens-design.md, "Apps"): a tile per
 * install that runs for the person, whatever it declares. A tile opens the
 * app's first tab, or its Settings when it has nothing else.
 */

/** The launcher's tiles, for a list the caller read. */
export function LauncherView({
  apps,
}: {
  readonly apps: ReadonlyArray<AppEntry>;
}) {
  if (apps.length === 0)
    return (
      <EmptyState
        className="launcher-empty"
        icon={<Blocks />}
        title="No apps yet"
        description="Each plugin installed for you or your workspace is an app here. Install one in Settings → Plugins."
        action={
          <Link to="/settings/$section" params={{ section: "plugins" }}>
            Open Plugins
          </Link>
        }
      />
    );
  return (
    <AppTileGrid label="Apps" className="launcher-grid">
      {apps.map((app) => (
        <li key={app.installId}>
          <AppTile
            icon={<PluginIcon name={app.title} icon={app.icon} size={32} />}
            title={app.title}
            subtitle={appSource(app)}
            {...(app.draft
              ? { badge: <Badge tone="warning">Draft</Badge> }
              : {})}
            render={(props) => (
              <Link
                {...props}
                to="/launcher/$installId/$tab"
                params={{ installId: app.installId, tab: appLandingTab(app) }}
              />
            )}
          />
        </li>
      ))}
    </AppTileGrid>
  );
}

export function LauncherPage() {
  const apps = useQuery(appsQueryOptions());
  return (
    <PageShell title="Apps" contentClassName="launcher-content">
      {apps.isPending ? (
        <EmptyState busy title="Loading apps…" role="status" />
      ) : apps.isError ? (
        <EmptyState
          tone="error"
          role="alert"
          title="Apps could not be loaded"
          description="Check your connection and try again."
          action={
            <Button
              variant="outline"
              size="sm"
              onClick={() => void apps.refetch()}
            >
              Try again
            </Button>
          }
        />
      ) : (
        <LauncherView apps={apps.data} />
      )}
    </PageShell>
  );
}
