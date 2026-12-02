import {
  SOURCE_CONTROL_CONTRACT_VERSION,
  SourceControlAdapterDescriptor,
  type SourceControlAdapterDescriptorType,
  type SourceControlProviderId,
} from "@dx/domain";
import { Schema } from "effect";
import { bitbucketSourceControlProvider } from "./bitbucket/source.js";
import { githubSourceControlProvider } from "./github/source.js";
import type { SourceControlProvider } from "./provider.js";

class SourceControlRegistryInvalid extends Schema.TaggedError<SourceControlRegistryInvalid>()(
  "SourceControlRegistryInvalid",
  {
    reason: Schema.Literals([
      "duplicate-provider",
      "duplicate-capability",
      "provider-not-enabled",
      "undeclared-capability",
      "version-mismatch",
    ]),
  },
) {}

export interface PrivilegedSourceControlProviderRegistry {
  readonly descriptors: ReadonlyArray<SourceControlAdapterDescriptorType>;
  readonly enabledDescriptors: ReadonlyArray<SourceControlAdapterDescriptorType>;
  readonly descriptorFor: (
    provider: SourceControlProviderId,
  ) => SourceControlAdapterDescriptorType | undefined;
  readonly isEnabled: (provider: SourceControlProviderId) => boolean;
  /** The enabled adapter for `provider`; `undefined` for any other value. */
  readonly adapterFor: (provider: string) => SourceControlProvider | undefined;
}

const unavailable = (
  provider: SourceControlProviderId,
  displayName: string,
): SourceControlAdapterDescriptorType => ({
  contractVersion: SOURCE_CONTROL_CONTRACT_VERSION,
  provider,
  availability: "unavailable",
  displayName,
  capabilities: [],
});

const createPrivilegedSourceControlProviderRegistry = (
  adapters: ReadonlyArray<SourceControlProvider>,
  unavailableDescriptors: ReadonlyArray<SourceControlAdapterDescriptorType>,
): PrivilegedSourceControlProviderRegistry => {
  const descriptors: Array<SourceControlAdapterDescriptorType> = [];
  const providers = new Set<SourceControlProviderId>();
  const inputs: ReadonlyArray<unknown> = [
    ...adapters.map((adapter) => adapter.descriptor),
    ...unavailableDescriptors,
  ];
  for (const input of inputs) {
    if (
      typeof input === "object" &&
      input !== null &&
      "contractVersion" in input &&
      input.contractVersion !== SOURCE_CONTROL_CONTRACT_VERSION
    ) {
      throw new SourceControlRegistryInvalid({ reason: "version-mismatch" });
    }
    let decoded: SourceControlAdapterDescriptorType;
    try {
      decoded = Schema.decodeUnknownSync(SourceControlAdapterDescriptor)(input);
    } catch {
      throw new SourceControlRegistryInvalid({
        reason: "undeclared-capability",
      });
    }
    if (providers.has(decoded.provider)) {
      throw new SourceControlRegistryInvalid({ reason: "duplicate-provider" });
    }
    if (new Set(decoded.capabilities).size !== decoded.capabilities.length) {
      throw new SourceControlRegistryInvalid({
        reason: "duplicate-capability",
      });
    }
    if (
      decoded.availability === "enabled" &&
      !adapters.some((adapter) => adapter.descriptor === input)
    ) {
      throw new SourceControlRegistryInvalid({
        reason: "provider-not-enabled",
      });
    }
    providers.add(decoded.provider);
    descriptors.push(decoded);
  }

  const enabledDescriptors = descriptors.filter(
    (item) => item.availability === "enabled",
  );
  return {
    descriptors,
    enabledDescriptors,
    descriptorFor: (provider) =>
      descriptors.find((item) => item.provider === provider),
    isEnabled: (provider) =>
      enabledDescriptors.some((item) => item.provider === provider),
    adapterFor: (provider) =>
      adapters.find(
        (adapter) =>
          adapter.descriptor.provider === provider &&
          adapter.descriptor.availability === "enabled",
      ),
  };
};

// Privileged providers are linked here by Core. The normal plugin registry has
// no registration path to this boundary or its future credential-bearing layers.
// A new provider is one folder beside `github/` and one line here.
export const sourceControlProviderRegistry =
  createPrivilegedSourceControlProviderRegistry(
    [githubSourceControlProvider, bitbucketSourceControlProvider],
    [unavailable("gitlab", "GitLab"), unavailable("forgejo", "Forgejo")],
  );

/** The enabled adapter for a provider id read from D1 or a request. */
export const sourceControlProvider = (provider: string) =>
  sourceControlProviderRegistry.adapterFor(provider);

/** Every enabled adapter, in registry order. */
export const sourceControlProviders =
  (): ReadonlyArray<SourceControlProvider> =>
    sourceControlProviderRegistry.enabledDescriptors.flatMap((descriptor) => {
      const adapter = sourceControlProvider(descriptor.provider);
      return adapter === undefined ? [] : [adapter];
    });

/** A provider's own error, described; `undefined` for any other value. */
export const describeSourceControlError = (cause: unknown) => {
  for (const adapter of sourceControlProviders()) {
    const description = adapter.describeError(cause);
    if (description !== undefined)
      return { provider: adapter.descriptor.provider, ...description };
  }
  return undefined;
};

/** The provider's name for people, or `fallback` for any other value. */
export const sourceControlProviderName = (provider: string, fallback: string) =>
  sourceControlProvider(provider)?.descriptor.displayName ?? fallback;
