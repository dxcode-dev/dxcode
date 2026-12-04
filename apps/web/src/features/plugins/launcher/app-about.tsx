import type { AppEntry, PluginBundleData } from "@dx/api";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useAuthenticatedIdentity } from "../../../shared/auth/auth-context.js";
import {
  RecordList,
  type RecordListItem,
} from "../../../shared/ui/record-list.js";
import { SettingsCard } from "../../../shared/ui/settings.js";
import { pluginBundlesQueryOptions } from "../../settings/plugins/plugin-bundle-queries.js";
import { appTarget } from "./app-source.js";

/**
 * The About tab of a plugin with nothing to set: its description and what
 * the install adds, each linked where it lives. Example: Local MCP lists
 * its servers, with a link to Integrations & MCP.
 */

/** A link to one section of the install's settings: its person's or workspace's. */
function SettingsLink({
  app,
  section,
  children,
}: {
  readonly app: Pick<AppEntry, "workspace">;
  readonly section: string;
  readonly children: React.ReactNode;
}) {
  return app.workspace === undefined ? (
    <Link to="/settings/$section" params={{ section }}>
      {children}
    </Link>
  ) : (
    <Link
      to="/workspaces/$workspaceSlug/$section"
      params={{ workspaceSlug: app.workspace.slug, section }}
    >
      {children}
    </Link>
  );
}

const addedItems = (
  bundle: PluginBundleData | undefined,
): ReadonlyArray<RecordListItem> => [
  ...(bundle?.skills ?? []).map((skill) => ({
    key: `skill:${skill.id}`,
    primary: skill.name,
    secondary: "Skill",
    ...(skill.enabled ? {} : { badge: { label: "Off" } }),
  })),
  ...(bundle?.mcpServers ?? []).map((server) => ({
    key: `mcp:${server.id}`,
    primary: server.name,
    secondary: "MCP server",
  })),
  ...(bundle?.localMcpServers ?? []).map((server) => ({
    key: `local-mcp:${server.name}`,
    primary: server.name,
    secondary: "Local MCP server, run in each Thread's Orb",
  })),
];

/** What About shows, for an install and what it adds. */
export function AppAboutView({
  app,
  bundle,
  pending = false,
}: {
  readonly app: AppEntry;
  readonly bundle: PluginBundleData | undefined;
  readonly pending?: boolean;
}) {
  const items = addedItems(bundle);
  return (
    <div className="app-about">
      {app.description === undefined ? null : (
        <p className="app-about-description">{app.description}</p>
      )}
      <SettingsCard
        title="What it adds"
        description={
          <>
            Skills live in{" "}
            <SettingsLink app={app} section="skills">
              Skills
            </SettingsLink>
            , servers in{" "}
            <SettingsLink app={app} section="integrations">
              Integrations & MCP
            </SettingsLink>
            , and the install in{" "}
            <SettingsLink app={app} section="plugins">
              Plugins
            </SettingsLink>
            .
          </>
        }
      >
        <RecordList
          label={`What ${app.title} adds`}
          items={items}
          empty={
            pending
              ? "Loading…"
              : "Nothing to set and nothing to open: it works in your Threads."
          }
        />
      </SettingsCard>
    </div>
  );
}

export function AppAbout({ app }: { readonly app: AppEntry }) {
  const { identity } = useAuthenticatedIdentity();
  const bundles = useQuery(
    pluginBundlesQueryOptions(identity.id, appTarget(app)),
  );
  return (
    <AppAboutView
      app={app}
      bundle={bundles.data?.items.find(({ id }) => id === app.installId)}
      pending={bundles.isPending}
    />
  );
}
