import {
  canonicalBitbucketRepositoryLocator,
  SOURCE_CONTROL_CONTRACT_VERSION,
} from "@dx/domain";
import type { SourceControlProviderFacts } from "../provider.js";

/** What Bitbucket is and declares, read without building its adapter. */
export const bitbucketFacts = {
  descriptor: {
    contractVersion: SOURCE_CONTROL_CONTRACT_VERSION,
    provider: "bitbucket",
    availability: "enabled",
    displayName: "Bitbucket",
    capabilities: [
      "personal-grant",
      "repository-discovery",
      "repository-selection",
      "runtime-read",
      "runtime-write",
    ],
  },
  // Bitbucket has no workflow permission, but dx still proves the range
  // before pushing, as it always has.
  push: {
    workflowPaths: [".github/workflows"],
    workflowOperation: "contents-push",
    lfsBeforePush: true,
  },
  protectedEnvironment: {
    DX_BITBUCKET_GIT_TOKEN: "",
    DX_BITBUCKET_GIT_ORIGIN: "",
    DX_BITBUCKET_GIT_PATH: "",
  },
  // While the Thread owner has an active Bitbucket connection, SSH
  // bitbucket.org remotes use HTTPS so the native credential helper applies.
  gitHosts: [
    {
      host: "bitbucket.org",
      sshToHttps: "while-connected",
      runnerCredentialFallback: false,
    },
  ],
  repositoryUrl: {
    sourceKind: "bitbucket-url",
    locator: canonicalBitbucketRepositoryLocator,
  },
} satisfies SourceControlProviderFacts;
