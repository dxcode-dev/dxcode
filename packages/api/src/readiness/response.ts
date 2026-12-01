import { Schema } from "effect";
import { errorResponse, successResponse } from "../http/response.js";

/** One protection Core provides itself off Cloudflare, and whether it is on. */
export const ReadinessProtectionSchema = Schema.Struct({
  name: Schema.String,
  on: Schema.Boolean,
  detail: Schema.String,
  /** Off only: how to turn it on. */
  fix: Schema.optionalKey(Schema.String),
});

export const ReadinessResponseSchema = successResponse(
  Schema.Struct({
    state: Schema.Literal("ready"),
    /** Present only off Cloudflare Workers (wiki/running-dx-off-cloudflare.md). */
    platform: Schema.optionalKey(
      Schema.Struct({
        name: Schema.Literal("openorange"),
        protections: Schema.Array(ReadinessProtectionSchema),
        /** Features served differently off Cloudflare, and by what. */
        features: Schema.Array(
          Schema.Struct({ name: Schema.String, detail: Schema.String }),
        ),
      }),
    ),
  }),
);

export type ReadinessResponse = typeof ReadinessResponseSchema.Type;

export const ServiceNotReadyResponseSchema = errorResponse(
  "SERVICE_NOT_READY",
  "Required runtime configuration is missing or invalid.",
);

export type ServiceNotReadyResponse = typeof ServiceNotReadyResponseSchema.Type;
