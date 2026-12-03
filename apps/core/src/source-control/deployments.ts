import type { SourceControlProviderId } from "@dx/domain";
import { bitbucketDeployment } from "./bitbucket/deployment.js";
import { githubDeployment } from "./github/deployment.js";

/**
 * The settings one provider's configuration check is handed: its own secret,
 * and the non-secret settings it names in `settings`, such as `DX_AUTH_URL`.
 * Nothing else of the deployment's bindings reaches it.
 */
export interface DeploymentSettings {
  readonly [name: string]: string | undefined;
}

/**
 * How a deployment configures a built-in provider, as data and functions
 * over the settings it names, so `/readyz`, the Worker's bindings, and the
 * admin's Config page name no provider. It is Core's, beside the registry
 * (`deployments.ts`), not part of the contract a provider implements: a
 * provider that is a plugin is configured by its install, not by a Worker
 * secret.
 * Example: GitHub's secret is `DX_INTEGRATION_GITHUB_APP`; `/readyz` reports
 * `github_app_origin_drift` when its callback URL names another origin.
 */
export interface ProviderDeployment {
  /**
   * The Worker secret holding the provider's configuration. Unset, blank, or
   * `{}` leaves the provider unconfigured.
   */
  readonly secret: string;
  /**
   * The non-secret settings `configurationProblem` reads besides its own
   * secret, such as `DX_AUTH_URL`. It is handed these and nothing else.
   */
  readonly settings: ReadonlyArray<string>;
  /**
   * The admin's Config row: its label, and the secret's JSON field it shows
   * when set (never a secret one). With `detailField`, a secret that is not
   * JSON shows as invalid. Example: GitHub's `{ label: "GitHub App",
   * detailField: "appSlug" }`.
   */
  readonly adminRow: { readonly label: string; readonly detailField?: string };
  /** The D1 tables and indexes of the provider's own that `/readyz` requires. */
  readonly schemaObjects: ReadonlyArray<
    readonly ["table" | "index" | "trigger" | "view", string]
  >;
  /** Every category `configurationProblem` answers. */
  readonly readinessCategories: ReadonlyArray<string>;
  /**
   * What `/readyz` reports about the provider's configuration: a category
   * from `readinessCategories` when it is set and wrong, else `undefined`.
   * The provider decides what counts as set.
   */
  readonly configurationProblem: (
    settings: DeploymentSettings,
  ) => string | undefined;
}

/**
 * How a deployment configures each built-in provider: its Worker secret, the
 * D1 objects `/readyz` requires, its readiness check, and its admin Config
 * row. Core's, beside the registry, not part of the contract a provider
 * implements (as `workspaceDeletions` in `provider-registry.ts` is): a
 * provider that is a plugin is configured by its install, not by a secret.
 */
const deployments = {
  github: githubDeployment,
  bitbucket: bitbucketDeployment,
} satisfies Partial<Record<SourceControlProviderId, ProviderDeployment>>;

/** Every built-in provider's deployment, enabled or not, by provider. */
export const sourceControlDeployments: ReadonlyArray<{
  readonly provider: SourceControlProviderId;
  readonly deployment: ProviderDeployment;
}> = Object.entries(deployments).map(([provider, deployment]) => ({
  provider: provider as SourceControlProviderId,
  deployment,
}));

/**
 * Every readiness category a built-in provider's configuration check
 * answers, such as `github_app_origin_drift`.
 */
export type SourceControlReadinessCategory =
  (typeof deployments)[keyof typeof deployments]["readinessCategories"][number];

/** The readiness categories of every built-in provider, as declared. */
export const sourceControlReadinessCategories =
  sourceControlDeployments.flatMap(
    ({ deployment }) => deployment.readinessCategories,
  ) as ReadonlyArray<SourceControlReadinessCategory>;

/**
 * What one provider's configuration check is handed: its own secret and the
 * non-secret settings it names, each only when it is a string. No other
 * binding, and no other provider's secret, reaches it.
 * Example: GitHub's check gets `DX_INTEGRATION_GITHUB_APP`, `DX_AUTH_URL`,
 * `DX_ENV`, and `DX_DEPLOYMENT_TARGET`, never `BETTER_AUTH_SECRET`.
 */
export const providerDeploymentSettings = (
  bindings: object,
  deployment: Pick<ProviderDeployment, "secret" | "settings">,
): DeploymentSettings =>
  Object.fromEntries(
    [deployment.secret, ...deployment.settings].flatMap((name) => {
      const value = (bindings as Readonly<Record<string, unknown>>)[name];
      return typeof value === "string" ? [[name, value]] : [];
    }),
  );
