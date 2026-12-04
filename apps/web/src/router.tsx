import { ProjectId, ThreadId, type UserId, WorkspaceSlug } from "@dx/domain";
import type { QueryClient } from "@tanstack/react-query";
import {
  createRootRouteWithContext,
  createRoute,
  createRouter,
  lazyRouteComponent,
  notFound,
  Outlet,
  type ParsedLocation,
  type RouterHistory,
  redirect,
} from "@tanstack/react-router";
import { Option, Schema } from "effect";
import * as React from "react";
import {
  DeploymentAccountMenuItems,
  DeploymentNotices,
  prefetchDeploymentShell,
  registeredDeploymentRoutes,
} from "./deployment-registration.js";
import {
  isServerPath,
  safeNextPath,
  validateSignInSearch,
} from "./features/authentication/sign-in-paths.js";
import { HUDDLE_MOCK } from "./features/huddle/huddle-availability.js";
import { HuddlesOffError } from "./features/huddle/huddle-link-failure.js";
import {
  HuddleLinkError,
  HuddleLinkPending,
} from "./features/huddle/huddle-link-states.js";
import { InstallAppBanner } from "./features/install-app/install-app-banner.js";
import { ProductShell } from "./features/navigation/product-shell.js";
import { ensureProductShellData } from "./features/navigation/sidebar-width.js";
import { NewProjectOnDemand } from "./features/projects/new-project-on-demand.js";
import {
  isMissingProjectError,
  projectQueryOptions,
  seedProjectDetailFromList,
} from "./features/projects/project-queries.js";
import { projectRepositoryPathSearch } from "./features/projects/project-repository-path.js";
import {
  ProjectRouteError,
  ProjectRouteNotFound,
} from "./features/projects/project-route-states.js";
import { isProjectSettingsSection } from "./features/projects/project-settings-sections.js";
import {
  forgetMcpOAuthReturn,
  takeMcpOAuthReturn,
} from "./features/settings/integrations/mcp-oauth-return.js";
import {
  isMissingWorkspaceError,
  settingsContextQueryOptions,
} from "./features/settings/settings-context-queries.js";
import { resolveSettingsSection } from "./features/settings/settings-registration.js";
import { SettingsRouteNotFound } from "./features/settings/settings-route-not-found.js";
import { SettingsRoutePending } from "./features/settings/settings-route-pending.js";
import { isMessageLinkId } from "./features/threads/message-link.js";
import { NewThreadProvider } from "./features/threads/new-thread-provider.js";
import { ThreadArchiveProvider } from "./features/threads/thread-archive.js";
import { ThreadEditingProvider } from "./features/threads/thread-editing.js";
import {
  prefetchThreadOpen,
  threadsQueryOptions,
} from "./features/threads/thread-queries.js";
import {
  mayRedirectThreadLink,
  openLinkedSpacePost,
} from "./features/threads/thread-route-links.js";
import { openThreadSeen } from "./features/threads/thread-seen-mutations.js";
import { ThreadSnoozeProvider } from "./features/threads/thread-snooze.js";
import { huddleJoinRequest } from "./shared/huddle/huddle-join-request.js";
import { NewProjectSurfaceContext } from "./shared/new-project-surface.js";
import { DataViewSlot } from "./shared/realtime/live.js";
import { isStaleChunkError, lazyComponent } from "./shared/stale-chunk.js";

export interface RouterContext {
  readonly queryClient: QueryClient;
  readonly userId: UserId;
}

