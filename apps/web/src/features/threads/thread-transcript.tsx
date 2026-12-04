import {
  isEditedRow,
  rowWaitingSubmission,
  sameTranscriptRow,
  type TranscriptOutlineAnchor,
  type TranscriptRow,
  type TranscriptRowId,
  type TranscriptViewModel,
  transcriptProgress,
  transcriptRowsByTurn,
} from "@dx/client";
import type { FlueConversationPrompt } from "@flue/react";
import {
  defaultRangeExtractor,
  elementScroll,
  measureElement as measureObservedElement,
  type Range,
  type VirtualItem,
} from "@tanstack/react-virtual";
import { ArrowDown } from "lucide-react";
import * as React from "react";
import { lazyComponent } from "../../shared/stale-chunk.js";
import { useTheme } from "../../shared/theme/theme-provider.js";
import type { ThreadView } from "../../shared/theme/theme-store.js";
import { Button } from "../../shared/ui/button.js";
import { MessageActions } from "./message-actions.js";
import { MessageImageTiles } from "./message-attachments-ui.js";
import { MessageEditContext } from "./message-edit-model.js";
import { messageLinkRow } from "./message-link.js";
import { TranscriptRowContent } from "./message-parts.js";
import { ProcessingIndicator } from "./processing-indicator.js";
import {
  MessageAuthorLabel,
  useMessageAuthor,
} from "./sharing/message-authors.js";
import { MessageReactionChips } from "./sharing/message-reactions.js";
import { ThreadSourceMessage } from "./thread-source-message.js";
import {
  TranscriptOutline,
  type TranscriptOutlineEntry,
} from "./transcript-outline.js";
import { createTranscriptReadingLine } from "./transcript-reading-line.js";
import {
  createTranscriptScrollActivity,
  type TranscriptScrollActivity,
} from "./transcript-scroll-activity.js";
import type { TranscriptReply } from "./transcript-selection-popup.js";
import { TranscriptTurn } from "./transcript-work.js";
import {
  useThreadPresentation,
  useThreadPresentationValue,
} from "./use-thread-presentation.js";

/** The presentation key of the transcript's jump to the end on send. */
export const TRANSCRIPT_FOLLOW_ON_SEND = "transcript-follow-on-send";

import { useTranscriptVirtualizer } from "./use-transcript-virtualizer.js";

/**
 * Messages a schedule, a GitHub subscription, an artifact, or a comment
 * delivered, loaded when a transcript first shows one, so they stay out of
 * the Thread page's first load.
 */
const AutomationMessage = lazyComponent(() =>
  import("./thread-automation-messages.js").then((module) => ({
    default: module.AutomationMessage,
  })),
);
const PluginPostMessage = lazyComponent(() =>
  import("./thread-automation-messages.js").then((module) => ({
    default: module.PluginPostMessage,
  })),
);
const CommentPromptMessage = lazyComponent(() =>
  import("./thread-automation-messages.js").then((module) => ({
    default: module.CommentPromptMessage,
  })),
);

const ROW_ESTIMATE_PX = 56;
const LIVE_EDGE_THRESHOLD_PX = 24;
/** Unmeasured turns above the rendered range measured in one still frame. */
const MEASURE_AHEAD_TURNS = 10;
/** Each rendered turn's measured element. */
const TURN_SELECTOR = ".transcript-virtual-item > [data-index]";

interface TranscriptPosition {
  offset: number;
  margin?: number;
  width: number;
  atEnd: boolean;
  lastRead?: TranscriptRowId;
  measurements: VirtualItem[];
  anchor?: { key: VirtualItem["key"]; within: number };
}

/**
 * The scroll position a remounted transcript restores. Scrolling writes it
 * without notifying anyone: only the next mount reads it.
 */
interface TranscriptPositionStore {
  readonly saved: () => TranscriptPosition | undefined;
  readonly save: (position: TranscriptPosition) => void;
  readonly setWidth: (width: number) => void;
}

const createTranscriptPositionStore = (): TranscriptPositionStore => {
  let saved: TranscriptPosition | undefined;
  return {
    saved: () => saved,
    save: (position) => {
      saved = position;
    },
    setWidth: (width) => {
      if (saved !== undefined) saved.width = width;
    },
  };
};

/** Turn sizes measured at the current width, seeded from the restore. */
const measuredTurnSizes = (
  sizes: React.RefObject<Map<VirtualItem["key"], number> | undefined>,
  restored: TranscriptPosition | undefined,
) => {
  if (sizes.current === undefined)
    sizes.current = new Map(
      restored?.measurements.map((item) => [item.key, item.size]),
    );
  return sizes.current;
};

interface TranscriptRowShellProps {
  readonly measureElement: (element: HTMLElement | null) => void;
  readonly row: TranscriptRow;
}

/** Unchanged rows of a re-rendering turn skip render (and Markdown parsing). */
export const TranscriptRowShell = React.memo(
  TranscriptRowShellContent,
  (previous: TranscriptRowShellProps, next: TranscriptRowShellProps) =>
    previous.measureElement === next.measureElement &&
    sameTranscriptRow(previous.row, next.row),
);

// Turns are measured as a whole; rows need no measurement callback.
const measureNothing = () => {};
// Module-level so memoized turns can compare it by identity.
const renderTranscriptRow = (row: TranscriptRow) => (
  <TranscriptRowShell key={row.id} row={row} measureElement={measureNothing} />
);

