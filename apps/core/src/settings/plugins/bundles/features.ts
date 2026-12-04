import { Context } from "effect";

/**
 * Plugin features this deployment has turned on, which an install or update
 * checks (wiki/plugin-objects-design.md, "Build order"): a feature reaches
 * people only from the pull request that completes it, so until then a
 * manifest that asks for it is refused, except on a deployment that turns it
 * on to prove it (`DX_PLUGIN_OBJECTS=preview`, plugins/objects/capability.ts).
 */
export class PluginFeatures extends Context.Service<
  PluginFeatures,
  { readonly objects: boolean }
>()("@dx/core/settings/plugins/PluginFeatures") {}
