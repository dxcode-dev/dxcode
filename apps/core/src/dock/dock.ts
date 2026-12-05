import {
  DOCK_PIN_LIMIT,
  type DockPin,
  DockPinsErrorResponseSchema,
  DockPinsResponseSchema,
  UpdateDockPinsRequestSchema,
} from "@dx/api";
import type { UserId } from "@dx/domain";
import { getLogger } from "@logtape/logtape";
import { Option, Schema } from "effect";
import { type Context, Hono } from "hono";
import { readBoundedJson } from "../http/bounded-body.js";
import type { AppEnv } from "../http/types.js";
import { readDockPins, writeDockPins } from "./pins.js";

/**
 * The dock's pins, at `/v1/dock/pins` (the new shell): the apps a person
 * pins, in their order, on every device. An answer holds every pin, shown
 * or not: the dock shows a pin while its app is in the person's Apps list
 * (`GET /v1/apps`, which the dock already loads), so an app turned off for
 * an hour keeps its pin and comes back to its place. `@dx/client` drops a
 * hidden pin only when the dock would otherwise pass 12. Example: Ben pins
 * Log Watch, an admin turns it off, and Ben's dock shows no Log Watch and
 * no hole; turned on again, it is back where it was.
 */

const logger = getLogger(["dx", "dock"]);

type Refusal = "INVALID_REQUEST" | "DOCK_PIN_LIMIT" | "PERSISTENCE_UNAVAILABLE";

const MESSAGES = {
  INVALID_REQUEST: "Request validation failed.",
  DOCK_PIN_LIMIT: "A dock holds at most 12 pins. Unpin one to pin another.",
  PERSISTENCE_UNAVAILABLE: "Persistence is temporarily unavailable.",
} as const;

const STATUS = {
  INVALID_REQUEST: 400,
  DOCK_PIN_LIMIT: 409,
  PERSISTENCE_UNAVAILABLE: 503,
} as const;

const refuse = (context: Context<AppEnv>, code: Refusal) =>
  context.json(
    Schema.encodeUnknownSync(DockPinsErrorResponseSchema)({
      status: "error",
      data: {
        code,
        message: MESSAGES[code],
        requestId: context.get("requestId"),
      },
    }),
    STATUS[code],
  );

const answer = async (
  context: Context<AppEnv>,
  db: D1Database,
  userId: UserId,
) =>
  context.json(
    Schema.encodeUnknownSync(DockPinsResponseSchema)({
      status: "success",
      data: { pins: await readDockPins(db, userId) },
    }),
    200,
  );

const handle = async (
  context: Context<AppEnv>,
  route: "read" | "update",
  run: (db: D1Database, userId: UserId) => Promise<Response>,
) => {
  context.header("Cache-Control", "no-store");
  const db = context.env.DB;
  if (db === undefined) return refuse(context, "PERSISTENCE_UNAVAILABLE");
  try {
    return await run(db, context.get("principal").userId as UserId);
  } catch (cause) {
    logger.error("Dock pins request failed.", {
      event: "dock_pins_failed",
      route,
      requestId: context.get("requestId"),
      cause,
    });
    return refuse(context, "PERSISTENCE_UNAVAILABLE");
  }
};

const repeats = (pins: ReadonlyArray<DockPin>) =>
  new Set(pins.map((pin) => `${pin.kind}:${pin.id}`)).size !== pins.length;

/** Mounted at `/v1/dock/pins`. */
export const dockRoutes = new Hono<AppEnv>()
  .get("/", (context) =>
    handle(context, "read", (db, userId) => answer(context, db, userId)),
  )
  .put("/", (context) =>
    handle(context, "update", async (db, userId) => {
      const request = Schema.decodeUnknownOption(UpdateDockPinsRequestSchema)(
        await readBoundedJson(context.req.raw).catch(() => undefined),
      );
      if (Option.isNone(request) || repeats(request.value.pins))
        return refuse(context, "INVALID_REQUEST");
      const { pins } = request.value;
      if (pins.length > DOCK_PIN_LIMIT) {
        logger.info("Dock pin refused.", {
          event: "dock_pins",
          route: "update",
          requestId: context.get("requestId"),
          outcome: "limit",
          pins: pins.length,
        });
        return refuse(context, "DOCK_PIN_LIMIT");
      }
      await writeDockPins(db, userId, pins);
      logger.info("Dock pins saved.", {
        event: "dock_pins",
        route: "update",
        requestId: context.get("requestId"),
        outcome: "success",
        pins: pins.length,
      });
      return answer(context, db, userId);
    }),
  );
