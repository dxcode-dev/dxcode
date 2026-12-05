import type {
  AppEntry,
  PersonalAccountData,
  SettingsContextData,
} from "@dx/api";
import { appLandingTab, dockApps, moveApp, unpinApp } from "@dx/client";
import type { UserId } from "@dx/domain";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Link,
  useLocation,
  useNavigate,
  useRouter,
} from "@tanstack/react-router";
import {
  ArrowDown,
  ArrowUp,
  Bug,
  Building2,
  Command,
  Keyboard,
  LogOut,
  MessagesSquare,
  Settings,
  UserRound,
  X,
} from "lucide-react";
import { type ComponentType, Suspense } from "react";
import { useIdentity } from "../../shared/auth/auth-context.js";
import { useCommandPaletteSurface } from "../../shared/commands/command-provider.js";
import { ShortcutKeycaps } from "../../shared/commands/shortcut-keycaps.js";
import { settingsNavigationState } from "../../shared/navigation/settings-return.js";
import { Avatar } from "../../shared/ui/avatar.js";
import {
  Dock,
  DockItem,
  DockSeparator,
  DockSpacer,
} from "../../shared/ui/dock.js";
import {
  ContextMenuRoot,
  ContextMenuTrigger,
  MenuGroup,
  MenuItem,
  MenuItemHint,
  MenuLabel,
  MenuPopup,
  MenuRoot,
  MenuSeparator,
  MenuTrigger,
} from "../../shared/ui/menu.js";
import { PluginIcon } from "../../shared/ui/plugin-icon.js";
import { appsQueryOptions } from "../plugins/launcher/apps-queries.js";
import { bugReportAccessQueryOptions } from "../threads/bug-reports/bug-report-access-queries.js";
import {
  DOCK_APPS,
  type DockApp,
  dockAppLabel,
  useDockAppCount,
} from "./dock-apps.js";
import {
  dockPinsQueryOptions,
  updateDockPinsMutationOptions,
} from "./dock-pins-queries.js";
import type { DX_DOCK_ICONS } from "./dx-sidebar-sections.js";
import type { AccountMenuItems } from "./sidebar-account-menu.js";
import type { SidebarSectionRegistration } from "./sidebar-slots.js";
import "./product-dock.css";

const noop = () => undefined;

/**
 * The new shell's dock ("New shell" in Settings → Experimental): Threads on
 * top, then the person's pinned apps, then dx's own apps where today's
 * sidebar shows them (Projects, Artifacts, Mail), Apps, and at the foot
 * Settings and the avatar menu. It sits beside the Thread sidebar, which
 * keeps its own collapse, Mentions, search, and New thread buttons. On a
 * phone it is a bar along the bottom: Threads, the next three, and Apps,
 * so pins come before dx's own apps; the avatar stays in the Thread drawer.
 *
 * Example: Ben with Log Watch pinned sees Threads, Log Watch, Projects,
 * Artifacts, then Apps; on his phone, Threads, Log Watch, Projects,
 * Artifacts, Apps.
 */