function TranscriptRowShellContent({
  measureElement,
  row,
}: TranscriptRowShellProps) {
  const user = row.kind === "user-prompt";
  const fromThread = user ? row.sourceThreadId : undefined;
  const automation = user ? row.automation : undefined;
  const commentOn = user ? row.commentOn : undefined;
  const plugin = user ? row.plugin : undefined;
  const author = useMessageAuthor(
    user ? row.author : undefined,
    user ? row.admitted : true,
    user ? row.sentAt : undefined,
  );
  const editContext = React.use(MessageEditContext);
  const editing = isEditedRow(row, editContext);
  // What people and the agent wrote has a menu; tool work does not.
  // The viewer's own prompts sit on the right; replies, other people's
  // messages, and messages from other Threads on the left.
  const side =
    user &&
    fromThread === undefined &&
    automation === undefined &&
    commentOn === undefined &&
    plugin === undefined &&
    (author === undefined || author.mine)
      ? "right"
      : "left";
  const withMenu = (article: React.ReactElement, content: React.ReactNode) =>
    row.kind === "user-prompt" ||
    row.kind === "assistant-prose" ||
    row.kind === "final-answer" ? (
      <MessageActions row={row} render={article} side={side}>
        {content}
        <MessageReactionChips row={row} side={side} />
      </MessageActions>
    ) : (
      React.cloneElement(article, undefined, content)
    );
  if (plugin !== undefined && row.kind === "user-prompt")
    return withMenu(
      <article
        id={row.id}
        data-row-id={row.id}
        data-row-kind={row.kind}
        data-plugin={plugin.id}
        ref={measureElement}
        tabIndex={-1}
        className="transcript-row conversation-message plugin-post-row"
      />,
      <React.Suspense fallback={null}>
        <PluginPostMessage
          plugin={plugin}
          note={row.chat === true}
          text={row.text}
          {...(row.sentAt === undefined ? {} : { sentAt: row.sentAt })}
        />
      </React.Suspense>,
    );
  if (fromThread !== undefined && row.kind === "user-prompt")
    return withMenu(
      <article
        id={row.id}
        data-row-id={row.id}
        data-row-kind={row.kind}
        data-source-thread=""
        ref={measureElement}
        tabIndex={-1}
        className="transcript-row conversation-message thread-source-row"
      />,
      <ThreadSourceMessage
        sourceThreadId={fromThread}
        text={row.text}
        pending={!row.admitted}
        {...(row.author === undefined ? {} : { author: row.author })}
        {...(row.sentAt === undefined ? {} : { sentAt: row.sentAt })}
      />,
    );
  if (automation !== undefined && row.kind === "user-prompt")
    return withMenu(
      <article
        id={row.id}
        data-row-id={row.id}
        data-row-kind={row.kind}
        data-automation={automation}
        ref={measureElement}
        tabIndex={-1}
        className="transcript-row conversation-message thread-source-row"
      />,
      <React.Suspense fallback={null}>
        <AutomationMessage
          automation={automation}
          text={row.text}
          pending={!row.admitted}
        />
      </React.Suspense>,
    );
  if (commentOn !== undefined && row.kind === "user-prompt")
    return withMenu(
      <article
        id={row.id}
        data-row-id={row.id}
        data-row-kind={row.kind}
        data-comment-on={commentOn}
        ref={measureElement}
        tabIndex={-1}
        className="transcript-row conversation-message thread-source-row"
      />,
      <React.Suspense fallback={null}>
        <CommentPromptMessage
          name={author?.name ?? row.author?.name ?? "Someone"}
          text={row.text}
        />
      </React.Suspense>,
    );
  return withMenu(
    <article
      id={row.id}
      data-row-id={row.id}
      data-row-kind={row.kind}
      data-author={
        user && author !== undefined && !author.mine ? "other" : undefined
      }
      data-continued={user && row.continued ? "" : undefined}
      data-editing={
        editing
          ? rowWaitingSubmission(row, editContext) === undefined
            ? ""
            : "waiting"
          : undefined
      }
      ref={measureElement}
      tabIndex={-1}
      className={`transcript-row conversation-message ${user ? "user-message" : "agent-message"}`}
    />,
    <>
      {user && author !== undefined && row.continued !== true ? (
        <MessageAuthorLabel author={author} />
      ) : null}
      {user ? <MessageImageTiles attachments={row.attachments ?? []} /> : null}
      <div className="message-content">
        <TranscriptRowContent row={row} />
      </div>
    </>,
  );
}

const observeTranscriptResize = (
  elements: readonly Element[],
  onResize: () => void,
) => {
  const observer = new ResizeObserver(onResize);
  for (const element of elements) observer.observe(element);
  return () => observer.disconnect();
};

/**
 * How far past the viewport, in viewport heights, more history starts
 * loading, so a reader scrolling up (or, in a history window, down) meets
 * loaded turns instead of the edge.
 */
const HISTORY_PRELOAD_SCREENS = 2;

/** Which edge of the transcript a history sentinel marks. */
type HistoryEdge = "top" | "bottom";

/** Whether the sentinel is in the viewport or the preload band past it. */
const withinPreload = (
  viewport: HTMLElement,
  sentinel: HTMLElement,
  edge: HistoryEdge,
) => {
  const view = viewport.getBoundingClientRect();
  const mark = sentinel.getBoundingClientRect();
  const preload = (view.bottom - view.top) * HISTORY_PRELOAD_SCREENS;
  return edge === "top"
    ? mark.bottom > view.top - preload && mark.top < view.bottom
    : mark.top < view.bottom + preload && mark.bottom > view.top;
};

const observeHistoryEdge = (
  viewport: HTMLDivElement,
  sentinel: HTMLDivElement,
  edge: HistoryEdge,
  notify: () => void,
) => {
  const band = `${HISTORY_PRELOAD_SCREENS * 100}%`;
  const observer = new IntersectionObserver(notify, {
    root: viewport,
    rootMargin: edge === "top" ? `${band} 0px 0px 0px` : `0px 0px ${band} 0px`,
  });
  const resizeObserver = new ResizeObserver(notify);
  observer.observe(sentinel);
  resizeObserver.observe(viewport);
  resizeObserver.observe(sentinel);
  return () => {
    observer.disconnect();
    resizeObserver.disconnect();
  };
};

/**
 * Loads the next page while the edge's sentinel is within two screens:
 * older history at the top, or, in a history window, newer at the bottom.
 */