// Each page loads as its own chunk, so the first visit downloads only the
// shell and the page it lands on; links preload a page's chunk on intent.
const page = {
  home: lazyRouteComponent(() => import("./home-route.js"), "HomeRoute"),
  projects: lazyRouteComponent(
    () => import("./features/projects/projects-page.js"),
    "ProjectsPage",
  ),
  project: lazyRouteComponent(
    () => import("./features/projects/project-page.js"),
    "ProjectPage",
  ),
  projectSettings: lazyRouteComponent(
    () => import("./project-settings-route.js"),
    "ProjectSettingsRoute",
  ),
  newThread: lazyRouteComponent(
    () => import("./new-thread-route.js"),
    "NewThreadRoute",
  ),
  thread: lazyRouteComponent(() => import("./thread-route.js"), "ThreadRoute"),
  artifactLibrary: lazyRouteComponent(
    () => import("./artifact-library-route.js"),
    "ArtifactLibraryRoute",
  ),
  libraryArtifact: lazyRouteComponent(
    () => import("./artifact-library-route.js"),
    "LibraryArtifactRoute",
  ),
  mailbox: lazyRouteComponent(
    () => import("./mailbox-route.js"),
    "MailboxRoute",
  ),
  bugReports: lazyRouteComponent(
    () => import("./features/threads/bug-reports/bug-report-page.js"),
    "BugReportsRoute",
  ),
  bugReport: lazyRouteComponent(
    () => import("./features/threads/bug-reports/bug-report-page.js"),
    "BugReportRoute",
  ),
  allBugReports: lazyRouteComponent(
    () => import("./features/threads/bug-reports/all-bug-reports-page.js"),
    "AllBugReportsRoute",
  ),
  allBugReport: lazyRouteComponent(
    () => import("./features/threads/bug-reports/all-bug-reports-page.js"),
    "AllBugReportRoute",
  ),
  // Apps: the launcher, and each app's page.
  launcher: lazyRouteComponent(
    () => import("./features/plugins/launcher/launcher-page.js"),
    "LauncherPage",
  ),
  app: lazyRouteComponent(() => import("./app-route.js"), "AppRoute"),
  joinWorkspace: lazyRouteComponent(
    () => import("./features/settings/members/join-workspace-page.js"),
    "JoinWorkspacePage",
  ),
  // Where a plugin sends the browser after an outside sign-in.
  accountLink: lazyRouteComponent(
    () => import("./features/settings/notifications/account-link-confirm.js"),
    "AccountLinkPage",
  ),
  // A new account's setup, and the thread tour.
  welcome: lazyRouteComponent(
    () => import("./welcome-route.js"),
    "WelcomePage",
  ),
  threadTour: lazyRouteComponent(
    () => import("./features/onboarding/thread-tour-page.js"),
    "ThreadTourPage",
  ),
};

const settingsPage = (
  name:
    | "PersonalSettingsRoot"
    | "PersonalSettingsSection"
    | "WorkspaceSettingsRoot"
    | "WorkspaceSettingsEmptyRoot"
    | "WorkspaceSettingsSection",
) =>
  lazyRouteComponent(
    () => import("./features/settings/settings-route-components.js"),
    name,
  );

const productNotices = (
  <>
    <InstallAppBanner />
    {DeploymentNotices === undefined ? null : <DeploymentNotices />}
  </>
);
// The Spaces section loads beside the sidebar rather than in the Thread
// page's first load.
const SpaceSidebarSection = lazyRouteComponent(
  () => import("./space-sidebar-route.js"),
  "SpaceSidebarSection",
);
// The plugins feature's view renderer fills the slot every place a plugin
// view shows reads; it loads the first time one does.
const LazyDataView = lazyComponent(
  () => import("./features/plugins/data-view/data-view.js"),
);

const productSpacesSection = (onNavigate: () => void) => (
  <React.Suspense fallback={null}>
    <SpaceSidebarSection onNavigate={onNavigate} />
  </React.Suspense>
);

// Any URL that is not a dx page; Core answers it with status 404.
const NotFoundPage = lazyRouteComponent(
  () => import("./features/not-found/not-found-page.js"),
  "NotFoundPage",
);

const rootRoute = createRootRouteWithContext<RouterContext>()({
  notFoundComponent: NotFoundPage,
  // Plugin views draw in the product shell and in Settings (a channel
  // plugin's setup on Integrations & MCP).
  component: () => (
    <NewProjectSurfaceContext.Provider value={NewProjectOnDemand}>
      <NewThreadProvider>
        <DataViewSlot value={LazyDataView}>
          <Outlet />
        </DataViewSlot>
      </NewThreadProvider>
    </NewProjectSurfaceContext.Provider>
  ),
});

const productRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: "_product",
  // A deployment's notices start reading here, before the pages below run
  // their beforeLoad (home's setup check), not in the loader after them:
  // the first frame waits for them. Pages outside the product shell, such
  // as Admin and Settings, show no notices and read nothing for them.
  beforeLoad: ({ context }) => {
    void prefetchDeploymentShell?.(context.queryClient);
  },
  loader: ({ context }) =>
    Promise.all([
      ensureProductShellData(context.queryClient, context.userId),
      // A deployment's notices, ready with the first frame (no layout shift).
      prefetchDeploymentShell?.(context.queryClient),
    ]).then(() => undefined),
  component: () => (
    <ThreadArchiveProvider>
      <ThreadSnoozeProvider>
        <ThreadEditingProvider>
          <ProductShell
            notices={productNotices}
            spacesSection={productSpacesSection}
            accountMenuItems={DeploymentAccountMenuItems}
          />
        </ThreadEditingProvider>
      </ThreadSnoozeProvider>
    </ThreadArchiveProvider>
  ),
});

