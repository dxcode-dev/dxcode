import { createHash } from "node:crypto";
import {
  pluginScreenCallsPath,
  pluginScreenInstallScope,
  pluginScreenKitPath,
  pluginWebFilePath,
} from "@dx/api";
import {
  pluginContrastCss,
  pluginThemeCss,
} from "@dx/api/views/view-frame.mjs";
import {
  type PluginBundleCode,
  type PluginId,
  type PluginScreenEntry,
  screenFrameAllow,
  screenPermissionsPolicy,
} from "@dx/domain";
import {
  PLUGIN_UI_SPECIFIER,
  SCREEN_CONFIG_ID,
  SCREEN_MESSAGE,
  SCREEN_MESSAGE_CHARS,
  type ScreenConfig,
  screenLocationOf,
} from "@dxcode/plugin/web/protocol";
import { PLUGIN_UI_KIT_VERSION } from "./kit.js";

/**
 * The document a screen's frame loads (wiki/plugin-screens-design.md, "The
 * document"), written by Core for the install's active version. The route
 * (`web-routes.ts`) sends it with `no-store`, `nosniff`, and the policy
 * returned here. It is not the dx-view shell: it is not sandboxed and keeps
 * `RTC*`, since a screen may hold a call.
 *
 * In order, before any plugin code:
 * 1. dx's theme as CSS (`pluginThemeCss`, `pluginContrastCss`), so the
 *    screen has dx's colors from its first paint and turns with the color
 *    scheme without a message.
 * 2. Core's error script, a classic inline script allowed by its hash: it
 *    reports a module that fails to load or parse, and every later uncaught
 *    error or rejection, to the host, which shows "… failed · Reload".
 * 3. The JSON block of URLs the SDK reads (`ScreenConfig`), built from the
 *    `@dx/api` definitions, so no plugin code writes a `/v1/` path.
 * 4. An import map, also allowed by its hash, that resolves
 *    `import "dx:plugin-ui"` to the kit Core serves: a screen that asks for
 *    the kit gets it, one that does not loads nothing.
 * 5. The entry module, `<script type="module" src>`, from the tree.
 *
 * Example: Log Watch's On-call schedule at `/v1/plugins/plg_7/web/9f2c…/oncall`
 * loads `/v1/plugins/plg_7/web/9f2c…/oncall.js` under
 * `connect-src https://dx.example/v1/plugins/plg_7/`, since it declares no
 * hosts: it may call its own plugin and read its own files, and fetch
 * nothing else on dx's origin.
 */

export interface ScreenDocumentInput {
  /** The install (its stored bundle id). */
  readonly installId: PluginId;
  /** The active version's `webTree`. */
  readonly tree: string;
  /** The requested screen. */
  readonly screen: PluginScreenEntry;
  /** The active version's code layer. */
  readonly code: PluginBundleCode;
  /** The screen's sub-path from `?path=`, with its query; `/` when absent. */
  readonly path: string;
  /** dx's origin, as the request reached it: `https://dx.example`. */
  readonly origin: string;
}

export interface ScreenDocument {
  readonly html: string;
  /** The document's `Content-Security-Policy`. */
  readonly contentSecurityPolicy: string;
  /**
   * The document's `Permissions-Policy`, from the record the frame's
   * `allow` is built from (`screenFrameAllow`): each permission on the
   * closed list, `self` only where the screen declared it, and the powerful
   * features no screen may use (`SCREEN_FEATURES_OFF`) off. It cannot stop
   * code on dx's origin from reaching its parent's APIs (the frame is no
   * security boundary).
   */
  readonly permissionsPolicy: string;
}

/** The palette a document starts with; the host sends the person's own. */
const FIRST_PALETTE = "daydream";

/**
 * Reports to the host, before any plugin code runs. A module script that
 * fails to load fires `error` on its element, which does not bubble, so the
 * listener captures. An image, media, or stylesheet that fails to load
 * fires `error` too, on its own element; that is the screen's to handle,
 * not a failure, so only a script element or the window counts, and only a
 * script from dx's own origin: one a proxy added from elsewhere, refused by
 * the policy, is not the screen's code (Cloudflare's Web Analytics beacon,
 * seen on a branch preview). The host
 * counts an error before the screen said `ready` as a failure to start,
 * and a later one as a logged error.
 */
