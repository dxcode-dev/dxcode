import { pluginStyleVariables } from "@dx/api/views/view-frame.mjs";
import {
  type HostToScreen,
  isScreenMessage,
  SCREEN_HOST_KEY,
  SCREEN_MESSAGE,
  SCREEN_MESSAGE_CHARS,
  type ScreenDockState,
  type ScreenHostContext,
  type ScreenHostOpener,
  screenLocationOf,
  screenReadyMs,
  type ScreenToHost,
} from "@dxcode/plugin/web/protocol";
import {
  addScreenWatch,
  closeScreen,
  isNewVersion,
  reloadScreen,
  removeScreenWatch,
  type ScreenDescriptor,
  screenFailed,
  screenOf,
  screenPlace,
  screenReady,
  screenStore,
  setScreenBusy,
  setScreenDraft,
  setScreenKeepDock,
  setScreenLink,
  setScreenPath,
  setScreenPopout,
  updateScreen,
} from "./screen-store.js";

/**
 * The host side of a screen's frame (wiki/plugin-screens-design.md, "What
 * keeps one screen from breaking the shell"): it answers the screen's
 * messages (`@dxcode/plugin/web/protocol`) and the kit's, starts the
 * ready time (`web.readySeconds`), keeps the screen's draft and busy flag, opens its
 * pop-out, and tells it where it is drawn and which views changed.
 *
 * Each message is taken only from that frame's own window, on dx's origin.
 * A frame's code can reach the shell anyway (the frame is no security
 * boundary); the checks keep one screen's messages from acting for another.
 */

/**
 * What the shell itself does for a screen: move its address when the
 * screen moves to a sub-path, and log an error after it started. Watches,
 * links, and every other ask live in the screen store.
 */
export type ScreenHostEvent =
  | { readonly type: "navigate"; readonly key: string; readonly path: string }
  | { readonly type: "error"; readonly key: string; readonly message: string };

const hostListeners = new Set<(event: ScreenHostEvent) => void>();

/** Hears the shell's screen events; returns the unsubscribe. */
export const subscribeScreenHostEvents = (
  listener: (event: ScreenHostEvent) => void,
) => {
  hostListeners.add(listener);
  return () => void hostListeners.delete(listener);
};

const emit = (event: ScreenHostEvent) => {
  for (const listener of hostListeners) listener(event);
};

/** A link the shell offers to open: the web's own schemes only. */
const OPENABLE_LINK = /^https?:\/\//i;

interface Frame {
  readonly key: string;
  readonly window: Window;
  readonly generation: number;
  timer: ReturnType<typeof setTimeout> | undefined;
}

const frames = new Map<string, Frame>();
let theme: { scheme: "light" | "dark"; palette: string } = {
  scheme: "light",
  palette: "daydream",
};

const hostContext = (): ScreenHostContext => ({
  theme: theme.scheme,
  styles: { variables: pluginStyleVariables(theme.palette, theme.scheme) },
});

const post = (key: string, message: HostToScreen | Record<string, unknown>) => {
  const frame = frames.get(key);
  try {
    frame?.window.postMessage(message, window.location.origin);
  } catch {
    // A frame mid-reload has no window to post to.
  }
};

const dockState = (key: string): ScreenDockState => {
  const entry = screenOf(key);
  return entry !== undefined && screenPlace(entry) === "dock" ? "dock" : "tab";
};

/** dx's theme changed: every screen hears it, as the kit expects. */
export const setScreensTheme = (scheme: "light" | "dark", palette: string) => {
  if (theme.scheme === scheme && theme.palette === palette) return;
  theme = { scheme, palette };
  for (const key of frames.keys())
    post(key, {
      jsonrpc: "2.0",
      method: "ui/notifications/host-context-changed",
      params: hostContext(),
    });
};

/** Tells a screen it moved between its tab and the dock. */
export const tellDockState = (key: string, state: ScreenDockState) =>
  post(key, { dx: SCREEN_MESSAGE, type: "dock-state", state });

/** Tells a screen a view it watches changed; it reads it again. */
export const tellViewChanged = (key: string, id: number) =>
  post(key, { dx: SCREEN_MESSAGE, type: "view-changed", id });

/** The shell moved the screen to a sub-path, such as with Back. */
export const moveScreen = (key: string, path: string) => {
  const entry = screenOf(key);
  if (entry === undefined || entry.path === path) return;
  setScreenPath(key, path);
  post(key, {
    dx: SCREEN_MESSAGE,
    type: "location",
    location: screenLocationOf(path),
  });
};