const indexRoute = createRoute({
  getParentRoute: () => productRoute,
  path: "/",
  // A new account that hasn't finished or skipped setup starts there. If
  // its progress can't be read, home opens as usual.
  // Loaded here, not with the shell, so other pages' first load stays small.
  beforeLoad: async ({ context }) => {
    const { onboardingQueryOptions, setupPending } = await import(
      "./features/onboarding/onboarding-queries.js"
    );
    const progress = await context.queryClient
      .ensureQueryData(onboardingQueryOptions(context.userId))
      .catch(() => undefined);
    if (setupPending(progress))
      throw redirect({ to: "/welcome", replace: true });
  },
  component: page.home,
});

const projectsRoute = createRoute({
  getParentRoute: () => productRoute,
  path: "/projects",
  validateSearch: (
    search: Record<string, unknown>,
  ): {
    readonly owner?: "workspace" | "personal";
  } => {
    const owner = Option.getOrUndefined(
      Schema.decodeUnknownOption(
        Schema.Union([Schema.Literal("workspace"), Schema.Literal("personal")]),
      )(search.owner),
    );
    return owner === undefined ? {} : { owner };
  },
  component: page.projects,
});

const projectId = (input: string) => {
  const result = Schema.decodeUnknownOption(ProjectId)(input);
  if (Option.isNone(result)) {
    throw notFound({
      data: {
        code: "INVALID_PROJECT_ID",
        field: "projectId",
      },
    });
  }
  return result.value;
};

export const ensureProjectRouteData = async (
  { queryClient, userId }: RouterContext,
  projectIdParam: string,
) => {
  const id = projectId(projectIdParam);
  seedProjectDetailFromList(queryClient, userId, id);
  await queryClient
    .ensureQueryData(projectQueryOptions(userId, id))
    .catch((error: unknown) => {
      // A missing project renders the route's not-found state inside the
      // shell. Other failures reach the route's error state.
      if (isMissingProjectError(error))
        throw notFound({
          data: { code: "PROJECT_NOT_FOUND", projectId: id },
        });
      throw error;
    });
  return id;
};

const projectRouteStates = {
  notFoundComponent: ProjectRouteNotFound,
  errorComponent: ProjectRouteError,
} as const;

const projectRoute = createRoute({
  getParentRoute: () => productRoute,
  path: "/projects/$projectId",
  // `path` is the repository folder the Files section shows.
  validateSearch: (
    search: Record<string, unknown>,
  ): { readonly path?: string } => {
    const path = projectRepositoryPathSearch(search.path);
    return path === undefined ? {} : { path };
  },
  loader: async ({ context, params, preload }) => {
    // Hovering or pressing a Project's link preloads this route: its Thread
    // list starts then, beside the Project's own read (#1440). A direct
    // navigation reads it as the page mounts.
    const id = Schema.decodeUnknownOption(ProjectId)(params.projectId);
    if (preload && Option.isSome(id))
      void context.queryClient.prefetchInfiniteQuery(
        threadsQueryOptions(context.userId, id.value, "active"),
      );
    await ensureProjectRouteData(context, params.projectId);
  },
  component: page.project,
  ...projectRouteStates,
});

/** Where Apps' addresses land; its chunk loads the first time one opens. */
const launcherAddresses = () =>
  import("./features/plugins/launcher/launcher-addresses.js");

// Apps (wiki/plugin-screens-design.md, "Apps"): a tile per install.
const launcherRoute = createRoute({
  getParentRoute: () => productRoute,
  path: "/launcher",
  component: page.launcher,
});

// An app's tab. A tab the app does not have opens its first.
const launcherAppTabRoute = createRoute({
  getParentRoute: () => productRoute,
  path: "/launcher/$installId/$tab",
  beforeLoad: async ({ context, params }) => {
    const to = await (await launcherAddresses()).appTabRedirect(
      context.queryClient,
      params.installId,
      params.tab,
    );
    if (to !== undefined) throw redirect(to);
  },
  component: page.app,
});

// The old plugin addresses, `/plugins/<name>/<view>` and
// `/plugins/<name>/app`, open the app's tab when one install matches, else
// the launcher.
const pluginPageRoute = createRoute({
  getParentRoute: () => productRoute,
  path: "/plugins/$name/$id/$",
  beforeLoad: async ({ context, params }) => {
    throw redirect(
      await (await launcherAddresses()).pluginAddressRedirect(
        context.queryClient,
        params.name,
        params.id,
      ),
    );
  },
});

