import {
  type ProjectData,
  type ThreadChangesPath,
  type ThreadDetailData,
  ThreadFilesPath,
  type ThreadPaneFileTarget,
  type ThreadQueuedMessage,
} from "@dx/api";
import {
  PROJECTLESS_PROJECT_NAME,
  type ProjectId,
  ThreadId,
  type UserId,
} from "@dx/domain";
import {
  type FlueAgentSession,
  type UseFlueAgentResult,
  useFlueAgent,
} from "@flue/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  lazyRouteComponent,
  useLocation,
  useNavigate,
  useParams,
} from "@tanstack/react-router";
import { Schema } from "effect";
import { Eye } from "lucide-react";
import * as React from "react";
import { useAuthenticatedIdentity } from "../../shared/auth/auth-context.js";
import { DxLoading } from "../../shared/brand/dx-loading.js";
import {
  slowWakingExecutionEnvironmentMessage,
  wakingExecutionEnvironmentMessage,
} from "../../shared/execution-environment-copy.js";
import { useMountEffect } from "../../shared/hooks/use-mount-effect.js";
import { settingsNavigationState } from "../../shared/navigation/settings-return.js";
import { lazyComponent } from "../../shared/stale-chunk.js";
import {
  type ThreadArchiveController,
  useOptionalThreadArchive,
} from "../../shared/thread-archive.js";
import { Button } from "../../shared/ui/button.js";
import {
  MarkdownFileLinkContext,
  MarkdownImageSourceContext,
} from "../../shared/ui/markdown-file-link-context.js";
import { MarkdownRemarkContext } from "../../shared/ui/markdown-remark-context.js";
import { UnarchiveToContinue } from "../../shared/ui/unarchive-to-continue.js";
import {
  listedProject,
  projectQueryOptions,
} from "../projects/project-queries.js";
import { composerDefaultsQueryOptions } from "../settings/composer/composer-defaults-queries.js";
import {
  pluginOn,
  settingsContextQueryOptions,
} from "../settings/settings-context-queries.js";
import { AgentPanel, type AgentPanelOptions } from "./agent-panel.js";
import { ThreadScheduleHint } from "./automations/thread-schedule-hint.js";
import { ChangesPane } from "./changes/changes-pane.js";
import { useDictationSlot } from "./dictation/use-dictation.js";
import type { CenterFileTab } from "./files/file-tab.js";
import type { ThreadFileLocation } from "./files/files-panel.js";
import type { PendingAttachment } from "./image-attachments.js";
import type { MessageEditOptions } from "./message-edit-model.js";
import { editThreadMessageMutationOptions } from "./message-edit-mutations.js";
import { isMessageLinkId } from "./message-link.js";
import {
  deleteThreadMessageMutationOptions,
  editQueuedThreadMessageMutationOptions,
  refreshThreadQueuedMessages,
  threadQueuedMessagesKey,
  threadQueuedMessagesQueryOptions,
} from "./message-queue-queries.js";
import type { PluginPaneTab } from "./panes/pane-layout.js";
import {
  fileTargetKey,
  focusedTab,
  listPanes,
  locateTab,
  type PaneLayoutAction,
} from "./panes/pane-layout.js";
import {
  threadPaneLayoutQueryOptions,
  usePaneLayout,
  usePaneLayoutDispatch,
  usePaneLayoutReader,
} from "./panes/pane-layout-queries.js";
import type { PaneContents, PluginPaneMenuProps } from "./panes/pane-views.js";
import { useThreadLayoutMode } from "./panes/thread-layout-mode.js";
import { ThreadPageLayout } from "./panes/thread-page-layout.js";
import { ThreadPortalsPane } from "./portals/portals-pane-loader.js";
import {
  useThreadPresence,
  useThreadWorkspaceStatus,
} from "./realtime/realtime-provider.js";
import type { ComposerMentions } from "./sharing/chat-composer.js";
import { MessageAuthorsProvider } from "./sharing/message-authors.js";
import { ThreadMessageReactions } from "./sharing/message-reactions.js";
import { setConversationMode } from "./sharing/sharing-mutations.js";
import { threadMembersQueryOptions } from "./sharing/thread-chat-queries.js";
import { ShipOutcomeActions } from "./ship-outcome.js";
import { useThreadDraftValue } from "./thread-draft-queries.js";
import {
  type ThreadFileNavigation,
  ThreadFileNavigationContext,
} from "./thread-file-navigation.js";
import { ThreadHeader } from "./thread-header.js";
import { retryInitialThreadDispatch } from "./thread-mutations.js";
import {
  invalidateThreadQueries,
  pluginLinkRemarkQueryOptions,
  pluginUiQueryOptions,
  threadQueryOptions,
} from "./thread-queries.js";
import {
  ThreadPresentationContext,
  ThreadSessionRegistryContext,
} from "./thread-session-context.js";
import {
  createPendingSubmissionControl,
  createThreadAgentClient,
  initializeRetainedThread,
  isAuthorizationError,
  isDeletedThreadError,
  type OptimisticThreadCreation,
  type PendingSubmissionControl,
  type RetainedThread,
  type ThreadSessionRegistry,
} from "./thread-session-registry.js";
import type { TranscriptFocus } from "./thread-transcript.js";
import { ToolMediaSourceContext } from "./tool-output-media-model.js";
import { createTranscriptAccess } from "./transcript-access.js";
import {
  absolutePathFor,
  type FileReveal,
  resolveTranscriptFileLink,
  sandboxFileUrl,
  type ThreadFileTarget,
  transcriptMediaSource,
} from "./transcript-file-link.js";
import {
  type AgentSource,
  useFrameCoalescedAgentSource,
} from "./use-frame-coalesced-agent-session.js";
import { useThreadPresentation } from "./use-thread-presentation.js";

// The Artifacts view and its editor load when the view first opens, so the
// Thread page's first load stays the same size.
const ArtifactsView = lazyRouteComponent(
  () => import("../artifacts/artifacts-view.js"),
  "ArtifactsView",
);
const ArtifactSheet = lazyRouteComponent(
  () => import("../artifacts/artifact-sheet.js"),
  "ArtifactSheet",
);
// The Orb's disk and memory cards show only while it runs short.
const OrbNotices = lazyRouteComponent(
  () => import("./orb-notices.js"),
  "OrbNotices",
);
// An ask, such as an alert to acknowledge, shows only while one is open.
const AskNotices = lazyRouteComponent(
  () => import("./ask-notice.js"),
  "AskNotices",
);
/** A plugin's pane and its sandboxed frame load with the first pane shown. */
const PluginPane = lazyRouteComponent(
  () => import("./plugin-ui/plugin-pane.js"),
  "PluginPane",
);
const PluginPaneMenuItems = lazyRouteComponent(
  () => import("./plugin-ui/plugin-pane.js"),
  "PluginPaneMenuItems",
);
const PluginThreadUi = lazyRouteComponent(
  () => import("./plugin-ui/plugin-thread-ui.js"),
  "PluginThreadUi",
);
const PluginThreadTypeNotice = lazyRouteComponent(
  () => import("./plugin-ui/plugin-thread-ui.js"),
  "PluginThreadTypeNotice",
);
const loadingArtifacts = (
  <div className="thread-files-state" role="status">
    <span className="sr-only">Loading artifacts…</span>
  </div>
);

