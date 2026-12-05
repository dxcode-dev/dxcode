import { SIDEBAR_WIDTH_MAX_PX, SIDEBAR_WIDTH_MIN_PX } from "@dx/api";
import type { ThreadId, UserId } from "@dx/domain";
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Outlet, useNavigate } from "@tanstack/react-router";
import * as React from "react";
import { Group, Panel, usePanelRef } from "react-resizable-panels";
import { AppUpdateDot } from "../../shared/app-update/app-update-row.js";
import { useAuthenticatedIdentity } from "../../shared/auth/auth-context.js";
import { useMountEffect } from "../../shared/hooks/use-mount-effect.js";
import { AppFrame } from "../../shared/layout/app-frame.js";
import { ResizableDivider } from "../../shared/layout/resizable-divider.js";
import {
  collapseResizablePanel,
  expandResizablePanel,
  isExpandingResizablePanel,
} from "../../shared/layout/resizable-panel.js";
import { ShellHostsSlot } from "../../shared/native-shell/shell-hosts-slot.js";
import { useOptionalThreadEditing } from "../../shared/thread-editing.js";
import { Button } from "../../shared/ui/button.js";
import {
  SheetContent,
  SheetRoot,
  SheetTrigger,
} from "../../shared/ui/sheet.js";
import { useMobile } from "../../shared/use-mobile.js";
import { projectsQueryOptions } from "../projects/project-queries.js";
import { personalAccountQueryOptions } from "../settings/account/personal-account-queries.js";
import { settingsContextQueryOptions } from "../settings/settings-context-queries.js";
import { unfollowThreadMutationOptions } from "../threads/sharing/sharing-mutations.js";
import {
  sharedThreadsQueryOptions,
  threadsQueryOptions,
} from "../threads/thread-queries.js";
import { AppSidebar } from "./app-sidebar.js";
import {
  DX_DOCK_ICONS,
  DX_SIDEBAR_SECTION_REGISTRATIONS,
  DX_SIDEBAR_SECTIONS,
} from "./dx-sidebar-sections.js";
import { ProductDock } from "./product-dock-lazy.js";
import type { AccountMenuItems } from "./sidebar-account-menu.js";
import { sidebarDrawerDrag } from "./sidebar-drawer-drag.js";
import { SidebarPanelIcon } from "./sidebar-panel-icon.js";
import {
  createSidebarSections,
  type SidebarSections,
} from "./sidebar-slots.js";
import { childThreadsByParent } from "./sidebar-thread-utils.js";
import { SIDEBAR_PANEL_ID, useSavedSidebarPanel } from "./sidebar-width.js";
import { ThreadSearchOnDemand } from "./thread-search-on-demand.js";

const PRODUCT_SIDEBAR_MIN_SIZE = SIDEBAR_WIDTH_MIN_PX;
const PRODUCT_SIDEBAR_MAX_SIZE = SIDEBAR_WIDTH_MAX_PX;

/**
 * dx's own sidebar sections, with the Spaces section the application
 * composes in leading the Threads list on a deployment with Spaces on (the
 * settings context's `spaces`).
 */
const sidebarSections = (
  spacesSection: ProductShellProps["spacesSection"],
): SidebarSections =>
  spacesSection === undefined
    ? DX_SIDEBAR_SECTIONS
    : createSidebarSections([
        {
          id: "dx.spaces",
          slot: "leading",
          shownWhen: ({ settingsContext }) => settingsContext?.spaces === true,
          render: ({ onNavigate }) => spacesSection(onNavigate),
        },
        ...DX_SIDEBAR_SECTION_REGISTRATIONS,
      ]);

/** Runs `run` once the browser is idle; returns its cancellation. */
const whenIdle = (run: () => void) => {
  if (typeof window.requestIdleCallback === "function") {
    const id = window.requestIdleCallback(run, { timeout: 4_000 });
    return () => window.cancelIdleCallback(id);
  }
  const timer = window.setTimeout(run, 1_500);
  return () => window.clearTimeout(timer);
};

/**
 * The sidebar's open button. When collapsing moved focus out of the sidebar
 * (`focusNext`), the button takes it; when the button goes away while
 * focused, the sidebar's own toggle takes it.
 */
const openTriggerAttacher =
  (focusNext: React.RefObject<boolean>) => (node: HTMLButtonElement) => {
    if (focusNext.current) {
      focusNext.current = false;
      node.focus();
    }
    return () => {
      if (document.activeElement !== node) return;
      // Runs after the commit that removes `inert` from the sidebar.
      queueMicrotask(() =>
        document
          .querySelector<HTMLElement>(
            ".product-navigation-panel [data-command-action='toggle-sidebar']",
          )
          ?.focus(),
      );
    };
  };

