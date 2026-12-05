import type { ScreenPermission, ScreenPlace } from "@dx/domain";
import type { ScreenViewer } from "@dxcode/plugin/web/protocol";

/**
 * Every live plugin screen in this tab (wiki/plugin-screens-design.md,
 * "Where a screen is shown"), kept outside React so the screen layer beside
 * the router reads it with `useSyncExternalStore` and the app's pages open
 * and update screens from event handlers.
 *
 * A screen lives while its tab shows it, or while it is docked. Its frame
 * is never moved in the DOM (that reloads it): the layer only changes the
 * frame's box, over the tab's slot, in a corner, or out of sight.
 *
 * Example: Priya opens Huddles' room tab; `openScreen` adds it and the tab
 * renders `<ScreenSlot screen="plg_9/room">`. She opens Settings: the slot
 * goes, the screen asked to keep its dock, so the layer draws it in the
 * corner and it keeps its call.
 */

/** What the app knows of a screen when it opens it (from the Apps list). */
export interface ScreenDescriptor {
  /** `installId/view`: one live screen per install and view. */
  readonly key: string;
  readonly installId: string;
  /** The plugin's name, for its views' state. */
  readonly plugin: string;
  readonly pluginTitle: string;
  readonly view: string;
  readonly title: string;
  /** The active version's tree and version: a new one is an update. */
  readonly tree: string;
  readonly version: string;
  /** The document's URL for this tree, without its sub-path. */
  readonly document: string;
  readonly places: ReadonlyArray<ScreenPlace>;
  readonly dock?: { readonly width: number; readonly height: number };
  readonly allow: ReadonlyArray<ScreenPermission>;
  readonly minWidth?: number;
  readonly viewer: ScreenViewer;
  /**
   * The deployment's guards (`limits.ts`, raised in `DX_PLUGIN_GUARDS`) as
   * Core reads them: a screen that has not said it is drawn within
   * `readySeconds` failed to start (`web.readySeconds`), and dx keeps at
   * most `draftBytes` of its draft (`web.draftBytes`). The shell writes no
   * number of its own.
   */
  readonly readySeconds: number;
  readonly draftBytes: number;
}

export type ScreenStatus = "loading" | "ready" | "failed";

/** Why a screen's tab shows no screen any more. */
export type ScreenGone = "off" | "removed";

export interface ScreenEntry {
  readonly descriptor: ScreenDescriptor;
  /** The sub-path with its query: `/rooms/thr_42?tab=chat`. */
  readonly path: string;
  /**
   * The sub-path the frame's document opened at. A later sub-path reaches
   * the screen by message (`location`), never by a new `src`, which would
   * reload the document and drop a call.
   */
  readonly openedPath: string;
  /** Bumps on each reload, which makes a new frame. */
  readonly generation: number;
  readonly status: ScreenStatus;
  readonly failure?: string;
  /** The screen said `dx.busy(true)`: an update waits for it. */
  readonly busy: boolean;
  /** What the screen saved with `dx.draft.set`, handed back after a reload. */
  readonly draft?: unknown;
  /** The screen asked to keep running docked when its tab closes. */
  readonly keepDock: boolean;
  /** The tab's area while the tab shows the screen. */
  readonly slot?: HTMLElement;
  /** An update that waits for a busy screen. */
  readonly waiting?: ScreenDescriptor;
  /** "Updated to 1.5.1", once the reload is done. */
  readonly updatedTo?: string;
  /** The pop-out window the screen draws into, while it is open. */
  readonly popout?: Window;
}

/** A view a screen's frame watches, forwarded from the shell's realtime connection. */
export interface ScreenWatch {
  readonly key: string;
  /** The frame that asked: a new frame starts its watches again. */
  readonly generation: number;
  readonly id: number;
  readonly view: string;
}

export interface ScreenState {
  readonly screens: ReadonlyArray<ScreenEntry>;
  readonly watches: ReadonlyArray<ScreenWatch>;
  /** A link a screen asked to open, waiting for the person's yes. */
  readonly links: Readonly<Record<string, string>>;
  /** Tabs whose screen went away, and why: the tab says so. */
  readonly gone: Readonly<
    Record<string, { title: string; reason: ScreenGone }>
  >;
}

let state: ScreenState = { screens: [], watches: [], links: {}, gone: {} };
const listeners = new Set<() => void>();

const set = (next: ScreenState) => {
  state = next;
  for (const listener of listeners) listener();
};

const change = (key: string, update: (entry: ScreenEntry) => ScreenEntry) =>
  set({
    ...state,
    screens: state.screens.map((entry) =>
      entry.descriptor.key === key ? update(entry) : entry,
    ),
  });

export const screenStore = {
  subscribe: (listener: () => void) => {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  },
  snapshot: () => state,
};

export const screenOf = (key: string) =>
  state.screens.find((entry) => entry.descriptor.key === key);

/** Where the layer draws a screen now. */
export const screenPlace = (entry: ScreenEntry): "tab" | "dock" | "hidden" =>
  entry.slot !== undefined
    ? "tab"
    : entry.keepDock && entry.descriptor.places.includes("dock")
      ? "dock"
      : "hidden";

/** The screen that holds the dock, other than `key`. */
const dockedOtherThan = (key: string) =>
  state.screens.find(
    (entry) => entry.descriptor.key !== key && screenPlace(entry) === "dock",
  );

/**
 * Opens a screen at a sub-path, or shows the live one again: a screen that
 * is docked returns to its tab with its state.
 */