const filesPath = (path: ThreadChangesPath) => {
  try {
    return Schema.decodeUnknownSync(ThreadFilesPath)(path);
  } catch {
    return undefined;
  }
};

const useOptimisticThreadCreation = (
  registry: ThreadSessionRegistry | undefined,
  threadId: ThreadId,
) => {
  const subscribe = (listener: () => void) =>
    registry?.subscribeCreations(listener) ?? (() => {});
  const snapshot = () => registry?.creation(threadId);
  return React.useSyncExternalStore(subscribe, snapshot, snapshot);
};

const isThreadId = Schema.is(ThreadId);
const HISTORY_SETTLED = "history-settled";

/** History loaded, or failed: Flue retries a failure while `connecting`. */
const historySettledNow = (session: FlueAgentSession) => {
  const history = session.getSnapshot();
  return (
    history.historyReady ||
    history.status === "error" ||
    history.error !== undefined
  );
};

/**
 * Activates the Thread's retained session from its id alone, so history loads
 * alongside the Thread detail. True once history has loaded or failed, and
 * stays true while a refresh reloads it, so the open page never unmounts.
 * A revoked Thread is not activated; access granted again starts a new entry.
 * An embedded Thread stays live alongside the page's own.
 */
const useRetainedThread = (
  registry: ThreadSessionRegistry | undefined,
  threadId: ThreadId,
  authorized: boolean,
  embedded: boolean,
) => {
  const entry =
    authorized && isThreadId(threadId)
      ? registry?.prepare(threadId)
      : undefined;
  const subscribe = (listener: () => void) => {
    if (registry === undefined || entry === undefined) return () => {};
    const deactivate = registry.activate(entry, { alongside: embedded });
    const observe = () => {
      if (historySettledNow(entry.session))
        entry.presentation.set(HISTORY_SETTLED, true);
    };
    observe();
    const unsubscribe = entry.session.subscribe(() => {
      observe();
      listener();
    });
    return () => {
      unsubscribe();
      deactivate();
    };
  };
  const snapshot = () =>
    entry === undefined ||
    entry.presentation.get(HISTORY_SETTLED) === true ||
    historySettledNow(entry.session);
  const historySettled = React.useSyncExternalStore(
    subscribe,
    snapshot,
    snapshot,
  );
  return { entry, historySettled };
};

/** A pending state with nothing around it: the Thread's own page. */
const unframed = (state: React.ReactNode) => state;

