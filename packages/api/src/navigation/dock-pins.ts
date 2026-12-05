import { Schema } from "effect";
import { defineEndpoint } from "../http/endpoint.js";
import { errorResponse, successResponse } from "../http/response.js";

/**
 * The dock's pins (the new shell): the apps a person keeps in their dock,
 * in their order. They follow the person to every device. A pin names an
 * app by its install, as Apps (`GET /v1/apps`) lists it. Every pin comes
 * back, shown or not; the dock shows those whose app is in that list
 * (`@dx/client`'s `dockApps`), so a pin whose app is turned off for a while
 * keeps its place, and the dock shows no hole.
 *
 * Example: Ben pins Log Watch and then Phone Calls:
 * `{ pins: [{ kind: "app", id: "plg_log…" }, { kind: "app", id: "plg_call…" }] }`.
 */

/** The most pins a person keeps. A thirteenth is refused. */
export const DOCK_PIN_LIMIT = 12;

/** What a pin names: an app, for now. Pages and documents may follow. */
export const DockPinKindSchema = Schema.Literal("app");

export const DockPinSchema = Schema.Struct({
  kind: DockPinKindSchema,
  /** An app's `installId`. */
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
});

export type DockPin = typeof DockPinSchema.Type;

/** The pins in the person's order, first at the top of the dock. */
export const DockPinsDataSchema = Schema.Struct({
  pins: Schema.Array(DockPinSchema),
});

export type DockPinsData = typeof DockPinsDataSchema.Type;

export const DockPinsResponseSchema = successResponse(DockPinsDataSchema);

/**
 * The whole new list, in order. Pinning, unpinning, and moving each send
 * the list they make (`@dx/client`'s `pinApp`, `unpinApp`, `moveApp`).
 */
export const UpdateDockPinsRequestSchema = Schema.Struct({
  pins: Schema.Array(DockPinSchema),
});

export type UpdateDockPinsRequest = typeof UpdateDockPinsRequestSchema.Type;

export const DockPinsErrorResponseSchema = Schema.Union([
  errorResponse("INVALID_REQUEST", "Request validation failed."),
  errorResponse(
    "DOCK_PIN_LIMIT",
    "A dock holds at most 12 pins. Unpin one to pin another.",
  ),
  errorResponse(
    "PERSISTENCE_UNAVAILABLE",
    "Persistence is temporarily unavailable.",
  ),
]);

const dockPinRefusals = [
  { status: 400, schema: DockPinsErrorResponseSchema },
  { status: 409, schema: DockPinsErrorResponseSchema },
  { status: 503, schema: DockPinsErrorResponseSchema },
];

export const GetDockPinsEndpoint = defineEndpoint({
  id: "dock.pins.get",
  summary: "Read the apps pinned to the dock",
  method: "GET",
  path: "/v1/dock/pins",
  success: DockPinsResponseSchema,
  refusals: dockPinRefusals,
});

export const UpdateDockPinsEndpoint = defineEndpoint({
  id: "dock.pins.update",
  summary: "Save the apps pinned to the dock, in order",
  method: "PUT",
  path: "/v1/dock/pins",
  body: UpdateDockPinsRequestSchema,
  success: DockPinsResponseSchema,
  refusals: dockPinRefusals,
});
