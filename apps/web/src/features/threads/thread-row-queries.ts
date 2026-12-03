import { GetThreadListItemEndpoint } from "@dx/api";
import type { ThreadId, UserId } from "@dx/domain";
import type { InfiniteData, QueryClient } from "@tanstack/react-query";
import { dxClient } from "../../shared/api/client.js";
import { shareEqualData } from "../../shared/query/structural-sharing.js";
import {
  belongsInLoadedList,
  listOrder,
  millis,
} from "./thread-list-order-queries.js";
import { isOptimisticThread } from "./thread-mutations.js";
import {
  invalidateThreadLists,
  THREAD_FRESHNESS_SLO_MS,
  type ThreadListClientItem,
  type ThreadPage,
  threadKeys,
} from "./thread-queries.js";
import {
  requestedChanges,
  withChanges,
} from "./thread-requested-change-queries.js";
import { openThreadSeen } from "./thread-seen-mutations.js";

type Row = ThreadListClientItem;
type ListData = InfiniteData<ThreadPage, unknown>;

/** Hints for one Thread within this window share one row read. */
export const THREAD_ROW_COALESCE_MS = 250;

/**
 * Changes that move a row between lists, under another parent, or change
 * what its children show: the lists are refetched instead of patched.
 */
const isStructural = (cached: Row, row: Row) =>
  cached.lifecycleState !== row.lifecycleState ||
  millis(cached.pinnedAt) !== millis(row.pinnedAt) ||
  cached.parentThreadId !== row.parentThreadId ||
  cached.color !== row.color;

/**
 * Replaces the Thread's row and moves it to its place by list order, keeping
 * every other row where it was. Returns `rows` itself when nothing changed.
 */
const placeRow = <Rows extends ReadonlyArray<Row> | undefined>(
  rows: Rows,
  row: Row,
): Rows => {
  if (rows === undefined) return rows;
  const index = rows.findIndex(({ id }) => id === row.id);
  if (index === -1) return rows;
  const cached = rows[index] as Row;
  const next = shareEqualData(cached, row);
  if (next === cached) return rows;
  const others = rows.filter((_, position) => position !== index);
  const at = others.findIndex((other) => listOrder(next, other) < 0);
  const position = at === -1 ? others.length : at;
  return [
    ...others.slice(0, position),
    next,
    ...others.slice(position),
  ] as unknown as Rows;
};

const withoutChildCount = ({
  childCount: _count,
  childActivity: _activity,
  ...row
}: Row): Row => row;

/** A change in what a parent's child count shows for this child. */
const movesParentCount = (cached: Row, row: Row) =>
  cached.activityStatus !== row.activityStatus ||
  cached.turnFailed !== row.turnFailed ||
  cached.unread !== row.unread;

const listRows = (data: ListData | undefined, threadId: ThreadId) =>
  data?.pages.flatMap((page) =>
    [...page.items, ...(page.children ?? [])].filter(
      ({ id }) => id === threadId,
    ),
  ) ?? [];

/** Only a roots list's own items show a child count. */
const isRootsList = (queryKey: readonly unknown[]) =>
  (queryKey[3] as { readonly tree?: unknown } | undefined)?.tree === "roots";

/** Each page's rows in list order, page after page. */
const pagesInOrder = (data: ListData) =>
  data.pages.every((page, index) => {
    const next = data.pages[index + 1]?.items[0];
    const last = page.items.at(-1);
    return (
      next === undefined || last === undefined || listOrder(last, next) <= 0
    );
  });

/**
 * A patch keeps a list's fetch time but restarts its refetch-interval timer,
 * so while hints keep arriving the list would never poll. A list last
 * fetched a poll interval ago is refetched with the patch.
 */
const isDue = (fetchedAt: number) =>
  Date.now() - fetchedAt >= THREAD_FRESHNESS_SLO_MS;

/** How long this browser's own `/seen` may explain a Thread's next hint. */
const SEEN_ECHO_MS = 5_000;
const seenEchoes = new Map<ThreadId, number>();

/**
 * This browser is marking the Thread seen: the `thread.invalidated` that
 * Core publishes for it changes the row's unread state, not the Thread's
 * detail, so the next hint need not read the detail again (#1438).
 */
export const expectSeenEcho = (threadId: ThreadId) => {
  seenEchoes.set(threadId, Date.now());
};

const takeSeenEcho = (threadId: ThreadId) => {
  const at = seenEchoes.get(threadId);
  seenEchoes.delete(threadId);
  return at !== undefined && Date.now() - at < SEEN_ECHO_MS;
};

const withoutSeen = ({
  unread: _unread,
  childActivity: _children,
  ...row
}: Row) => row;