export function ThreadWorkspace({
  Terminal,
  Desktop,
  threadId: shownThreadId,
  renderTitleBar,
  renderPending = unframed,
}: {
  readonly Terminal?: React.ComponentType<{
    readonly active?: boolean;
    readonly threadId: ThreadId;
    readonly onWorkspaceStatusChange?: (status?: string) => void;
  }>;
  readonly Desktop?: ThreadDesktopComponent;
  /**
   * Another Thread than the route's, shown inside its page, such as a
   * Space's child beside the Space's chat. The route's search parameters
   * (`message`, `sheet`) stay the route Thread's.
   */
  readonly threadId?: ThreadId;
  /** Replaces the title bar, such as a Space's tab strip. */
  readonly renderTitleBar?: ThreadTitleBarRenderer;
  /**
   * Frames the page while the Thread loads or cannot open, such as a
   * Space's tab strip above it, so the page around it stays.
   */
  readonly renderPending?: (state: React.ReactNode) => React.ReactNode;
}) {
  const route = useParams({ from: "/_product/threads/$threadId" });
  const threadId = shownThreadId ?? route.threadId;
  const embedded = shownThreadId !== undefined;
  const navigate = useNavigate();
  // A card's Open on a phone shows the artifact full screen over the Thread.
  const artifactSheet = useArtifactSheet() && !embedded;
  const dictationSlot = useDictationSlot();
  const returnTo = useLocation({ select: (location) => location.href });
  // A notification opens the Thread at a message; the URL keeps it only
  // until the transcript has scrolled there.
  const focusMessageId = useLocation({
    select: (location) => {
      if (embedded) return undefined;
      const message: unknown = location.search?.message;
      return isMessageLinkId(message) ? message : undefined;
    },
  });
  // Each navigation is its own request, so opening the same mention again
  // scrolls to it again.
  const focusRequestKey = useLocation({
    select: (location) =>
      location.state?.__TSR_key ?? location.state?.key ?? location.href,
  });
  const focus =
    focusMessageId === undefined
      ? undefined
      : { messageId: focusMessageId, requestKey: String(focusRequestKey) };
  const onFocusHandled = () =>
    void navigate({
      to: "/threads/$threadId",
      params: { threadId },
      // A Space keeps the thread open beside its chat.
      search: ({ thread }: { readonly thread?: string }) =>
        thread === undefined ? {} : { thread },
      replace: true,
    });
  const { identity } = useAuthenticatedIdentity();
  const queryClient = useQueryClient();
  const registry = React.useContext(ThreadSessionRegistryContext);
  const id = threadId as ThreadId;
  useThreadPresence(id);
  const workspaceStatus = useThreadWorkspaceStatus(id);
  // The page opens only once the server admitted the creation.
  const optimisticCreation = useOptimisticThreadCreation(registry, id);
  const threadQuery = useQuery(threadQueryOptions(identity.id, id));
  // The bundled Artifacts plugin: its full-screen sheet only while it is on.
  const artifactsOn = pluginOn(
    useQuery(settingsContextQueryOptions(identity.id)).data,
    "artifacts",
  );
  // A member of a shared Thread cannot read the owner's Project, and nobody
  // reads a deleted one; the Thread detail carries its name instead.
  const sharedWithMe =
    threadQuery.data?.access !== undefined &&
    threadQuery.data.access !== "owner";
  const projectDeleted = threadQuery.data?.projectDeleted === true;
  const projectUnreadable = sharedWithMe || projectDeleted;
  const projectQuery = useQuery({
    ...projectQueryOptions(
      identity.id,
      threadQuery.data?.projectId as ProjectId,
    ),
    enabled: threadQuery.data !== undefined && !projectUnreadable,
    placeholderData: () =>
      threadQuery.data?.projectId === undefined
        ? undefined
        : listedProject(
            queryClient,
            identity.id,
            threadQuery.data.projectId as ProjectId,
          ),
  });
  // A Thread created in this browser knows its Project's name and scope, so
  // it opens without waiting for the Project (a hidden one for No Project).
  const project: ThreadProject | undefined = projectUnreadable
    ? {
        name:
          threadQuery.data?.projectName ??
          (projectDeleted ? "Deleted project" : "Shared project"),
      }
    : (projectQuery.data ??
      (optimisticCreation === undefined
        ? undefined
        : {
            name: optimisticCreation.project?.name ?? PROJECTLESS_PROJECT_NAME,
            workspaceId: optimisticCreation.project?.workspaceId,
          }));
  const projectError = projectUnreadable ? null : projectQuery.error;
  const error =
    [threadQuery.error, projectError].find(isAuthorizationError) ??
    threadQuery.error ??
    projectError;
  const retained = useRetainedThread(
    registry,
    id,
    !isAuthorizationError(error),
    embedded,
  );
  // The saved panes load with the Thread, so the page opens in its layout
  // instead of rebuilding from the default one.
  const layoutQuery = useQuery({
    ...threadPaneLayoutQueryOptions(identity.id, id),
    enabled: !isAuthorizationError(error),
  });
  // A Thread created in this browser has no saved layout yet to wait for.
  const layoutSettled =
    layoutQuery.data !== undefined ||
    layoutQuery.isError ||
    optimisticCreation !== undefined;
  const retry = () => {
    if (threadQuery.data === undefined || threadQuery.error !== null)
      void threadQuery.refetch();
    if (threadQuery.data !== undefined && !projectUnreadable)
      void projectQuery.refetch();
  };

  const metadataReady =
    threadQuery.data !== undefined &&
    project !== undefined &&
    !isAuthorizationError(error);
  // A Thread created here shows its first message without waiting for history.
  const historyReady =
    retained.historySettled || optimisticCreation !== undefined;
  if (
    threadQuery.data === undefined ||
    project === undefined ||
    isAuthorizationError(error) ||
    !historyReady ||
    !layoutSettled
  ) {
    if (isDeletedThreadError(error))
      return renderPending(
        <div className="fatal-state">
          <strong>Thread deleted</strong>
          <span>
            This Thread, its conversation, and its sandbox were permanently
            deleted.
          </span>
        </div>,
      );
    if (error && !metadataReady)
      return renderPending(
        <div className="fatal-state">
          <strong>Thread unavailable</strong>
          <span>
            {error instanceof Error
              ? error.message
              : "The thread could not load."}
          </span>
          <Button size="sm" variant="outline" onClick={retry}>
            Retry
          </Button>
        </div>,
      );
    return renderPending(<DxLoading label="Loading thread…" variant="pane" />);
  }
  const thread = threadQuery.data;
  return (
    <>
      <ThreadSession
        key={threadQuery.data.id}
        retained={retained.entry}
        thread={threadQuery.data}
        project={project}
        refreshError={
          error === null
            ? undefined
            : error instanceof Error
              ? error.message
              : "Thread metadata could not be refreshed."
        }
        onRefreshRetry={retry}
        optimisticCreation={optimisticCreation}
        onInitialSubmissionObserved={(submissionId) =>
          registry?.completeCreation(id, submissionId)
        }
        workspaceStatus={
          workspaceStatus === "waking"
            ? wakingExecutionEnvironmentMessage
            : workspaceStatus === "waking-slow"
              ? slowWakingExecutionEnvironmentMessage
              : undefined
        }
        onOpenModelRouting={(destination) =>
          void navigate({
            href: destination,
            state: settingsNavigationState(returnTo),
          })
        }
        {...(focus === undefined ? {} : { focus, onFocusHandled })}
        Terminal={Terminal}
        Desktop={Desktop}
        renderTitleBar={renderTitleBar}
      />
      {artifactSheet && artifactsOn ? (
        <React.Suspense fallback={null}>
          <ArtifactSheet
            threadId={thread.id}
            dictation={dictationSlot}
            readOnly={
              thread.access === "view" || thread.lifecycleState === "archived"
            }
          />
        </React.Suspense>
      ) : null}
    </>
  );
}

function ThreadRefreshError({
  message,
  onRetry,
}: {
  readonly message?: string;
  readonly onRetry?: () => void;
}) {
  if (message === undefined || onRetry === undefined) return null;
  return (
    <div className="thread-refresh-error" role="alert">
      <span>{message} Showing the last loaded Thread metadata.</span>
      <Button size="xs" variant="outline" onClick={onRetry}>
        Retry
      </Button>
    </div>
  );
}

function OpenThreadFilePane({
  active,
  file,
  threadId,
  onDirtyChange,
  onShowInFiles,
}: {
  readonly active: boolean;
  readonly file: CenterFileTab;
  readonly threadId: ThreadId;
  readonly onDirtyChange: (dirty: boolean) => void;
  readonly onShowInFiles: () => void;
}) {
  const { identity } = useAuthenticatedIdentity();
  const composer = useQuery(composerDefaultsQueryOptions(identity.id));
  return (
    <section
      className="thread-file-center-panel"
      aria-label={`File ${file.path}`}
    >
      <React.Suspense fallback={null}>
        <CenterFilePane
          active={active}
          autosave={composer.data?.autosaveFiles === true}
          file={file}
          threadId={threadId}
          onDirtyChange={onDirtyChange}
          onShowInFiles={onShowInFiles}
        />
      </React.Suspense>
    </section>
  );
}

/** What a Thread page needs of its Project. */
type ThreadProject = Pick<ProjectData, "name"> &
  Partial<Pick<ProjectData, "workspaceId" | "repository">>;

/** The Thread's remote desktop viewer, composed by the router. */
type ThreadDesktopComponent = React.ComponentType<{
  readonly active?: boolean;
  readonly threadId: ThreadId;
}>;

/** The Preview tool: absent without a Portal domain, else the Portals pane. */
const previewTool = (
  thread: ThreadDetailData,
  portalDomain: string | undefined,
) =>
  portalDomain === undefined
    ? undefined
    : (active: boolean) => (
        <React.Suspense
          fallback={<div className="thread-portals-pane" aria-busy="true" />}
        >
          <ThreadPortalsPane active={active} threadId={thread.id} />
        </React.Suspense>
      );

