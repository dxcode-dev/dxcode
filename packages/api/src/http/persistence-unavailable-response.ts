import { errorResponse } from "./response.js";

/**
 * Any route's answer while D1 is briefly unreachable: 503 with Retry-After,
 * after which the same request can be sent again.
 */
export const PersistenceUnavailableResponseSchema = errorResponse(
  "PERSISTENCE_UNAVAILABLE",
  "Persistence is temporarily unavailable.",
);

export type PersistenceUnavailableResponse =
  typeof PersistenceUnavailableResponseSchema.Type;
