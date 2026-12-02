import type { BitbucketEnv } from "./bitbucket/configuration.js";
import { bitbucketSourceControlProvider } from "./bitbucket/source.js";
import {
  type SourceControlDescriptors,
  SourceControlRegistryInvalid,
  sourceControlDescriptors,
} from "./descriptors.js";
import type { GitHubEnv } from "./github/configuration.js";
import { githubSourceControlProvider } from "./github/source.js";
import type { SourceControlProvider } from "./provider.js";

/**
 * What the registry builds every adapter from, once: the D1 handle and the
 * part of a deployment's env the providers read (each adapter takes its own
 * part of it).
 */
export interface SourceControlHandles {
  readonly db: D1Database;
  readonly env: GitHubEnv & BitbucketEnv;
}

/** Each enabled provider's adapter, built from the registry's handles. */
const builders: Readonly<
  Record<string, (handles: SourceControlHandles) => SourceControlProvider>
> = {
  github: githubSourceControlProvider,
  bitbucket: bitbucketSourceControlProvider,
};

export interface SourceControlRegistry {
  readonly descriptors: SourceControlDescriptors;
  /** Every enabled adapter, in registry order. */
  readonly adapters: ReadonlyArray<SourceControlProvider>;
  /** The enabled adapter for `provider`; `undefined` for any other value. */
  readonly adapterFor: (provider: string) => SourceControlProvider | undefined;
}

/**
 * Builds every enabled provider's adapter once from `handles`. A new
 * provider is one folder beside `github/`, its descriptor in
 * `descriptors.ts`, and its builder here.
 */
export const createSourceControlRegistry = (
  handles: SourceControlHandles,
  descriptors: SourceControlDescriptors = sourceControlDescriptors,
): SourceControlRegistry => {
  const adapters = descriptors.enabledDescriptors.map((descriptor) => {
    const build = builders[descriptor.provider];
    if (build === undefined)
      throw new SourceControlRegistryInvalid({
        reason: "provider-not-enabled",
      });
    const adapter = build(handles);
    if (adapter.descriptor.provider !== descriptor.provider)
      throw new SourceControlRegistryInvalid({ reason: "duplicate-provider" });
    return adapter;
  });
  const byProvider = new Map(
    adapters.map((adapter) => [adapter.descriptor.provider, adapter] as const),
  );
  return {
    descriptors,
    adapters,
    adapterFor: (provider) => byProvider.get(provider as never),
  };
};
