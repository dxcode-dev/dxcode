import { encodeBase64Url } from "./base64.js";

const OAUTH_TRANSACTION_TTL_MS = 10 * 60 * 1_000;

const bytes = (length: number): Uint8Array<ArrayBuffer> =>
  crypto.getRandomValues(new Uint8Array(length));

const sha256 = async (value: string): Promise<Uint8Array<ArrayBuffer>> =>
  new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
  );

/**
 * An OAuth authorization's one-use state and its S256 PKCE pair. Example:
 * dx stores `hashOAuthState(state)` and sends `state` and `codeChallenge` to
 * the provider; the callback's `state` must hash to the stored value.
 */
export const createOAuthProof = async (
  input: {
    readonly stateBytes?: Uint8Array<ArrayBuffer>;
    readonly verifierBytes?: Uint8Array<ArrayBuffer>;
  } = {},
) => {
  const state = encodeBase64Url(input.stateBytes ?? bytes(32));
  const codeVerifier = encodeBase64Url(input.verifierBytes ?? bytes(64));
  return {
    state,
    codeVerifier,
    codeChallenge: encodeBase64Url(await sha256(codeVerifier)),
  };
};

/** The SHA-256 of an OAuth state, as lowercase hex, which dx stores. */
export const hashOAuthState = async (state: string): Promise<string> =>
  [...(await sha256(state))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

/** When an OAuth transaction started at `now` expires. */
export const oauthTransactionExpiresAt = (now: Date): string =>
  new Date(now.getTime() + OAUTH_TRANSACTION_TTL_MS).toISOString();