/** The Desktop tool; absent when the router gives none. */
const desktopTool = (
  thread: ThreadDetailData,
  Desktop: ThreadDesktopComponent | undefined,
) =>
  Desktop === undefined
    ? undefined
    : (active: boolean) => <Desktop active={active} threadId={thread.id} />;

type ThreadSessionProps = {
  readonly thread: ThreadDetailData;
  /** Already activated by the page that loaded it. */
  readonly retained?: RetainedThread;
  readonly project: ThreadProject;
  readonly refreshError?: string;
  readonly onRefreshRetry?: () => void;
  readonly optimisticCreation?: OptimisticThreadCreation;
  readonly onInitialSubmissionObserved?: (submissionId: string) => void;
  readonly workspaceStatus?: string;
  readonly onOpenModelRouting?: (destination: string) => void;
  /** Open the transcript at this message (`?message=`), as a notification links. */
  readonly focus?: TranscriptFocus;
  readonly onFocusHandled?: () => void;
  readonly Terminal?: React.ComponentType<{
    readonly active?: boolean;
    readonly threadId: ThreadId;
    readonly onWorkspaceStatusChange?: (status?: string) => void;
  }>;
  readonly Desktop?: ThreadDesktopComponent;
  readonly renderTitleBar?: ThreadTitleBarRenderer;
};

/**
 * What a page that draws its own title bar gets: the Thread, its More
 * Actions menu, and the Views button when the layout has panes.
 */
export interface ThreadTitleBarParts {
  readonly thread: ThreadDetailData;
  /**
   * The Thread's More Actions, listing what a phone's title bar moves
   * there, since such a bar has no room for the title bar's controls.
   */
  readonly menu: () => React.ReactNode;
  readonly views: React.ReactNode;
  readonly stacked: boolean;
}

export type ThreadTitleBarRenderer = (
  parts: ThreadTitleBarParts,
) => React.ReactNode;

export function ThreadSession(props: ThreadSessionProps) {
  const registry = React.useContext(ThreadSessionRegistryContext);
  const { identity } = useAuthenticatedIdentity();
  return (
    <MessageAuthorsProvider thread={props.thread} viewerId={identity.id}>
      {registry === undefined ? (
        <RouteScopedThreadSession {...props} />
      ) : (
        <RetainedThreadSession registry={registry} {...props} />
      )}
    </MessageAuthorsProvider>
  );
}

/**
 * What `@` does in the composer: in a shared Thread it tags members or the
 * agent; in the owner's private Thread it offers Share. Viewers cannot send.
 */
function useComposerMentions(
  thread: ThreadDetailData,
  viewerId: UserId,
  openShare: () => void,
): ComposerMentions | undefined {
  const queryClient = useQueryClient();
  const access = thread.access ?? "owner";
  const shared = thread.sharing !== undefined;
  const membersQuery = useQuery({
    ...threadMembersQueryOptions(viewerId, thread.id),
    enabled: shared,
  });
  const members = membersQuery.data;
  const conversationMode = thread.conversationMode ?? "agent";
  const threadId = thread.id;
  if (access === "view") return undefined;
  if (shared)
    return {
      mode: "members",
      members: members ?? [],
      viewerId,
      conversationMode,
      onSent: (mode) =>
        setConversationMode(queryClient, viewerId, threadId, mode),
    };
  return access === "owner"
    ? { mode: "share", onOpenShare: openShare }
    : undefined;
}

/** How often the queue is read while the agent works and the tab shows. */
const QUEUED_MESSAGES_REFRESH_MS = 3_000;

/**
 * Editing and deleting the viewer's messages, in ordinary Threads the viewer
 * can write to: a Space's posts edit in place, and archived Threads and
 * viewers send nothing. While the agent works, the viewer's own messages
 * that wait for it are read too, so ones sent from another tab or device
 * show and can be changed before the agent reads them.
 */
function useMessageEdit(
  thread: ThreadDetailData,
  viewerId: UserId,
): MessageEditOptions | undefined {
  const queryClient = useQueryClient();
  const offered =
    thread.kind !== "space" &&
    thread.lifecycleState === "active" &&
    thread.access !== "view";
  const working = offered && thread.activityStatus === "working";
  // Read again every few seconds while the agent works and the tab shows,
  // so a message queued, edited, or deleted on another device shows here.
  const queued = useQuery({
    ...threadQueuedMessagesQueryOptions(viewerId, thread.id),
    enabled: working,
    refetchInterval: working ? QUEUED_MESSAGES_REFRESH_MS : false,
  });
  const edit = useMutation(
    editThreadMessageMutationOptions(viewerId, thread.id),
  );
  const editQueued = useMutation(
    editQueuedThreadMessageMutationOptions(viewerId, thread.id),
  );
  const remove = useMutation(
    deleteThreadMessageMutationOptions(viewerId, thread.id),
  );
  if (!offered) return undefined;
  return {
    viewerId,
    send: edit.mutateAsync,
    editQueued: editQueued.mutateAsync,
    remove: remove.mutateAsync,
    pending: edit.isPending || editQueued.isPending,
    removing: remove.isPending,
    ...(working && queued.data !== undefined
      ? { queuedMessages: queued.data }
      : {}),
    updateQueued: (update) =>
      queryClient.setQueryData(
        threadQueuedMessagesKey(viewerId, thread.id),
        (current: ReadonlyArray<ThreadQueuedMessage> | undefined) =>
          update(current ?? []),
      ),
    onQueueChanged: () =>
      void refreshThreadQueuedMessages(queryClient, viewerId, thread.id),
  };
}

/** Viewers of a shared Thread get a notice instead of the composer. */
const sharedAgentPanelProps = (thread: ThreadDetailData) => {
  const access = thread.access ?? "owner";
  if (access === "owner") return {};
  const ownerName =
    thread.participants?.find(({ owner }) => owner)?.name ?? "the owner";
  return access === "view"
    ? {
        onOpenModelRouting: undefined,
        readOnlyNotice: (
          <>
            {/* Why a plugin-typed Thread shows only its chat here. */}
            {thread.pluginThreadType === undefined ? null : (
              <React.Suspense fallback={null}>
                <PluginThreadTypeNotice threadId={thread.id} />
              </React.Suspense>
            )}
            <div className="shared-composer-notice" role="note">
              <Eye aria-hidden="true" />
              You can view this thread. Ask {ownerName} for Contribute access to
              send messages.
            </div>
          </>
        ),
      }
    : { onOpenModelRouting: undefined };
};