function useHistoryDrain({
  edge,
  active,
  historyReady,
  oldestTurnId,
  hasMore,
  loadingOlder,
  olderError,
  loadOlder,
}: {
  readonly edge: HistoryEdge;
  readonly active: boolean;
  readonly historyReady: boolean;
  readonly oldestTurnId?: string;
  readonly hasMore: boolean;
  readonly loadingOlder: boolean;
  readonly olderError?: Error;
  readonly loadOlder?: () => Promise<void>;
}) {
  interface DrainConfiguration {
    readonly active: boolean;
    readonly historyReady: boolean;
    readonly oldestTurnId?: string;
    readonly hasMore: boolean;
    readonly loadingOlder: boolean;
    readonly olderError?: Error;
    readonly loadOlder?: () => Promise<void>;
  }
  const state = React.useRef<{
    configuration?: DrainConfiguration;
    viewport?: HTMLDivElement;
    sentinel?: HTMLDivElement;
    releaseObservers?: () => void;
    frame?: number;
    retryTimer?: number;
    retryOldestTurnId?: string;
    retryAttempt: number;
    restored: boolean;
    generation: number;
  }>({ restored: false, generation: 0, retryAttempt: 0 });
  const disconnect = () => {
    state.current.generation += 1;
    state.current.releaseObservers?.();
    state.current.releaseObservers = undefined;
    if (state.current.frame !== undefined)
      cancelAnimationFrame(state.current.frame);
    state.current.frame = undefined;
    if (state.current.retryTimer !== undefined)
      window.clearTimeout(state.current.retryTimer);
    state.current.retryTimer = undefined;
  };
  const schedule = () => {
    if (state.current.frame !== undefined) return;
    const generation = state.current.generation;
    state.current.frame = requestAnimationFrame(() => {
      state.current.frame = undefined;
      const current = state.current;
      const options = current.configuration;
      if (
        generation !== current.generation ||
        options === undefined ||
        !current.restored ||
        !options.active ||
        !options.historyReady ||
        !options.hasMore ||
        options.loadingOlder ||
        options.loadOlder === undefined ||
        current.viewport === undefined ||
        current.sentinel === undefined ||
        !current.viewport.isConnected ||
        !current.sentinel.isConnected ||
        current.viewport.hidden ||
        current.viewport.clientHeight === 0
      )
        return;
      if (!withinPreload(current.viewport, current.sentinel, edge)) return;
      if (options.olderError !== undefined) {
        if (current.retryTimer !== undefined) return;
        if (current.retryOldestTurnId !== options.oldestTurnId) {
          current.retryOldestTurnId = options.oldestTurnId;
          current.retryAttempt = 0;
        }
        const error = options.olderError;
        const delay = Math.min(1_000 * 2 ** current.retryAttempt, 8_000);
        current.retryTimer = window.setTimeout(() => {
          current.retryTimer = undefined;
          const latest = current.configuration;
          if (
            generation !== current.generation ||
            latest === undefined ||
            latest.olderError !== error ||
            !latest.active ||
            !latest.hasMore ||
            latest.loadingOlder ||
            latest.loadOlder === undefined ||
            current.viewport === undefined ||
            current.sentinel === undefined ||
            !current.viewport.isConnected ||
            !current.sentinel.isConnected ||
            current.viewport.hidden ||
            current.viewport.clientHeight === 0
          )
            return;
          if (!withinPreload(current.viewport, current.sentinel, edge)) return;
          current.retryAttempt += 1;
          void latest.loadOlder();
        }, delay);
        return;
      }
      if (current.retryOldestTurnId !== options.oldestTurnId) {
        current.retryOldestTurnId = options.oldestTurnId;
        current.retryAttempt = 0;
      }
      void options.loadOlder();
    });
  };
  const reconnect = () => {
    disconnect();
    const current = state.current;
    if (
      !current.configuration?.active ||
      current.viewport === undefined ||
      current.sentinel === undefined
    )
      return disconnect;
    current.releaseObservers = observeHistoryEdge(
      current.viewport,
      current.sentinel,
      edge,
      schedule,
    );
    schedule();
    return disconnect;
  };
  const viewportRef = (element: HTMLDivElement | null) => {
    if (element === null) return;
    if (state.current.viewport !== element) state.current.restored = false;
    state.current.viewport = element;
    const releaseObservers = reconnect();
    return () => {
      if (state.current.viewport !== element) return;
      releaseObservers();
      state.current.viewport = undefined;
      state.current.restored = false;
    };
  };
  const sentinelRef = (element: HTMLDivElement | null) => {
    if (element === null) return;
    // Commit the render's eligibility together with the sentinel. React 19
    // cleans up the previous callback ref before installing this one, so a
    // discarded render can never alter an active observer's configuration.
    state.current.configuration = {
      active,
      historyReady,
      oldestTurnId,
      hasMore,
      loadingOlder,
      olderError,
      loadOlder,
    };
    state.current.sentinel = element;
    const releaseObservers = reconnect();
    return () => {
      if (state.current.sentinel !== element) return;
      releaseObservers();
      state.current.sentinel = undefined;
      state.current.configuration = undefined;
    };
  };
  const markRestored = () => {
    state.current.restored = true;
    schedule();
  };
  return { viewportRef, sentinelRef, schedule, markRestored };
}

const FOCUS_HIGHLIGHT_MS = 2_400;
const FOCUS_STEADY_FRAMES = 6;
const FOCUS_MAX_FRAMES = 240;
const MAX_FOCUS_PAGES = 40;
const MAX_FOCUS_LOAD_RETRIES = 3;

/**
 * A request to open the transcript at a message (dx's message id). Each
 * navigation has its own `requestKey`, so opening the same message again is a
 * new request.
 */
export interface TranscriptFocus {
  readonly messageId: string;
  readonly requestKey: string;
}

/**
 * Opens the transcript at the message a notification links to: scrolls to
 * its turn, loading older history until the message arrives or history
 * ends, then marks it briefly. It runs from a commit-time ref, once per
 * request, and stops as soon as its anchor leaves the page or the person
 * scrolls.
 */
function useMessageFocus({
  focus,
  model,
  virtualizer,
  historyReady,
  hasMore,
  loadingOlder,
  olderError,
  loadOlder,
  onHandled,
}: {
  readonly focus?: TranscriptFocus;
  readonly model: TranscriptViewModel;
  readonly virtualizer: {
    scrollToIndex: (
      index: number,
      options: { align: "center" | "start"; behavior: "auto" },
    ) => void;
  };
  readonly historyReady: boolean;
  readonly hasMore: boolean;
  readonly loadingOlder: boolean;
  readonly olderError?: Error;
  readonly loadOlder?: () => Promise<void>;
  readonly onHandled?: () => void;
}) {
  const state = React.useRef<{
    requestKey?: string;
    handled: boolean;
    pages: number;
    retries: number;
    retriedError?: Error;
  }>({ handled: false, pages: 0, retries: 0 });
  const messageId = focus?.messageId;
  const requestKey = focus?.requestKey;
  const target =
    messageId === undefined ? undefined : messageLinkRow(model.rows, messageId);
  const targetIndex =
    target === undefined
      ? -1
      : model.turns.findIndex((turn) => turn.id === target.turnId);
  const targetRowId = target?.id;
  return (anchor: HTMLSpanElement | null) => {
    if (anchor === null || requestKey === undefined) return;
    if (state.current.requestKey !== requestKey)
      state.current = { requestKey, handled: false, pages: 0, retries: 0 };
    const current = state.current;
    if (current.handled) return;
    if (!historyReady) return;
    // The request ended: the person left the Thread or opened another.
    const live = () =>
      anchor.isConnected && state.current.requestKey === requestKey;
    if (targetRowId !== undefined && targetIndex >= 0) {
      current.handled = true;
      // The list anchors to its end and measures turns as they render, so
      // one scroll does not stick: keep the row in view until it stays.
      let frames = 0;
      let steady = 0;
      let interrupted = false;
      let viewport: Element | undefined;
      const interrupt = () => {
        interrupted = true;
      };
      const finish = (row: HTMLElement | null) => {
        viewport?.removeEventListener("wheel", interrupt);
        viewport?.removeEventListener("touchstart", interrupt);
        viewport?.removeEventListener("keydown", interrupt);
        if (!live()) return;
        if (row !== null) {
          row.focus({ preventScroll: true });
          row.setAttribute("data-notification-target", "");
          window.setTimeout(
            () => row.removeAttribute("data-notification-target"),
            FOCUS_HIGHLIGHT_MS,
          );
        }
        onHandled?.();
      };
      const settle = () => {
        if (!live()) return finish(null);
        frames += 1;
        const row = document.getElementById(targetRowId);
        const view = row?.closest(".transcript-viewport") ?? undefined;
        if (row === null || view === undefined) {
          virtualizer.scrollToIndex(targetIndex, {
            align: "center",
            behavior: "auto",
          });
        } else {
          if (viewport === undefined) {
            // Scrolling by hand ends the request where the person is.
            viewport = view;
            const options = { passive: true } as const;
            view.addEventListener("wheel", interrupt, options);
            view.addEventListener("touchstart", interrupt, options);
            view.addEventListener("keydown", interrupt, options);
          }
          if (interrupted) return finish(row);
          const rowRect = row.getBoundingClientRect();
          const viewRect = view.getBoundingClientRect();
          // A row taller than the transcript is shown from its top.
          const tall = rowRect.height > viewRect.height;
          const inView = tall
            ? rowRect.top >= viewRect.top - 1 &&
              rowRect.top <= viewRect.top + 64
            : rowRect.top >= viewRect.top - 1 &&
              rowRect.bottom <= viewRect.bottom + 1;
          steady = inView ? steady + 1 : 0;
          if (!inView) row.scrollIntoView({ block: tall ? "start" : "center" });
          if (steady >= FOCUS_STEADY_FRAMES || frames >= FOCUS_MAX_FRAMES)
            return finish(row);
        }
        if (frames < FOCUS_MAX_FRAMES) requestAnimationFrame(settle);
        else finish(null);
      };
      requestAnimationFrame(settle);
      return;
    }
    if (loadingOlder) return;
    const canLoad = hasMore && loadOlder !== undefined;
    if (canLoad && olderError !== undefined) {
      // This failure already has a retry scheduled or in flight.
      if (current.retriedError === olderError) return;
      // A failed page is retried a few times with backoff, then the
      // request gives up rather than hammering history.
      current.retriedError = olderError;
      if (current.retries < MAX_FOCUS_LOAD_RETRIES) {
        const delay = 1_000 * 2 ** current.retries;
        current.retries += 1;
        window.setTimeout(() => {
          if (live() && !state.current.handled) void loadOlder?.();
        }, delay);
        return;
      }
    } else if (canLoad && current.pages < MAX_FOCUS_PAGES) {
      current.pages += 1;
      void loadOlder?.();
      return;
    }
    current.handled = true;
    onHandled?.();
  };
}

