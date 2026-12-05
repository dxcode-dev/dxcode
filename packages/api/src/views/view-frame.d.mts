export declare const VIEW_LANGUAGE: "dx-view";
export declare const VIEW_MAX_HEIGHT: number;
export declare const VIEW_FRAME_MESSAGE: "dx-view";
export declare const VIEW_HOST_MESSAGE: "dx-view-host";
/**
 * The Web app's design system as MCP Apps cards and dx-views read it,
 * generated from themes.css and tokens.css by scripts/plugin-theme.mjs:
 * each palette's colors as `[light, dark]` pairs, the contrast and
 * forced-colors overrides, and the mapped tokens.
 */
export declare const DESIGN_SYSTEM: {
  readonly palettes: Readonly<
    Record<
      string,
      Readonly<Record<string, readonly [light: string, dark: string]>>
    >
  >;
  readonly contrast: Readonly<
    Record<"more" | "forced", Readonly<Record<string, string>>>
  >;
  readonly tokens: Readonly<Record<string, string>>;
};

/** UI SDK's styles, with dx's theme, and its components' code. */
export interface UiSdkCode {
  readonly css: string;
  readonly js: string;
}

/** Where a view asks for every UI SDK component. */
export declare const UI_SDK_SPECIFIER: "dx:ui-sdk";
/** Every UI SDK component a view can use, by the entry that defines it. */
export declare const UI_SDK_COMPONENTS: readonly string[];
/** The component that defines a lowercase `ui-*` tag, if UI SDK has one. */
export declare const uiSdkComponentOf: (tag: string) => string | undefined;
/**
 * The UI SDK components a view uses, sorted: those whose start tags it
 * writes, or all with `dx:ui-sdk`. Empty when none, or with
 * `<meta name="dx-ui-sdk" content="off">`.
 */
export declare const uiSdkComponents: (source: string) => string[];

export interface ViewKit {
  readonly css: string;
  readonly js: string;
  readonly icons: string;
}

export declare const viewDocument: (
  source: string,
  options: {
    readonly kit: ViewKit;
    readonly palette?: string;
    readonly scheme?: "light" | "dark";
    /**
     * An MCP App's view: dx's CSP, bridge, and
     * tokens under the MCP Apps style variable names, without the dx-view kit.
     */
    readonly mcpApp?: boolean;
    /**
     * `@dxcode/plugin-ui`'s code, inlined where a view (a dx-view or an MCP
     * App's) has `<script type="module" src="dx:plugin-ui">`, with the
     * plugin theme. Without it such tags are dropped.
     */
    readonly pluginUi?: string;
    /**
     * UI SDK for a view that uses it (`uiSdkComponents`): the styles, with
     * dx's theme, and the code of the components it uses. Without it the
     * view's `ui-*` tags stay plain HTML and `dx:ui-sdk` tags are dropped.
     */
    readonly uiSdk?: UiSdkCode;
  },
) => string;

export declare const frameView: (
  source: string,
  options: {
    readonly kit: ViewKit;
    readonly palette?: string;
    readonly pluginUi?: string;
    readonly uiSdk?: UiSdkCode;
  },
) => string;

export declare const VIEW_FRAME_PATH: "/view-frame";
export declare const VIEW_FRAME_CONTENT_SECURITY_POLICY: string;
export declare const viewFrameShell: () => string;

/** Where a view asks for `@dxcode/plugin-ui`. */
export declare const PLUGIN_UI_SPECIFIER: "dx:plugin-ui";
/** Whether a view's HTML asks for `@dxcode/plugin-ui`. */
export declare const usesPluginUi: (source: string) => boolean;
/**
 * The MCP Apps style variables for `palette` as CSS declarations (no
 * selector), each color `light-dark()`: a frame has dx's look from its first
 * paint and follows its color scheme without a message.
 */
export declare const pluginThemeCss: (palette: string) => string;
/**
 * The app's contrast and forced-colors overrides of those variables, as
 * `@media` rules.
 */
export declare const pluginContrastCss: string;
/**
 * MCP Apps `hostContext.styles.variables` for an MCP Apps card: dx's tokens
 * for the palette in light or dark.
 */
export declare const pluginStyleVariables: (
  palette: string,
  scheme: "light" | "dark",
) => Readonly<Record<string, string>>;