// Artifacts' pages, from the bundled Artifacts plugin. The settings context
// says whether the workspace has it on, so it is read before the page draws.
const artifactLibraryRoute = createRoute({
  getParentRoute: () => productRoute,
  path: "/artifacts",
  loader: ({ context }) =>
    context.queryClient.prefetchQuery(
      settingsContextQueryOptions(context.userId),
    ),
  component: page.artifactLibrary,
});

// Every artifact's shareable link; it opens for whoever may open it.
const libraryArtifactRoute = createRoute({
  getParentRoute: () => productRoute,
  path: "/artifacts/$artifactId",
  loader: ({ context }) =>
    context.queryClient.prefetchQuery(
      settingsContextQueryOptions(context.userId),
    ),
  component: page.libraryArtifact,
});

const MailFolderSearch = Schema.Literals(["inbox", "sent", "archive", "spam"]);

/**
 * `/mailbox`: the person's Mail. `folder`, `label` (a label's ID), or
 * `tag` (a project's `+tag`) picks the list, `q` searches it, and
 * `conversation` opens one conversation by its key, as the agents' mail
 * tools link to it.
 */
export const mailboxRoute = createRoute({
  getParentRoute: () => productRoute,
  path: "/mailbox",
  validateSearch: (
    search: Record<string, unknown>,
  ): {
    readonly folder?: "inbox" | "sent" | "archive" | "spam";
    readonly label?: string;
    readonly tag?: string;
    readonly q?: string;
    readonly conversation?: string;
  } => {
    const folder = Option.getOrUndefined(
      Schema.decodeUnknownOption(MailFolderSearch)(search.folder),
    );
    return {
      ...(folder === undefined || folder === "inbox" ? {} : { folder }),
      ...(typeof search.label === "string" &&
      /^mlb_[0-9a-f]{32}$/.test(search.label)
        ? { label: search.label }
        : {}),
      ...(typeof search.tag === "string" && /^[a-z0-9-]{1,31}$/.test(search.tag)
        ? { tag: search.tag }
        : {}),
      ...(typeof search.q === "string" &&
      search.q.trim() !== "" &&
      search.q.length <= 200
        ? { q: search.q }
        : {}),
      ...(typeof search.conversation === "string" &&
      search.conversation !== "" &&
      search.conversation.length <= 512
        ? { conversation: search.conversation }
        : {}),
    };
  },
  loader: ({ context }) =>
    context.queryClient.prefetchQuery(
      settingsContextQueryOptions(context.userId),
    ),
  component: page.mailbox,
});

const bugReportsRoute = createRoute({
  getParentRoute: () => productRoute,
  path: "/bug-reports",
  component: page.bugReports,
});

const bugReportRoute = createRoute({
  getParentRoute: () => productRoute,
  path: "/bug-reports/$reportId",
  component: page.bugReport,
});

const allBugReportsRoute = createRoute({
  getParentRoute: () => productRoute,
  path: "/bug-reports/all",
  component: page.allBugReports,
});

const allBugReportRoute = createRoute({
  getParentRoute: () => productRoute,
  path: "/bug-reports/all/$reportId",
  component: page.allBugReport,
});

const projectSettingsRoute = createRoute({
  getParentRoute: () => productRoute,
  path: "/projects/$projectId/settings",
  loader: async ({ context, params }) => {
    await ensureProjectRouteData(context, params.projectId);
  },
  component: page.projectSettings,
  ...projectRouteStates,
});

const projectSettingsSectionRoute = createRoute({
  getParentRoute: () => productRoute,
  path: "/projects/$projectId/settings/$section",
  // A missing project takes precedence over an unknown section.
  loader: async ({ context, params }) => {
    const id = await ensureProjectRouteData(context, params.projectId);
    if (!isProjectSettingsSection(params.section))
      throw notFound({
        data: {
          code: "PROJECT_SETTINGS_SECTION_NOT_FOUND",
          projectId: id,
          section: params.section,
        },
      });
  },
  component: page.projectSettings,
  ...projectRouteStates,
});

