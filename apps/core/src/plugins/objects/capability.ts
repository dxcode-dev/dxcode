import type { Bindings } from "../../http/types.js";
import {
  loadOffCloudflareSettings,
  type OffCloudflareBindings,
  type Platform,
} from "../../off-cloudflare/settings.js";
import type { pluginHostKind } from "../worker-host/worker.js";

/**
 * What deciding it reads: the platform, the plugin host, the host binding,
 * and the operator's off switch.
 */
export type ObjectBindings = OffCloudflareBindings &
  Pick<
    Bindings,
    | "PLUGIN_OBJECT_HOST"
    | "LOADER"
    | "DX_PLUGIN_HOST"
    | "DX_PLUGIN_GUARDS"
    | "DX_PLUGIN_OBJECTS"
  >;

/**
 * Whether this deployment runs a plugin's own objects
 * (wiki/plugin-objects-design.md, "On OpenOrange, where the class cannot
 * load today"), by the platform it declares (or detects) and where it runs
 * plugin code. A new platform or plugin host fails to compile until it has
 * an answer. `DX_PLUGIN_OBJECTS=off` is the operator's way back without a
 * release: objects stop as on a deployment that cannot run them (an install
 * that declares one is refused, a call answers `unavailable`, the sweep
 * and the hosts' alarms do nothing), and their stored data stays. Any other
 * value, or none, leaves them on.
 */
const RUNS_OBJECTS: Record<
  Platform,
  Record<ReturnType<typeof pluginHostKind>, boolean>
> = {
  cloudflare: { "dynamic-worker": true, quickjs: false, none: false },
  // getDurableObjectClass() throws on a Dynamic Worker (open-orange#19).
  openorange: { "dynamic-worker": false, quickjs: false, none: false },
};

/** The operator turned plugin objects off (`DX_PLUGIN_OBJECTS=off`). */
export const objectsSwitchedOff = (
  bindings: Pick<ObjectBindings, "DX_PLUGIN_OBJECTS">,
) => bindings.DX_PLUGIN_OBJECTS === "off";

/**
 * What an install or update checks (settings/plugins/bundles, `PluginFeatures`):
 * whether objects run, and whether that is because the operator switched
 * them off, so a refusal names the reason.
 */
export const objectFeatures = (bindings: ObjectBindings) => ({
  objects: deploymentRunsObjects(bindings),
  objectsSwitchedOff: objectsSwitchedOff(bindings),
});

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
    !objectsSwitchedOff(bindings) &&
    settings.valid &&
    RUNS_OBJECTS[settings.platform][host] &&
    bindings.PLUGIN_OBJECT_HOST !== undefined
  );
};
