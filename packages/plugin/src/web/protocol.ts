/**
 * The messages between a plugin's screen and the dx page that hosts it
 * (wiki/plugin-screens-design.md, "Where a screen is shown" and "What keeps
 * one screen from breaking the shell"). The screen's frame is on dx's own
 * origin, so both sides post to that origin only and check
 * `event.source`. `@dxcode/plugin/web` and Core's error script post the
 * frame's side; dx's screen host posts the other.
 *
 * Example: a screen that finished drawing posts
 * `{ dx: "screen", type: "ready" }`; the host clears its loading notice.
 */

/** Marks every message of this protocol. */
export const SCREEN_MESSAGE = "screen" as const;

/** The JSON block, in the screen's document, that `defineScreen` reads. */
export const SCREEN_CONFIG_ID = "dx-screen";

/**
 * The header every call from a screen's SDK carries, set to `1`. A
 * cross-site form or a no-cors fetch cannot send a custom header, so Core's
 * call route refuses a request without it (its CSRF check).
 */
export const SCREEN_CALL_HEADER = "x-dx-screen";

/** The specifier a screen imports to load `@dxcode/plugin-ui`. */
export const PLUGIN_UI_SPECIFIER = "dx:plugin-ui";

/**
 * Where the host hangs its pop-out opener on its own window, for a screen's
 * click to reach synchronously: a `Window` cannot be posted.
 */
export const SCREEN_HOST_KEY = "dx.screen-host";

/** What Core writes into the screen's document (`SCREEN_CONFIG_ID`). */
export interface ScreenConfig {
  readonly installId: string;
  readonly view: string;
  readonly title: string;
  /** The operations' URL, ending in `/`: `calls + "exports.call"`. */
  readonly calls: string;
  /** The tree's files, ending in `/`. */
  readonly files: string;
  /** The sub-path the screen opened at. */
  readonly location: ScreenLocation;
  /** Where the manifest lets the screen show. */
  readonly places: ReadonlyArray<"tab" | "dock" | "popout">;
  /**
   * The functions the manifest's `exports` lists, by name: `dx.exports`
   * holds exactly these, as a plain object, so reading any other property
   * (`then`, `toJSON`) answers `undefined` and calls nothing.
   */
  readonly exports: ReadonlyArray<string>;
}

/** The longest message a screen's error report carries to the host. */
export const SCREEN_MESSAGE_CHARS = 500;

/** The host's ready timer, from the guard's seconds (`web.readySeconds`). */
export const screenReadyMs = (seconds: number) => seconds * 1_000;

export interface ScreenLocation {
  /** Always starts with `/`: `/rooms/thr_42`. */
  readonly path: string;
  /** The query, without `?`, as `{ name: value }`. */
  readonly query: Readonly<Record<string, string>>;
}

/** Who is using the screen, and what they may do to the install. */
export interface ScreenViewer {
  readonly name: string;
  readonly handle?: string;
  readonly role: "owner" | "admin" | "member";
}

/** Where the host draws the screen now. */
export type ScreenDockState = "tab" | "dock";

/** dx's theme for a screen, as MCP Apps host context. */
export interface ScreenHostContext {
  readonly theme: "light" | "dark";
  readonly styles: {
    readonly variables: Readonly<Record<string, string>>;
  };
}

/** From the screen to the host. */
export type ScreenToHost =
  | { readonly dx: typeof SCREEN_MESSAGE; readonly type: "hello" }
  | { readonly dx: typeof SCREEN_MESSAGE; readonly type: "ready" }
  | {
      readonly dx: typeof SCREEN_MESSAGE;
      readonly type: "error";
      /**
       * Before `ready`, the screen failed to start (its module did not
       * load, or `mount` threw); after it, an uncaught error the host logs.
       */
      readonly message: string;
    }
  | {
      readonly dx: typeof SCREEN_MESSAGE;
      readonly type: "busy";
      readonly busy: boolean;
    }
  | {
      readonly dx: typeof SCREEN_MESSAGE;
      readonly type: "draft";
      readonly value: unknown;
    }
  | {
      readonly dx: typeof SCREEN_MESSAGE;
      readonly type: "navigate";
      readonly path: string;
    }
  | {
      readonly dx: typeof SCREEN_MESSAGE;
      readonly type: "dock";
      readonly keep: boolean;
    }
  | {
      readonly dx: typeof SCREEN_MESSAGE;
      readonly type: "watch";
      readonly id: number;
      readonly view: string;
    }
  | {
      readonly dx: typeof SCREEN_MESSAGE;
      readonly type: "unwatch";
      readonly id: number;
    }
  /** The screen takes a waiting update now. */
  | { readonly dx: typeof SCREEN_MESSAGE; readonly type: "take-update" };

/** From the host to the screen. */
export type HostToScreen =
  | {
      readonly dx: typeof SCREEN_MESSAGE;
      readonly type: "init";
      readonly viewer: ScreenViewer;
      readonly location: ScreenLocation;
      /** What the screen saved with `dx.draft.set` before a reload. */
      readonly draft?: unknown;
      readonly dock: ScreenDockState;
      readonly hostContext: ScreenHostContext;
    }
  | {
      readonly dx: typeof SCREEN_MESSAGE;
      readonly type: "dock-state";
      readonly state: ScreenDockState;
    }
  | {
      readonly dx: typeof SCREEN_MESSAGE;
      readonly type: "location";
      readonly location: ScreenLocation;
    }
  | {
      readonly dx: typeof SCREEN_MESSAGE;
      readonly type: "view-changed";
      readonly id: number;
    }
  | {
      readonly dx: typeof SCREEN_MESSAGE;
      readonly type: "update-ready";
      readonly version: string;
    };

/** The opener the host hangs on its window under `SCREEN_HOST_KEY`. */
export interface ScreenHostOpener {
  /**
   * Opens the pop-out for the screen whose window is `screen`, inside the
   * click that asked: Document Picture-in-Picture in the top window.
   */
  readonly popout: (
    screen: Window,
    size: { readonly width: number; readonly height: number },
  ) => Promise<Window>;
}

/** Whether `data` is a message of this protocol. */
export const isScreenMessage = (
  data: unknown,
): data is { readonly dx: typeof SCREEN_MESSAGE; readonly type: string } =>
  typeof data === "object" &&
  data !== null &&
  (data as { dx?: unknown }).dx === SCREEN_MESSAGE &&
  typeof (data as { type?: unknown }).type === "string";

/** `/rooms/thr_42?tab=chat` as a location. */
export const screenLocationOf = (path: string): ScreenLocation => {
  const url = new URL(
    path.startsWith("/") ? path : `/${path}`,
    "http://screen.invalid",
  );
  return {
    path: url.pathname,
    query: Object.fromEntries(url.searchParams),
  };
};