const newThreadRoute = createRoute({
  getParentRoute: () => productRoute,
  path: "/new",
  validateSearch: (search: Record<string, unknown>) => ({
    project: Option.getOrUndefined(
      Schema.decodeUnknownOption(ProjectId)(search.project),
    ),
    // Start as a plugin Thread type, `<plugin>/<type>`.
    // The server checks it when the Thread is created.
    ...(typeof search.type === "string" ? { type: search.type } : {}),
    // A prompt the composer starts with, such as onboarding's starter task.
    ...(typeof search.prompt === "string" && search.prompt.length <= 4_000
      ? { prompt: search.prompt }
      : {}),
  }),
  loader: ({ context }) =>
    context.queryClient.prefetchQuery(
      settingsContextQueryOptions(context.userId),
    ),
  component: page.newThread,
});

/**
 * A Space post's ID, as `@dx/api`'s `SPACE_POST_ID_PATTERN`, or a comment on
 * one (`commentLinkId`: the post's ID and the comment's hex).
 */
const SPACE_POST_LINK = /^pst_[0-9a-z]{26}(?:\.[0-9a-f]{32})?$/;

/**
 * Core's MCP sign-in callback lands on an integrations page with its
 * outcome in the URL; the page keeps it, and the URL drops it.
 */
const takeMcpOAuthReturnFromUrl = ({
  location,
  preload,
}: {
  readonly location: {
    readonly pathname: string;
    readonly searchStr: string;
    readonly hash: string;
  };
  readonly preload: boolean;
}) => {
  const href = takeMcpOAuthReturn(location, preload);
  if (href !== undefined) throw redirect({ href, replace: true });
};

/**
 * A channel's account is connected on Integrations & MCP. Links already
 * sent named Notifications: `?connect=<kind>` (a DM to an unlinked sender)
 * and `?linked=<kind>` (a sign-in's return). They go to the kind's card
 * there, every parameter kept.
 */
const channelLinkToIntegrations = ({
  params,
  location,
}: {
  readonly params: { readonly section: string };
  readonly location: { readonly searchStr: string; readonly hash: string };
}) => {
  if (params.section !== "notifications") return;
  const search = new URLSearchParams(location.searchStr);
  if (!search.has("connect") && !search.has("linked")) return;
  throw redirect({
    href: `/settings/integrations${location.searchStr}${location.hash === "" ? "" : `#${location.hash}`}`,
    replace: true,
  });
};

const seeOpenedThread = ({
  context,
  params,
  search,
}: {
  readonly context: RouterContext;
  readonly params: { readonly threadId: string };
  readonly search: { readonly thread?: string; readonly message?: string };
}) => {
  // A Space's page opens one of its threads beside the chat (`?thread=`):
  // that thread is open too. Opening another member's shared Thread
  // follows it; the module loads with the Thread page.
  for (const opened of [params.threadId, search.thread]) {
    const threadId = Schema.decodeUnknownOption(ThreadId)(opened);
    if (Option.isNone(threadId)) continue;
    openThreadSeen(context.queryClient, context.userId, threadId.value);
    void import("./features/threads/sharing/sharing-mutations.js").then(
      ({ followOpenedThread }) =>
        followOpenedThread(context.queryClient, context.userId, threadId.value),
    );
  }
  // A mention's link (`?message=pst_…`) opens a Space's chat at its post.
  openLinkedSpacePost(
    context.queryClient,
    context.userId,
    params.threadId,
    search.message,
  );
  const space = Schema.decodeUnknownOption(ThreadId)(params.threadId);
  // The Space remembers it, so it opens with it next time. Loaded only
  // here, so a page without `?thread=` does not load it first.
  const opened = Schema.decodeUnknownOption(ThreadId)(search.thread);
  if (Option.isSome(space) && Option.isSome(opened))
    void import("./features/spaces/space-layout.js").then(
      ({ rememberOpenedSpaceThread }) =>
        rememberOpenedSpaceThread(
          context.queryClient,
          context.userId,
          space.value,
          opened.value,
        ),
    );
};

