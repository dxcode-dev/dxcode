import { decodeBase64Url, encodeBase64Url } from "../encoding/base64.js";

/**
 * The answer a push button or an email link carries: one ask, one person,
 * one choice, from one channel, until the ask's own end. Signed with the
 * deployment's auth secret under its own label, so an unsubscribe token can
 * never pass for one. Holding it answers for that person, like holding
 * their phone does for a call; `asks.answer` still checks the ask is open
 * and that the person may answer.
 */
export interface AnswerGrant {
  readonly askId: string;
  readonly userId: string;
  readonly choice: string;
  readonly channel: "push" | "email";
  /** Epoch milliseconds: the ask's `expires_at`. */
  readonly expiresAt: number;
}

const VERSION = "a1";
const encoder = new TextEncoder();
const ASK_ID = /^ask_[0-9a-f]{32}$/;
const CHOICE = /^[a-z][a-z0-9_]{0,31}$/;
/** Longer than any token `signAnswerToken` makes. */
export const MAX_TOKEN_CHARS = 512;

const signingKey = (secret: string) =>
  crypto.subtle.importKey(
    "raw",
    encoder.encode(`dx ask answer\n${secret}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );

export const signAnswerToken = async (secret: string, grant: AnswerGrant) => {
  const payload = encodeBase64Url(
    encoder.encode(
      JSON.stringify({
        a: grant.askId,
        u: grant.userId,
        c: grant.choice,
        h: grant.channel,
        e: grant.expiresAt,
      }),
    ),
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    await signingKey(secret),
    encoder.encode(`${VERSION}.${payload}`),
  );
  return `${VERSION}.${payload}.${encodeBase64Url(new Uint8Array(signature))}`;
};

/** The grant a genuine, unexpired token names; undefined for anything else. */
export const verifyAnswerToken = async (
  secret: string,
  token: string,
  now = Date.now(),
): Promise<AnswerGrant | undefined> => {
  // Length first: splitting a huge string costs before any check.
  if (token.length > MAX_TOKEN_CHARS) return undefined;
  const [version, payload, signature, ...rest] = token.split(".");
  if (
    version !== VERSION ||
    payload === undefined ||
    signature === undefined ||
    rest.length > 0
  )
    return undefined;
  try {
    const valid = await crypto.subtle.verify(
      "HMAC",
      await signingKey(secret),
      Uint8Array.from(decodeBase64Url(signature)),
      encoder.encode(`${VERSION}.${payload}`),
    );
    if (!valid) return undefined;
    const value = JSON.parse(
      new TextDecoder().decode(decodeBase64Url(payload)),
    ) as Record<string, unknown>;
    if (
      typeof value.a !== "string" ||
      !ASK_ID.test(value.a) ||
      typeof value.u !== "string" ||
      value.u.length === 0 ||
      value.u.length > 128 ||
      typeof value.c !== "string" ||
      !CHOICE.test(value.c) ||
      (value.h !== "push" && value.h !== "email") ||
      typeof value.e !== "number" ||
      value.e <= now
    )
      return undefined;
    return {
      askId: value.a,
      userId: value.u,
      choice: value.c,
      channel: value.h,
      expiresAt: value.e,
    };
  } catch {
    return undefined;
  }
};
