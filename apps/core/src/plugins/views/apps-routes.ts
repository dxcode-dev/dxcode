import {
  type AppEntry,
  type AppSettingsKind,
  AppsResponseSchema,
  type AppTab,
  type AppViewerRole,
} from "@dx/api";
import { WorkspaceRole, workspaceRoleHasPermission } from "@dx/domain";
import { getLogger } from "@logtape/logtape";
import { Option, Schema } from "effect";
import { Hono } from "hono";
import type { AppEnv } from "../../http/types.js";
import { manifestIconSet } from "../icons/icons.js";
import {
  type AppInstallRow,
  listOwnerAppInstalls,
} from "../worker-host/resolve.js";
import { decodePluginCode } from "../worker-host/worker.js";

/**
 * Apps, at `/v1/apps` (wiki/plugin-screens-design.md, "Apps"): every
 * install that runs for the caller is an app, whatever it declares, read
 * in one D1 read; no plugin code starts.
 *
 * - Tabs: each view that shows on a `page`, in manifest order, then the
 *   plugin's own web app (`service.app.path`) as `app`.
 * - Settings: the plugin's `settings` view when it declares one; else the
 *   default dx builds when it provides a channel kind or has settings; else
 *   About.
 * - Drafts are not listed yet (build order, item 5): `draft` is false.
 *
 * Each request logs one `apps` line with its requestId.
 *
 * Not mounted yet: Apps reaches people from the pull request that completes
 * it (build order item 1's web part), which mounts this at `/v1/apps` and
 * registers `ListAppsEndpoint` in `@dx/api`'s `dxEndpoints`.
 */

const logger = getLogger(["dx", "plugins", "views"]);

const roleOf = (install: AppInstallRow): AppViewerRole => {
  if (install.workspace === undefined) return "owner";
  const role = Schema.decodeUnknownOption(WorkspaceRole)(
    install.workspace.role,
  );
  return Option.isSome(role) &&
    workspaceRoleHasPermission(role.value, "integrations:manage")
    ? "admin"
    : "member";
};

const appEntry = async (
  db: D1Database,
  install: AppInstallRow,
): Promise<AppEntry> => {
  const { manifest } = install;
  const code = Option.getOrUndefined(
    decodePluginCode(manifest.code, {
      id: install.pluginId,
      name: install.name,
    }),
  );
  const title =
    typeof manifest.displayName === "string"
      ? manifest.displayName
      : install.name;
  const views = code?.dataViews ?? [];
  const tabs: Array<AppTab> = views
    .filter((view) => view.show.includes("page"))
    .map((view) => ({
      id: view.id,
      title: view.title,
      ...(view.icon === undefined ? {} : { icon: view.icon }),
      kind: "data" as const,
      integrity: view.integrity,
    }));
  if (code?.service?.app !== undefined)
    tabs.push({ id: "app", title, kind: "framed" });
  const own = views.find((view) => view.show.includes("settings"));
  const kinds = (code?.channels ?? []).map(({ kind }) => kind);
  const hasSettings = (code?.settings ?? []).length > 0;
  const settings: AppSettingsKind =
    own !== undefined
      ? "view"
      : kinds.length > 0 || hasSettings
        ? "default"
        : "about";
  const icon = await manifestIconSet(db, manifest);
  return {
    installId: install.pluginId,
    plugin: install.name,
    title,
    ...(typeof manifest.description === "string"
      ? { description: manifest.description }
      : {}),
    ...(icon === undefined ? {} : { icon }),
    scope: install.scope,
    ...(install.workspace === undefined
      ? {}
      : {
          workspace: {
            id: install.workspace.id,
            slug: install.workspace.slug,
            name: install.workspace.name,
          },
        }),
    version:
      typeof manifest.version === "string" ? manifest.version : install.version,
    role: roleOf(install),
    draft: false,
    screensAccepted: false,
    tabs,
    settings,
    ...(own === undefined
      ? {}
      : { settingsView: { id: own.id, integrity: own.integrity } }),
    kinds,
    hasSettings,
    unmet: [],
  };
};

export const appsRoutes = new Hono<AppEnv>().get("/", async (context) => {
  const started = Date.now();
  const requestId = context.get("requestId");
  context.header("Cache-Control", "no-store");
  const db = context.env.DB;
  if (db === undefined)
    return context.json(
      {
        status: "error" as const,
        data: {
          code: "APPS_UNAVAILABLE" as const,
          message:
            "Apps can't be listed here: this deployment has no database.",
          requestId,
        },
      },
      503,
    );
  const installs = await listOwnerAppInstalls(
    db,
    context.get("principal").userId,
  );
  const apps = await Promise.all(
    installs.map((install) => appEntry(db, install)),
  );
  logger.info("Apps listed.", {
    event: "apps",
    route: "list",
    requestId,
    apps: apps.length,
    outcome: "success",
    ms: Date.now() - started,
  });
  return context.json(
    Schema.encodeUnknownSync(AppsResponseSchema)({
      status: "success",
      data: { apps },
    }),
  );
});