const threadRoute = createRoute({
  getParentRoute: () => productRoute,
  path: "/threads/$threadId",
  // A Thread's public ID, `t-<uuid>` (its email address), opens the page at
  // its stored `thr_<uuid>`, so everything reading the URL (the sidebar's
  // active row, a Space's selection, caches) sees the one form. Anything
  // that is not a Thread ID stays as written for the usual not-found state.
  beforeLoad: async ({ location, params, preload, search }) => {
    const threadId = Schema.decodeUnknownOption(ThreadId)(params.threadId);
    if (Option.isSome(threadId) && threadId.value !== params.threadId)
      throw redirect({
        to: "/threads/$threadId",
        params: { threadId: threadId.value },
        search: location.search,
        hash: location.hash,
        state: location.state,
        replace: true,
      });
    // A comment's link, or a notification's artifact on a wide page,
    // belongs elsewhere (thread-link-redirect.ts).
    if (!mayRedirectThreadLink(search)) return;
    const { threadLinkRedirect } = await import(
      "./features/threads/thread-link-redirect.js"
    );
    const href = threadLinkRedirect({
      href: location.href,
      message: search.message,
      preload,
    });
    if (href !== undefined) throw redirect({ href, replace: true });
  },
  // `message` opens the Thread at a message, for example a mention or a
  // copied message link;
  // `artifact` is the artifact its Artifacts view shows; `sheet=artifact`
  // shows it full screen over the Thread (a phone), and `sheet=space-artifact`
  // one of a Space's own over the Space's page; in a Space, `thread`
  // opens one of the threads it started beside its chat.
  validateSearch: (
    search: Record<string, unknown>,
  ): {
    readonly message?: string;
    readonly artifact?: string;
    readonly sheet?: "artifact" | "space-artifact";
    readonly comments?: string;
    readonly comment?: string;
    /** In a Space, the thread it started that opens beside the chat. */
    readonly thread?: string;
  } => ({
    // A message to open at: a tagged message, a transcript row, or, in a
    // Space, a post (a mention's link).
    ...(isMessageLinkId(search.message) ||
    (typeof search.message === "string" && SPACE_POST_LINK.test(search.message))
      ? { message: search.message }
      : {}),
    // A Space's comments on one message (its Flue id), over the chat.
    ...(typeof search.comments === "string" &&
    /^[\w.-]{1,160}$/.test(search.comments)
      ? { comments: search.comments }
      : {}),
    ...Option.match(Schema.decodeUnknownOption(ThreadId)(search.thread), {
      onNone: () => ({}),
      onSome: (thread) => ({ thread }),
    }),
    // The comment an open Comments panel brings into view.
    ...(typeof search.comment === "string" &&
    /^mcm_[0-9a-f]{32}$/.test(search.comment)
      ? { comment: search.comment }
      : {}),
    ...(typeof search.artifact === "string" &&
    /^art_[0-9a-f]{32}$/.test(search.artifact)
      ? { artifact: search.artifact }
      : {}),
    ...(search.sheet === "artifact" || search.sheet === "space-artifact"
      ? { sheet: search.sheet }
      : {}),
  }),
  // Opening a Thread is seeing it: entering the route, or moving within it
  // from one Thread to the next. Not loading it: hovering a link preloads
  // the route, and the click that follows reuses that match unloaded.
  onEnter: seeOpenedThread,
  onStay: seeOpenedThread,
  // Hovering or pressing a Thread's link preloads this route, which starts
  // the reads its page waits on; navigating does too, without waiting.
  loader: ({ context, params }) => {
    const threadId = Schema.decodeUnknownOption(ThreadId)(params.threadId);
    if (Option.isSome(threadId))
      prefetchThreadOpen(context.queryClient, context.userId, threadId.value);
  },
  component: page.thread,
});

// A huddle link, /huddle/<workspace>/<code>: opens its thread or Space with
// the Join dialog showing. The code reads with or without hyphens, in any
// case. Signed out, sign-in comes first and returns here.
const huddleLinkRoute = createRoute({
  getParentRoute: () => productRoute,
  path: "/huddle/$workspace/$code",
  loader: async ({ context, params }) => {
    // Loaded here, so the app's first load carries no huddle endpoints.
    const { huddleLinkTargetQueryOptions } = await import(
      "./features/huddle/huddle-link-queries.js"
    );
    const [settings, target] = await Promise.all([
      HUDDLE_MOCK
        ? undefined
        : context.queryClient.ensureQueryData(
            settingsContextQueryOptions(context.userId),
          ),
      context.queryClient.ensureQueryData(
        huddleLinkTargetQueryOptions(params.workspace, params.code),
      ),
    ]);
    if (settings !== undefined && settings.huddle !== true)
      throw new HuddlesOffError();
    huddleJoinRequest.ask(target.threadId);
    throw redirect({
      to: "/threads/$threadId",
      params: { threadId: target.threadId },
      replace: true,
    });
  },
  pendingComponent: HuddleLinkPending,
  errorComponent: HuddleLinkError,
});

// A Thread's tree page lived at /threads/:id/tree; keep old links working.
const threadTreeRedirectRoute = createRoute({
  getParentRoute: () => productRoute,
  path: "/threads/$threadId/tree",
  beforeLoad: ({ params }) => {
    throw redirect({
      to: "/threads/$threadId",
      params: { threadId: params.threadId },
      replace: true,
    });
  },
});

