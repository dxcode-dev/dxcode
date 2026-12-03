import { Effect, Exit } from "effect";
import type { ProviderDeployment } from "../deployments.js";
import { loadBitbucketConfiguration } from "./configuration.js";

/** Bitbucket's own bindings, as the deployment's `Bindings` declares them. */
export interface BitbucketBindings {
  /** The Worker secret holding Bitbucket's configuration. */
  readonly DX_INTEGRATION_BITBUCKET_OAUTH?: string;
  /**
   * One object per Bitbucket connection, which renews its single-use OAuth
   * tokens one at a time and keeps going when the request that asked ends.
   * Retired: the shared `SOURCE_CONTROL_TOKEN_COORDINATOR` takes its journal.
   */
  readonly BITBUCKET_TOKEN_COORDINATOR?: DurableObjectNamespace<
    import("./token-coordinator.js").BitbucketTokenCoordinatorObject
  >;
}

const SECRET: keyof BitbucketBindings = "DX_INTEGRATION_BITBUCKET_OAUTH";

/** How a deployment configures Bitbucket Cloud: its OAuth consumer. */
export const bitbucketDeployment = {
  secret: SECRET,
  settings: ["DX_AUTH_URL", "DX_RUNTIME_MODE"],
  adminRow: { label: "Bitbucket" },
  schemaObjects: [
    ["table", "bitbucket_connection"],
    ["table", "bitbucket_oauth_state"],
    ["table", "bitbucket_repository"],
    ["table", "bitbucket_git_lease"],
    ["index", "bitbucket_connection_user_live_idx"],
    ["index", "bitbucket_git_lease_expiry_idx"],
  ],
  readinessCategories: ["bitbucket_oauth_configuration_malformed"] as const,
  // Blank or `{}` leaves Bitbucket off. A set consumer in local runtime
  // mode is malformed: local composition never builds an outside provider.
  configurationProblem: (settings) => {
    const encoded = settings[SECRET];
    if (!encoded || encoded === "{}") return undefined;
    return Exit.isSuccess(
      Effect.runSyncExit(loadBitbucketConfiguration(settings)),
    )
      ? undefined
      : "bitbucket_oauth_configuration_malformed";
  },
} satisfies ProviderDeployment;
