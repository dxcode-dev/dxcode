import {
  type HostToScreen,
  isScreenMessage,
  SCREEN_CALL_HEADER,
  SCREEN_CONFIG_ID,
  SCREEN_HOST_KEY,
  SCREEN_MESSAGE,
  type ScreenConfig,
  type ScreenDockState,
  type ScreenHostContext,
  type ScreenHostOpener,
  type ScreenLocation,
  type ScreenToHost,
  type ScreenViewer,
} from "./protocol.js";

/**
 * `@dxcode/plugin/web`: what a plugin's screen imports to run in dx
 * (wiki/plugin-screens-design.md). Bundle it into the screen's module; it
 * imports nothing from dx at run time and writes no dx URL: it reads the
 * URLs Core put in the screen's document.
 *
 * ```js
 * import { defineScreen } from "@dxcode/plugin/web";
 *
 * export default defineScreen((dx) => ({
 *   async mount(root) {
 *     dx.views.watch("dashboard", "oncall", (oncall) => draw(root, oncall));
 *     button.onclick = () => dx.exports.incident_action({ id: "inc_9" });
 *   },
 * }));
 * ```
 *
 * A screen calls its own plugin and nothing else: its exported functions
 * (as the person using the screen; `ctx.caller` names them) and its views'
 * state. Load dx's look with `import "dx:plugin-ui"`, the kit's elements
 * (`<dx-button>`, `<dx-table>`, ...); dx's colors are CSS variables either
 * way (`var(--color-background-primary)`).
 */

export type {
  ScreenDockState,
  ScreenHostContext,
  ScreenLocation,
  ScreenViewer,
} from "./protocol.js";

/** A refused call: `code` is the operation table's (`not_found`, ...). */
export class ScreenCallError extends Error {
  override readonly name = "ScreenCallError";
  constructor(
    message: string,
    readonly code: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** What a screen's code is handed. */
export interface Dx {
  /** Each of the plugin's exported functions: `dx.exports.fn(args)`. */
  readonly exports: Readonly<
    Record<string, (args?: unknown) => Promise<unknown>>
  >;
  readonly views: {
    /** A declared view's state, or the value at a dotted path in it. */
    readonly get: (view: string, path?: string) => Promise<unknown>;
    /**
     * Calls `onChange` with the value now, then on every change, until the
     * returned function is called.
     */
    readonly watch: (
      view: string,
      path: string,
      onChange: (value: unknown) => void,
    ) => () => void;
  };
  /** The person using the screen. */
  readonly viewer: ScreenViewer;
  /** The sub-path the screen shows; `navigate` changes it. */
  readonly location: ScreenLocation;
  /** Moves the screen, and dx's address, to another sub-path. */
  readonly navigate: (path: string) => void;
  /** Calls `listener` when the location changes, such as with Back. */
  readonly onLocation: (
    listener: (location: ScreenLocation) => void,
  ) => () => void;
  /** Input that an update's reload would lose, kept by dx for this screen. */
  readonly draft: {
    readonly get: () => unknown;
    readonly set: (value: unknown) => void;
  };
  /**
   * While true, an update does not reload the screen: its header offers
   * Reload. The old version's files are refused meanwhile.
   */
  readonly busy: (busy: boolean) => void;
  /** Calls `listener` when an update waits for a busy screen. */
  readonly onUpdateReady: (listener: (version: string) => void) => () => void;
  /** Takes a waiting update now. */
  readonly takeUpdate: () => void;
  readonly dock: {
    /** Whether the manifest lets this screen dock. */
    readonly available: boolean;
    /** Keep running in a corner of every dx page when its tab closes. */
    readonly keep: (keep: boolean) => void;
    readonly state: () => ScreenDockState;
    readonly onChange: (
      listener: (state: ScreenDockState) => void,
    ) => () => void;
  };
  readonly popout: {
    /** The manifest lets it pop out and the browser can. */
    readonly available: boolean;
    /**
     * Opens a window above every app, inside a click: draw into its
     * `document` from this screen's own code. The browser picks its size.
     */
    readonly open: (size?: {
      width: number;
      height: number;
    }) => Promise<Window>;
  };
  /** dx's theme now; the variables are already on `:root`. */
  readonly theme: () => ScreenHostContext;
  /**
   * dx's theme changed and is on `:root`: redraw anything drawn from
   * `theme()`. It fires after `theme()` answers the new theme; a
   * `MutationObserver` on `:root` can fire before, when the kit applies the
   * same message first.
   */
  readonly onTheme: (
    listener: (theme: ScreenHostContext) => void,
  ) => () => void;
}

export interface Screen {
  /** Draws the screen into `root` (the document's body). */
  readonly mount: (root: HTMLElement) => void | Promise<void>;
}

const post = (message: ScreenToHost) =>
  parent.postMessage(message, location.origin);

const readConfig = (): ScreenConfig => {
  const block = document.getElementById(SCREEN_CONFIG_ID);
  if (block === null)
    throw new Error(
      "This module runs only as a dx screen, in the document dx writes.",
    );
  return JSON.parse(block.textContent ?? "{}") as ScreenConfig;
};

const applyTheme = (context: ScreenHostContext) => {
  const root = document.documentElement;
  root.style.colorScheme = context.theme;
  for (const [name, value] of Object.entries(context.styles.variables))
    if (name.startsWith("--")) root.style.setProperty(name, value);
};

const listeners = <T>() => {
  const set = new Set<(value: T) => void>();
  return {
    add: (listener: (value: T) => void) => {
      set.add(listener);
      return () => void set.delete(listener);
    },
    emit: (value: T) => {
      for (const listener of set) listener(value);
    },
  };
};

/** The host's first message: who is viewing, the draft, the theme. */
const handshake = () =>
  new Promise<Extract<HostToScreen, { type: "init" }>>((resolve) => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== parent || event.origin !== location.origin) return;
      if (!isScreenMessage(event.data) || event.data.type !== "init") return;
      removeEventListener("message", onMessage);
      resolve(event.data as Extract<HostToScreen, { type: "init" }>);
    };
    addEventListener("message", onMessage);
    post({ dx: SCREEN_MESSAGE, type: "hello" });
  });