/** The row moved beyond being seen: something its detail may show, too. */
const changedBeyondSeen = (cached: Row, row: Row) => {
  const before = withoutSeen(cached);
  return shareEqualData(before, withoutSeen(row)) !== before;
};

interface PendingRow {
  timer?: ReturnType<typeof setTimeout>;
  running: boolean;
  /** A `thread.invalidated` hint: refetch detail; refetch lists when no list holds the row. */
  thread: boolean;
  /** A `changes.invalidated` hint: patch lists whose totals may be stale. */
  changes: boolean;
  summaryChanged: boolean;
}

/**
 * Keeps cached Thread list rows current from realtime hints by reading one
 * Thread's row and patching it into every cached list that holds it.
 */
export class ThreadListRows {
  readonly #client: QueryClient;
  readonly #userId: UserId;
  readonly #fetchRow: (threadId: ThreadId) => Promise<Row>;
  readonly #isViewing: (threadId: ThreadId) => boolean;
  readonly #pending = new Map<ThreadId, PendingRow>();
  /** Bumped by `stop`, so a read that outlives it patches nothing. */
  #generation = 0;

  constructor(
    client: QueryClient,
    userId: UserId,
    fetchRow: (threadId: ThreadId) => Promise<Row> = getThreadListItem,
    isViewing: (threadId: ThreadId) => boolean = () => false,
  ) {
    this.#client = client;
    this.#userId = userId;
    this.#fetchRow = fetchRow;
    this.#isViewing = isViewing;
  }

