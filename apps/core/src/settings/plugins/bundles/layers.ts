import type { PluginTarget } from "@dx/domain";
import { D1Client } from "@effect/sql-d1";
import { Layer } from "effect";
import { coalescingD1 } from "../../../persistence/d1-coalesce.js";
import {
  D1WriteBatch,
  deferredWritesD1,
} from "../../../persistence/d1-deferred-writes.js";
import { PluginFileStore } from "../../../plugins/files/store.js";
import {
  type GuardBindings,
  PluginGuardBindings,
} from "../../../plugins/guards.js";
import { SettingsAudit } from "../../audit.js";
import { EnvironmentVariableRepositoryD1 } from "../../environment-variables/repository-d1.js";
import { McpServerRepositoryD1 } from "../../mcp-servers/repository-d1.js";
import { McpServerService } from "../../mcp-servers/service.js";
import { SettingsService } from "../../service.js";
import { SkillRepositoryD1 } from "../../skills/repository-d1.js";
import { SkillService } from "../../skills/service.js";
import { WorkspaceRepositoryD1 } from "../../workspace/repository-d1.js";
import { WorkspacePolicyRepositoryD1 } from "../../workspace-policy/repository-d1.js";
import { WorkspacePolicyService } from "../../workspace-policy/service.js";
import { PluginCatalogRepositoryD1 } from "../catalogs/repository-d1.js";
import { PluginFeatures } from "./features.js";
import { PluginInstallsChanged } from "./installs-changed.js";
import { PluginPackageStore } from "./plugin-package.js";
import { PluginBundleRepositoryD1 } from "./repository-d1.js";
import { PluginBundleService } from "./service.js";
import { PluginShareLinksD1 } from "./share-links.js";
import { PluginSignaturesD1 } from "./signature.js";
import { PluginWebStore } from "./web-files.js";

/** Everything plugin bundle routes and the agent's proposals run on. */
export const pluginBundleLayers = (
  binding: D1Database,
  storage: R2Bucket | undefined,
  options: {
    /**
     * Hold every write back for one atomic batch that the service sends at
     * its commit point (install and update). Off: writes go straight out.
     */
    readonly deferWrites?: boolean;
    /**
     * The deployment secret direct triggers derive their URLs from; without
     * it an install creates none (settings/triggers/direct.ts). Required,
     * so no path that writes a version leaves it out by mistake.
     */
    readonly triggerSecret: string | undefined;
    /**
     * `DX_CONFIG_ENCRYPTION_KEYS`: an install or update moves the secrets
     * its version marks out of Secrets & Env Vars with it (secret-move.ts).
     */
    readonly configKeys: string | undefined;
    /**
     * The request came with a browser session: an install or update may
     * then delete the Secrets & Env Vars originals it moves into the plugin.
     */
    readonly browserSession: boolean;
    /**
     * Tells the people an install runs for that it changed
     * (`schedulePluginsInvalidation`). Required, so no path that installs,
     * updates, turns on or off, or removes one leaves them unaware.
     */
    readonly installsChanged: (target: PluginTarget) => Promise<void>;
    /**
     * Whether this deployment runs plugin objects
     * (plugins/objects/capability.ts): where it does not, an install or
     * update that declares one is refused.
     */
    readonly objects: boolean;
    /** The operator turned objects off (`DX_PLUGIN_OBJECTS=off`); the refusal says so. */
    readonly objectsSwitchedOff?: boolean;
    /**
     * The deployment's guard setting (`DX_PLUGIN_GUARDS`), which the bundle
     * reader's web/ and views guards read. Required, so no install path
     * leaves the operator's numbers out.
     */
    readonly guards: GuardBindings;
  },
) => {
  const writes =
    options.deferWrites === true
      ? // Reads before the commit still go out together.
        deferredWritesD1(coalescingD1(binding))
      : undefined;
  const db = writes?.db ?? binding;
  const writeBatch =
    writes === undefined
      ? D1WriteBatch.immediate
      : D1WriteBatch.deferred(writes);
  const d1 = D1Client.layer({ db });
  const workspace = WorkspaceRepositoryD1(db).pipe(Layer.provide(d1));
  const settings = SettingsService.layer.pipe(Layer.provide(workspace));
  const environment = EnvironmentVariableRepositoryD1(db);
  const mcp = McpServerRepositoryD1(db);
  const skills = SkillRepositoryD1(db, storage);
  const bundles = PluginBundleRepositoryD1(db, {
    triggerSecret: options.triggerSecret,
    configKeys: options.configKeys,
    browserSession: options.browserSession,
  });
  const catalogs = PluginCatalogRepositoryD1(db);
  const shares = PluginShareLinksD1(db);
  const signatures = PluginSignaturesD1(db);
  const policy = WorkspacePolicyService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        workspace,
        settings,
        WorkspacePolicyRepositoryD1(db),
        SettingsAudit.layer,
      ),
    ),
  );
  const mcpService = McpServerService.layer.pipe(
    Layer.provide(Layer.mergeAll(environment, mcp, SettingsAudit.layer)),
  );
  const skillService = SkillService.layer.pipe(
    Layer.provide(Layer.mergeAll(skills, mcp, SettingsAudit.layer)),
  );
  const service = PluginBundleService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        bundles,
        catalogs,
        skills,
        skillService,
        mcp,
        mcpService,
        policy,
        shares,
        signatures,
        SettingsAudit.layer,
        PluginPackageStore.r2(storage),
        PluginInstallsChanged.from(options.installsChanged),
        // A value, not a service built from env: what this deployment turns on.
        Layer.succeed(PluginFeatures, {
          objects: options.objects,
          objectsSwitchedOff: options.objectsSwitchedOff === true,
        }),
        // Its purge marks a removed install at once, outside held writes.
        PluginWebStore.r2(binding, storage),
        // Its files go with it, under their own prefix (plugins/files/).
        PluginFileStore.r2(binding, storage),
        writeBatch,
      ),
    ),
  );
  return Layer.mergeAll(
    WorkspacePolicyRepositoryD1(db),
    shares,
    signatures,
    workspace,
    settings,
    bundles,
    catalogs,
    skills,
    mcp,
    policy,
    service,
    SettingsAudit.layer,
    Layer.succeed(PluginGuardBindings, options.guards),
  );
};