interface ProductShellProps {
  readonly notices?: React.ReactNode;
  /** The sidebar's Spaces section, given what closes the phone drawer. */
  readonly spacesSection?: (onNavigate: () => void) => React.ReactNode;
  /** A deployment's own account menu items, such as Admin. */
  readonly accountMenuItems?: AccountMenuItems;
}

/**
 * The sidebar's lists and their loading: Projects, root Threads with their
 * children, loading more of them, and whether the archive has any Thread (an empty active list can still have
 * archived Threads; the archive's cache is reused, so checking does not
 * hide the only path to those rows). Lists are flattened once per page
 * change, so the sidebar's list memos hold.
 */
function useSidebarLists(userId: UserId) {
  const projectsQuery = useInfiniteQuery(projectsQueryOptions(userId));
  const threadsQuery = useInfiniteQuery(
    threadsQueryOptions(userId, undefined, "active", "roots"),
  );
  const threadPages = threadsQuery.data?.pages;
  const threads = threadPages?.flatMap((page) => page.items) ?? [];
  const checkEmptyArchive = threadsQuery.isSuccess && threads.length === 0;
  const archiveQuery = useInfiniteQuery({
    ...threadsQueryOptions(userId, undefined, "archived", "roots"),
    enabled: checkEmptyArchive,
  });
  const fetchNextThreads = threadsQuery.fetchNextPage;
  const refetchThreads = threadsQuery.refetch;
  // After a failed first page, loading more is loading it again.
  const firstPageFailed =
    threadsQuery.isError && !threadsQuery.isFetchNextPageError;
  return {
    projects: projectsQuery.data?.pages.flatMap((page) => page.items) ?? [],
    projectsComplete: projectsQuery.isSuccess && !projectsQuery.hasNextPage,
    threads,
    childThreads: childThreadsByParent(threadPages),
    archiveAvailable:
      threads.length > 0 ||
      threadsQuery.isError ||
      archiveQuery.isError ||
      archiveQuery.data?.pages.some(
        (page) => page.items.length > 0 || page.nextCursor !== undefined,
      ) === true,
    onLoadMore: () =>
      void (firstPageFailed ? refetchThreads() : fetchNextThreads()),
    loadingMore:
      threadsQuery.isPending ||
      threadsQuery.isFetchingNextPage ||
      (checkEmptyArchive && archiveQuery.isPending),
    hasMore: threadsQuery.hasNextPage && !threadsQuery.isFetchNextPageError,
    loadMoreError: threadsQuery.isFetchNextPageError
      ? "Could not load more threads."
      : threadsQuery.isError
        ? "Could not load threads."
        : undefined,
  };
}

/** The button that opens a collapsed sidebar, or a phone's drawer. */
const OPEN_SIDEBAR = {
  className: "product-sidebar-trigger sidebar-panel-control",
  "data-command-action": "toggle-sidebar",
  "aria-label": "Open sidebar",
  title: "Open sidebar",
  variant: "ghost",
  size: "icon-xs",
} as const;

/**
 * The signed-in layout. `notices` are full-width bars above the panels, such
 * as the new-version and install banners the application composes in.
 */