export function ProductDock({
  userId,
  settingsContext,
  personalAccount,
  phone,
  onOpenThreads,
  dockSections,
  icons,
  accountMenuItems,
  hostsMenu,
}: {
  readonly userId: UserId;
  readonly settingsContext?: SettingsContextData;
  readonly personalAccount?: PersonalAccountData;
  readonly phone: boolean;
  /**
   * Threads when it is already in front: opens the Thread sidebar (a
   * collapsed one on a desktop, the drawer on a phone).
   */
  readonly onOpenThreads: () => void;
  /** The sidebar's dock sections, which say which of dx's apps show. */
  readonly dockSections: ReadonlyArray<SidebarSectionRegistration>;
  /** The sidebar links' icons (`DX_DOCK_ICONS`). */
  readonly icons: typeof DX_DOCK_ICONS;
  /** A deployment's own account menu items, such as Admin. */
  readonly accountMenuItems?: AccountMenuItems | undefined;
  /** Inside the Mac app, the hosts it opens (`ShellHostsSlot`). */
  readonly hostsMenu?: ComponentType | undefined;
}) {
  const pathname = useLocation({ select: (location) => location.pathname });
  const under = (path: string) =>
    pathname === path || pathname.startsWith(`${path}/`);
  const threadsInFront = pathname === "/" || under("/threads");
  const queryClient = useQueryClient();
  // Every pin comes back; each shows while its app is in the Apps list.
  const pins = useQuery(dockPinsQueryOptions(userId)).data ?? [];
  const apps = useQuery(appsQueryOptions()).data ?? [];
  const pinnedApps = dockApps(pins, apps);
  const updatePins = useMutation(
    updateDockPinsMutationOptions(queryClient, userId),
  ).mutate;
  const pinnedInFront = pinnedApps.some((app) =>
    under(`/launcher/${app.installId}`),
  );
  const context = { userId, settingsContext, pathname, onNavigate: noop };
  const builtIn = DOCK_APPS.filter((app) => {
    const section = dockSections.find(({ id }) => id === app.section);
    return (
      section !== undefined &&
      (section.shownWhen === undefined || section.shownWhen(context))
    );
  });
  const places = [
    ...pinnedApps.map((app) => ({ app, kind: "pinned" as const })),
    ...builtIn.map((app) => ({ app, kind: "built-in" as const })),
  ];
  // A phone's bar holds Threads, the next three, and Apps.
  const shown = phone ? places.slice(0, 3) : places;
  return (
    <Dock
      label="Dock"
      itemsLabel="Apps"
      orientation={phone ? "horizontal" : "vertical"}
      className="product-dock"
    >
      <DockItem
        icon={<MessagesSquare />}
        label="Threads"
        selected={threadsInFront}
        tooltip={!phone}
        render={(props) => (
          <Link
            {...props}
            to="/"
            onClick={(event) => {
              // Threads in front opens its sidebar instead of leaving the
              // Thread; on a phone it always opens the drawer.
              if (threadsInFront || phone) {
                event.preventDefault();
                onOpenThreads();
              }
            }}
          />
        )}
      />
      {shown.map((place) =>
        place.kind === "built-in" ? (
          <BuiltInApp
            key={place.app.section}
            app={place.app}
            label={dockAppLabel(place.app)}
            Icon={icons[place.app.icon]}
            userId={userId}
            selected={under(place.app.to)}
            phone={phone}
          />
        ) : (
          <PinnedApp
            key={place.app.installId}
            app={place.app}
            selected={under(`/launcher/${place.app.installId}`)}
            phone={phone}
            onMove={(by) =>
              updatePins(moveApp(pins, place.app.installId, by, apps))
            }
            onUnpin={() => updatePins(unpinApp(pins, place.app.installId))}
          />
        ),
      )}
      <DockSeparator />
      <DockItem
        icon={<icons.apps />}
        label="Apps"
        selected={under("/launcher") && !pinnedInFront}
        tooltip={!phone}
        render={(props) => <Link {...props} to="/launcher" />}
      />
      {phone ? null : (
        <>
          <DockSpacer />
          <DockSettingsItem />
          <DockAccountMenu
            userId={userId}
            settingsContext={settingsContext}
            personalAccount={personalAccount}
            accountMenuItems={accountMenuItems}
            hostsMenu={hostsMenu}
          />
        </>
      )}
    </Dock>
  );
}

/** One of dx's own apps, with its count, such as Mail's unread. */
function BuiltInApp({
  app,
  label,
  Icon,
  userId,
  selected,
  phone,
}: {
  readonly app: DockApp;
  readonly label: string;
  readonly Icon: ComponentType;
  readonly userId: UserId;
  readonly selected: boolean;
  readonly phone: boolean;
}) {
  const count = useDockAppCount(app, userId);
  return (
    <DockItem
      icon={<Icon />}
      label={label}
      selected={selected}
      tooltip={!phone}
      count={count}
      render={(props) => <Link {...props} to={app.to} />}
    />
  );
}

/**
 * An app the person pinned: it opens the app's page. Its right-click menu
 * moves it or unpins it; Pin to dock on the app's page pins it again.
 */
function PinnedApp({
  app,
  selected,
  phone,
  onMove,
  onUnpin,
}: {
  readonly app: AppEntry;
  readonly selected: boolean;
  readonly phone: boolean;
  readonly onMove: (by: -1 | 1) => void;
  readonly onUnpin: () => void;
}) {
  return (
    <ContextMenuRoot>
      <DockItem
        icon={<PluginIcon name={app.title} icon={app.icon} size={20} />}
        label={app.title}
        selected={selected}
        tooltip={!phone}
        render={(props) => (
          <ContextMenuTrigger
            render={
              <Link
                {...props}
                to="/launcher/$installId/$tab"
                params={{
                  installId: app.installId,
                  tab: appLandingTab(app),
                }}
              />
            }
          />
        )}
      />
      <MenuPopup aria-label={`${app.title} in the dock`}>
        <MenuItem onClick={() => onMove(-1)}>
          <ArrowUp />
          <span>Move up</span>
        </MenuItem>
        <MenuItem onClick={() => onMove(1)}>
          <ArrowDown />
          <span>Move down</span>
        </MenuItem>
        <MenuSeparator />
        <MenuItem onClick={onUnpin} tone="danger">
          <X />
          <span>Unpin from dock</span>
        </MenuItem>
      </MenuPopup>
    </ContextMenuRoot>
  );
}

