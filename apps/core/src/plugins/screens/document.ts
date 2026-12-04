import type { PluginBundleCode, PluginId, PluginScreenEntry } from "@dx/domain";

/**
 * The document a screen's frame loads (wiki/plugin-screens-design.md, "The
 * document"), written by Core for the install's active version. The route
 * (`web-routes.ts`) sends it with `no-store`, `nosniff`, and the policy
 * returned here.
 *
 * A placeholder until the screen host (step 8, build item 3) replaces this
 * function's body: the theme CSS, Core's error script, the JSON block of
 * URLs, and the entry module. Until then it runs no plugin code.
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
  /** The screen's sub-path from `?path=`; `/` when absent. */
  readonly path: string;
}

export interface ScreenDocument {
  readonly html: string;
  /** The document's `Content-Security-Policy`. */
  readonly contentSecurityPolicy: string;
}

const escapeHtml = (text: string) =>
  text.replace(
    /[&<>"']/g,
    (character) => `&#${character.charCodeAt(0).toString(10)};`,
  );

export const screenDocument = (input: ScreenDocumentInput): ScreenDocument => ({
  html: `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(input.screen.title)}</title></head><body></body></html>`,
  contentSecurityPolicy: "default-src 'none'; frame-ancestors 'self'",
});