export const openScreen = (descriptor: ScreenDescriptor, path = "/") => {
  const { [descriptor.key]: _gone, ...gone } = state.gone;
  const live = screenOf(descriptor.key);
  if (live !== undefined) {
    set({ ...state, gone });
    if (live.descriptor.tree !== descriptor.tree) updateScreen(descriptor);
    return;
  }
  set({
    ...state,
    gone,
    screens: [
      ...state.screens,
      {
        descriptor,
        path,
        openedPath: path,
        generation: 1,
        status: "loading",
        busy: false,
        keepDock: false,
      },
    ],
  });
};

/** The tab now shows the screen in `slot`, or no longer does (`undefined`). */
export const attachSlot = (key: string, slot: HTMLElement | undefined) => {
  const entry = screenOf(key);
  if (entry === undefined || entry.slot === slot) return;
  if (slot !== undefined) {
    change(key, (current) => ({ ...current, slot }));
    return;
  }
  // The tab closed: the screen keeps running docked if it asked, and no
  // other screen holds the dock; otherwise it ends.
  if (
    entry.keepDock &&
    entry.descriptor.places.includes("dock") &&
    dockedOtherThan(key) === undefined
  ) {
    const { slot: _slot, ...rest } = entry;
    change(key, () => rest);
    return;
  }
  closeScreen(key);
};

/** Ends a screen: its frame goes, with its pop-out, watches, and link. */
export const closeScreen = (key: string, gone?: ScreenGone) => {
  const entry = screenOf(key);
  if (entry === undefined) return;
  entry.popout?.close();
  const { [key]: _link, ...links } = state.links;
  set({
    screens: state.screens.filter((screen) => screen.descriptor.key !== key),
    watches: state.watches.filter((watch) => watch.key !== key),
    links,
    gone:
      gone === undefined
        ? state.gone
        : {
            ...state.gone,
            [key]: { title: entry.descriptor.pluginTitle, reason: gone },
          },
  });
};

/** The screen said it is drawn. */
export const screenReady = (key: string) =>
  change(key, (entry) => ({ ...entry, status: "ready" }));

/** The screen failed to start: its module, its `mount`, or the ready time. */
export const screenFailed = (key: string, failure: string) =>
  change(key, (entry) =>
    entry.status === "loading"
      ? { ...entry, status: "failed", failure }
      : entry,
  );

/**
 * A new frame on the screen's descriptor: Reload, or an update. It opens
 * at the screen's current sub-path; the old frame's pop-out and watches go
 * with it.
 */
export const reloadScreen = (key: string) => {
  screenOf(key)?.popout?.close();
  set({
    ...state,
    watches: state.watches.filter((watch) => watch.key !== key),
  });
  change(key, (entry) => {
    const { failure: _failure, waiting, popout: _popout, ...rest } = entry;
    return {
      ...rest,
      openedPath: entry.path,
      descriptor: waiting ?? entry.descriptor,
      generation: entry.generation + 1,
      status: "loading",
      busy: false,
      ...(waiting === undefined ? {} : { updatedTo: waiting.version }),
    };
  });
};

/**
 * The install's active version changed. A busy screen keeps running and
 * shows "Update ready · Reload"; any other reloads on the new tree.
 */
export const updateScreen = (descriptor: ScreenDescriptor) => {
  const entry = screenOf(descriptor.key);
  if (entry === undefined) return;
  if (entry.descriptor.tree === descriptor.tree) {
    // Back on the running tree: an update that waited is moot.
    change(descriptor.key, (current) => {
      const { waiting: _waiting, ...rest } = current;
      return { ...rest, descriptor };
    });
    return;
  }
  change(descriptor.key, (current) => ({ ...current, waiting: descriptor }));
  if (!entry.busy) reloadScreen(descriptor.key);
};

export const setScreenBusy = (key: string, busy: boolean) =>
  change(key, (entry) => ({ ...entry, busy }));

export const setScreenDraft = (key: string, draft: unknown) =>
  change(key, (entry) => ({ ...entry, draft }));

export const setScreenKeepDock = (key: string, keepDock: boolean) =>
  change(key, (entry) => ({ ...entry, keepDock }));

export const setScreenPath = (key: string, path: string) =>
  change(key, (entry) => ({ ...entry, path }));

export const setScreenPopout = (key: string, popout: Window | undefined) =>
  change(key, (entry) => {
    const { popout: _popout, ...rest } = entry;
    return popout === undefined ? rest : { ...rest, popout };
  });

export const dismissUpdated = (key: string) =>
  change(key, (entry) => {
    const { updatedTo: _updated, ...rest } = entry;
    return rest;
  });

/** A frame watches a view's state. */
export const addScreenWatch = (watch: ScreenWatch) => {
  const entry = screenOf(watch.key);
  if (entry === undefined || entry.generation !== watch.generation) return;
  set({ ...state, watches: [...state.watches, watch] });
};

export const removeScreenWatch = (key: string, id: number) =>
  set({
    ...state,
    watches: state.watches.filter(
      (watch) => watch.key !== key || watch.id !== id,
    ),
  });

/** A screen asks to open a link, or the person answered (`undefined`). */
export const setScreenLink = (key: string, url: string | undefined) => {
  const { [key]: _old, ...links } = state.links;
  set({
    ...state,
    links: url === undefined ? links : { ...links, [key]: url },
  });
};

/** The document URL the screen's frame opened at. */
export const screenDocumentUrl = (entry: ScreenEntry) =>
  entry.openedPath === "/"
    ? entry.descriptor.document
    : `${entry.descriptor.document}?path=${encodeURIComponent(entry.openedPath)}`;
