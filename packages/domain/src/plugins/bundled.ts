import { Schema } from "effect";
import { PluginIconRef } from "../settings/plugin-bundle.js";
import artifacts from "./bundled/artifacts/plugin.json" with { type: "json" };
import type { BundledPluginId } from "./bundled-id.js";

const Text = (max: number) =>
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(max));

/** A path in the web app, such as `/artifacts/$artifactId`. */
const AppPath = Schema.String.check(
  Schema.isPattern(/^\/[a-z0-9-]+(?:\/(?:[a-z0-9-]+|\$[a-zA-Z]+))*$/),
);

/**
 * What a plugin adds to dx, each where its kind already lives: an agent
 * tool, a link in the sidebar's dock, a page at the top level, a Thread
 * panel, previews of its links, and artifact kinds. Installed plugins add a
 * tool with code and screens with views; the places only dx's own code can
 * draw today (dock, top-level pages, panels in dx's code, link previews,
 * artifact kinds) come from bundled plugins until installed plugins get
 * them (plugin roadmap M6).
 */
export const PluginContributions = Schema.Struct({
  tools: Schema.optional(
    Schema.Array(
      Schema.Struct({
        name: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]{0,63}$/)),
        description: Text(300),
      }),
    ),
  ),
  dock: Schema.optional(
    Schema.Array(
      Schema.Struct({
        id: Text(40),
        title: Text(40),
        icon: PluginIconRef,
        path: AppPath,
      }),
    ),
  ),
  routes: Schema.optional(Schema.Array(Schema.Struct({ path: AppPath }))),
  threadPanels: Schema.optional(
    Schema.Array(
      Schema.Struct({ id: Text(40), title: Text(40), icon: PluginIconRef }),
    ),
  ),
  linkPreviews: Schema.optional(Schema.Array(Schema.Struct({ path: AppPath }))),
  artifactKinds: Schema.optional(
    Schema.Array(Schema.Struct({ kind: Text(40), title: Text(40) })),
  ),
});

export type PluginContributions = typeof PluginContributions.Type;

/** A bundled plugin's `plugin.json`: Agent Plugins 1.1.0 and dx's block. */
export const BundledPluginManifest = Schema.Struct({
  $schema: Schema.Literal(
    "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
  ),
  name: Schema.String.check(Schema.isPattern(/^dev\.dxcode\.[a-z0-9-]+$/)),
  displayName: Text(80),
  version: Text(32),
  description: Text(1_024),
  author: Schema.Struct({ name: Schema.String }),
  license: Schema.String,
  extensions: Schema.Struct({
    "dev.dxcode": Schema.Struct({
      apiVersion: Schema.Literal(1),
      contributes: PluginContributions,
    }),
  }),
});

export type BundledPluginManifest = typeof BundledPluginManifest.Type;

export interface BundledPlugin {
  readonly id: BundledPluginId;
  readonly manifest: BundledPluginManifest;
}

/**
 * Bundled plugins: built-in features a workspace can turn off, each
 * described by a folder under `plugins/bundled/` with an Agent Plugins
 * `plugin.json`, the format an installed plugin uses. Its
 * `extensions["dev.dxcode"].contributes` drives the Plugins page text and
 * one test; the feature's tools, places, and API checks are still bound by
 * hand in its own code (`apps/core/src/plugins/bundled.ts`,
 * `apps/web/src/features/settings/settings-context-queries.ts`,
 * `apps/core/src/plugins/bundled-access.ts`), and add no request and no D1
 * read. These ids are a list apart from `FirstPartyPluginId`, and the host
 * does not enforce on/off; one plugin registry is the follow-up that must
 * land before a second feature gets a switch. A workspace admin turns one
 * off on the Plugins page; its data stays where it is. See
 * wiki/plugin-platform-direction.md "Bundled plugins".
 *
 * Every bundled plugin, in the order the Plugins page lists them. The
 * manifests are checked against `BundledPluginManifest` by
 * `apps/core/test/worker/bundled-plugins.test.ts`, with the Agent Plugins
 * reader installed plugins go through.
 */
export const BUNDLED_PLUGINS: ReadonlyArray<BundledPlugin> = [
  { id: "artifacts", manifest: artifacts as BundledPluginManifest },
];

export const bundledPlugin = (id: BundledPluginId): BundledPlugin =>
  BUNDLED_PLUGINS.find((plugin) => plugin.id === id) as BundledPlugin;

export const bundledPluginContributions = (plugin: BundledPlugin) =>
  plugin.manifest.extensions["dev.dxcode"].contributes;

/** A path as people read it: `/artifacts/$artifactId` is `/artifacts/…`. */
const shownPath = (path: string) => path.replace(/\/\$[a-zA-Z]+/g, "/…");

/**
 * What a bundled plugin adds, one plain sentence each, for the Plugins page
 * and its "What it adds" list.
 */
export const pluginContributionLines = (
  contributes: PluginContributions,
): ReadonlyArray<string> => [
  ...(contributes.dock ?? []).map(
    ({ title }) => `A link to ${title} in the sidebar`,
  ),
  ...(contributes.routes === undefined || contributes.routes.length === 0
    ? []
    : [
        `Pages at ${contributes.routes.map(({ path }) => shownPath(path)).join(", ")}`,
      ]),
  ...(contributes.threadPanels ?? []).map(
    ({ title }) => `A panel in every Thread: ${title}`,
  ),
  ...(contributes.tools ?? []).map(
    ({ name, description }) => `The agent tool ${name}: ${description}`,
  ),
  ...(contributes.linkPreviews ?? []).map(
    ({ path }) => `Previews of ${shownPath(path)} links in documents and chat`,
  ),
  ...(contributes.artifactKinds === undefined
    ? []
    : [
        `Artifact kinds: ${contributes.artifactKinds.map(({ title }) => title).join(", ")}`,
      ]),
];
