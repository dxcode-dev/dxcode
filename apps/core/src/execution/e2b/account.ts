import { Redacted } from "effect";

/**
 * The E2B API an account uses: E2B Cloud, or a self-hosted server that
 * speaks E2B's API (E2B Embed, AgentENV) at `apiUrl`.
 */
export interface E2BAccount {
  readonly apiKey: string;
  readonly apiUrl?: string;
}

/** The E2B SDK's connection options for an account. */
export interface E2BConnectionOptions {
  readonly apiKey: string;
  readonly apiUrl?: string;
  readonly sandboxUrl?: string;
  readonly validateApiKey?: boolean;
}

/**
 * A self-hosted server answers both the API and sandbox traffic at its own
 * URL (the SDK routes sandbox requests there by header), and its keys need
 * not follow E2B Cloud's `e2b_` format.
 */
export const e2bConnectionOptions = (
  account: E2BAccount,
): E2BConnectionOptions =>
  account.apiUrl === undefined
    ? { apiKey: account.apiKey }
    : {
        apiKey: account.apiKey,
        apiUrl: account.apiUrl,
        sandboxUrl: account.apiUrl,
        validateApiKey: false,
      };

/** The SDK's connection options for an operation's requirements. */
export const requirementsConnection = (requirements: {
  readonly apiKey: Redacted.Redacted<string>;
  readonly apiUrl?: string;
}) =>
  e2bConnectionOptions({
    apiKey: Redacted.value(requirements.apiKey),
    ...(requirements.apiUrl === undefined
      ? {}
      : { apiUrl: requirements.apiUrl }),
  });

/**
 * A connection's API URL, when it names one: an https URL without
 * credentials, query, or fragment, trailing slash removed. Undefined for
 * E2B Cloud; null when the value is not such a URL.
 */
export const parseE2BApiUrl = (
  value: string | undefined,
): string | undefined | null => {
  if (value === undefined) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  )
    return null;
  return url.toString().replace(/\/+$/, "");
};
