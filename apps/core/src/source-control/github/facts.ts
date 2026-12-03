import {
  canonicalGitHubRepositoryLocator,
  SOURCE_CONTROL_CONTRACT_VERSION,
} from "@dx/domain";
import type { SourceControlProviderFacts } from "../provider.js";
import {
  GITHUB_CLI_WRAPPER_INSTALL_COMMAND,
  githubCliWrapper,
} from "./cli-wrapper.js";
import { githubIssueTools } from "./issue-tools.js";
import { GITHUB_CONFIG_DIRECTORY } from "./runtime-adapter.js";

/** What GitHub is and declares, read without building its adapter. */
export const githubFacts = {
  descriptor: {
    contractVersion: SOURCE_CONTROL_CONTRACT_VERSION,
    provider: "github",
    availability: "enabled",
    displayName: "GitHub",
    capabilities: [
      "personal-grant",
      "workspace-installation",
      "repository-discovery",
      "repository-selection",
      "runtime-read",
      "runtime-write",
      "provider-cli",
      "lifecycle-webhooks",
    ],
  },
  cli: {
    installCommand: GITHUB_CLI_WRAPPER_INSTALL_COMMAND,
    installEnvironment: () => ({ DX_GH_WRAPPER: githubCliWrapper() }),
  },
  push: {
    workflowPaths: [".github/workflows"],
    workflowOperation: "workflow-write",
    lfsBeforePush: false,
  },
  protectedEnvironment: {
    GH_TOKEN: "",
    GITHUB_TOKEN: "",
    GH_ENTERPRISE_TOKEN: "",
    GITHUB_ENTERPRISE_TOKEN: "",
    GH_DEBUG: "",
    GH_HOST: "github.com",
    GH_REPO: "",
    GH_CONFIG_DIR: GITHUB_CONFIG_DIRECTORY,
    GH_PROMPT_DISABLED: "1",
  },
  // SSH github.com remotes always use HTTPS in an Orb, where dx's credential
  // helper answers; on a runner it answers after the person's own setup.
  gitHosts: [
    {
      host: "github.com",
      sshToHttps: "always",
      runnerCredentialFallback: true,
    },
  ],
  credentialResidue: {
    files: [
      `${GITHUB_CONFIG_DIRECTORY}/hosts.yml`,
      `${GITHUB_CONFIG_DIRECTORY}/config.yml`,
    ],
    pattern: String.raw`https:\/\/[^/@\s]+@github\.com`,
  },
  privateSubmodulesSupported: true,
  issueTools: githubIssueTools,
  repositoryUrl: {
    sourceKind: "github-url",
    locator: canonicalGitHubRepositoryLocator,
  },
  publicFiles: {
    host: "github.com",
    accepts: (fullName) => /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(fullName),
    url: (fullName, path) =>
      `https://raw.githubusercontent.com/${fullName}/HEAD/${path}`,
  },
} satisfies SourceControlProviderFacts;
