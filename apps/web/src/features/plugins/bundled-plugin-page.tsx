import type { BundledPluginId } from "@dx/domain";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type * as React from "react";
import { useAuthenticatedIdentity } from "../../shared/auth/auth-context.js";
import { PageShell } from "../../shared/layout/page-shell.js";
import { EmptyState } from "../../shared/ui/empty-state.js";
import {
  pluginOn,
  settingsContextQueryOptions,
} from "../settings/settings-context-queries.js";

/**
 * A bundled plugin's top-level page: the page while the plugin is on, and
 * a notice where it was while the workspace has it off.
 */
export function BundledPluginPage({
  plugin,
  title,
  children,
}: {
  readonly plugin: BundledPluginId;
  /** The plugin's name, as the Plugins page shows it. */
  readonly title: string;
  readonly children: React.ReactNode;
}) {
  const { identity } = useAuthenticatedIdentity();
  const context = useQuery(settingsContextQueryOptions(identity.id));
  if (pluginOn(context.data, plugin)) return children;
  return (
    <PageShell title={title}>
      <EmptyState
        title={`${title} is off`}
        description={`Your workspace turned ${title} off. Everything in it is kept, and comes back when a workspace admin turns it on in Settings → Plugins.`}
        action={<Link to="/">Go to Threads</Link>}
      />
    </PageShell>
  );
}
