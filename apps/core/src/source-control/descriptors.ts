import {
  SOURCE_CONTROL_CONTRACT_VERSION,
  SourceControlAdapterDescriptor,
  type SourceControlAdapterDescriptorType,
  type SourceControlProviderId,
} from "@dx/domain";
import { Schema } from "effect";
import type { BitbucketBindings } from "./bitbucket/deployment.js";
import { bitbucketFacts } from "./bitbucket/facts.js";
import type { GitHubBindings } from "./github/deployment.js";
import { githubFacts } from "./github/facts.js";
import type { IssueToolProvider } from "./issue-events.js";
import type { SourceControlProviderFacts } from "./provider.js";

class SourceControlRegistryInvalid extends Schema.TaggedError<SourceControlRegistryInvalid>()(
  "SourceControlRegistryInvalid",
  {
    reason: Schema.Literals([
      "duplicate-provider",
      "duplicate-capability",
      "provider-not-enabled",
      "undeclared-capability",
      "version-mismatch",
      "issue-rows-owner",
    ]),
  },
) {}

export { SourceControlRegistryInvalid };

/**
 * What every provider is and claims, read without building an adapter, so a
 * settings page, a policy, or a log can name it. `provider-registry.ts` builds
 * the adapters of the enabled ones.
 */
export interface SourceControlDescriptors {
  readonly descriptors: ReadonlyArray<SourceControlAdapterDescriptorType>;
  readonly enabledDescriptors: ReadonlyArray<SourceControlAdapterDescriptorType>;
  readonly descriptorFor: (
    provider: SourceControlProviderId,
  ) => SourceControlAdapterDescriptorType | undefined;
  readonly isEnabled: (provider: SourceControlProviderId) => boolean;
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

/** Decodes and checks the list: one entry per provider, as declared. */
export const createSourceControlDescriptors = (
  inputs: ReadonlyArray<unknown>,
): SourceControlDescriptors => {
  const descriptors: Array<SourceControlAdapterDescriptorType> = [];
  const providers = new Set<SourceControlProviderId>();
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
  };
};

// Privileged providers are linked here and in `provider-registry.ts` by Core.
// The normal plugin registry has no registration path to this boundary or its
// future credential-bearing layers.
const providerFacts: ReadonlyArray<SourceControlProviderFacts> = [
  githubFacts,
  bitbucketFacts,
];

/**
 * Each linked provider's own bindings (its secret, its retired token
 * object), which the deployment's `Bindings` extends.
 */
export type SourceControlBindings = GitHubBindings & BitbucketBindings;

export const sourceControlDescriptors = createSourceControlDescriptors([
  ...providerFacts.map((facts) => facts.descriptor),
  unavailable("gitlab", "GitLab"),
  unavailable("forgejo", "Forgejo"),
]);

/** Every enabled provider's facts, in registry order. */
export const sourceControlFacts: ReadonlyArray<SourceControlProviderFacts> =
  providerFacts.filter((facts) =>
    sourceControlDescriptors.isEnabled(facts.descriptor.provider),
  );

/**
 * Every enabled provider that declares issue tools, in registry order: dx
 * builds `create_<id>_subscription`, `link_<id>_issue`, and the rest for
 * each. Example: GitHub; Bitbucket declares none.
 */
export const issueToolProviders: ReadonlyArray<IssueToolProvider> =
  sourceControlFacts.flatMap(({ descriptor, issueTools }) =>
    issueTools === undefined
      ? []
      : [
          {
            id: descriptor.provider,
            displayName: descriptor.displayName,
            facts: issueTools,
          },
        ],
  );

/**
 * Every linked provider's facts, enabled or not, for what a deployment checks
 * and shows whether or not a provider is on: `/readyz` and the admin's
 * Config page.
 */
export const linkedSourceControlFacts: ReadonlyArray<SourceControlProviderFacts> =
  providerFacts;

/**
 * The provider a Project request means when it names none: requests from
 * before a second provider existed name none.
 */
export const defaultSourceControlProvider = githubFacts.descriptor.provider;

/**
 * The provider whose facts say it owns the subscription and link rows saved
 * before those tables held the provider (`ownsRowsBeforeProviderColumn`).
 * Exactly one linked provider declares it, enabled or not: those rows are
 * its whatever else changes (migration 0271's SQL default), so the registry
 * refuses to load otherwise. Example: "github".
 */
export const issueRowsDefaultProvider: string = (() => {
  const owners = providerFacts.filter(
    ({ issueTools }) => issueTools?.ownsRowsBeforeProviderColumn === true,
  );
  const [owner] = owners;
  if (owner === undefined || owners.length !== 1)
    throw new SourceControlRegistryInvalid({ reason: "issue-rows-owner" });
  return owner.descriptor.provider;
})();

/**
 * An issue's or pull request's page on its provider, as the provider's
 * issue tools say, enabled or not; undefined for a provider without them.
 * Example: `issueItemUrl("github", "acme/widgets", 12, "pull")` →
 * `https://github.com/acme/widgets/pull/12`.
 */
export const issueItemUrl = (
  provider: string,
  repository: string,
  number: number,
  kind: "issue" | "pull",
) =>
  providerFacts
    .find(({ descriptor }) => descriptor.provider === provider)
    ?.issueTools?.urls.item(repository, number, kind);

/**
 * The linked provider whose Project source kind is `kind` (a public API
 * literal such as `github-url`), with its locator.
 */
export const repositoryUrlProvider = (kind: string) => {
  const facts = providerFacts.find(
    (candidate) => candidate.repositoryUrl?.sourceKind === kind,
  );
  return facts?.repositoryUrl === undefined
    ? undefined
    : {
        provider: facts.descriptor.provider,
        locator: facts.repositoryUrl.locator,
      };
};

/**
 * The linked provider that serves a public repository's files on `host`
 * without credentials, when it serves `fullName`.
 */
export const publicFilesProvider = (host: string, fullName: string) => {
  const facts = providerFacts.find(
    (candidate) =>
      candidate.publicFiles?.host === host &&
      candidate.publicFiles.accepts(fullName),
  );
  return facts?.publicFiles === undefined
    ? undefined
    : { provider: facts.descriptor.provider, url: facts.publicFiles.url };
};
