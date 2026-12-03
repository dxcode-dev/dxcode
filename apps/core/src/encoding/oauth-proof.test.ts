import { describe, expect, it } from "vitest";
import { createOAuthProof, hashOAuthState } from "./oauth-proof.js";

describe("OAuth proof", () => {
  it("creates deterministic high-entropy state and an S256 PKCE challenge", async () => {
    const proof = await createOAuthProof({
      stateBytes: new Uint8Array(32).fill(7),
      verifierBytes: new Uint8Array(64).fill(9),
    });
    expect(proof.state).toHaveLength(43);
    expect(proof.codeVerifier).toHaveLength(86);
    expect(proof.state).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(proof.codeChallenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await hashOAuthState(proof.state)).toMatch(/^[a-f0-9]{64}$/);
    expect(await hashOAuthState(proof.state)).not.toBe(proof.state);
  });
});
