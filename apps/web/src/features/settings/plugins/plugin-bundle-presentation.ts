import type { PluginBundleData, PluginBundlePreviewData } from "@dx/api";
import type {
  PluginBundleAction,
  PluginBundleUpload,
} from "./plugin-bundle-mutations.js";

export type BundleRun = (
  action: PluginBundleAction,
  success: string,
) => Promise<boolean>;

export type BundlePreview = (
  upload: PluginBundleUpload,
) => Promise<PluginBundlePreviewData>;

export const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : "Request failed.";

export const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

const listInWords = (items: ReadonlyArray<string>) =>
  items.length <= 2
    ? items.join(" and ")
    : `${items.slice(0, -1).join(", ")}, and ${items.at(-1)}`;

/**
 * The review's lines for secrets a version takes out of Secrets & Env Vars
 * (Thread commands stop receiving them) and for those it copies but leaves
 * there, because another plugin still reads them. Empty when there are none.
 */
export const movingSecretsNote = (
  names: ReadonlyArray<string> | undefined,
  scope: "personal" | "workspace",
  kept: ReadonlyArray<{
    readonly name: string;
    readonly readBy: ReadonlyArray<string>;
  }> = [],
) => {
  const where = scope === "workspace" ? "the workspace's" : "your personal";
  const lines = [
    ...(names === undefined || names.length === 0
      ? []
      : [
          `${listInWords(names)} ${names.length === 1 ? "leaves" : "leave"} ${where} secrets, and Threads stop receiving ${names.length === 1 ? "it" : "them"}. The plugin keeps ${names.length === 1 ? "it" : "them"} for itself, and removing the plugin deletes ${names.length === 1 ? "it" : "them"}.`,
        ]),
    ...kept.map(
      ({ name, readBy }) =>
        `${name} stays in ${where} secrets because ${listInWords(readBy)} still ${readBy.length === 1 ? "reads" : "read"} it there, so Threads still receive it. The plugin keeps its own copy.`,
    ),
  ];
  return lines.length === 0 ? undefined : lines.join(" ");
};

export const sourceLabel = (source: PluginBundleData["source"]) =>
  source.type !== "github"
    ? source.label
    : `${source.catalog === undefined ? "" : `${source.catalog.name} catalog · `}${source.repository}${source.path === "" ? "" : `/${source.path}`} @ ${source.commit.slice(0, 7)}`;

/**
 * The hint beside a plugin's source: only when it cannot work as shown.
 * Tiers are gone: what is left is a copy paused by the workspace's, tools
 * waiting for approval, and a plugin a workspace admin turned off.
 */
export const bundleHint = (bundle: PluginBundleData, canMutate: boolean) => {
  if (bundle.overlap?.kind === "paused") {
    return `Paused: ${bundle.overlap.workspaceName} provides it`;
  }
  if (bundle.enabled && bundle.mcpServers.some(({ reviewed }) => !reviewed)) {
    return "Review MCP tools";
  }
  if (!bundle.enabled && bundle.scope === "workspace" && !canMutate) {
    return "Your workspace admin turned this off";
  }
  return bundle.overlap?.kind === "replacing"
    ? `Used instead of ${bundle.overlap.workspaceName}'s copy`
    : undefined;
};