/**
 * In the composer's place while the Thread is archived: Unarchive to
 * Continue, as an archived Space shows. Its owner restores it there; others
 * see it disabled. A Thread kept from a deleted project, or whose unused
 * Orb dx removed, stays archived, and the notice above says why.
 */
function archivedComposer(
  thread: ThreadDetailData,
  archive: ThreadArchiveController | undefined,
) {
  if (
    thread.lifecycleState !== "archived" ||
    thread.projectDeleted === true ||
    thread.archiveLocked !== undefined
  )
    return undefined;
  const own = (thread.access ?? "owner") === "owner";
  return (
    <UnarchiveToContinue
      pending={
        archive?.pendingThreadId === thread.id &&
        archive.pendingArchived === false
      }
      onUnarchive={
        own && archive !== undefined
          ? () => archive.setArchived(thread.id, false)
          : undefined
      }
    />
  );
}

function RouteScopedThreadSession(props: ThreadSessionProps) {
  const client = createThreadAgentClient(
    props.thread.agentUrl,
    () => props.thread.agentInitialization,
  );
  const agent = useFlueAgent({ client, live: "sse" });
  return <ThreadSessionContent {...props} agentSource={{ agent }} />;
}

function RetainedThreadSession({
  registry,
  ...props
}: ThreadSessionProps & { readonly registry: ThreadSessionRegistry }) {
  const [entry] = React.useState(() =>
    initializeRetainedThread(
      props.retained ??
        registry.prepare(props.thread.id, props.thread.agentUrl),
      props.thread.agentInitialization,
    ),
  );
  useMountEffect(() =>
    props.retained === undefined ? registry.activate(entry) : undefined,
  );
  const subscribe = (listener: () => void) => {
    entry.presentationListeners.add(listener);
    return () => entry.presentationListeners.delete(listener);
  };
  const disposed = React.useSyncExternalStore(
    subscribe,
    () => entry.disposed,
    () => entry.disposed,
  );
  if (disposed)
    return (
      <div className="fatal-state" role="alert">
        Thread unavailable
      </div>
    );
  return (
    <ThreadPresentationContext value={entry}>
      <RetainedThreadSessionContent {...props} />
    </ThreadPresentationContext>
  );
}

/**
 * The Files tree and an open file's pane, loaded when a person opens one:
 * the Thread page's first paint shows the transcript.
 */
const ThreadFilesPanel = lazyComponent(() =>
  import("./files/files-panel.js").then(({ ThreadFilesPanel: Panel }) => ({
    default: Panel,
  })),
);
const CenterFilePane = lazyComponent(() =>
  import("./files/center-file-pane.js").then(({ CenterFilePane: Pane }) => ({
    default: Pane,
  })),
);

/** The composer's model picker, loaded after the Thread's first paint. */
const ThreadModelControl = lazyComponent(() =>
  import("./thread-model-control.js").then(
    ({ ThreadModelControl: Control }) => ({
      default: Control,
    }),
  ),
);

/**
 * The owner changes an active Thread's model from its composer. A Space's
 * model is set in Settings, and other people send on the owner's model.
 */
const canChangeModel = (thread: ThreadDetailData) =>
  (thread.access === undefined || thread.access === "owner") &&
  thread.lifecycleState === "active" &&
  thread.kind !== "space" &&
  thread.projectDeleted !== true &&
  thread.archiveLocked === undefined;

function RetainedThreadSessionContent(props: ThreadSessionProps) {
  const entry = React.useContext(ThreadPresentationContext);
  if (entry === undefined)
    throw new Error("Missing retained Thread capability.");
  return (
    <ThreadSessionContent {...props} agentSource={{ session: entry.session }} />
  );
}

/**
 * The retained session is subscribed here, below the page, so Flue stream
 * chunks re-render only the agent panel, not the layout, Changes, or Files,
 * and at most once per frame however many chunks a network batch delivers.
 */
type ThreadAgentSource =
  | { readonly session: FlueAgentSession }
  | { readonly agent: UseFlueAgentResult };
type ThreadAgentPanelProps = AgentPanelOptions & {
  readonly source: ThreadAgentSource;
};

function ThreadAgentPanel({ source, ...props }: ThreadAgentPanelProps) {
  return "session" in source ? (
    <SessionAgentPanel session={source.session} {...props} />
  ) : (
    <AgentPanel agent={source.agent} {...props} />
  );
}

function SessionAgentPanel({
  session,
  ...props
}: Omit<ThreadAgentPanelProps, "source"> & {
  readonly session: FlueAgentSession;
}) {
  const source = useFrameCoalescedAgentSource(session);
  return <AgentPanel source={source} {...props} />;
}

/** A retained Thread's pending images and submission state, for its panel. */
function useRetainedImageProps() {
  const retainedThread = React.useContext(ThreadPresentationContext);
  const [images, setImages] = useThreadPresentation<
    ReadonlyArray<PendingAttachment>
  >("pending-images", () => []);
  const [submissionPending, setSubmissionPending] = useThreadPresentation(
    "submission-pending",
    false,
  );
  const [submissionControl] = useThreadPresentation<PendingSubmissionControl>(
    "submission-control",
    createPendingSubmissionControl,
  );
  return retainedThread === undefined
    ? {}
    : {
        imageCollection: retainedThread.images,
        images,
        onImagesChange: setImages,
        submissionPending,
        submissionControl,
        onSubmissionPendingChange: setSubmissionPending,
      };
}

/** Lines to highlight in an open file, bumped each time it is opened again. */
interface FileReveals {
  readonly reveal: FileReveal;
  readonly sequence: number;
}

/**
 * The open files' ephemeral state (what to reveal, unsaved edits) and the
 * transcript's file links that open them. The tabs themselves live in the
 * persisted pane layout. Context values stay stable: a new value re-renders
 * every transcript Markdown consumer, bypassing their memoization.
 */
