import type { DeclaredChannelData, PluginBundleData } from "@dx/api";
import {
  type DataViewDefinition,
  defaultSettingsView,
  type PluginId,
  type SetupView,
  setupViewOf,
} from "@dx/domain";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import * as React from "react";
import { useAuthenticatedIdentity } from "../../../shared/auth/auth-context.js";
import {
  type DataViewAddress,
  DataViewSlot,
  type DxDrawnParts,
} from "../../../shared/realtime/live.js";
import { EmptyState } from "../../../shared/ui/empty-state.js";
import { PluginIcon } from "../../../shared/ui/plugin-icon.js";
import {
  notificationChannelsQueryOptions,
  phoneStateQueryOptions,
} from "../../notifications/notification-settings-queries.js";
import { ChannelAddress } from "../channels/channel-addresses.js";
import { pluginBundlesQueryOptions } from "../plugins/plugin-bundle-queries.js";
import { PluginBundleSettingsForm } from "../plugins/plugin-bundle-settings-form.js";
import type { PluginsTarget } from "../plugins/plugins-queries.js";
import { IntegrationCard } from "./integration-card.js";
import type { IntegrationEntry } from "./mcp-section.js";
import "./integrations.css";

/**
 * A channel plugin's setup on Integrations & MCP: one card per plugin that
 * declares a channel kind (or a view for `settings`), drawn from the
 * plugin's `settings` view, or the default dx builds from its declaration.
 * The same view opens from the plugin's app once Apps exist.
 *
 * - Workspace page: a card per workspace install. Its address part shows
 *   the viewer's own link through that install; its settings part shows
 *   the install's settings form to those who may change the plugin, and
 *   nothing to anyone else, who never reads the settings.
 * - Personal page: a card per kind declared for the person, from their own
 *   install of it when they have one, else an address alone, with a row
 *   per install that provides it.
 *
 * Example: "Slack · Connected as @arjun in dx-test", the row
 * "Slack · dx-test … Remove", then the Channels table for an admin.
 */

/**
 * `?connect=<kind>` and `?linked=<kind>` in the address the page opened
 * at: the card to open. Read once, when the page mounts, as the MCP
 * sign-in's return is: the card opens on arrival and not again.
 */
const openingFromAddress = () => {
  const search = new URLSearchParams(
    typeof window === "undefined" ? "" : window.location.search,
  );
  const linked = search.get("linked") ?? "";
  return {
    kind: linked || (search.get("connect") ?? ""),
    linked: linked !== "",
  };
};

interface SetupCardProps {
  readonly title: string;
  readonly icon: React.ReactNode;
  readonly kinds: ReadonlyArray<string>;
  readonly view: SetupView;
  /** The install the view belongs to, when it is one install's. */
  readonly install?: {
    readonly id: PluginId;
    readonly name: string;
    readonly target: PluginsTarget;
    readonly canChange: boolean;
  };
  /** Keeps the address part to these installs' rows. */
  readonly pluginIds?: ReadonlyArray<string>;
  readonly status?: string;
  readonly open: boolean;
  readonly linked: boolean;
}

function SetupCard({
  title,
  icon,
  kinds,
  view,
  install,
  pluginIds,
  status,
  open,
  linked,
}: SetupCardProps) {
  const View = React.use(DataViewSlot);
  const drawn: DxDrawnParts = {
    address: (kind) => (
      <ChannelAddress
        kind={kind}
        {...(pluginIds === undefined ? {} : { pluginIds })}
      />
    ),
    // Only for those who may change the plugin, as Core decided it
    // (`canMutate`, from the step that builds its `InstallManager`): anyone
    // else never reads the install's settings. Were it drawn anyway, the
    // read without that proof returns names and counts only (#3063).
    settings: () =>
      install?.canChange === true ? (
        <PluginBundleSettingsForm
          target={install.target}
          pluginId={install.id}
          canMutate
        />
      ) : null,
  };
  const address: DataViewAddress = {
    source: { kind: "page" },
    plugin: install?.name ?? kinds.join("-"),
    view: view.kind === "file" ? view.view.id : "setup",
    installId: install?.id ?? "",
    integrity: view.kind === "file" ? view.view.integrity : "",
  };
  return (
    <div
      className="integration-channel"
      data-open={open || undefined}
      // `?connect=<kind>` brings its card into view once it is drawn.
      ref={(node) => {
        if (open && node !== null)
          node.scrollIntoView({ block: "start", behavior: "smooth" });
      }}
    >
      <IntegrationCard
        label={`${title} setup`}
        icon={icon}
        title={title}
        description={
          <>
            {linked ? "Your account is linked. " : ""}
            Which notifications reach you here is chosen in{" "}
            <Link to="/settings/$section" params={{ section: "notifications" }}>
              Notifications
            </Link>
            .
          </>
        }
        {...(status === undefined
          ? {}
          : { status: { tone: "ok" as const, text: status } })}
      >
        {View === undefined ? (
          <EmptyState busy title="Loading…" />
        ) : (
          <View
            address={address}
            drawn={drawn}
            {...(view.kind === "default"
              ? { definition: view.definition }
              : {})}
          />
        )}
      </IntegrationCard>
    </div>
  );
}

