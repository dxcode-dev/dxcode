/**
 * The Thread workspaces module: Orbs, their providers, runner profiles, and
 * the work that keeps them (activation, billing, idle deadlines, source
 * preparation). Code outside execution/ imports this file, the daemon
 * protocol's entry (dxd/dxd.ts), or one of the *-registration.ts files the
 * release renders from templates; this file exports what those callers use
 * today. Example: `import { ExecutionWorkspaces } from "../execution/execution.js"`.
 */
export {
  ADDITIONAL_REPOSITORIES_SIGNAL,
  takeAdditionalRepositoryNote,
} from "./additional-repository-note.js";
export { agent37Api } from "./agent37/api.js";
export { pauseIdleAgent37Instance } from "./agent37/provider.js";
export type { DiskRelief, UnsavedStop } from "./cloudflare/orb-container.js";
export type { OrbContainerObject } from "./cloudflare/orb-container-object.js";
export { withOneCommandLease } from "./command-lease.js";
export type { DeploymentOrbSize, DeploymentOrbs } from "./deployment-orbs.js";
export {
  accountDeploymentProviders,
  deploymentOrbsFor,
  deploymentSizeAccount,
  loadDeploymentOrbs,
  namedSizeDeploymentProviders,
  presentedDeploymentProviders,
} from "./deployment-orbs.js";
export { takeDxFilesSandbox } from "./dx-files-sandbox.js";
export { makeE2BConnector } from "./e2b/connector.js";
export { loadE2BRequirements } from "./e2b/requirements.js";
export type {
  ExecutionWorkspacesLayer,
  ExecutionWorkspacesShape,
} from "./execution-workspaces.js";
export {
  ExecutionWorkspaces,
  executionWorkspacesOf,
  requestExecutionWorkspaces,
} from "./execution-workspaces.js";
export { loadDaemonReleaseMetadata } from "./guest/daemon-release.js";
export {
  executeTrustedLocalCommand,
  executeTrustedSourceCommand,
} from "./guest/source-command-admission.js";
export {
  SOURCE_TOOL_VERSION_CONTRACT,
  SourceRuntimeToolUnavailable,
} from "./guest/source-tool-requirements.js";
export {
  clearIdleDeadline,
  idleOrbCredentials,
  pauseConnectionOrbs,
  sweepIdleDeadlines,
} from "./idle-deadlines.js";
export { validateLocalRuntimeConfiguration } from "./local/adapter.js";
export type { OrbBillingPolicy, OrbStartRequest } from "./orb-billing.js";
export { noOrbBilling } from "./orb-billing.js";
export { orbProviderConnectorsFor } from "./orb-providers.js";
export type { OrbRetentionSweep } from "./orb-retention.js";
export type { UnsavedWorkRescue } from "./read-only-rescue.js";
export { rescueUnsavedWork, restoreUnsavedWork } from "./read-only-rescue.js";
export { runnerArchiveKey } from "./runner/provider.js";
export type { LoadedRunnerProfileCatalog } from "./runner-profiles/catalog.js";
export {
  decodeRunnerProfileCatalog,
  loadRunnerProfileCatalog,
  RunnerProfileConfigurationUnavailable,
  RunnerProfileUnavailable,
  selectRunnerProfile,
} from "./runner-profiles/catalog.js";
export type {
  ExecutionCredentialUnavailableReason,
  ExecutionTargetCredential,
} from "./runner-profiles/execution.js";
export {
  resolveExecutionRunnerProfile,
  resolveExecutionTarget,
} from "./runner-profiles/execution.js";
export type { SourceWorkspaceRuntimeOptions } from "./source-preparation.js";
export {
  additionalRepositoryDirectories,
  readAdditionalRepositories,
} from "./source-preparation.js";
export { UNSAVED_WORK_MAX_BYTES } from "./unsaved-work-script.js";
export { AGENT_SKILLS_DIRECTORY } from "./workspace-context.js";
export type { WorkspacePreparation } from "./workspace-preparation.js";
export { workspacePreparationFor } from "./workspace-preparation.js";
export { readExecutionWorkspaceReadiness } from "./workspace-readiness.js";
export { executionWorkspaceRecords } from "./workspace-record.js";