function useFileTabs(
  threadId: ThreadId,
  dispatch: (action: PaneLayoutAction) => void,
) {
  const [reveals, setReveals] = React.useState<
    ReadonlyMap<string, FileReveals>
  >(() => new Map());
  const [dirtyTabs, setDirtyTabs] = React.useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const openTarget = (target: ThreadFileTarget, reveal?: FileReveal) => {
    const id = `file:${fileTargetKey(target)}`;
    if (reveal !== undefined)
      setReveals((current) => {
        const next = new Map(current);
        next.set(id, {
          reveal,
          sequence: (current.get(id)?.sequence ?? 0) + 1,
        });
        return next;
      });
    React.startTransition(() => dispatch({ type: "open-file", target }));
  };
  const openFile = (location: ThreadFileLocation) =>
    openTarget({ kind: "workspace", ...location });
  const setDirty = (id: string, dirty: boolean) =>
    setDirtyTabs((current) => {
      if (current.has(id) === dirty) return current;
      const next = new Set(current);
      if (dirty) next.add(id);
      else next.delete(id);
      return next;
    });
  const fileDownloadUrl = (target: ThreadFileTarget) => {
    const absolute = absolutePathFor(target);
    return absolute === undefined
      ? undefined
      : sandboxFileUrl(threadId, absolute, true);
  };
  const fileNavigation: ThreadFileNavigation = {
    open: openTarget,
    downloadUrl: fileDownloadUrl,
  };
  const resolveFileLink = (href: string) => {
    const resolved = resolveTranscriptFileLink(href);
    if (resolved === undefined) return undefined;
    const downloadUrl = fileDownloadUrl(resolved.target);
    return {
      open: () =>
        openTarget(
          resolved.target,
          resolved.lines === undefined
            ? undefined
            : { kind: "lines", lines: resolved.lines },
        ),
      ...(downloadUrl === undefined ? {} : { downloadUrl }),
    };
  };
  const resolveMediaSource = (src: string) =>
    transcriptMediaSource(threadId, src);
  const renderFile = (target: ThreadPaneFileTarget, active: boolean) => {
    const id = `file:${fileTargetKey(target)}`;
    const revealed = reveals.get(id);
    const file: CenterFileTab = {
      ...target,
      dirty: dirtyTabs.has(id),
      ...(revealed === undefined
        ? {}
        : { reveal: revealed.reveal, revealSequence: revealed.sequence }),
    };
    return (
      <OpenThreadFilePane
        active={active}
        file={file}
        threadId={threadId}
        onDirtyChange={(dirty) => setDirty(id, dirty)}
        onShowInFiles={() => dispatch({ type: "open-view", view: "files" })}
      />
    );
  };
  return {
    openFile,
    dirtyTabs,
    renderFile,
    fileNavigation,
    resolveFileLink,
    resolveMediaSource,
  };
}

/**
 * The Files view. It subscribes to the layout itself, so highlighting the
 * shown file re-renders the tree and not the page.
 */
function FilesView({
  active,
  threadId,
  projectName,
  onOpenFile,
}: {
  readonly active: boolean;
  readonly threadId: ThreadId;
  readonly projectName: string;
  readonly onOpenFile: (location: ThreadFileLocation) => void;
}) {
  const { layout } = usePaneLayout(threadId);
  // The shown file: the focused pane's, else the first pane showing one.
  const shown =
    layout === undefined
      ? undefined
      : [
          focusedTab(layout),
          ...listPanes(layout).map((pane) => pane.tabs[pane.active]),
        ].find((tab) => tab?.kind === "file");
  const selectedFile =
    shown?.kind === "file" && shown.target.kind === "workspace"
      ? { worktree: shown.target.worktree, path: shown.target.path }
      : undefined;
  return (
    <React.Suspense fallback={null}>
      <ThreadFilesPanel
        active={active}
        threadId={threadId}
        projectName={projectName}
        selectedFile={selectedFile}
        onOpenFile={onOpenFile}
        // Only the owner and contributors see Files.
        canWrite
      />
    </React.Suspense>
  );
}

/** Each view's content, shared by the stacked and pane layouts. */
/** Whether a card asked for the artifact full screen, on a stacked page. */
const useArtifactSheet = () => {
  const requested = useLocation({
    select: (location) => location.search?.sheet === "artifact",
  });
  const { stacked } = useThreadLayoutMode();
  return requested && stacked;
};

/** The Artifacts tab; while the sheet shows the artifact, only a note. */
function ArtifactsTab({
  threadId,
  active,
  readOnly,
}: {
  readonly threadId: ThreadId;
  readonly active: boolean;
  readonly readOnly: boolean;
}) {
  const dictation = useDictationSlot();
  // One editor per artifact on a page.
  if (useArtifactSheet())
    return (
      <div className="thread-files-state" role="note">
        The artifact is open full screen.
      </div>
    );
  return (
    <React.Suspense fallback={loadingArtifacts}>
      <ArtifactsView
        threadId={threadId}
        active={active}
        readOnly={readOnly}
        dictation={dictation}
      />
    </React.Suspense>
  );
}

function usePaneViewContents({
  thread,
  project,
  Terminal,
  Desktop,
  portalDomain,
  artifactsOn,
  onReviewPrompt,
  onWorkspaceStatusChange,
  openFile,
}: {
  readonly thread: ThreadDetailData;
  readonly project: ThreadProject;
  readonly Terminal: ThreadSessionProps["Terminal"];
  readonly Desktop: ThreadDesktopComponent | undefined;
  readonly portalDomain: string | undefined;
  /** The bundled Artifacts plugin is on: its panel is one of the views. */
  readonly artifactsOn: boolean;
  readonly onReviewPrompt: React.ComponentProps<
    typeof ChangesPane
  >["onReviewPrompt"];
  readonly onWorkspaceStatusChange: (status?: string) => void;
  readonly openFile: (location: ThreadFileLocation) => void;
}): PaneContents["views"] {
  const [fileNavigationError, setFileNavigationError] =
    React.useState<string>();
  // A View-only member sees the Changes file list and no view of the Orb:
  // its files, Terminal, Portals, and Desktop can hold secrets.
  const orbVisible = thread.access !== "view";
  const terminal =
    Terminal === undefined
      ? undefined
      : (active: boolean) => (
          <Terminal
            active={active}
            threadId={thread.id}
            onWorkspaceStatusChange={onWorkspaceStatusChange}
          />
        );
  const portal = previewTool(thread, portalDomain);
  const desktop = desktopTool(thread, Desktop);
  const changes = (
    <>
      {fileNavigationError === undefined ? null : (
        <div className="thread-files-state" role="alert">
          {fileNavigationError}
        </div>
      )}
      <ChangesPane
        threadId={thread.id}
        projectName={project.name}
        onReviewPrompt={onReviewPrompt}
        contentsHidden={!orbVisible}
        onOpenFile={(worktree, path, worktreeLabel) => {
          const validated = filesPath(path);
          if (validated === undefined) {
            setFileNavigationError("This changed path cannot be opened.");
            return;
          }
          setFileNavigationError(undefined);
          openFile({
            worktree,
            ...(worktreeLabel === undefined ? {} : { worktreeLabel }),
            path: validated,
          });
        }}
      />
    </>
  );
  const files = (active: boolean) => (
    <FilesView
      active={active}
      threadId={thread.id}
      projectName={project.name}
      onOpenFile={openFile}
    />
  );
  const artifacts = artifactsOn
    ? {
        artifacts: (active: boolean) => (
          <ArtifactsTab
            threadId={thread.id}
            active={active}
            readOnly={
              thread.access === "view" || thread.lifecycleState === "archived"
            }
          />
        ),
      }
    : {};
  if (!orbVisible) return { changes, ...artifacts };
  return {
    changes,
    files,
    ...artifacts,
    ...(terminal === undefined ? {} : { terminal }),
    ...(portal === undefined ? {} : { portal }),
    ...(desktop === undefined ? {} : { desktop }),
  };
}