const ERROR_SCRIPT = `(()=>{const post=(message)=>{try{parent.postMessage({dx:${JSON.stringify(SCREEN_MESSAGE)},type:"error",message:String(message).slice(0,${SCREEN_MESSAGE_CHARS})},location.origin)}catch{}};addEventListener("error",(e)=>{const t=e.target;if(t instanceof HTMLScriptElement){if(new URL(t.src||location.href,location.href).origin===location.origin)post("The screen's code did not load: "+t.src)}else if(!(t instanceof Element))post(e.message||"The screen threw an error.")},true);addEventListener("unhandledrejection",(e)=>{const r=e.reason;post(r instanceof Error?r.message:String(r))})})();`;

const sha256 = (text: string) =>
  `'sha256-${createHash("sha256").update(text, "utf8").digest("base64")}'`;

const escapeHtml = (text: string) =>
  text.replace(
    /[&<>"']/g,
    (character) => `&#${character.charCodeAt(0).toString(10)};`,
  );

/** JSON inside `<script>`: nothing in it can end the element early. */
const scriptJson = (value: unknown) =>
  JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");

/** The theme, the same for every screen of a deployment. */
const THEME_CSS = `:root{color-scheme:light dark;${pluginThemeCss(FIRST_PALETTE)}}${pluginContrastCss}html,body{margin:0;min-height:100%;background:var(--color-background-primary);color:var(--color-text-primary);font-family:var(--font-sans)}`;

/**
 * A host the manifest declared, as a policy source: a scheme, a `*.`
 * wildcard, a host, and a port at most. The install's reader checked it
 * (`ScreenConnectHost`); anything else is dropped here, so no stored value
 * adds a directive or a keyword.
 */
const HOST_SOURCE =
  /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*(?::\d{1,5})?$/i;

export const screenDocument = (input: ScreenDocumentInput): ScreenDocument => {
  const { installId, tree, screen } = input;
  const config: ScreenConfig = {
    installId,
    view: screen.id,
    title: screen.title,
    calls: pluginScreenCallsPath(installId),
    files: pluginWebFilePath({ installId, tree, path: "x" }).replace(/x$/, ""),
    location: screenLocationOf(input.path),
    places: screen.places,
    exports: (input.code.exports ?? []).map(({ name }) => name),
  };
  const importMap = JSON.stringify({
    imports: {
      [PLUGIN_UI_SPECIFIER]: pluginScreenKitPath(PLUGIN_UI_KIT_VERSION),
    },
  });
  const entry = pluginWebFilePath({ installId, tree, path: screen.module });
  // The install's own path on dx's origin, where every SDK call and file
  // lives, and the hosts the manifest declared; never the whole origin.
  const connect = [
    `${new URL(input.origin).origin}${pluginScreenInstallScope(installId)}`,
    ...screen.connect.filter((host) => HOST_SOURCE.test(host)),
  ];
  const contentSecurityPolicy = [
    "default-src 'self'",
    `script-src 'self' ${sha256(ERROR_SCRIPT)} ${sha256(importMap)} 'wasm-unsafe-eval'`,
    `connect-src ${connect.join(" ")}`,
    "img-src 'self' data: blob:",
    "media-src 'self' blob: mediastream:",
    "font-src 'self' data:",
    "worker-src 'self' blob:",
    // The theme is inline and changes with the palette, as the app's own
    // policy allows.
    "style-src 'self' 'unsafe-inline'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'self'",
  ].join("; ");
  const html =
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>${escapeHtml(screen.title)}</title>` +
    `<style>${THEME_CSS}</style>` +
    `<script>${ERROR_SCRIPT}</script>` +
    `<script type="application/json" id="${SCREEN_CONFIG_ID}">${scriptJson(config)}</script>` +
    `<script type="importmap">${importMap}</script>` +
    `<script type="module" src="${escapeHtml(entry)}"></script>` +
    `</head><body></body></html>\n`;
  return {
    html,
    contentSecurityPolicy,
    permissionsPolicy: screenPermissionsPolicy(screenFrameAllow(screen.allow)),
  };
};
