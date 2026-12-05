import { Context } from "effect";

/**
 * Plugin features this deployment can run, which an install or update
 * checks: `objects` is whether it can load a plugin's own class
 * (`deploymentRunsObjects`, plugins/objects/capability.ts), and
 * `objectsSwitchedOff` whether the operator turned objects off
 * (`DX_PLUGIN_OBJECTS=off`), which the refusal then names.
 */
export class PluginFeatures extends Context.Service<
  PluginFeatures,
  { readonly objects: boolean; readonly objectsSwitchedOff?: boolean }
>()("@dx/core/settings/plugins/PluginFeatures") {}