export function ProductShell({
  notices,
  spacesSection,
  accountMenuItems,
}: ProductShellProps) {
  const navigate = useNavigate();
  const { identity } = useAuthenticatedIdentity();
  const queryClient = useQueryClient();
  const editing = useOptionalThreadEditing();
  const unfollowThread = useMutation(
    unfollowThreadMutationOptions(queryClient, identity.id),
  ).mutate;
  const lists = useSidebarLists(identity.id);
  const personalAccountQuery = useQuery(
    personalAccountQueryOptions(identity.id),
  );
  const settingsQuery = useQuery(settingsContextQueryOptions(identity.id));
  const sidebarRef = usePanelRef();
  const mobile = useMobile();
  // "New shell" (Settings → Experimental), from the settings context the
  // shell already reads; off until it answers, so today's shell draws.
  const newShell = settingsQuery.data?.newShell === true;
  const sidebarPanel = useSavedSidebarPanel(identity.id, mobile);
  const [sidebarCollapsed, setSidebarCollapsed] = React.useState(
    sidebarPanel.startsCollapsed,
  );
  // A phone opens on the page itself; the sidebar button shows the drawer.
  const [mobileSidebarOpen, setMobileSidebarOpen] = React.useState(false);
  // The drawer's sidebar mounts on first open and then stays mounted, so
  // later opens slide it in without rebuilding every row.
  const [mobileSidebarKept, setMobileSidebarKept] = React.useState(false);
  // On a phone the drawer's rows mount once the page is idle, in a
  // transition React can pause, so the first tap only slides the drawer in
  // instead of building every row inside the tap (#1462).
  useMountEffect(() =>
    whenIdle(() => React.startTransition(() => setMobileSidebarKept(true))),
  );
  const setMobileSidebar = (open: boolean) => {
    setMobileSidebarOpen(open);
    if (open) setMobileSidebarKept(true);
  };
  const [threadSearchOpen, setThreadSearchOpen] = React.useState(false);
  const sharedThreadsQuery = useQuery(sharedThreadsQueryOptions(identity.id));
  const sidebarSearchTriggerRef = React.useRef<HTMLButtonElement>(null);
  const mobileSidebarTriggerRef = React.useRef<HTMLButtonElement>(null);
  const mobileSidebarPopupRef = React.useRef<HTMLDivElement>(null);

  // On a phone the drawer drags like a native one: pulled out from the left
  // half of the page, pushed back from the drawer or its scrim.
  const openSidebar = () => setMobileSidebar(true);
  const closeSidebar = () => setMobileSidebarOpen(false);
  const keepSidebarMounted = () => setMobileSidebarKept(true);
  const pullSidebar = mobile
    ? sidebarDrawerDrag(true, openSidebar, closeSidebar, keepSidebarMounted)
    : undefined;
  const pushSidebar = sidebarDrawerDrag(false, openSidebar, closeSidebar);
  const attachMobileSidebarPopup = (node: HTMLDivElement | null) => {
    mobileSidebarPopupRef.current = node;
    const detach = pushSidebar(node);
    return () => {
      mobileSidebarPopupRef.current = null;
      detach?.();
    };
  };

  // A collapsed sidebar is inert, so focus inside it would fall to the page
  // body. Collapsing from inside the sidebar focuses the open button, and
  // opening from that button focuses the sidebar's own toggle.
  const focusOpenTriggerRef = React.useRef(false);
  const attachOpenTrigger = openTriggerAttacher(focusOpenTriggerRef);

  const toggleSidebar = () => {
    if (mobile) {
      setMobileSidebarOpen((open) => !open);
      setMobileSidebarKept(true);
    } else {
      const panel = document.querySelector<HTMLElement>(
        ".product-panel-group > :first-child",
      );
      if (sidebarCollapsed) {
        // Drop `inert` now rather than at the panel's next resize report, so
        // a caller can focus a sidebar row on the next frame.
        setSidebarCollapsed(false);
        // A sidebar that loaded collapsed has no earlier size to expand to,
        // so it opens at its saved width.
        expandResizablePanel(panel, sidebarPanel.expandedGrow(), () => {
          sidebarRef.current?.expand();
          sidebarRef.current?.resize(`${sidebarPanel.width()}px`);
        });
      } else {
        focusOpenTriggerRef.current =
          panel?.contains(document.activeElement) === true;
        const currentGrow =
          panel === null ? "1" : getComputedStyle(panel).flexGrow;
        collapseResizablePanel(panel, currentGrow, () =>
          sidebarRef.current?.collapse(),
        );
      }
    }
  };

  // Stable: memoized sidebar rows receive these handlers.
  const closeMobileSidebar = () => setMobileSidebarOpen(false);
  const pinThread = editing?.setPinned;
  const setThreadPinned = (threadId: ThreadId, pinned: boolean) =>
    pinThread?.(threadId, pinned);
  const openThreadSearch = () => setThreadSearchOpen(true);
  const selectSearchedThread = (threadId: string) => {
    setMobileSidebarOpen(false);
    void navigate({ to: "/threads/$threadId", params: { threadId } });
  };
  const sections = sidebarSections(spacesSection);
  const sidebar = (
    <AppSidebar
      userId={identity.id}
      {...lists}
      sharedThreads={sharedThreadsQuery.data}
      onUnfollow={unfollowThread}
      personalAccount={personalAccountQuery.data}
      settingsContext={settingsQuery.data}
      onCollapse={toggleSidebar}
      collapseLabel={mobile ? "Close sidebar" : "Collapse sidebar"}
      onNavigate={closeMobileSidebar}
      onOpenSearch={openThreadSearch}
      searchTriggerRef={sidebarSearchTriggerRef}
      onSetPinned={setThreadPinned}
      pinningThreadId={editing?.pinningThreadId}
      slots={sections}
      accountMenuItems={accountMenuItems}
      {...(newShell ? { movedToDock: mobile ? "links" : "account" } : {})}
    />
  );
  // Inside the Mac app, the hosts it opens, for the dock's avatar menu.
  const hostsMenu = React.use(ShellHostsSlot);
  const dock = newShell ? (
    // Drawn with the shell once preloaded; nothing until then.
    <React.Suspense fallback={null}>
      <ProductDock
        userId={identity.id}
        settingsContext={settingsQuery.data}
        personalAccount={personalAccountQuery.data}
        phone={mobile}
        onOpenThreads={() => {
          if (mobile) setMobileSidebar(true);
          else if (sidebarCollapsed) toggleSidebar();
        }}
        hostsMenu={hostsMenu}
        dockSections={sections.dock}
        icons={DX_DOCK_ICONS}
        accountMenuItems={accountMenuItems}
      />
    </React.Suspense>
  ) : null;

  const panels = (
    <Group
      orientation="horizontal"
      className="product-panel-group"
      data-mobile={mobile || undefined}
      elementRef={sidebarPanel.groupRef}
      onLayoutChanged={sidebarPanel.onLayoutChanged}
    >
      <Panel
        id={SIDEBAR_PANEL_ID}
        className="product-navigation-panel"
        hidden={mobile}
        groupResizeBehavior="preserve-pixel-size"
        panelRef={sidebarRef}
        defaultSize={sidebarPanel.defaultSize}
        minSize={`${PRODUCT_SIDEBAR_MIN_SIZE}px`}
        maxSize={`${PRODUCT_SIDEBAR_MAX_SIZE}px`}
        collapsible
        collapsedSize="0px"
        inert={sidebarCollapsed}
        onResize={(size) => {
          const collapsed = size.asPercentage === 0;
          // The opening animation's first frame can measure 0%; treating
          // that as collapsed made the sidebar inert while it held focus,
          // and focus fell to the page (#1638).
          if (
            collapsed &&
            isExpandingResizablePanel(
              document.querySelector<HTMLElement>(
                ".product-panel-group > :first-child",
              ),
            )
          )
            return;
          setSidebarCollapsed(collapsed);
          sidebarPanel.onCollapsedChange(collapsed);
        }}
      >
        {mobile ? null : sidebar}
      </Panel>
      <ResizableDivider label="Resize navigation" />
      <Panel id="product-content" minSize="50%">
        <main className="product-shell-content" ref={pullSidebar}>
          {mobile ? (
            <SheetTrigger
              render={
                <Button ref={mobileSidebarTriggerRef} {...OPEN_SIDEBAR} />
              }
            >
              <SidebarPanelIcon />
              <AppUpdateDot />
            </SheetTrigger>
          ) : sidebarCollapsed ? (
            <Button
              ref={attachOpenTrigger}
              {...OPEN_SIDEBAR}
              onClick={toggleSidebar}
            >
              <SidebarPanelIcon />
              <AppUpdateDot />
            </Button>
          ) : null}
          <Outlet />
        </main>
      </Panel>
    </Group>
  );

  return (
    <AppFrame className="product-shell">
      {notices}
      <SheetRoot
        open={mobile && mobileSidebarOpen}
        onOpenChange={setMobileSidebar}
      >
        <SheetContent
          side="left"
          inset
          padded={false}
          layer="panel"
          keepMounted={mobile && mobileSidebarKept}
          backdropRef={pushSidebar}
          backdropClassName="mobile-sidebar-scrim"
          popupRef={attachMobileSidebarPopup}
          initialFocus={mobileSidebarPopupRef}
          className="mobile-sidebar-drawer"
        >
          {sidebar}
        </SheetContent>
        {dock === null ? (
          panels
        ) : (
          <div
            className="product-shell-docked"
            data-phone={mobile || undefined}
          >
            {mobile ? null : dock}
            {panels}
            {mobile ? dock : null}
          </div>
        )}
      </SheetRoot>
      <ThreadSearchOnDemand
        open={threadSearchOpen}
        userId={identity.id}
        finalFocus={mobile ? mobileSidebarTriggerRef : sidebarSearchTriggerRef}
        onOpenChange={setThreadSearchOpen}
        onSelectThread={selectSearchedThread}
      />
    </AppFrame>
  );
}
