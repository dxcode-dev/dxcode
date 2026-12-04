import type { Bindings } from "../../http/types.js";
import {
  loadOffCloudflareSettings,
  type OffCloudflareBindings,
  type Platform,
} from "../../off-cloudflare/settings.js";
import type { pluginHostKind } from "../worker-host/worker.js";

/** What deciding it reads: the platform, the plugin host, and the gate. */
export type ObjectBindings = OffCloudflareBindings &
  Pick<
    Bindings,
    | "DX_PLUGIN_OBJECTS"
    | "DX_DEPLOYMENT_TARGET"
    | "PLUGIN_OBJECT_HOST"
    | "LOADER"
    | "DX_PLUGIN_HOST"
    | "DX_PLUGIN_GUARDS"
  >;

/**
 * Whether this deployment runs a plugin's own objects
 * (wiki/plugin-objects-design.md, "On OpenOrange, where the class cannot
 * load today"), by the platform it declares (or detects) and where it runs
 * plugin code. A new platform or plugin host fails to compile until it has
 * an answer.
 */
const RUNS_OBJECTS: Record<
  Platform,
  Record<ReturnType<typeof pluginHostKind>, boolean>
> = {
  cloudflare: { "dynamic-worker": true, quickjs: false, none: false },
  // getDurableObjectClass() throws on a Dynamic Worker (open-orange#19).
  openorange: { "dynamic-worker": false, quickjs: false, none: false },
};

/**
 * Until build-order PR 4 turns plugin objects on, only a branch preview
 * (DX_DEPLOYMENT_TARGET=branch) that sets DX_PLUGIN_OBJECTS=preview runs
 * them: the preview that proves them. Nobody else can reach them (wiki/plugin-objects-design.md, "Build
 * order").
 */
export const pluginObjectsTurnedOn = (
  bindings: Pick<Bindings, "DX_PLUGIN_OBJECTS" | "DX_DEPLOYMENT_TARGET">,
) =>
  bindings.DX_PLUGIN_OBJECTS === "preview" &&
  // Core itself keeps a non-branch deployment off, whatever its settings.
  bindings.DX_DEPLOYMENT_TARGET === "branch";

export const deploymentRunsObjects = (bindings: ObjectBindings) => {
  const settings = loadOffCloudflareSettings(bindings);
  // pluginHostKind's answer, from the two bindings it reads.
  const host: ReturnType<typeof pluginHostKind> =
    bindings.LOADER !== undefined
      ? "dynamic-worker"
      : bindings.DX_PLUGIN_HOST === "quickjs"
        ? "quickjs"
        : "none";
  return (
    pluginObjectsTurnedOn(bindings) &&
    settings.valid &&
    RUNS_OBJECTS[settings.platform][host] &&
    bindings.PLUGIN_OBJECT_HOST !== undefined
  );
};