/**
 * History opened at a prompt the live transcript had not loaded. The
 * transcript shows it instead of the live conversation and loads newer
 * pages as the reader scrolls down, until it joins the live pages.
 */
export interface TranscriptHistoryWindow {
  readonly hasNewer: boolean;
  readonly loadingNewer: boolean;
  readonly newerError?: Error;
  readonly loadNewer: () => Promise<void>;
  /** Returns to the live conversation. */
  readonly close: () => void;
}

/** The Thread's full prompt list behind the outline. */
export interface TranscriptPromptOutline {
  /** Every prompt, oldest first, once read. */
  readonly prompts?: ReadonlyArray<FlueConversationPrompt>;
  /** Reads the list again; the outline calls it as it opens. */
  readonly load: () => void;
  /** Opens history at a prompt the transcript has not loaded. */
  readonly open: (cursor: string) => Promise<void>;
}

function useTranscriptViewport({
  active = true,
  model,
  historyReady = false,
  hasMore = false,
  loadingOlder = false,
  olderError,
  loadOlder,
  historyWindow,
  scrollActivity,
  measureAhead = false,
}: {
  readonly active?: boolean;
  readonly defaultWorkExpanded?: boolean;
  /**
   * Detailed shows every step; Simple only what the agent showed and its
   * answer. Defaults to the person's Appearance → Thread View.
   */
  readonly threadView?: ThreadView;
  readonly model: TranscriptViewModel;
  readonly header?: React.ReactNode;
  readonly pinnedContent?: React.ReactNode;
  readonly footer?: React.ReactNode;
  readonly showProcessingIndicator?: boolean;
  readonly historyReady?: boolean;
  readonly hasMore?: boolean;
  readonly loadingOlder?: boolean;
  readonly olderError?: Error;
  readonly loadOlder?: () => Promise<void>;
  /** Open at this message, as a notification links. */
  readonly focus?: TranscriptFocus;
  /** The transcript is hidden and must come forward to show the message. */
  readonly onFocusRequested?: () => void;
  /** The focus was applied, or the message is not in this Thread. */
  readonly onFocusHandled?: () => void;
  /** Shown instead of the live conversation while open. */
  readonly historyWindow?: TranscriptHistoryWindow;
  readonly promptOutline?: TranscriptPromptOutline;
  /** Where corrections wait for a still scroll (iOS), the reader's scrolling. */
  readonly scrollActivity?: TranscriptScrollActivity;
  /**
   * Render, and so measure, the nearest unmeasured turns above the rendered
   * range too. Set while the scroll is still where corrections wait for it:
   * a turn measured mid-scroll there would move the page until it settles.
   */
  readonly measureAhead?: boolean;
}) {
  const windowed = historyWindow !== undefined;
  const [position] = useThreadPresentation(
    "transcriptPosition",
    createTranscriptPositionStore,
  );
  const [restored] = React.useState(() => position.saved());
  // Where the transcript leaves its jump to the end while it is attached,
  // so the composer (agent-panel.tsx) brings the reader down on send.
  const followOnSend = useThreadPresentationValue<(() => void) | undefined>(
    TRANSCRIPT_FOLLOW_ON_SEND,
    undefined,
  );
  const [scrollMargin, setScrollMargin] = React.useState(restored?.margin ?? 0);
  const [scrollElement, setScrollElement] =
    React.useState<HTMLDivElement | null>(null);
  const [atEnd, setAtEnd] = React.useState(restored?.atEnd ?? true);
  const [visiblePromptRows, setVisiblePromptRows] = React.useState<
    ReadonlySet<TranscriptRowId>
  >(new Set());
  const {
    viewportRef: historyViewportRef,
    sentinelRef: historySentinelRef,
    schedule: scheduleHistoryDrain,
    markRestored: markHistoryRestored,
  } = useHistoryDrain({
    edge: "top",
    active,
    historyReady,
    oldestTurnId: model.turns[0]?.id,
    hasMore,
    loadingOlder,
    olderError,
    loadOlder,
  });
  const {
    viewportRef: newerViewportRef,
    sentinelRef: newerSentinelRef,
    schedule: scheduleNewerDrain,
    markRestored: markNewerRestored,
  } = useHistoryDrain({
    edge: "bottom",
    active: active && windowed,
    historyReady,
    oldestTurnId: model.turns.at(-1)?.id,
    hasMore: historyWindow?.hasNewer ?? false,
    loadingOlder: historyWindow?.loadingNewer ?? false,
    olderError: historyWindow?.newerError,
    loadOlder: historyWindow?.loadNewer,
  });
  const scheduleDrains = () => {
    scheduleHistoryDrain();
    scheduleNewerDrain();
  };
  const markRestored = () => {
    markHistoryRestored();
    markNewerRestored();
  };
  const [initialLastRead] = React.useState(
    () => restored?.lastRead ?? model.rows.at(-1)?.id,
  );
  // The last row seen at the live edge, and its value when the reader last
  // left the edge, which is all the unread marker renders.
  const lastReadRef = React.useRef(initialLastRead);
  const [readBeforeLeaving, setReadBeforeLeaving] =
    React.useState(initialLastRead);
  const turnSizesRef = React.useRef<Map<VirtualItem["key"], number>>(undefined);
  // The turn being measured, when nothing measured it at this width before.
  const firstMeasureRef = React.useRef<VirtualItem["key"]>(undefined);
  // Turns whose new height waits for a still scroll (see measureElement).
  const heldSizesRef = React.useRef(new Set<VirtualItem["key"]>());
  const [readingLine] = React.useState(() =>
    createTranscriptReadingLine(TURN_SELECTOR),
  );
  // How far the reader's content moved inside the turn crossing the top
  // edge in the resize being measured.
  const readingShiftRef = React.useRef<{
    key: VirtualItem["key"];
    shift: number;
  }>(undefined);
  // Whether the viewport has attached before: it attaches again each time a
  // hidden transcript is shown.
  const attachedRef = React.useRef(false);

  const refreshVisiblePromptRows = () => {
    const nextVisible = new Set<TranscriptRowId>();
    const viewportRect = scrollElement?.getBoundingClientRect();
    if (viewportRect !== undefined) {
      for (const anchor of model.outline) {
        const prompt = document.getElementById(anchor.rowId);
        const promptRect = prompt?.getBoundingClientRect();
        if (
          promptRect !== undefined &&
          promptRect.bottom > viewportRect.top &&
          promptRect.top < viewportRect.bottom
        ) {
          nextVisible.add(anchor.rowId);
        }
      }
    }
    setVisiblePromptRows((current) =>
      current.size === nextVisible.size &&
      [...current].every((id) => nextVisible.has(id))
        ? current
        : nextVisible,
    );
  };

  const rangeExtractor = measureAhead
    ? (range: Range) => {
        const indexes = defaultRangeExtractor(range);
        const sizes = measuredTurnSizes(turnSizesRef, restored);
        const ahead: number[] = [];
        for (
          let index = (indexes[0] ?? range.count) - 1;
          index >= 0 && ahead.length < MEASURE_AHEAD_TURNS;
          index -= 1
        ) {
          const key = model.turns[index]?.id;
          if (key !== undefined && !sizes.has(key)) ahead.push(index);
        }
        return ahead.length === 0 ? indexes : [...ahead.reverse(), ...indexes];
      }
    : defaultRangeExtractor;
  const { virtualizer, virtualItems, totalSize } = useTranscriptVirtualizer({
    count: model.turns.length,
    rangeExtractor,
    getScrollElement: () => scrollElement,
    getItemKey: (index) => model.turns[index]?.id ?? index,
    estimateSize: () => ROW_ESTIMATE_PX,
    overscan: 6,
    scrollMargin,
    initialMeasurementsCache: restored?.measurements,
    initialOffset: restored?.offset,
    anchorTo: "end",
    // A history window grows at the bottom as the reader moves down.
    followOnAppend: !windowed,
    scrollEndThreshold: LIVE_EDGE_THRESHOLD_PX,
    scrollToFn: (offset, options, instance) => {
      // Native anchoring writes its target before notifying React about new
      // measurements. Grow the sizer first so the browser cannot clamp that
      // correct target to the previous page's scroll range.
      const list = instance.scrollElement?.querySelector<HTMLElement>(
        ".transcript-virtual-list",
      );
      if (list !== null && list !== undefined)
        list.style.height = `${instance.getTotalSize()}px`;
      elementScroll(offset, options, instance);
      const element = instance.scrollElement;
      const target = offset + (options.adjustments ?? 0);
      // A short transcript can still make the requested prepend adjustment
      // unreachable after the sizer grows. Browsers do not emit `scroll` when
      // that write clamps to the element's existing position, so explicitly
      // let the virtualizer observe the reachable offset instead of retaining
      // a logical offset that leaves loaded rows as an unscrollable blank.
      if (
        element !== null &&
        options.behavior !== "smooth" &&
        Math.abs(element.scrollTop - target) > 1
      )
        element.dispatchEvent(new Event("scroll"));
    },
    measureElement: (element, entry, instance) => {
      const index = instance.indexFromElement(element);
      const key = instance.options.getItemKey(index);
      // Never cache an estimate as a measurement: native prepend anchoring
      // distinguishes the first measurement from later row resizes.
      const sizes = measuredTurnSizes(turnSizesRef, restored);
      const cached = sizes.get(key);
      firstMeasureRef.current = cached === undefined ? key : undefined;
      const held = heldSizesRef.current.has(key);
      if (
        entry === undefined &&
        cached !== undefined &&
        !held &&
        (restored === undefined ||
          restored.width === instance.scrollElement?.clientWidth)
      )
        return cached;
      // TanStack's `measureElement` returns its own `itemSizeCache` when
      // `entry` is undefined, so flushing a held turn or re-measuring after
      // a width change must read the element's live border-box height.
      const size =
        entry === undefined
          ? Math.round(element.getBoundingClientRect().height)
          : measureObservedElement(element, entry, instance);
      // Mid-scroll on iOS, a correction would wait until the scroll settles,
      // so a turn above the viewport that changes height (an image loading)
      // would move the page meanwhile. While all of it stays above the
      // viewport, it keeps its old height until the scroll is still.
      const item = instance.measurementsCache[index];
      if (
        cached !== undefined &&
        size !== cached &&
        scrollActivity?.getSnapshot() === true &&
        item !== undefined &&
        item.start + Math.max(cached, size) <= (instance.scrollOffset ?? 0)
      ) {
        heldSizesRef.current.add(key);
        return cached;
      }
      heldSizesRef.current.delete(key);
      const shift =
        cached === undefined ? undefined : readingLine.shift(element);
      readingShiftRef.current =
        shift === undefined ? undefined : { key, shift };
      sizes.set(key, size);
      return size;
    },
    // Keeps the reading position when a turn above it changes height, in
    // either scroll direction. TanStack's default skips a turn that changes
    // height while the reader scrolls up (an image or code block finishing
    // above the viewport), which moved the page under them. For the turn
    // that crosses the top edge, only growth above the reader's line moves
    // what they read (a screenshot loading higher up in a long answer);
    // growth below it, as a streaming reply grows, moves nothing.
    shouldAdjustScrollPositionOnItemSizeChange: (item, delta, instance) => {
      const offset = instance.scrollOffset ?? 0;
      if (item.start >= offset) return false;
      if (item.end <= offset || firstMeasureRef.current === item.key)
        return true;
      const reading = readingShiftRef.current;
      return (
        reading?.key === item.key &&
        Math.abs(reading.shift) * 2 > Math.abs(delta)
      );
    },
    onChange: (instance) => {
      // A history window's end is not the live end: the reader stays away
      // from it, and its position is not the one to restore.
      const nextAtEnd = instance.isAtEnd() && !windowed;
      setAtEnd((current) => (current === nextAtEnd ? current : nextAtEnd));
      if (nextAtEnd) lastReadRef.current = model.rows.at(-1)?.id;
      else if (!windowed) setReadBeforeLeaving(lastReadRef.current);
      const element = instance.scrollElement;
      const saved = position.saved();
      if (
        !windowed &&
        element !== null &&
        (saved === undefined || saved.width === element.clientWidth)
      ) {
        const offset = instance.scrollOffset ?? element.scrollTop;
        const anchor = instance
          .getVirtualItems()
          .find((item) => item.end > offset);
        position.save({
          offset,
          margin: scrollMargin,
          width: element.clientWidth,
          atEnd: nextAtEnd,
          lastRead: lastReadRef.current,
          measurements: instance.takeSnapshot(),
          anchor:
            anchor === undefined
              ? undefined
              : { key: anchor.key, within: offset - anchor.start },
        });
      }
      refreshVisiblePromptRows();
      scheduleDrains();
    },
  });

  const measureTurn = (element: HTMLDivElement | null) => {
    // Native resize anchoring synchronously commits grown transforms with
    // its scroll adjustment. Register outside React's commit so that flush
    // is allowed, including the first measurement of a prepended turn.
    if (element !== null)
      queueMicrotask(() => {
        if (element.isConnected) {
          virtualizer.measureElement(element);
          scheduleDrains();
          readingLine.refresh();
        }
      });
    else virtualizer.measureElement(null);
  };

  const listRef = (element: HTMLDivElement | null) => {
    if (element === null) return;
    const viewport = element.closest<HTMLElement>(".transcript-viewport");
    if (viewport === null) return;
    const measureMargin = () => {
      setScrollMargin(
        element.getBoundingClientRect().top -
          viewport.getBoundingClientRect().top +
          viewport.scrollTop,
      );
      scheduleDrains();
    };
    // Shown again, the margin is unchanged; the observer's first report,
    // after the browser lays out, confirms it without forcing a layout.
    if (!attachedRef.current) measureMargin();
    return observeTranscriptResize([element, viewport], measureMargin);
  };

  const hasUnread =
    !windowed && !atEnd && model.rows.at(-1)?.id !== readBeforeLeaving;
  const viewportRef = (element: HTMLDivElement | null) => {
    setScrollElement(element);
    if (element !== null) {
      const reappeared = attachedRef.current;
      attachedRef.current = true;
      // Read before the virtualizer measures what arrived while hidden.
      const followEnd = position.saved()?.atEnd ?? true;
      const releaseHistoryViewport = historyViewportRef(element);
      const releaseNewerViewport = newerViewportRef(element);
      const releaseReadingLine = readingLine.attach(element, (turn, height) => {
        const key = virtualizer.options.getItemKey(Number(turn.dataset.index));
        const size = measuredTurnSizes(turnSizesRef, restored).get(key);
        return size !== undefined && Math.abs(size - height) < 1;
      });
      // The scroll is still: give held turns their new height, which the
      // virtualizer now corrects in the same frame.
      const releaseScrollActivity = scrollActivity?.attach(element, () => {
        const held = heldSizesRef.current;
        if (held.size === 0) return;
        for (const turn of element.querySelectorAll<HTMLElement>(
          TURN_SELECTOR,
        )) {
          const index = Number(turn.dataset.index);
          if (held.has(virtualizer.options.getItemKey(index)))
            virtualizer.measureElement(turn);
        }
        held.clear();
      });
      let frame = 0;
      let width = reappeared
        ? element.clientWidth
        : (restored?.width ?? element.clientWidth);
      const restoreAnchor = (saved: TranscriptPosition) => {
        cancelAnimationFrame(frame);
        if (saved.atEnd) {
          position.setWidth(element.clientWidth);
          virtualizer.scrollToEnd();
          markRestored();
          return;
        }
        const index = Array.from(
          { length: virtualizer.options.count },
          (_, index) => index,
        ).find(
          (index) =>
            virtualizer.options.getItemKey(index) === saved.anchor?.key,
        );
        if (index === undefined) {
          element.scrollTo({ top: saved.offset });
          markRestored();
          return;
        }
        virtualizer.scrollToIndex(index, {
          align: "start",
          behavior: "auto",
        });
        frame = requestAnimationFrame(() => {
          const offset = virtualizer.getOffsetForIndex(index, "start")?.[0];
          if (offset !== undefined)
            virtualizer.scrollToOffset(offset + (saved.anchor?.within ?? 0));
          position.setWidth(element.clientWidth);
          markRestored();
        });
      };
      const disconnect = observeTranscriptResize([element], () => {
        if (width === element.clientWidth || element.clientWidth === 0) return;
        const saved = position.saved() ?? restored;
        width = element.clientWidth;
        measuredTurnSizes(turnSizesRef, restored).clear();
        virtualizer.measure();
        if (saved !== undefined) restoreAnchor(saved);
      });
      frame = requestAnimationFrame(() => {
        // Shown again: the browser kept the scroll offset and the turns
        // stayed mounted. Follow what streamed in while it was hidden.
        if (reappeared) {
          // A history window keeps its place; the live end is elsewhere.
          if (followEnd && !windowed) virtualizer.scrollToEnd();
          markRestored();
        } else if (restored === undefined || restored.atEnd) {
          virtualizer.scrollToEnd();
          markRestored();
        } else {
          restoreAnchor(restored);
        }
      });
      return () => {
        cancelAnimationFrame(frame);
        disconnect();
        releaseHistoryViewport?.();
        releaseNewerViewport?.();
        releaseScrollActivity?.();
        releaseReadingLine();
      };
    }
  };
  // Stable, so the jump control re-renders only when what it shows changes.
  const [jumpToEnd] = React.useState(
    () => (lastRowId: TranscriptRowId | undefined) => {
      virtualizer.scrollToEnd({
        behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
          ? "auto"
          : "smooth",
      });
      setAtEnd(true);
      lastReadRef.current = lastRowId;
    },
  );
  // Leaving a history window for the end waits for the live rows to render.
  const [endAfterWindow, setEndAfterWindow] = React.useState(false);
  const leaveWindow = () => {
    setEndAfterWindow(true);
    historyWindow?.close();
  };
  const endAfterWindowRef = (element: HTMLSpanElement | null) => {
    if (element === null) return;
    // In the commit, before the older-history observer sees the live rows
    // at the window's scroll offset near their top and loads a page.
    virtualizer.scrollToEnd();
    setAtEnd(true);
    lastReadRef.current = model.rows.at(-1)?.id;
    // The live rows and the list's offset are measured over the next
    // frames: keep the transcript at its bottom until it stays there.
    let frame = 0;
    let frames = 0;
    let steady = 0;
    const settle = () => {
      frames += 1;
      virtualizer.scrollToEnd();
      const viewport = scrollElement;
      if (viewport !== null) {
        const bottom = viewport.scrollHeight - viewport.clientHeight;
        if (bottom - viewport.scrollTop > 1) viewport.scrollTop = bottom;
        steady =
          viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop <=
          1
            ? steady + 1
            : 0;
      }
      if (steady >= 3 || frames >= 30) setEndAfterWindow(false);
      else frame = requestAnimationFrame(settle);
    };
    frame = requestAnimationFrame(settle);
    return () => cancelAnimationFrame(frame);
  };
  // Sending a message shows it and the reply, even when the reader had
  // scrolled up: the virtualizer follows appends only at the end. Its own
  // ref, so the viewport's attach keeps its identity.
  const followRef = (element: HTMLSpanElement | null) => {
    if (element === null) return;
    const follow = windowed
      ? leaveWindow
      : () => jumpToEnd(lastReadRef.current);
    followOnSend.set(follow);
    return () => {
      if (followOnSend.get() === follow) followOnSend.set(undefined);
    };
  };
  // The virtualizer keeps its identity, so navigation never changes and the
  // outline need not re-render while a reply streams.
  const [navigateToRow] = React.useState(
    () => (anchor: TranscriptOutlineAnchor) => {
      const index = Array.from(
        { length: virtualizer.options.count },
        (_, index) => index,
      ).find(
        (index) => virtualizer.options.getItemKey(index) === anchor.turnId,
      );
      if (index === undefined) return;
      virtualizer.scrollToIndex(index, {
        align: "start",
        behavior: "auto",
      });
      window.requestAnimationFrame(() => {
        document.getElementById(anchor.rowId)?.focus({ preventScroll: true });
      });
    },
  );
  return {
    viewportRef,
    listRef,
    measureTurn,
    virtualizer,
    virtualItems,
    totalSize,
    scrollMargin,
    atEnd,
    hasUnread,
    visiblePromptRows,
    refreshVisiblePromptRows,
    historySentinelRef,
    scheduleHistoryDrain: scheduleDrains,
    jumpToEnd,
    followRef,
    navigateToRow,
    windowed,
    leaveWindow,
    endAfterWindow,
    endAfterWindowRef,
    newerSentinelRef,
  };
}

