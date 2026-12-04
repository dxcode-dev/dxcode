import type { AppEntry } from "@dx/api";
import type { WorkspaceSlug } from "@dx/domain";
import type { PluginsTarget } from "../../settings/plugins/plugins-queries.js";

/** Where an app comes from, as its tile and header say it: "Acme". */
export const appSource = (app: Pick<AppEntry, "workspace">) =>
  app.workspace?.name ?? "Personal";

/** The install's settings target: its person's own, or its workspace's. */
export const appTarget = (app: Pick<AppEntry, "workspace">): PluginsTarget =>
  app.workspace === undefined
    ? { scope: "personal" }
    : {
        scope: "workspace",
        workspaceSlug: app.workspace.slug as WorkspaceSlug,
      };