const registeredSettingsSection = async (
  scope: "personal" | "workspace",
  section?: string,
) => {
  // The manifest carries every section's component; load it with the page.
  // A tab opened before a deploy cannot load the old chunk. Resolve nothing
  // then: the settings page's lazy route component needs the same chunk,
  // fails on it, and TanStack reloads the page once to pick up the new build.
  const settingsManifest = await import(
    "./features/settings/foundation-sections.js"
  ).then(
    (module) => module.settingsManifest,
    (error: unknown) => {
      if (isStaleChunkError(error)) return undefined;
      throw error;
    },
  );
  if (settingsManifest === undefined) return undefined;
  const result = resolveSettingsSection(settingsManifest, scope, section);
  if (!result.found) throw notFound({ data: result.error });
  return result.registration;
};

const workspaceSlug = (input: string) => {
  const result = Schema.decodeUnknownOption(WorkspaceSlug)(input);
  if (Option.isNone(result)) {
    throw notFound({
      data: {
        code: "INVALID_SETTINGS_SCOPE",
        field: "workspaceSlug",
      },
    });
  }
  return result.value;
};

/**
 * Loads the workspace a settings URL names. The server answers 403 or 404 for
 * a workspace the user cannot open (missing, not theirs, or a former name
 * another workspace has since taken); that renders the route's not-found
 * state. A former short name of the member's own workspace answers with the
 * current one (#1382): redirect there, keeping the rest of the path, the
 * query, and the hash. Other failures reach the settings page, which keeps
 * its retry state for them.
 */
const ensureWorkspaceRouteData = async (
  { queryClient, userId }: RouterContext,
  slug: WorkspaceSlug,
  location: ParsedLocation,
) => {
  const data = await queryClient
    .ensureQueryData(
      settingsContextQueryOptions(userId, {
        scope: "workspace",
        workspaceSlug: slug,
      }),
    )
    .catch((error: unknown) => {
      if (isMissingWorkspaceError(error))
        throw notFound({
          data: { code: "WORKSPACE_NOT_FOUND", workspaceSlug: slug },
        });
      return undefined;
    });
  const current = data?.workspace?.shortName;
  const prefix = `/workspaces/${slug}`;
  if (
    current !== undefined &&
    current !== slug &&
    location.href.startsWith(prefix)
  ) {
    queryClient.setQueryData(
      settingsContextQueryOptions(userId, {
        scope: "workspace",
        workspaceSlug: current,
      }).queryKey,
      data,
    );
    throw redirect({
      href: `/workspaces/${current}${location.href.slice(prefix.length)}`,
      replace: true,
    });
  }
  return slug;
};

const personalSettingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings",
  loader: () => registeredSettingsSection("personal"),
  component: settingsPage("PersonalSettingsRoot"),
  notFoundComponent: SettingsRouteNotFound,
});

// Instructions lived at /settings/advanced; keep old links working.
const personalAdvancedSettingsRedirectRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/advanced",
  beforeLoad: ({ location }) => {
    throw redirect({
      to: "/settings/$section",
      params: { section: "instructions" },
      state: location.state,
      replace: true,
    });
  },
});

const personalSettingsSectionRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/$section",
  // Core's MCP sign-in callback returns here with its outcome in the URL,
  // and a channel link sent before its card moved arrives at Notifications.
  beforeLoad: (route) => {
    channelLinkToIntegrations(route);
    takeMcpOAuthReturnFromUrl(route);
  },
  onLeave: forgetMcpOAuthReturn,
  loader: ({ params }) => registeredSettingsSection("personal", params.section),
  component: settingsPage("PersonalSettingsSection"),
  notFoundComponent: SettingsRouteNotFound,
});

const workspaceSettingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/workspaces/$workspaceSlug",
  // An unknown section takes precedence over a malformed slug.
  loader: async ({ context, location, params }) => {
    const registration = await registeredSettingsSection("workspace");
    return {
      registration,
      workspaceSlug: await ensureWorkspaceRouteData(
        context,
        workspaceSlug(params.workspaceSlug),
        location,
      ),
    };
  },
  component: settingsPage("WorkspaceSettingsRoot"),
  pendingComponent: SettingsRoutePending,
  notFoundComponent: SettingsRouteNotFound,
});

const workspaceSettingsEmptyRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/workspaces",
  loader: () => registeredSettingsSection("workspace"),
  component: settingsPage("WorkspaceSettingsEmptyRoot"),
  notFoundComponent: SettingsRouteNotFound,
});

const workspaceSettingsSectionRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/workspaces/$workspaceSlug/$section",
  // Core's MCP sign-in callback returns here with its outcome in the URL.
  beforeLoad: takeMcpOAuthReturnFromUrl,
  onLeave: forgetMcpOAuthReturn,
  loader: async ({ context, location, params }) => {
    const registration = await registeredSettingsSection(
      "workspace",
      params.section,
    );
    return {
      registration,
      workspaceSlug: await ensureWorkspaceRouteData(
        context,
        workspaceSlug(params.workspaceSlug),
        location,
      ),
    };
  },
  component: settingsPage("WorkspaceSettingsSection"),
  pendingComponent: SettingsRoutePending,
  notFoundComponent: SettingsRouteNotFound,
});

const joinWorkspaceRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/join/$token",
  // Provider redirects can return here with `?error=` before sign-in.
  validateSearch: validateSignInSearch,
  component: page.joinWorkspace,
});

// Confirm an account a plugin's sign-in proved, such as Slack: shown once,
// in the browser that pressed Connect.
const accountLinkRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/link-account/$token",
  component: page.accountLink,
});

const welcomeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/welcome",
  validateSearch: (
    search: Record<string, unknown>,
  ): { readonly step?: "model" | "code" } =>
    search.step === "model" || search.step === "code"
      ? { step: search.step }
      : {},
  loader: ({ context }) =>
    context.queryClient.prefetchQuery(
      settingsContextQueryOptions(context.userId),
    ),
  component: page.welcome,
});

// The browser half of signing in to a dx app (Mac app): hands the session
// to the app through its URL scheme. The page reads its own search, so
// a browser's first load carries none of it.
const nativeSignInRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/native-sign-in",
  component: lazyRouteComponent(
    () => import("./features/authentication/native-sign-in-route.js"),
    "NativeSignInRoute",
  ),
});

const threadTourRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/welcome/tour",
  component: page.threadTour,
});

// Signing in lands on the sign-in page with a session; continue to `next`,
// which safeNextPath limits to a same-origin path.
const signedInRedirect = ({ search }: { search: { next?: string } }) => {
  const next = safeNextPath(search.next) ?? "/";
  // react-doctor-disable-next-line react-doctor/clickjacking-redirect-risk
  throw redirect({
    href: next,
    replace: true,
    // A server route (the Portal sign-in) continues as a document load.
    ...(isServerPath(next) ? { reloadDocument: true } : {}),
  });
};

const signInRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/signin",
  validateSearch: validateSignInSearch,
  beforeLoad: signedInRedirect,
});

const signUpRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/signup",
  validateSearch: validateSignInSearch,
  beforeLoad: signedInRedirect,
});

const routeTree = rootRoute.addChildren([
  productRoute.addChildren([
    indexRoute,
    projectsRoute,
    projectRoute,
    projectSettingsRoute,
    projectSettingsSectionRoute,
    newThreadRoute,
    threadRoute,
    threadTreeRedirectRoute,
    huddleLinkRoute,
    artifactLibraryRoute,
    libraryArtifactRoute,
    mailboxRoute,
    bugReportsRoute,
    bugReportRoute,
    allBugReportsRoute,
    allBugReportRoute,
    launcherRoute,
    launcherAppTabRoute,
    pluginPageRoute,
  ]),
  personalSettingsRoute,
  personalAdvancedSettingsRedirectRoute,
  personalSettingsSectionRoute,
  workspaceSettingsEmptyRoute,
  workspaceSettingsRoute,
  workspaceSettingsSectionRoute,
  joinWorkspaceRoute,
  accountLinkRoute,
  welcomeRoute,
  threadTourRoute,
  nativeSignInRoute,
  signInRoute,
  signUpRoute,
  // A deployment's own pages beside Settings, such as Admin.
  ...registeredDeploymentRoutes(rootRoute),
]);

export const createAppRouter = (
  context: RouterContext,
  history?: RouterHistory,
) =>
  createRouter({
    routeTree,
    context,
    defaultPreload: "intent",
    scrollRestoration: ({ location }) =>
      !location.pathname.startsWith("/threads/"),
    ...(history === undefined ? {} : { history }),
  });

export type AppRouter = ReturnType<typeof createAppRouter>;

declare module "@tanstack/react-router" {
  interface Register {
    router: AppRouter;
  }
}