/**
 * What shows above the composer: the person's open asks in this Thread,
 * for everyone an ask names, archived or not; then, for contributors to a
 * live Thread, the Orb's notices, plugin UI, and Ship outcomes.
 */
function threadComposerNotice(
  thread: ThreadSessionProps["thread"],
  project: ThreadProject,
  onOpenTerminal: (() => void) | undefined,
) {
  const orb = orbComposerNotice(thread, project, onOpenTerminal);
  return (
    send: (message: string) => void,
    source: AgentSource<UseFlueAgentResult>,
  ) => (
    <React.Fragment key={thread.id}>
      <React.Suspense fallback={null}>
        <AskNotices threadId={thread.id} />
      </React.Suspense>
      {orb?.(send, source)}
    </React.Fragment>
  );
}

/**
 * Process names, commands, and folders are Terminal-level detail:
 * contributors only. So are a Ship or Push to Branch run's outcomes.
 */
function orbComposerNotice(
  thread: ThreadSessionProps["thread"],
  project: ThreadProject,
  onOpenTerminal: (() => void) | undefined,
) {
  if (thread.lifecycleState === "archived" || thread.access === "view")
    return undefined;
  const ready = thread.executionWorkspace.ready;
  return (
    send: (message: string) => void,
    source: AgentSource<UseFlueAgentResult>,
  ) => (
    <React.Fragment>
      {/* A runner's disk and memory are its owner's machine's, not an Orb's
          for the agent to free. */}
      {ready && thread.runner === undefined ? (
        <React.Suspense fallback={null}>
          <OrbNotices
            threadId={thread.id}
            onAskAgent={send}
            onOpenTerminal={onOpenTerminal}
          />
        </React.Suspense>
      ) : null}
      <React.Suspense fallback={null}>
        <PluginThreadUi
          threadId={thread.id}
          isOwner={thread.access === undefined || thread.access === "owner"}
          onSend={send}
        />
      </React.Suspense>
      <ShipOutcomeActions
        threadId={thread.id}
        source={source}
        canArchive={thread.access === undefined || thread.access === "owner"}
        repositoryUrl={project.repository?.webUrl}
      />
    </React.Fragment>
  );
}

const NO_VIEWS: PaneContents["views"] = {};

