import {
  GITHUB_APP_REPOSITORY_PERMISSIONS,
  type ProviderRepositoryId,
} from "@dx/domain";
import { Redacted } from "effect";
import {
  bearer,
  formRequest,
  type GitProviderClient,
  IntegrationProviderRequestFailed,
  repositoryUrl,
  requestJson,
  requiredString,
  settingsCallbackUrl,
  tokenSet,
} from "../connection.js";
import {
  type GitHubAppConfiguration,
  type GitHubAppEnv,
  loadGitHubAppConfigurationSync,
} from "./configuration.js";

const GITHUB_PERMISSIONS = [
  "actions:write",
  "checks:read",
  "contents:write",
  "issues:write",
  "metadata:read",
  "organization_projects:write",
  "pull_requests:write",
  "statuses:read",
  "workflows:write",
] as const;

const exactGitHubPermissions = (
  value: unknown,
  accountType: unknown,
): boolean => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const permissions = value as Record<string, unknown>;
  const expected = {
    ...GITHUB_APP_REPOSITORY_PERMISSIONS,
    ...(accountType === "Organization"
      ? { organization_projects: "write" }
      : {}),
  };
  return (
    Object.keys(permissions).sort().join(" ") ===
      Object.keys(expected).sort().join(" ") &&
    Object.entries(expected).every(
      ([name, level]) => permissions[name] === level,
    )
  );
};

const githubClient = (
  config: GitHubAppConfiguration,
  callbackUrl: string,
  fetcher: typeof fetch,
): GitProviderClient => {
  const { clientId } = config;
  const clientSecret = Redacted.value(config.clientSecret);
  const tokenUrl = "https://github.com/login/oauth/access_token";
  const exchange = async (values: Record<string, string>) =>
    tokenSet(
      await requestJson(
        fetcher,
        tokenUrl,
        formRequest({
          client_id: clientId,
          client_secret: clientSecret,
          ...values,
        }),
      ),
      GITHUB_PERMISSIONS,
    );
  return {
    provider: "github",
    callbackUrl,
    leastPrivilegeScopes: GITHUB_PERMISSIONS,
    authorizationUrl: ({ state, codeChallenge }) => {
      const query = new URLSearchParams({
        client_id: clientId,
        redirect_uri: callbackUrl,
        state,
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
      });
      return `https://github.com/login/oauth/authorize?${query}`;
    },
    exchangeCode: ({ code, codeVerifier }) =>
      exchange({
        code,
        redirect_uri: callbackUrl,
        code_verifier: codeVerifier,
      }),
    refresh: (refreshToken) =>
      exchange({ grant_type: "refresh_token", refresh_token: refreshToken }),
    revoke: async ({ accessToken }) => {
      const response = await fetcher(
        `https://api.github.com/applications/${encodeURIComponent(clientId)}/token`,
        {
          method: "DELETE",
          redirect: "manual",
          headers: {
            accept: "application/vnd.github+json",
            authorization: `Basic ${btoa(`${clientId}:${clientSecret}`)}`,
            "content-type": "application/json",
            "x-github-api-version": "2022-11-28",
          },
          body: JSON.stringify({ access_token: accessToken }),
        },
      );
      if (!response.ok) throw new IntegrationProviderRequestFailed();
    },
    identity: async (accessToken) => {
      const value = await requestJson(fetcher, "https://api.github.com/user", {
        headers: {
          ...bearer(accessToken),
          "x-github-api-version": "2022-11-28",
        },
      });
      const input = value as Record<string, unknown>;
      const id = input.id === undefined ? undefined : String(input.id);
      const login = requiredString(input.login);
      if (id === undefined || login === undefined)
        throw new IntegrationProviderRequestFailed();
      return { id, login };
    },
    repositories: async (accessToken) => {
      const headers = {
        ...bearer(accessToken),
        "x-github-api-version": "2022-11-28",
      };
      const installationValue = await requestJson(
        fetcher,
        "https://api.github.com/user/installations?per_page=100",
        { headers },
      );
      const installations = (installationValue as { installations?: unknown })
        .installations;
      if (!Array.isArray(installations))
        throw new IntegrationProviderRequestFailed();
      const values = await Promise.all(
        installations.slice(0, 100).map(async (installation) => {
          const item = installation as Record<string, unknown>;
          const id = item.id;
          const account = item.account;
          const accountType =
            typeof account === "object" &&
            account !== null &&
            !Array.isArray(account)
              ? (account as Record<string, unknown>).type
              : undefined;
          if (
            typeof id !== "number" ||
            (accountType !== "User" && accountType !== "Organization") ||
            !exactGitHubPermissions(item.permissions, accountType)
          )
            throw new IntegrationProviderRequestFailed();
          const value = await requestJson(
            fetcher,
            `https://api.github.com/user/installations/${id}/repositories?per_page=100`,
            { headers },
          );
          const repositories = (value as { repositories?: unknown })
            .repositories;
          if (!Array.isArray(repositories))
            throw new IntegrationProviderRequestFailed();
          return repositories;
        }),
      );
      return values.flat().map((repository) => {
        const item = repository as Record<string, unknown>;
        const id = String(item.id ?? "");
        const fullName = requiredString(item.full_name);
        const webUrl = repositoryUrl(item.html_url, "https://github.com");
        const cloneUrl = repositoryUrl(item.clone_url, "https://github.com");
        if (
          !id ||
          fullName === undefined ||
          webUrl === undefined ||
          cloneUrl === undefined
        ) {
          throw new IntegrationProviderRequestFailed();
        }
        return {
          id: id as ProviderRepositoryId,
          fullName,
          webUrl,
          cloneUrl,
          visibility: item.private === true ? "private" : "public",
        };
      });
    },
  };
};

/**
 * The GitHub App's user OAuth client for a person's Settings connection;
 * `undefined` while the App's configuration or `DX_AUTH_URL` is not valid.
 */
export const githubConnectionClient = (
  env: GitHubAppEnv,
  fetcher: typeof fetch = fetch,
): GitProviderClient | undefined => {
  const config = loadGitHubAppConfigurationSync(env);
  const callbackUrl = settingsCallbackUrl(env, "github");
  return config === undefined || callbackUrl === undefined
    ? undefined
    : githubClient(config, callbackUrl, fetcher);
};
