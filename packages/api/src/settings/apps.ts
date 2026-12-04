import { Schema } from "effect";
import { successResponse } from "../http/response.js";
import { PluginIconSetSchema } from "./plugin-icons.js";

/**
 * Apps (wiki/plugin-screens-design.md, "Apps"): every install that runs for
 * the person is an app, whatever it declares. The launcher at `/launcher`
 * shows a tile per app; its page at `/launcher/:installId/:tab` shows a tab
 * per `page` view in manifest order, then its framed app, then Settings (or
 * About, for a plugin with nothing to set).
 *
 * Example, Log Watch in Acme for a member:
 * `{ installId: "plg_…", plugin: "log-watch", title: "Log Watch",
 *    scope: "workspace", workspace: { slug: "acme", name: "Acme" },
 *    role: "member", tabs: [{ id: "dashboard", kind: "data", … }],
 *    settings: "default", … }`.
 */

/** A data view (drawn by dx), a screen (step 8, later), or a framed app. */
export const AppTabKind = Schema.Literals(["data", "screen", "framed"]);

export type AppTabKind = typeof AppTabKind.Type;

export const AppTab = Schema.Struct({
  /** The view's id; `app` for the framed app. */
  id: Schema.String,
  title: Schema.String,
  /** `lucide:<name>` or an icon asset's sha256. */
  icon: Schema.optional(Schema.String),
  kind: AppTabKind,
  /** A data view's file, by its sha256: what the definition is read by. */
  integrity: Schema.optional(Schema.String),
});

export type AppTab = typeof AppTab.Type;

/**
 * What the Settings tab draws: the plugin's own `settings` view, the default
 * dx builds (an address per channel kind, then the settings form), or About
 * for a plugin with nothing to set.
 */
export const AppSettingsKind = Schema.Literals(["view", "default", "about"]);

export type AppSettingsKind = typeof AppSettingsKind.Type;

/**
 * The viewer's part in the install: `owner` of a personal install, `admin`
 * of the workspace (may change its plugins), or `member`.
 */
export const AppViewerRole = Schema.Literals(["owner", "admin", "member"]);

export type AppViewerRole = typeof AppViewerRole.Type;

export const AppEntry = Schema.Struct({
  installId: Schema.String,
  /** The plugin's name: `log-watch`. */
  plugin: Schema.String,
  title: Schema.String,
  description: Schema.optional(Schema.String),
  icon: Schema.optional(PluginIconSetSchema),
  scope: Schema.Literals(["personal", "workspace"]),
  /** The workspace that installed it; absent for a personal install. */
  workspace: Schema.optional(
    Schema.Struct({
      id: Schema.String,
      slug: Schema.String,
      name: Schema.String,
    }),
  ),
  version: Schema.String,
  role: AppViewerRole,
  /** Always false until drafts reach Apps (build order, item 5). */
  draft: Schema.Boolean,
  /** Always false until screens run (build order, item 5). */
  screensAccepted: Schema.Boolean,
  tabs: Schema.Array(AppTab),
  settings: AppSettingsKind,
  /** The view that shows in `settings`, when `settings` is `view`. */
  settingsView: Schema.optional(
    Schema.Struct({ id: Schema.String, integrity: Schema.String }),
  ),
  /** Channel kinds it provides: the default Settings tab's addresses. */
  kinds: Schema.Array(Schema.String),
  /** Whether it has install settings: the default tab's form. */
  hasSettings: Schema.Boolean,
  /** Needs the install does not meet yet (step 7); empty until then. */
  unmet: Schema.Array(Schema.String),
});

export type AppEntry = typeof AppEntry.Type;

export const AppsResponseSchema = successResponse(
  Schema.Struct({ apps: Schema.Array(AppEntry) }),
);

export const AppsErrorResponseSchema = Schema.Struct({
  status: Schema.Literal("error"),
  data: Schema.Struct({
    code: Schema.Literal("APPS_UNAVAILABLE"),
    message: Schema.String,
    requestId: Schema.String,
  }),
});