function DockSettingsItem() {
  const router = useRouter();
  return (
    <DockItem
      icon={<Settings />}
      label="Settings"
      render={(props) => (
        <Link
          {...props}
          to="/settings"
          // Read when followed: where closing Settings returns.
          state={(previous) =>
            settingsNavigationState(router.state.location.href)(previous)
          }
        />
      )}
    />
  );
}

/**
 * The avatar at the dock's foot: everything today's account menu holds.
 * Account (Personal Settings) leads, then the workspace (its settings: dx
 * has no workspace switcher yet), the Mac app's hosts inside the Mac app,
 * Keymap, Command Palette, All Bug Reports for its readers, a deployment's
 * own items such as Admin, and Sign out.
 */
function DockAccountMenu({
  userId,
  settingsContext,
  personalAccount,
  accountMenuItems: DeploymentItems,
  hostsMenu: ShellHostsMenuGroup,
}: {
  readonly userId: UserId;
  readonly settingsContext?: SettingsContextData;
  readonly personalAccount?: PersonalAccountData;
  readonly accountMenuItems?: AccountMenuItems | undefined;
  readonly hostsMenu?: ComponentType | undefined;
}) {
  const auth = useIdentity();
  // The deployment's report readers keep their way to every report.
  const reader =
    useQuery(bugReportAccessQueryOptions(userId)).data?.reader === true;
  const router = useRouter();
  const navigate = useNavigate();
  const commandSurfaces = useCommandPaletteSurface();
  const workspace = settingsContext?.workspace;
  const name = personalAccount?.displayName ?? auth?.identity.name ?? "dx";
  const email = personalAccount?.email ?? auth?.identity.email ?? "";
  const returnState = () => settingsNavigationState(router.state.location.href);
  return (
    <MenuRoot>
      <DockItem
        icon={
          <Avatar
            name={name}
            seed={auth?.identity.id ?? email}
            {...(personalAccount?.avatarUrl === undefined
              ? {}
              : { image: personalAccount.avatarUrl })}
          />
        }
        label={`Account: ${name}`}
        tooltip={false}
        render={(props) => <MenuTrigger {...props} />}
      />
      <MenuPopup side="right" align="end" aria-label="Account">
        <MenuGroup>
          <MenuLabel className="product-dock-who">
            <strong>{name}</strong>
            <span>{email}</span>
          </MenuLabel>
          <MenuItem
            onClick={() =>
              void navigate({ to: "/settings", state: returnState() })
            }
          >
            <UserRound />
            <span>Account</span>
            <MenuItemHint>Personal Settings</MenuItemHint>
          </MenuItem>
        </MenuGroup>
        {workspace === undefined ? null : (
          <>
            <MenuSeparator />
            <MenuGroup>
              <MenuLabel>Workspace</MenuLabel>
              <MenuItem
                onClick={() =>
                  void navigate({
                    to: "/workspaces/$workspaceSlug",
                    params: { workspaceSlug: workspace.shortName },
                    state: returnState(),
                  })
                }
              >
                <Building2 />
                <span>{workspace.displayName} Settings</span>
              </MenuItem>
            </MenuGroup>
          </>
        )}
        {ShellHostsMenuGroup === undefined ? null : (
          <Suspense fallback={null}>
            <ShellHostsMenuGroup />
          </Suspense>
        )}
        <MenuSeparator />
        <MenuItem onClick={() => commandSurfaces.openKeymap()}>
          <Keyboard />
          <span>Keymap</span>
          <ShortcutKeycaps keycaps={commandSurfaces.keymapKeycaps} />
        </MenuItem>
        <MenuItem onClick={() => commandSurfaces.openPalette()}>
          <Command />
          <span>Command Palette</span>
          <ShortcutKeycaps keycaps={commandSurfaces.paletteKeycaps} />
        </MenuItem>
        {reader ? (
          <MenuItem onClick={() => void navigate({ to: "/bug-reports/all" })}>
            <Bug />
            <span>All Bug Reports</span>
          </MenuItem>
        ) : null}
        {DeploymentItems === undefined ? null : (
          <DeploymentItems userId={userId} onNavigate={noop} />
        )}
        <MenuSeparator />
        <MenuItem disabled={auth === undefined} onClick={() => auth?.logout()}>
          <LogOut />
          <span>Sign out</span>
        </MenuItem>
      </MenuPopup>
    </MenuRoot>
  );
}
