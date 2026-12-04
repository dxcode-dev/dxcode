import type { PluginTarget } from "@dx/domain";
import { Context, Effect, Layer } from "effect";

/**
 * What `PluginBundleService` tells after an install, update, turn on or
 * off, or removal: the place every such change goes through, so each one
 * reaches the people the install runs for as `plugins.invalidated`
 * (wiki/plugin-screens-design.md, "Which version runs after an update").
 * `pluginBundleLayers` takes the publisher as a required option, so no
 * caller builds the service without it.
 */
export class PluginInstallsChanged extends Context.Service<
  PluginInstallsChanged,
  { readonly changed: (target: PluginTarget) => Effect.Effect<void> }
>()("@dx/core/settings/plugins/PluginInstallsChanged") {
  static readonly from = (publish: (target: PluginTarget) => Promise<void>) =>
    Layer.succeed(
      PluginInstallsChanged,
      PluginInstallsChanged.of({
        // A hint: a failed publish never fails the change.
        changed: (target) =>
          Effect.promise(() => publish(target).catch(() => undefined)),
      }),
    );
}