const linkedLabel = (
  channels: ReadonlyArray<DeclaredChannelData>,
  kinds: ReadonlyArray<string>,
  pluginIds?: ReadonlyArray<string>,
) => {
  const wanted = new Set(kinds);
  const through = pluginIds === undefined ? undefined : new Set(pluginIds);
  for (const channel of channels) {
    if (!wanted.has(channel.kind)) continue;
    const account = (channel.accounts ?? []).find(
      ({ active, pluginId }) =>
        active && (through === undefined || through.has(pluginId)),
    );
    if (account !== undefined) return account.label;
  }
  return undefined;
};

const kindsOf = (bundle: PluginBundleData) =>
  (bundle.code?.channels ?? []).map(({ kind }) => kind);

const bundleIcon = (bundle: PluginBundleData) => (
  <PluginIcon
    name={bundle.displayName}
    icon={bundle.iconSet}
    legacySrc={bundle.icon}
    size={20}
  />
);

const search = (title: string, kinds: ReadonlyArray<string>) =>
  `${title} ${kinds.join(" ")} channel notifications connect account`;

/**
 * The setup cards for the page's scope, each with what the search matches.
 * Empty while the reads are pending, and when no plugin declares a channel.
 */
export function useChannelSetupEntries(
  target: PluginsTarget,
): ReadonlyArray<IntegrationEntry> {
  const { identity } = useAuthenticatedIdentity();
  const bundles = useQuery(pluginBundlesQueryOptions(identity.id, target));
  const channels = useQuery(notificationChannelsQueryOptions(identity.id));
  const phone = useQuery({
    ...phoneStateQueryOptions(identity.id),
    enabled: target.scope === "personal",
  });
  const [opening] = React.useState(openingFromAddress);
  const declared = channels.data?.channels ?? [];
  const canChange = bundles.data?.canMutate ?? false;
  const installs = (bundles.data?.items ?? []).flatMap((bundle) => {
    const view = bundle.enabled ? setupViewOf(bundle) : undefined;
    return view === undefined ? [] : [{ bundle, view }];
  });
  const installEntry = (
    { bundle, view }: (typeof installs)[number],
    pluginIds: ReadonlyArray<string> | undefined,
  ): IntegrationEntry => {
    const kinds = kindsOf(bundle);
    const label = linkedLabel(declared, kinds, pluginIds);
    return {
      key: bundle.id,
      search: search(bundle.displayName, kinds),
      node: (
        <SetupCard
          key={bundle.id}
          title={bundle.displayName}
          icon={bundleIcon(bundle)}
          kinds={kinds}
          view={view}
          install={{
            id: bundle.id,
            name: bundle.name,
            target,
            canChange,
          }}
          {...(pluginIds === undefined ? {} : { pluginIds })}
          {...(label === undefined ? {} : { status: `Connected as ${label}` })}
          open={kinds.includes(opening.kind)}
          linked={opening.linked && kinds.includes(opening.kind)}
        />
      ),
    };
  };
  if (target.scope === "workspace")
    // One card per install, its address keeping the viewer's link through
    // that install.
    return installs.map((install) =>
      installEntry(install, [install.bundle.id]),
    );
  // Personal: the person's own installs first, then a card per kind they
  // reach only through a workspace's install (or keep an address for).
  const own = installs.map((install) => installEntry(install, undefined));
  const covered = new Set(installs.flatMap(({ bundle }) => kindsOf(bundle)));
  const kinds: Array<{ readonly kind: string; readonly title: string }> = [];
  for (const channel of declared)
    if (!covered.has(channel.kind) && channel.providers.length > 0) {
      covered.add(channel.kind);
      kinds.push({ kind: channel.kind, title: channel.title });
    }
  // A number kept after its plugin went: shown, so it can be removed.
  if (!covered.has("phone") && phone.data?.number !== undefined)
    kinds.push({ kind: "phone", title: "Phone" });
  // Links whose install no longer runs for them: shown, to remove.
  for (const channel of declared)
    if (!covered.has(channel.kind) && (channel.accounts ?? []).length > 0) {
      covered.add(channel.kind);
      kinds.push({ kind: channel.kind, title: channel.title });
    }
  const reached = kinds.map(({ kind, title }): IntegrationEntry => {
    const definition: DataViewDefinition = defaultSettingsView({
      title,
      kinds: [kind],
      hasSettings: false,
    });
    const label = linkedLabel(declared, [kind]);
    return {
      key: `kind:${kind}`,
      search: search(title, [kind]),
      node: (
        <SetupCard
          key={`kind:${kind}`}
          title={title}
          icon={<PluginIcon name={title} size={20} />}
          kinds={[kind]}
          view={{ kind: "default", definition }}
          {...(label === undefined ? {} : { status: `Connected as ${label}` })}
          open={opening.kind === kind}
          linked={opening.linked && opening.kind === kind}
        />
      ),
    };
  });
  return [...own, ...reached];
}