interface TranscriptJumpControlProps {
  readonly atEnd: boolean;
  readonly hasUnread: boolean;
  readonly lastRowId: TranscriptRowId | undefined;
  readonly onJump: (lastRowId: TranscriptRowId | undefined) => void;
}

/** Changes when the reader leaves or reaches the end, or a row arrives. */
function TranscriptJumpControl({
  atEnd,
  hasUnread,
  lastRowId,
  onJump,
}: TranscriptJumpControlProps) {
  return (
    <Button
      type="button"
      variant="subtle"
      size="icon-sm"
      className={`transcript-control transcript-jump ${hasUnread ? "has-unread" : ""}`}
      data-visible={!atEnd || undefined}
      aria-hidden={atEnd}
      aria-label={hasUnread ? "Jump to new messages" : "Jump to bottom"}
      disabled={atEnd}
      tabIndex={atEnd ? -1 : 0}
      onClick={() => onJump(lastRowId)}
    >
      <ArrowDown />
      {hasUnread ? <span className="unread-dot" /> : null}
    </Button>
  );
}

/**
 * Older turns that arrive while the reader scrolls on iOS wait until the
 * scroll is still: added mid-scroll, they would push the page down by their
 * height until it settles (see `transcript-scroll-activity.ts`).
 */
function useSettledOlderTurns(
  model: TranscriptViewModel,
  holds: boolean,
  scrolling: boolean,
) {
  const oldest = model.turns[0]?.id;
  const [shownFrom, setShownFrom] = React.useState(oldest);
  if (holds && !scrolling && shownFrom !== oldest) setShownFrom(oldest);
  const from =
    holds && scrolling && shownFrom !== undefined
      ? model.turns.findIndex((turn) => turn.id === shownFrom)
      : -1;
  return from > 0
    ? { model: { ...model, turns: model.turns.slice(from) }, holding: true }
    : { model, holding: false };
}