/**
 * The install's active version changed. A busy screen hears
 * `update-ready` and keeps running; any other reloads on the new tree.
 */
export const updateLiveScreen = (descriptor: ScreenDescriptor) => {
  const entry = screenOf(descriptor.key);
  if (entry === undefined) return;
  updateScreen(descriptor);
  if (entry.busy && isNewVersion(entry.descriptor, descriptor))
    post(descriptor.key, {
      dx: SCREEN_MESSAGE,
      type: "update-ready",
      version: descriptor.version,
    });
};

/**
 * The draft dx keeps: the JSON the screen sent, as JSON, when it fits; a
 * value JSON cannot hold (a `Blob`, a `Map`) is kept as what JSON makes of
 * it, never as the original. Undefined when it does not fit.
 */
const draftOf = (
  value: unknown,
  mostBytes: number,
): { readonly draft: unknown } | undefined => {
  try {
    const text = JSON.stringify(value) ?? "null";
    if (new TextEncoder().encode(text).byteLength > mostBytes) return undefined;
    return { draft: JSON.parse(text) as unknown };
  } catch {
    return undefined;
  }
};

const handle = (frame: Frame, message: ScreenToHost) => {
  const { key } = frame;
  const entry = screenOf(key);
  if (entry === undefined || entry.generation !== frame.generation) return;
  switch (message.type) {
    case "hello":
      placeHeard.set(key, dockState(key));
      post(key, {
        dx: SCREEN_MESSAGE,
        type: "init",
        viewer: entry.descriptor.viewer,
        location: screenLocationOf(entry.path),
        ...(entry.draft === undefined ? {} : { draft: entry.draft }),
        dock: dockState(key),
        hostContext: hostContext(),
      });
      return;
    case "ready":
      clearTimeout(frame.timer);
      if (entry.status === "loading") screenReady(key);
      return;
    case "error":
      if (entry.status === "loading") {
        clearTimeout(frame.timer);
        screenFailed(
          key,
          String(message.message).slice(0, SCREEN_MESSAGE_CHARS),
        );
      } else
        emit({
          type: "error",
          key,
          message: String(message.message).slice(0, SCREEN_MESSAGE_CHARS),
        });
      return;
    case "busy":
      setScreenBusy(key, message.busy === true);
      // Done: an update that waited for it applies now.
      if (message.busy !== true && entry.waiting !== undefined)
        reloadScreen(key);
      return;
    case "draft": {
      const mostBytes = entry.descriptor.draftBytes;
      const kept = draftOf(message.value, mostBytes);
      if (kept !== undefined) setScreenDraft(key, kept.draft);
      else
        emit({
          type: "error",
          key,
          message: `A draft holds at most ${mostBytes.toLocaleString("en-US")} bytes of JSON; dx kept the last one that fit.`,
        });
      return;
    }
    case "navigate": {
      const path = screenLocationOf(String(message.path));
      const next =
        path.path +
        (Object.keys(path.query).length === 0
          ? ""
          : `?${new URLSearchParams(path.query).toString()}`);
      setScreenPath(key, next);
      // The screen's own `dx.location` follows, with no reload.
      post(key, { dx: SCREEN_MESSAGE, type: "location", location: path });
      emit({ type: "navigate", key, path: next });
      return;
    }
    case "dock":
      setScreenKeepDock(key, message.keep === true);
      // Docked and no longer kept: nothing shows it, so it ends.
      if (message.keep !== true && entry.slot === undefined) closeScreen(key);
      return;
    case "watch":
      if (
        !addScreenWatch({
          key,
          generation: frame.generation,
          id: Number(message.id),
          view: String(message.view),
        })
      )
        emit({
          type: "error",
          key,
          message: `A screen watches at most ${entry.descriptor.watchesPerScreen.toLocaleString("en-US")} views at once (the deployment's web.watchesPerScreen); dx did not watch ${String(message.view).slice(0, SCREEN_MESSAGE_CHARS)}.`,
        });
      return;
    case "unwatch":
      removeScreenWatch(key, Number(message.id));
      return;
    case "take-update":
      if (entry.waiting !== undefined) reloadScreen(key);
      return;
  }
};

/**
 * Starts hosting a frame's window: its messages, and its ready time. The
 * returned function stops it. A frame that reloads starts again with its
 * new window.
 */
