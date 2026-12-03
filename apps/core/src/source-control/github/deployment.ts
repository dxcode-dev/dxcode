import { githubAppRequestOrigin, isGitHubAppEventList } from "@dx/domain";
import { Predicate } from "effect";
import type { DeploymentSettings, ProviderDeployment } from "../deployments.js";
import { loadGitHubAppConfigurationSync } from "./configuration.js";

/** GitHub's own bindings, as the deployment's `Bindings` declares them. */
export interface GitHubBindings {
  /** The Worker secret holding GitHub's configuration. */
  readonly DX_INTEGRATION_GITHUB_APP?: string;
  /**
   * One object per GitHub user authorization, which renews its rotating user
   * token one at a time and keeps going when the request that asked ends.
   * Retired: the shared `SOURCE_CONTROL_TOKEN_COORDINATOR` takes its journal.
   */
  readonly GITHUB_TOKEN_COORDINATOR?: DurableObjectNamespace<
    import("./token-coordinator.js").GitHubTokenCoordinatorObject
  >;
}

const SECRET: keyof GitHubBindings = "DX_INTEGRATION_GITHUB_APP";

const categories = [
  "github_app_binding_missing",
  "github_app_configuration_malformed",
  "github_app_origin_drift",
  "github_app_permission_drift",
  "github_app_event_drift",
  "github_app_expiring_token_drift",
] as const;

type Category = (typeof categories)[number];

/** What is wrong with a GitHub App secret that is set, before it is decoded. */
const appCategory = (settings: DeploymentSettings): Category | undefined => {
  const encoded = settings[SECRET];
  if (encoded === undefined || encoded.length === 0)
    return "github_app_binding_missing";
  let value: unknown;
  try {
    value = JSON.parse(encoded);
  } catch {
    return "github_app_configuration_malformed";
  }
  if (!Predicate.isObject(value)) return "github_app_configuration_malformed";
  if (
    value.version !== 1 ||
    typeof value.appId !== "string" ||
    typeof value.appSlug !== "string" ||
    typeof value.clientId !== "string" ||
    typeof value.clientSecret !== "string" ||
    typeof value.privateKeyPem !== "string" ||
    typeof value.webhookSecret !== "string" ||
    typeof value.callbackUrl !== "string" ||
    typeof value.setupUrl !== "string" ||
    typeof value.webhookUrl !== "string"
  )
    return "github_app_configuration_malformed";
  const repositoryPermissions = value.repositoryPermissions;
  const organizationPermissions = value.organizationPermissions;
  const expectedRepositoryPermissions = {
    actions: "write",
    checks: "read",
    contents: "write",
    issues: "write",
    metadata: "read",
    pull_requests: "write",
    statuses: "read",
    workflows: "write",
  };
  if (
    !Predicate.isObject(repositoryPermissions) ||
    !Predicate.isObject(organizationPermissions) ||
    Object.keys(repositoryPermissions).length !==
      Object.keys(expectedRepositoryPermissions).length ||
    Object.entries(expectedRepositoryPermissions).some(
      ([name, level]) => repositoryPermissions[name] !== level,
    ) ||
    Object.keys(organizationPermissions).length !== 1 ||
    organizationPermissions.projects !== "write" ||
    value.permissionManifestVersion !== 1
  )
    return "github_app_permission_drift";
  if (!isGitHubAppEventList(value.events)) return "github_app_event_drift";
  if (value.expiringUserTokens !== true)
    return "github_app_expiring_token_drift";
  try {
    const origin =
      settings.DX_AUTH_URL === undefined
        ? undefined
        : githubAppRequestOrigin(
            value.callbackUrl,
            settings.DX_AUTH_URL,
            settings.DX_ENV,
            settings.DX_DEPLOYMENT_TARGET,
          );
    if (
      origin === undefined ||
      value.callbackUrl !==
        new URL("/v1/integrations/github/oauth/callback", origin).toString() ||
      value.setupUrl !==
        new URL("/v1/integrations/github/setup", origin).toString() ||
      value.webhookUrl !==
        new URL("/v1/integrations/github/webhooks", origin).toString()
    )
      return "github_app_origin_drift";
  } catch {
    return "github_app_origin_drift";
  }
  return undefined;
};

/** How a deployment configures GitHub: its App, as one JSON secret. */
export const githubDeployment = {
  secret: SECRET,
  settings: ["DX_AUTH_URL", "DX_ENV", "DX_DEPLOYMENT_TARGET"],
  adminRow: { label: "GitHub App", detailField: "appSlug" },
  schemaObjects: [
    ["table", "github_user_authorization"],
    ["table", "github_installation"],
    ["table", "github_owner_grant"],
    ["table", "github_installation_repository"],
    ["table", "github_owner_repository_selection"],
    ["table", "github_setup_transaction"],
    ["table", "github_webhook_delivery"],
    ["table", "github_authorization_epoch"],
    ["table", "github_oauth_transaction"],
    ["index", "github_user_authorization_user_idx"],
    ["index", "github_installation_account_idx"],
    ["index", "github_owner_grant_owner_idx"],
    ["index", "github_installation_repository_entitled_idx"],
    ["index", "github_setup_transaction_expiry_idx"],
    ["index", "github_oauth_transaction_expiry_idx"],
    ["index", "github_webhook_delivery_state_idx"],
  ],
  readinessCategories: categories,
  // `{}` is how a deployment without a GitHub App leaves the secret; an
  // empty value is a missing App, not an absent one.
  configurationProblem: (settings) => {
    const encoded = settings[SECRET];
    if (encoded === undefined || encoded === "{}") return undefined;
    const category = appCategory(settings);
    if (category !== undefined) return category;
    return loadGitHubAppConfigurationSync(settings) === undefined
      ? "github_app_configuration_malformed"
      : undefined;
  },
} satisfies ProviderDeployment;