const start = async (factory: (dx: Dx) => Screen) => {
  const config = readConfig();
  const init = await handshake();
  applyTheme(init.hostContext);
  let theme = init.hostContext;
  let dockState = init.dock;
  let place = init.location;
  let draft = init.draft;
  const dockChanged = listeners<ScreenDockState>();
  const locationChanged = listeners<ScreenLocation>();
  const updateReady = listeners<string>();
  const themeChanged = listeners<ScreenHostContext>();
  const watchers = new Map<number, () => void>();
  let nextWatch = 1;
  addEventListener("message", (event) => {
    if (event.source !== parent || event.origin !== location.origin) return;
    const data = event.data as unknown;
    // The kit's own message: dx's palette changed.
    if (
      typeof data === "object" &&
      data !== null &&
      (data as { method?: unknown }).method ===
        "ui/notifications/host-context-changed"
    ) {
      theme = (data as { params: ScreenHostContext }).params;
      applyTheme(theme);
      themeChanged.emit(theme);
      return;
    }
    if (!isScreenMessage(data)) return;
    const message = data as HostToScreen;
    if (message.type === "dock-state") {
      dockState = message.state;
      dockChanged.emit(message.state);
    } else if (message.type === "location") {
      place = message.location;
      locationChanged.emit(message.location);
    } else if (message.type === "view-changed") watchers.get(message.id)?.();
    else if (message.type === "update-ready") updateReady.emit(message.version);
  });
  const call = async (operation: string, input: unknown) => {
    const response = await fetch(`${config.calls}${operation}`, {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        [SCREEN_CALL_HEADER]: "1",
      },
      body: JSON.stringify(input),
    });
    const body = (await response.json().catch(() => ({}))) as {
      result?: unknown;
      data?: { code?: string; message?: string };
    };
    if (!response.ok)
      throw new ScreenCallError(
        body.data?.message ?? `dx answered ${response.status}.`,
        body.data?.code ?? "failed",
        response.status,
      );
    return body.result;
  };
  const get = (view: string, path = "") =>
    call("views.get", { viewId: view, path });
  const pip = (
    top as unknown as {
      documentPictureInPicture?: unknown;
    }
  ).documentPictureInPicture;
  const dx: Dx = {
    // Exactly the manifest's exports: `await dx.exports` resolves, since
    // `then` is not one of them.
    exports: Object.freeze(
      Object.fromEntries(
        config.exports.map((fn) => [
          fn,
          (args?: unknown) =>
            call("exports.call", args === undefined ? { fn } : { fn, args }),
        ]),
      ),
    ),
    views: {
      get,
      watch: (view, path, onChange) => {
        const id = nextWatch++;
        let stopped = false;
        let reading = Promise.resolve();
        const read = () => {
          reading = reading
            .then(() => get(view, path))
            .then(
              (value) => {
                if (!stopped) onChange(value);
              },
              () => undefined,
            );
        };
        watchers.set(id, read);
        post({ dx: SCREEN_MESSAGE, type: "watch", id, view });
        read();
        return () => {
          stopped = true;
          watchers.delete(id);
          post({ dx: SCREEN_MESSAGE, type: "unwatch", id });
        };
      },
    },
    viewer: init.viewer,
    get location() {
      return place;
    },
    navigate: (path) => {
      post({ dx: SCREEN_MESSAGE, type: "navigate", path: String(path) });
    },
    onLocation: locationChanged.add,
    draft: {
      get: () => draft,
      set: (value) => {
        draft = value;
        post({ dx: SCREEN_MESSAGE, type: "draft", value });
      },
    },
    busy: (busy) =>
      post({ dx: SCREEN_MESSAGE, type: "busy", busy: busy === true }),
    onUpdateReady: updateReady.add,
    takeUpdate: () => post({ dx: SCREEN_MESSAGE, type: "take-update" }),
    dock: {
      available: config.places.includes("dock"),
      keep: (keep) =>
        post({ dx: SCREEN_MESSAGE, type: "dock", keep: keep === true }),
      state: () => dockState,
      onChange: dockChanged.add,
    },
    popout: {
      available: config.places.includes("popout") && pip !== undefined,
      open: (size = { width: 360, height: 240 }) => {
        const host = (
          parent as unknown as Record<string, ScreenHostOpener | undefined>
        )[SCREEN_HOST_KEY];
        if (host === undefined)
          return Promise.reject(new Error("dx cannot pop this screen out."));
        return host.popout(window, size);
      },
    },
    theme: () => theme,
    onTheme: themeChanged.add,
  };
  const screen = factory(dx);
  await screen.mount(document.body);
  post({ dx: SCREEN_MESSAGE, type: "ready" });
};

/**
 * Starts the screen: dx calls `mount` once the page is ready, then shows
 * it. A `mount` that throws, or does not finish within dx's ready time,
 * shows the person dx's failure notice with Reload.
 */
export const defineScreen = (factory: (dx: Dx) => Screen) => {
  start(factory).catch((error: unknown) => {
    post({
      dx: SCREEN_MESSAGE,
      type: "error",
      message: error instanceof Error ? error.message : String(error),
    });
  });
  return factory;
};
