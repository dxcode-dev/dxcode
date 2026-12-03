import type {
  GitIntegrationProvider,
  ProviderRepositoryId,
  SourceControlAdapterDescriptorType,
} from "@dx/domain";
import { Schema } from "effect";

/**
 * A provider call from a person's Settings connection failed or answered
 * outside the provider's contract. Settings answers it as unavailable.
 */
export class IntegrationProviderRequestFailed extends Schema.TaggedError<IntegrationProviderRequestFailed>()(
  "IntegrationProviderRequestFailed",
  {},
) {}

export interface ProviderTokenSet {
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly expiresAt?: string;
  readonly refreshExpiresAt?: string;
  readonly grantedScopes: ReadonlyArray<string>;
}

export interface ProviderIdentity {
  readonly id: string;
  readonly login: string;
}

export interface ProviderRepository {
  readonly id: ProviderRepositoryId;
  readonly fullName: string;
  readonly webUrl: string;
  readonly cloneUrl: string;
  readonly visibility: "public" | "private" | "internal";
}

/**
 * The OAuth client of a person's own connection made in Settings >
 * Integrations (`/v1/settings/personal/integrations`). Settings stores the
 * tokens it answers and names no provider. Every call throws
 * `IntegrationProviderRequestFailed` when the provider fails.
 * Example: GitHub's `authorizationUrl` points at
 * `https://github.com/login/oauth/authorize` with an S256 challenge.
 */
export interface GitProviderClient {
  readonly provider: GitIntegrationProvider;
  readonly callbackUrl: string;
  readonly leastPrivilegeScopes: ReadonlyArray<string>;
  readonly authorizationUrl: (input: {
    readonly state: string;
    readonly codeChallenge: string;
  }) => string;
  readonly exchangeCode: (input: {
    readonly code: string;
    readonly codeVerifier: string;
  }) => Promise<ProviderTokenSet>;
  readonly refresh: (refreshToken: string) => Promise<ProviderTokenSet>;
  readonly revoke: (tokens: {
    readonly accessToken: string;
    readonly refreshToken?: string;
  }) => Promise<void>;
  readonly identity: (accessToken: string) => Promise<ProviderIdentity>;
  readonly repositories: (
    accessToken: string,
  ) => Promise<ReadonlyArray<ProviderRepository>>;
}

/**
 * A provider whose connection Settings offers, as `SourceControl.connections`
 * answers it. `client` is `undefined` while the deployment has not
 * configured it; Settings then lists the provider as unavailable.
 */
export interface SettingsConnection {
  readonly descriptor: SourceControlAdapterDescriptorType;
  readonly client: GitProviderClient | undefined;
}

const isAllowedUrl = (value: string, environment: string | undefined) => {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash) return false;
    if (url.protocol === "https:") return true;
    return (
      url.protocol === "http:" &&
      (environment === "local" ||
        environment === "development" ||
        environment === "test") &&
      (url.hostname === "localhost" || url.hostname === "127.0.0.1")
    );
  } catch {
    return false;
  }
};

/**
 * Where the provider returns a person after they authorize the Settings
 * connection; `undefined` while `DX_AUTH_URL` is not a URL dx may use.
 */
export const settingsCallbackUrl = (
  env: { readonly DX_AUTH_URL?: string; readonly DX_ENV?: string },
  provider: GitIntegrationProvider,
): string | undefined => {
  const authUrl = env.DX_AUTH_URL;
  if (authUrl === undefined || !isAllowedUrl(authUrl, env.DX_ENV)) {
    return undefined;
  }
  const url = new URL(authUrl);
  url.pathname = `/v1/settings/personal/integrations/oauth/callback/${provider}`;
  url.search = "";
  url.hash = "";
  return url.toString();
};

export const requiredString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length >= 1 && value.length <= 1_024
    ? value
    : undefined;

/** `value` as a URL on `origin` without credentials, else `undefined`. */
export const repositoryUrl = (
  value: unknown,
  origin: string,
): string | undefined => {
  const raw = requiredString(value);
  if (raw === undefined) return undefined;
  try {
    const url = new URL(raw);
    return url.origin === origin && !url.username && !url.password
      ? url.toString()
      : undefined;
  } catch {
    return undefined;
  }
};

/**
 * An OAuth token response with exactly `requiredScopes`, an expiring access
 * token, and a refresh token; anything else throws.
 */
export const tokenSet = (
  value: unknown,
  requiredScopes: ReadonlyArray<string>,
  requireResponseScope = false,
  now = new Date(),
): ProviderTokenSet => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new IntegrationProviderRequestFailed();
  }
  const input = value as Record<string, unknown>;
  const accessToken = requiredString(input.access_token);
  const refreshToken =
    input.refresh_token === undefined
      ? undefined
      : requiredString(input.refresh_token);
  const responseScopes =
    typeof input.scope === "string" && input.scope.length > 0
      ? input.scope.split(/[ ,]+/).filter(Boolean).sort()
      : [...requiredScopes].sort();
  const expiry = (seconds: unknown): string | undefined =>
    typeof seconds === "number" && Number.isSafeInteger(seconds) && seconds > 0
      ? new Date(now.getTime() + seconds * 1_000).toISOString()
      : undefined;
  const expiresAt = expiry(input.expires_in);
  if (
    accessToken === undefined ||
    refreshToken === undefined ||
    expiresAt === undefined ||
    (requireResponseScope &&
      (typeof input.scope !== "string" || input.scope.length === 0)) ||
    responseScopes.join(" ") !== [...requiredScopes].sort().join(" ")
  ) {
    throw new IntegrationProviderRequestFailed();
  }
  return {
    accessToken,
    refreshToken,
    expiresAt,
    ...(expiry(input.refresh_token_expires_in) === undefined
      ? {}
      : { refreshExpiresAt: expiry(input.refresh_token_expires_in) }),
    grantedScopes: responseScopes,
  };
};

/** The JSON of a successful answer; any failure throws. */
export const requestJson = async (
  fetcher: typeof fetch,
  url: string,
  init: RequestInit,
): Promise<unknown> => {
  try {
    const response = await fetcher(url, { ...init, redirect: "manual" });
    if (!response.ok) throw new IntegrationProviderRequestFailed();
    return await response.json();
  } catch (cause) {
    if (cause instanceof IntegrationProviderRequestFailed) throw cause;
    throw new IntegrationProviderRequestFailed();
  }
};

export const bearer = (accessToken: string): HeadersInit => ({
  accept: "application/json",
  authorization: `Bearer ${accessToken}`,
});

export const formRequest = (values: Record<string, string>): RequestInit => ({
  method: "POST",
  headers: {
    accept: "application/json",
    "content-type": "application/x-www-form-urlencoded",
  },
  body: new URLSearchParams(values),
});