export function TranscriptViewport(
  props: Omit<
    Parameters<typeof useTranscriptViewport>[0],
    "scrollActivity" | "measureAhead"
  >,
) {
  const [scrollActivity] = React.useState(createTranscriptScrollActivity);
  const scrolling = React.useSyncExternalStore(
    scrollActivity.subscribe,
    scrollActivity.getSnapshot,
    scrollActivity.getSnapshot,
  );
  const settled = useSettledOlderTurns(
    props.model,
    scrollActivity.enabled,
    scrolling,
  );
  const viewportProps = {
    ...props,
    model: settled.model,
    // Held turns show as loading, and no further page loads meanwhile.
    loadingOlder: (props.loadingOlder ?? false) || settled.holding,
    scrollActivity,
    measureAhead: scrollActivity.enabled && !scrolling,
  };
  const {
    model,
    header,
    pinnedContent,
    footer,
    defaultWorkExpanded = false,
    threadView: requestedThreadView,
    showProcessingIndicator = true,
    loadingOlder = false,
    loadOlder,
    historyReady = false,
    hasMore = false,
    olderError,
    focus: requestedFocus,
    onFocusHandled,
    historyWindow,
    promptOutline,
  } = viewportProps;
  const {
    viewportRef,
    listRef,
    measureTurn,
    virtualizer,
    virtualItems,
    totalSize,
    scrollMargin,
    atEnd,
    hasUnread,
    visiblePromptRows,
    refreshVisiblePromptRows,
    historySentinelRef,
    jumpToEnd,
    followRef,
    navigateToRow,
    windowed,
    leaveWindow,
    endAfterWindow,
    endAfterWindowRef,
    newerSentinelRef,
  } = useTranscriptViewport(viewportProps);
  const theme = useTheme();
  const threadView = requestedThreadView ?? theme.threadView;
  // A prompt picked from the outline that the transcript had not loaded:
  // history opens at it, then the transcript scrolls to it like a link.
  const [outlineTarget, setOutlineTarget] = React.useState<{
    readonly promptId: string;
    readonly requestKey: string;
  }>();
  const outlineRowId =
    outlineTarget === undefined
      ? undefined
      : model.rows.find(
          (row) =>
            row.kind === "user-prompt" &&
            row.messageId === outlineTarget.promptId,
        )?.id;
  const focus: TranscriptFocus | undefined =
    requestedFocus ??
    (outlineTarget === undefined || outlineRowId === undefined
      ? undefined
      : { messageId: outlineRowId, requestKey: outlineTarget.requestKey });
  const navigateToEntry = (entry: TranscriptOutlineEntry) => {
    if (entry.anchor !== undefined) {
      setOutlineTarget(undefined);
      navigateToRow(entry.anchor);
      return;
    }
    if (entry.prompt === undefined || promptOutline === undefined) return;
    setOutlineTarget({
      promptId: entry.prompt.id,
      requestKey: crypto.randomUUID(),
    });
    void promptOutline.open(entry.prompt.cursor);
  };
  const focusRef = useMessageFocus({
    focus,
    model,
    virtualizer,
    historyReady,
    hasMore,
    loadingOlder,
    olderError,
    loadOlder,
    onHandled:
      requestedFocus === undefined
        ? () => setOutlineTarget(undefined)
        : onFocusHandled,
  });
  const rowsByTurn = transcriptRowsByTurn(model);
  const processingTurnId = transcriptProgress(model, rowsByTurn);
  // Editing a message previews what the edit removes: every turn after the
  // edited message's turn dims (the rest of that turn dims in CSS).
  // A message that waits for the agent is replaced, and removes nothing.
  const editContext = React.use(MessageEditContext);
  const editedRow =
    editContext?.editingRowId === undefined
      ? undefined
      : model.rows.find((row) => isEditedRow(row, editContext));
  const editingTurnId =
    editedRow === undefined ||
    rowWaitingSubmission(editedRow, editContext) !== undefined
      ? undefined
      : editedRow.turnId;
  const editingTurnIndex =
    editingTurnId === undefined
      ? -1
      : model.turns.findIndex((turn) => turn.id === editingTurnId);
  return (
    <>
      <section
        className="pane-scroll agent-scroll transcript-viewport"
        ref={viewportRef}
        aria-label="Thread transcript"
        aria-live="polite"
        style={{ overflowAnchor: "none" }}
        onScroll={refreshVisiblePromptRows}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the independently scrollable transcript must be keyboard-focusable.
        tabIndex={0}
      >
        <div className="agent-transcript">
          {header}
          {windowed ? null : pinnedContent}
          {loadOlder !== undefined ? (
            <div className="transcript-history-boundary">
              <div
                ref={historySentinelRef}
                className="transcript-history-sentinel"
                aria-hidden="true"
              />
              <div className="transcript-history-status" aria-live="polite">
                {loadingOlder || props.olderError !== undefined ? (
                  <ProcessingIndicator accessibleLabel="Loading older prompts" />
                ) : null}
              </div>
            </div>
          ) : null}
          <div
            ref={listRef}
            className="transcript-virtual-list"
            data-transcript-entry-list=""
            style={{
              height: `${totalSize}px`,
              transitionProperty: "none",
            }}
          >
            {virtualItems.map((item) => {
              const turn = model.turns[item.index];
              if (turn === undefined) return null;
              const rows = rowsByTurn.get(turn.id) ?? [];
              return (
                <div
                  className="transcript-virtual-item"
                  data-index={item.index}
                  data-edit-removes={
                    editingTurnIndex !== -1 && item.index > editingTurnIndex
                      ? ""
                      : undefined
                  }
                  key={item.key}
                  style={
                    {
                      transform: `translateY(${item.start - scrollMargin}px)`,
                      transitionProperty: "none",
                      // Chrome offsets sticky children before this transform;
                      // a message's sticky ⋯ subtracts it (see styles.css).
                      "--transcript-item-offset": `${item.start - scrollMargin}px`,
                    } as React.CSSProperties
                  }
                >
                  <div ref={measureTurn} data-index={item.index}>
                    <TranscriptTurn
                      defaultWorkExpanded={defaultWorkExpanded}
                      view={threadView}
                      turn={turn}
                      rows={rows}
                      processing={
                        showProcessingIndicator && turn.id === processingTurnId
                      }
                      renderRow={renderTranscriptRow}
                    />
                  </div>
                </div>
              );
            })}
          </div>
          {historyWindow === undefined ? (
            footer
          ) : (
            <div className="transcript-history-boundary">
              <div className="transcript-history-status" aria-live="polite">
                {historyWindow.loadingNewer ||
                historyWindow.newerError !== undefined ? (
                  <ProcessingIndicator accessibleLabel="Loading newer prompts" />
                ) : null}
              </div>
              <div
                ref={newerSentinelRef}
                className="transcript-history-sentinel"
                aria-hidden="true"
              />
            </div>
          )}
        </div>
      </section>
      <div className="transcript-controls">
        <TranscriptOutline
          anchors={model.outline}
          prompts={promptOutline?.prompts}
          hasUnloaded={hasMore || windowed}
          visibleRowIds={visiblePromptRows}
          onNavigate={navigateToEntry}
          onOpen={() => {
            refreshVisiblePromptRows();
            promptOutline?.load();
          }}
        />
        <TranscriptJumpControl
          atEnd={atEnd}
          hasUnread={hasUnread}
          lastRowId={model.rows.at(-1)?.id}
          onJump={windowed ? leaveWindow : jumpToEnd}
        />
      </div>
      {focus === undefined ? null : <span hidden ref={focusRef} />}
      {endAfterWindow && !windowed ? (
        <span hidden ref={endAfterWindowRef} />
      ) : null}
      <span hidden ref={followRef} />
    </>
  );
}

