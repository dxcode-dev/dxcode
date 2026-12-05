import type { AppEntry } from "@dx/api";
import {
  type AppPageTab,
  appPageTab,
  appPageTabs,
  appShowsTabBar,
} from "@dx/client";
import { defaultSettingsView } from "@dx/domain";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { Puzzle } from "lucide-react";
import type * as React from "react";
import { PageShell } from "../../../shared/layout/page-shell.js";
import type { DxDrawnParts } from "../../../shared/realtime/live.js";
import { Badge } from "../../../shared/ui/badge.js";
import { EmptyState } from "../../../shared/ui/empty-state.js";
import { Notice } from "../../../shared/ui/notice.js";
import { PluginIcon } from "../../../shared/ui/plugin-icon.js";
import { Tab, Tabs, TabsList, TabsPanel } from "../../../shared/ui/tabs.js";
import { LazyDataView } from "../lazy-data-view.js";
import { PluginAppFrame } from "../plugin-app-frame.js";
import { AppAbout } from "./app-about.js";
import { appSource } from "./app-source.js";
import { appsQueryOptions } from "./apps-queries.js";
import "./launcher.css";

/**
 * An app's page, at `/launcher/:installId/:tab` (wiki/plugin-screens-design.md,
 * "Apps"): a header with the app's icon, name, version, and where it comes
 * from; a tab per `page` view in manifest order, its framed app, then
 * Settings (or About, for a plugin with nothing to set). A plugin with only
 * Settings or About opens on it with no tab bar.
 */

/** The header and tab bar around one tab's content. */
export function AppPageView({
  app,
  tab,
  onTab,
  actions,
  children,
}: {
  readonly app: AppEntry;
  readonly tab: AppPageTab;
  readonly onTab: (id: string) => void;
  /** Beside the title, such as Pin to dock with "New shell" on. */
  readonly actions?: React.ReactNode;
  readonly children: React.ReactNode;
}) {
  const tabs = appPageTabs(app);
  return (
    <PageShell
      title={
        <span className="app-page-title">
          <PluginIcon name={app.title} icon={app.icon} size={20} />
          <strong>{app.title}</strong>
          {app.draft ? <Badge tone="warning">Draft</Badge> : null}
          <small>
            {app.version} · {appSource(app)}
          </small>
        </span>
      }
      actions={actions}
      contentClassName="app-page-content"
    >
      <Tabs
        className="app-page-tabs"
        value={tab.id}
        onValueChange={(value) => onTab(String(value))}
      >
        {appShowsTabBar(app) ? (
          <TabsList aria-label={`${app.title} tabs`}>
            {tabs.map((each) => (
              <Tab key={each.id} value={each.id}>
                {each.title}
              </Tab>
            ))}
          </TabsList>
        ) : null}
        <TabsPanel
          value={tab.id}
          className="app-page-panel"
          data-kind={tab.kind}
          aria-label={appShowsTabBar(app) ? undefined : tab.title}
        >
          {children}
        </TabsPanel>
      </Tabs>
    </PageShell>
  );
}

/**
 * What the Settings tab draws for the two parts dx fills: the viewer's
 * address for a channel kind, and the install's settings form (admins
 * edit, members read). The route hands them in, since they belong to
 * Settings: `app-route.tsx`.
 */
export type AppDrawnParts = (app: AppEntry) => DxDrawnParts;

/**
 * The Settings tab: the plugin's own `settings` view, or the default dx
 * builds from its two parts, the viewer's address for each channel kind
 * and the install's settings form.
 */
function AppSettings({
  app,
  drawn,
}: {
  readonly app: AppEntry;
  readonly drawn: AppDrawnParts;
}) {
  const canChange = app.role !== "member";
  const own = app.settingsView;
  return (
    <div className="app-settings">
      {app.unmet.length === 0 ? null : (
        <Notice
          tone="warning"
          title={`${app.title} needs setting up`}
          description={app.unmet.join(" ")}
        />
      )}
      {!canChange && app.hasSettings ? (
        <p className="app-settings-note">
          A workspace admin changes these settings.
        </p>
      ) : null}
      <LazyDataView
        address={{
          source: { kind: "page" },
          plugin: app.plugin,
          view: own?.id ?? "settings",
          installId: app.installId,
          integrity: own?.integrity ?? "",
        }}
        drawn={drawn(app)}
        {...(own === undefined
          ? {
              definition: defaultSettingsView({
                title: app.title,
                kinds: app.kinds,
                hasSettings: app.hasSettings,
              }),
            }
          : {})}
      />
    </div>
  );
}

/** One tab's content. */
function AppTabContent({
  app,
  tab,
  drawn,
}: {
  readonly app: AppEntry;
  readonly tab: AppPageTab;
  readonly drawn: AppDrawnParts;
}) {
  switch (tab.kind) {
    case "data":
      return (
        <LazyDataView
          address={{
            source: { kind: "page" },
            plugin: app.plugin,
            view: tab.id,
            installId: app.installId,
            integrity: tab.integrity ?? "",
          }}
        />
      );
    case "framed":
      return (
        <PluginAppFrame
          plugin={app.plugin}
          installId={app.installId}
          title={app.title}
        />
      );
    case "screen":
      // Screens arrive with build order item 3.
      return (
        <EmptyState
          title="This screen needs a newer dx"
          description="Its app shows it once dx runs app screens."
        />
      );
    case "settings":
      return <AppSettings app={app} drawn={drawn} />;
    case "about":
      return <AppAbout app={app} />;
  }
}

/** The router's page: reads the app, then draws the tab in the address. */
export function AppPage({
  installId,
  tab,
  drawn,
  actions,
}: {
  readonly installId: string;
  readonly tab: string;
  readonly drawn: AppDrawnParts;
  /** Beside the app's title, such as Pin to dock; the route decides. */
  readonly actions?: (app: AppEntry) => React.ReactNode;
}) {
  const navigate = useNavigate();
  const apps = useQuery(appsQueryOptions());
  const app = apps.data?.find((entry) => entry.installId === installId);
  const current = app === undefined ? undefined : appPageTab(app, tab);
  if (apps.isPending)
    return (
      <PageShell title="Apps">
        <EmptyState busy title="Loading…" role="status" />
      </PageShell>
    );
  if (app === undefined || current === undefined)
    return (
      <PageShell title="Apps">
        <EmptyState
          className="launcher-empty"
          icon={<Puzzle />}
          role="status"
          title={
            apps.isError
              ? "Apps could not be loaded"
              : "This app is not available"
          }
          description={
            apps.isError
              ? "Check your connection and try again."
              : "Its app may have been turned off or removed."
          }
          action={<Link to="/launcher">Open Apps</Link>}
        />
      </PageShell>
    );
  return (
    <AppPageView
      app={app}
      tab={current}
      actions={actions?.(app)}
      onTab={(id) =>
        void navigate({
          to: "/launcher/$installId/$tab",
          params: { installId, tab: id },
        })
      }
    >
      <AppTabContent
        key={`${app.installId}/${current.id}`}
        app={app}
        tab={current}
        drawn={drawn}
      />
    </AppPageView>
  );
}