function ThreadSessionContent({
  thread,
  project,
  refreshError,
  onRefreshRetry,
  optimisticCreation,
  onInitialSubmissionObserved,
  workspaceStatus: realtimeWorkspaceStatus,
  onOpenModelRouting,
  focus,
  onFocusHandled,
  Terminal: OrbTerminal,
  Desktop: OrbDesktop,
  renderTitleBar,
  agentSource,
}: ThreadSessionProps & {
  readonly agentSource: ThreadAgentSource;
}) {
  const { identity } = useAuthenticatedIdentity();
  // A Thread on someone's own machine (a runner) opens its Terminal, confined
  // to its sandbox and folder, and its Desktop, the whole machine's screen,
  // for its owner only; a Linux runner has no Desktop.
  const runnerOwner = (thread.access ?? "owner") === "owner";
  const Terminal =
    thread.runner === undefined || runnerOwner ? OrbTerminal : undefined;
  const Desktop =
    thread.runner === undefined || (runnerOwner && thread.runner.os !== "linux")
      ? OrbDesktop
      : undefined;
  const archived = thread.lifecycleState === "archived";
  const archive = useOptionalThreadArchive();
  // An archived Thread keeps only the plugin tabs whose views its plugins
  // still list; the others leave the strip until the Thread is restored.
  // Until the list loads, no plugin tab shows.
  const keptPluginViews = useQuery({
    ...pluginUiQueryOptions(thread.id),
    enabled: archived,
    select: (data) =>
      new Set(
        (data.dataViews ?? []).map(({ plugin, view }) => `${plugin}/${view}`),
      ),
  }).data;
  // A card's Open on a phone shows the artifact full screen over the Thread.
  const queryClient = useQueryClient();
  const [shareOpen, setShareOpen] = React.useState(false);
  const openShare = () => setShareOpen(true);
  const mentions = useComposerMentions(thread, identity.id, openShare);
  const messageEdit = useMessageEdit(thread, identity.id);
  const [transcriptAccess] = React.useState(createTranscriptAccess);
  const dispatch = usePaneLayoutDispatch(thread.id);
  const readLayout = usePaneLayoutReader(thread.id);
  const fileTabs = useFileTabs(thread.id, dispatch);
  const {
    dirtyTabs,
    renderFile,
    fileNavigation,
    resolveFileLink,
    resolveMediaSource,
  } = fileTabs;
  // A notification opens the transcript at a message, so it comes forward
  // from an open file tab.
  const onFocusRequested = () => {
    const located = locateTab(readLayout(), "agent");
    if (located !== undefined)
      dispatch({ type: "activate", pane: located.pane.id, tab: "agent" });
  };
  const sharedPanelProps = {
    mentions,
    ...(messageEdit === undefined ? {} : { messageEdit }),
    ...(focus === undefined
      ? {}
      : {
          focus,
          onFocusHandled,
          onFocusRequested,
        }),
    ...sharedAgentPanelProps(thread),
    inboundMessages: thread.inboundMessages,
    // The schedule is the owner's: when it runs next, at the transcript's end.
    ...(thread.access === undefined || thread.access === "owner"
      ? {
          transcriptEnd: (
            <ThreadScheduleHint key={thread.id} threadId={thread.id} />
          ),
        }
      : {}),
    ...(thread.access === "contribute"
      ? {
          onAccessChanged: () =>
            void invalidateThreadQueries(queryClient, identity.id, thread.id),
        }
      : {}),
  };
  const settingsQuery = useQuery(settingsContextQueryOptions(identity.id));
  const dictationAvailable = settingsQuery.data?.dictationAvailable === true;
  // The composer's quick-action row: the settings context says Clef Flash
  // is there; viewers get none.
  const quickActions =
    settingsQuery.data?.composerQuickActions === true &&
    thread.access !== "view" &&
    thread.lifecycleState === "active"
      ? { thread }
      : undefined;
  const workspace = settingsQuery.data?.workspace;
  const modelRoutingDestination =
    project.workspaceId === undefined
      ? "/settings/models"
      : workspace?.id === project.workspaceId
        ? `/workspaces/${workspace.shortName}/settings/models`
        : undefined;
  const openModelRouting =
    modelRoutingDestination === undefined
      ? undefined
      : () => onOpenModelRouting?.(modelRoutingDestination);
  // Passed down without subscribing: only the composer renders the draft.
  // Core keeps it per person, so a reload or another device shows it.
  const draft = useThreadDraftValue(thread.id);
  const retainedImageProps = useRetainedImageProps();
  const [liveWorkspaceStatus, setLiveWorkspaceStatus] =
    React.useState<string>();
  const workspaceStatus =
    liveWorkspaceStatus ??
    realtimeWorkspaceStatus ??
    thread.executionWorkspace.preparationStatus ??
    undefined;
  const openTerminal =
    Terminal === undefined
      ? undefined
      : () => dispatch({ type: "open-view", view: "terminal" });
  const composerNotice = threadComposerNotice(thread, project, openTerminal);
  // Archived or still-preparing Threads have no workspace to show.
  const toolsAvailable = !archived && thread.executionWorkspace.ready;
  const views = usePaneViewContents({
    thread,
    project,
    Terminal,
    Desktop,
    portalDomain: settingsQuery.data?.portalDomain,
    artifactsOn: pluginOn(settingsQuery.data, "artifacts"),
    onReviewPrompt: draft.set,
    onWorkspaceStatusChange: setLiveWorkspaceStatus,
    openFile: fileTabs.openFile,
  });
  // An image a tool returned is an attachment of the Thread's conversation,
  // which its agent URL serves to everyone who can read the Thread.
  const toolMediaSource = (attachmentId: string) =>
    `${thread.agentUrl}/attachments/${encodeURIComponent(attachmentId)}`;
  const linkRemark =
    useQuery(pluginLinkRemarkQueryOptions(thread.id)).data ?? undefined;
  const pluginPane = (tab: PluginPaneTab, active: boolean) => (
    <React.Suspense fallback={null}>
      <PluginPane
        threadId={thread.id}
        tab={tab}
        active={active}
        canPost={thread.access !== "view"}
      />
    </React.Suspense>
  );
  const agent = (active: boolean) => (
    <MarkdownRemarkContext value={linkRemark}>
      <ToolMediaSourceContext value={toolMediaSource}>
        <ThreadMessageReactions thread={thread}>
          <ThreadAgentPanel
            {...retainedImageProps}
            source={agentSource}
            onOpenModelRouting={archived ? undefined : openModelRouting}
            archived={archived}
            showArchivedNotice={archived}
            archivedComposer={archivedComposer(thread, archive)}
            projectDeleted={thread.projectDeleted === true}
            orbRemoved={thread.archiveLocked === "orb-removed"}
            dictationAvailable={dictationAvailable}
            active={active}
            transcriptAccess={transcriptAccess}
            {...(archived ? {} : { draft })}
            workspaceReady={thread.executionWorkspace.ready}
            workspaceStatus={workspaceStatus}
            composerNotice={composerNotice}
            {...(canChangeModel(thread)
              ? {
                  composerModel: (
                    <React.Suspense fallback={null}>
                      <ThreadModelControl thread={thread} />
                    </React.Suspense>
                  ),
                }
              : {})}
            {...(quickActions === undefined ? {} : { quickActions })}
            optimisticCreation={optimisticCreation}
            onInitialSubmissionObserved={onInitialSubmissionObserved}
            initialDispatch={thread.initialDispatch}
            onRetryInitialDispatch={() =>
              retryInitialThreadDispatch(queryClient, identity.id, thread.id)
            }
            {...sharedPanelProps}
          />
        </ThreadMessageReactions>
      </ToolMediaSourceContext>
    </MarkdownRemarkContext>
  );
  const contents: PaneContents = {
    agent,
    // Artifacts are stored with the Thread, not in its Orb: they stay open
    // while the Orb prepares, and read-only once the Thread is archived.
    views: toolsAvailable
      ? views
      : views.artifacts === undefined
        ? NO_VIEWS
        : { artifacts: views.artifacts },
    // An archived Thread keeps a file tab only while it has unsaved edits,
    // so its text can still be copied.
    file: renderFile,
    dirtyTabs,
    // The server decides which plugin views an archived Thread keeps: it
    // lists only those.
    plugin: pluginPane,
    ...(archived
      ? {
          pluginShown: (tab: PluginPaneTab) =>
            keptPluginViews?.has(`${tab.plugin}/${tab.pane}`) === true,
        }
      : {}),
    pluginMenu: (props: PluginPaneMenuProps) => (
      <React.Suspense fallback={null}>
        <PluginPaneMenuItems threadId={thread.id} {...props} />
      </React.Suspense>
    ),
  };
  const page = (
    <ThreadPageLayout
      threadId={thread.id}
      archived={archived}
      contents={contents}
      renderTitleBar={({ views: viewsButton, stacked }) => (
        <>
          <ThreadRefreshError message={refreshError} onRetry={onRefreshRetry} />
          {renderTitleBar === undefined
            ? null
            : renderTitleBar({
                thread,
                stacked,
                views: viewsButton,
                menu: () => (
                  <ThreadHeader
                    menuOnly
                    thread={thread}
                    project={project}
                    transcript={transcriptAccess.current}
                    shareOpen={shareOpen}
                    onShareOpenChange={setShareOpen}
                  />
                ),
              })}
          {renderTitleBar !== undefined ? null : (
            <ThreadHeader
              thread={thread}
              project={project}
              shareOpen={shareOpen}
              onShareOpenChange={setShareOpen}
              transcript={transcriptAccess.current}
              views={viewsButton}
            />
          )}
        </>
      )}
    />
  );
  // A View-only member's transcript links never open the Orb's files. The
  // providers stay in place either way (undefined is their default), so the
  // Orb becoming ready does not remount every pane.
  const orbLinks = toolsAvailable && thread.access !== "view";
  return (
    <ThreadFileNavigationContext value={orbLinks ? fileNavigation : undefined}>
      <MarkdownFileLinkContext value={orbLinks ? resolveFileLink : undefined}>
        <MarkdownImageSourceContext
          value={orbLinks ? resolveMediaSource : undefined}
        >
          {page}
        </MarkdownImageSourceContext>
      </MarkdownFileLinkContext>
    </ThreadFileNavigationContext>
  );
}