export const hostScreenFrame = (
  key: string,
  generation: number,
  target: Window,
) => {
  const frame: Frame = {
    key,
    window: target,
    generation,
    timer: undefined,
  };
  // The deployment's ready time, as the screen's descriptor carries it.
  const readySeconds = screenOf(key)?.descriptor.readySeconds;
  if (readySeconds !== undefined)
    frame.timer = setTimeout(
      () =>
        screenFailed(
          key,
          `It did not finish starting within ${readySeconds.toLocaleString("en-US")} seconds.`,
        ),
      screenReadyMs(readySeconds),
    );
  frames.set(key, frame);
  const onMessage = (event: MessageEvent) => {
    if (event.source !== frame.window) return;
    if (event.origin !== window.location.origin) return;
    const data = event.data as unknown;
    // The kit's link: `{ source: "dx-view", type: "open", url }`.
    if (
      typeof data === "object" &&
      data !== null &&
      (data as { source?: unknown }).source === "dx-view" &&
      (data as { type?: unknown }).type === "open"
    ) {
      const url = String((data as { url?: unknown }).url);
      if (OPENABLE_LINK.test(url)) setScreenLink(key, url);
      return;
    }
    if (isScreenMessage(data)) handle(frame, data as ScreenToHost);
  };
  window.addEventListener("message", onMessage);
  return () => {
    clearTimeout(frame.timer);
    window.removeEventListener("message", onMessage);
    if (frames.get(key) === frame) frames.delete(key);
  };
};

type DocumentPictureInPicture = {
  requestWindow(options?: { width?: number; height?: number }): Promise<Window>;
};

const documentPip = () =>
  (window.top as { documentPictureInPicture?: DocumentPictureInPicture } | null)
    ?.documentPictureInPicture;

/**
 * The pop-out: a screen's click asks through `SCREEN_HOST_KEY` on this
 * window, synchronously, so the click's activation still holds when dx
 * calls `documentPictureInPicture.requestWindow()` in the top window. The
 * screen draws into the window from its own realm, so its media keep
 * playing. Only a screen that declares `popout` gets one, one at a time.
 */
const opener: ScreenHostOpener = {
  popout: async (screen, size) => {
    const frame = [...frames.values()].find(
      (candidate) => candidate.window === screen,
    );
    const entry = frame === undefined ? undefined : screenOf(frame.key);
    const pip = documentPip();
    if (frame === undefined || entry === undefined)
      throw new Error("dx does not host this screen.");
    if (!entry.descriptor.places.includes("popout"))
      throw new Error("This screen does not declare popout.");
    if (pip === undefined)
      throw new Error("This browser cannot pop a screen out.");
    for (const other of screenStore.snapshot().screens)
      if (other.popout !== undefined) other.popout.close();
    const popout = await pip.requestWindow({
      width: Math.round(size.width),
      height: Math.round(size.height),
    });
    popout.addEventListener(
      "pagehide",
      () => {
        if (screenOf(frame.key)?.popout === popout)
          setScreenPopout(frame.key, undefined);
      },
      { once: true },
    );
    setScreenPopout(frame.key, popout);
    return popout;
  },
};

/** Each screen's place as it last heard it. */
const placeHeard = new Map<string, ScreenDockState>();

/** Tells each screen when it moves between its tab and the dock. */
const tellPlaces = () => {
  for (const entry of screenStore.snapshot().screens) {
    const place = screenPlace(entry);
    if (place === "hidden") continue;
    const { key } = entry.descriptor;
    if (placeHeard.get(key) === place) continue;
    placeHeard.set(key, place);
    tellDockState(key, place);
  }
};

/**
 * dx's theme as the shell's document root carries it (`useDocumentTheme`
 * writes `data-resolved-appearance` and `data-palette`).
 */
const readShellTheme = () => {
  const root = document.documentElement.dataset;
  setScreensTheme(
    root.resolvedAppearance === "dark" ? "dark" : "light",
    root.palette ?? "daydream",
  );
};

/**
 * Starts the screen host for as long as the layer lives: hangs the pop-out
 * opener on this window, for screens' clicks to reach; tells screens where
 * they are drawn; and follows dx's theme on the shell's document root.
 */
export const installScreenHost = () => {
  (window as unknown as Record<string, ScreenHostOpener>)[SCREEN_HOST_KEY] =
    opener;
  const stop = screenStore.subscribe(tellPlaces);
  readShellTheme();
  const themeWatch = new MutationObserver(readShellTheme);
  themeWatch.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-resolved-appearance", "data-palette"],
  });
  return () => {
    stop();
    themeWatch.disconnect();
    placeHeard.clear();
    delete (window as unknown as Record<string, unknown>)[SCREEN_HOST_KEY];
  };
};

export { closeScreen };