  /** The Thread changed: its row, detail, or both. */
  threadChanged(threadId: ThreadId) {
    this.#schedule(threadId, (pending) => {
      pending.thread = true;
    });
  }

  /**
   * The Thread's Changes moved. Lists holding it are patched when its totals
   * moved, or when they hold it without totals because they were loaded
   * while its Changes were stale or not yet captured. Shared lists carry no
   * totals.
   */
  changesChanged(threadId: ThreadId, summaryChanged: boolean) {
    this.#schedule(threadId, (pending) => {
      pending.changes = true;
      pending.summaryChanged ||= summaryChanged;
    });
  }

  stop() {
    this.#generation += 1;
    for (const pending of this.#pending.values())
      if (pending.timer !== undefined) clearTimeout(pending.timer);
    this.#pending.clear();
  }

  #schedule(threadId: ThreadId, change: (pending: PendingRow) => void) {
    const pending = this.#pending.get(threadId) ?? {
      running: false,
      thread: false,
      changes: false,
      summaryChanged: false,
    };
    change(pending);
    this.#pending.set(threadId, pending);
    if (pending.timer === undefined && !pending.running)
      pending.timer = setTimeout(
        () => void this.#run(threadId, pending),
        THREAD_ROW_COALESCE_MS,
      );
  }

  async #run(threadId: ThreadId, pending: PendingRow) {
    pending.timer = undefined;
    const { thread, changes, summaryChanged } = pending;
    pending.thread = false;
    pending.changes = false;
    pending.summaryChanged = false;
    pending.running = true;
    await this.#refresh(threadId, { thread, changes, summaryChanged }).catch(
      () => this.#refetchLists(),
    );
    pending.running = false;
    // Hints that arrived during the read get a read of their own.
    if (this.#pending.get(threadId) !== pending) return;
    if (pending.thread || pending.changes)
      pending.timer = setTimeout(
        () => void this.#run(threadId, pending),
        THREAD_ROW_COALESCE_MS,
      );
    else this.#pending.delete(threadId);
  }

  #refetchLists() {
    return invalidateThreadLists(this.#client, this.#userId, {
      cancelRefetch: false,
    });
  }

  async #refresh(
    threadId: ThreadId,
    hint: Pick<PendingRow, "thread" | "changes" | "summaryChanged">,
  ) {
    const client = this.#client;
    const userId = this.#userId;
    const generation = this.#generation;
    const refetchDetail = () =>
      void client.invalidateQueries({
        queryKey: threadKeys.detail(userId, threadId),
      });
    // The echo of this browser's own `/seen` reads the row only; the detail
    // is read again only if the row shows more than the Thread being seen.
    const seenEcho = hint.thread && takeSeenEcho(threadId);
    // Restart a detail read already in flight: it may predate the change.
    if (hint.thread && !seenEcho) refetchDetail();
    const lists = client
      .getQueryCache()
      .findAll({ queryKey: threadKeys.lists(userId) })
      .flatMap((query) => {
        const rows = listRows(
          query.state.data as ListData | undefined,
          threadId,
        );
        return rows.length === 0 ? [] : [{ queryKey: query.queryKey, rows }];
      });
    const shared = (
      client.getQueryData<ReadonlyArray<Row>>(threadKeys.shared(userId)) ?? []
    ).filter(({ id }) => id === threadId);
    const cached = [...lists.flatMap(({ rows }) => rows), ...shared];
    const refetchLists = () => this.#refetchLists();
    // A Thread no list holds yet, such as a new one.
    if (cached.length === 0) {
      if (hint.thread) await refetchLists();
      return;
    }
    if (
      !hint.thread &&
      !lists.some(({ rows }) =>
        rows.some((row) => hint.summaryChanged || row.changes === undefined),
      )
    )
      return;
    if (cached.some(isOptimisticThread)) return refetchLists();
    let row: Row;
    try {
      // The row can predate an archive, pin, or rename this page asked for.
      row = await requestedChanges(client).read(
        () => this.#fetchRow(threadId),
        (fetched, unseen) => withChanges(fetched, unseen.get(threadId)),
      );
    } catch {
      // Gone, no longer shared with this person, or unreachable.
      return refetchLists();
    }
    if (generation !== this.#generation) return;
    // The Thread settled while this viewer already had it open and visible,
    // e.g. a brief presence drop or reconnect raced with settlement: mark it
    // seen right away so leaving the Thread does not reveal a stale blue dot.
    if (row.unread === true && this.#isViewing(threadId)) {
      const { unread: _unread, ...seen } = row;
      row = seen;
      openThreadSeen(client, userId, threadId, { force: true });
      if (row.parentThreadId !== undefined)
        this.threadChanged(row.parentThreadId);
    }
    if (
      seenEcho &&
      cached.some((cachedRow) => changedBeyondSeen(cachedRow, row))
    )
      refetchDetail();
    if (cached.some((cachedRow) => isStructural(cachedRow, row)))
      return refetchLists();
    // A parent's row counts its working, unread, and failed children; the
    // hint names only the child, so the parent's row is read too.
    const parentId = row.parentThreadId;
    if (
      parentId !== undefined &&
      cached.some((cachedRow) => movesParentCount(cachedRow, row)) &&
      client
        .getQueryCache()
        .findAll({ queryKey: threadKeys.lists(userId) })
        .some(
          (query) =>
            listRows(query.state.data as ListData | undefined, parentId)
              .length > 0,
        )
    )
      this.threadChanged(parentId);

    const childRow = withoutChildCount(row);
    for (const { queryKey } of lists) {
      const itemRow = isRootsList(queryKey) ? row : childRow;
      const data = client.getQueryData<ListData>(queryKey);
      if (data === undefined) continue;
      let changed = false;
      const pages = data.pages.map((page) => {
        const items = placeRow(page.items, itemRow);
        const children = placeRow(page.children, childRow);
        if (items === page.items && children === page.children) return page;
        changed = true;
        return {
          ...page,
          items,
          ...(children === undefined ? {} : { children }),
        };
      });
      if (!changed) continue;
      const next = { ...data, pages };
      const fetchedAt = client.getQueryState(queryKey)?.dataUpdatedAt ?? 0;
      client.setQueryData<ListData>(queryKey, next, { updatedAt: fetchedAt });
      // The row belongs on another loaded page, or the list is due its
      // minute refetch, which every patch postpones: refetch it.
      if (!pagesInOrder(next) || isDue(fetchedAt))
        void client.invalidateQueries(
          { queryKey, exact: true },
          { cancelRefetch: false },
        );
    }
    // A list that should now show the row but has not loaded it, such as the
    // sidebar after an older Thread's activity moved it to the top.
    if (hint.thread && lists.length > 0) {
      const holding = new Set(lists.map(({ queryKey }) => queryKey));
      for (const query of client
        .getQueryCache()
        .findAll({ queryKey: threadKeys.lists(userId) })) {
        const data = query.state.data as ListData | undefined;
        if (
          !holding.has(query.queryKey) &&
          data !== undefined &&
          belongsInLoadedList(query.queryKey, data, row)
        )
          void client.invalidateQueries(
            { queryKey: query.queryKey, exact: true },
            { cancelRefetch: false },
          );
      }
    }
    if (shared.length > 0) {
      const sharedKey = threadKeys.shared(userId);
      const fetchedAt = client.getQueryState(sharedKey)?.dataUpdatedAt ?? 0;
      client.setQueryData<ReadonlyArray<Row>>(
        sharedKey,
        (current) => current && placeRow(current, childRow),
        { updatedAt: fetchedAt },
      );
      if (isDue(fetchedAt))
        void client.invalidateQueries(
          { queryKey: sharedKey, exact: true },
          { cancelRefetch: false },
        );
    }
  }
}

/** One Thread's sidebar row, exactly as the requester's lists hold it. */
export const getThreadListItem = async (
  threadId: ThreadId,
  signal?: AbortSignal,
): Promise<ThreadListClientItem> =>
  (
    await dxClient.call(
      GetThreadListItemEndpoint,
      { params: { threadId } },
      { signal },
    )
  ).data;
