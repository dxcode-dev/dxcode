import { Principal } from "@dx/domain";
import { Schema } from "effect";

/**
 * A person as server code acts for them, such as a plugin's installer or an
 * automation's owner: what Thread authorization reads for that person's own
 * request.
 */
export const ownerPrincipal = (userId: string) =>
  Schema.decodeUnknownSync(Principal)({
    userId,
    credentialScopes: ["personal", "workspace"],
  });