/**
 * Hidden behind another tab, the transcript asks once to come forward to show
 * the message a notification links to.
 */
function TranscriptFocusRequest({
  onRequested,
}: {
  readonly onRequested?: () => void;
}) {
  const requested = React.useRef(false);
  return (
    <span
      hidden
      ref={(node) => {
        if (node === null || requested.current) return;
        requested.current = true;
        onRequested?.();
      }}
    />
  );
}

/**
 * A hidden transcript keeps its turns mounted and its scroll offset, so
 * showing it again re-parses nothing and keeps the reading position. While
 * hidden it keeps the element it was hidden with: streamed updates do no work
 * until it is shown, then render once.
 */
// Whether this page has mounted a transcript yet.
let transcriptMounted = false;

// The selection popup loads after the transcript renders, not with it.
const TranscriptSelectionPopup = lazyComponent(() =>
  import("./transcript-selection-popup.js").then((module) => ({
    default: module.TranscriptSelectionPopup,
  })),
);

export function ThreadTranscript({
  onReply,
  canDictate = false,
  ...props
}: React.ComponentProps<typeof TranscriptViewport> & {
  /** Quotes selected text into the composer; absent where nobody writes. */
  readonly onReply?: TranscriptReply;
  readonly canDictate?: boolean;
}) {
  const active = props.active ?? true;
  // A page's first transcript renders in the background: the Thread page
  // commits its header, panes, and composer first, then React renders the
  // rows (Markdown parsing is most of it) in slices that yield to the
  // browser, instead of one long task. Later transcripts, such as after a
  // switch between Threads, render at once as before.
  const [inBackground] = React.useState(() => {
    const first = !transcriptMounted;
    transcriptMounted = true;
    return first;
  });
  const rowsReady = React.useDeferredValue(true, !inBackground);
  const viewport = rowsReady ? (
    <TranscriptViewport {...props} />
  ) : (
    <section
      className="pane-scroll agent-scroll transcript-viewport"
      aria-busy="true"
    />
  );
  const [hiddenViewport, setHiddenViewport] =
    React.useState<React.ReactElement>();
  if (active && hiddenViewport !== undefined) setHiddenViewport(undefined);
  if (!active && hiddenViewport === undefined) setHiddenViewport(viewport);
  return (
    <>
      <React.Activity mode={active ? "visible" : "hidden"}>
        {active ? viewport : (hiddenViewport ?? viewport)}
      </React.Activity>
      {active ? (
        <React.Suspense fallback={null}>
          <TranscriptSelectionPopup onReply={onReply} canDictate={canDictate} />
        </React.Suspense>
      ) : null}
      {active || props.focus === undefined ? null : (
        <TranscriptFocusRequest
          key={props.focus.requestKey}
          onRequested={props.onFocusRequested}
        />
      )}
    </>
  );
}
