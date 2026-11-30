import { type ChoicesData, ChoicesResponseSchema } from "@dx/api";
import type { ModelConnectionTarget, UserId } from "@dx/domain";
import { Context, Effect, Layer, Schema } from "effect";
import type { Bindings } from "../http/types.js";
import { modelRoutingServiceFor } from "../settings/model-routing/service.js";

/**
 * The models concern's one way in for Core code: what a person can run.
 * Routes and agent tools read models here, never through Core's own HTTP
 * routes. The code behind it still lives in settings/model-routing/.
 */

export type { ChoicesData };

const ChoicesDataSchema = ChoicesResponseSchema.fields.data;

/** Choices as JSON writes them, such as a test fixture. */
export type ChoicesDataEncoded = typeof ChoicesDataSchema.Encoded;

/** The models could not be read: no D1 or keyring, or a store failure. */
export class ModelsUnavailable extends Schema.TaggedError<ModelsUnavailable>()(
  "ModelsUnavailable",
  { cause: Schema.Defect() },
) {}

export interface ModelsShape {
  /**
   * What `person` can run, as the composer's picker reads it: each mode
   * with its model and whether a connection serves it, every served model
   * (including ones no mode uses), their Claude plans, and models the
   * deployment names but does not serve. With a workspace `target`, only
   * that workspace's connections and Mode Dial.
   */
  readonly choices: (
    person: UserId,
    target?: ModelConnectionTarget,
  ) => Effect.Effect<ChoicesData, ModelsUnavailable>;
}

export class Models extends Context.Service<Models, ModelsShape>()(
  "@dx/core/models/Models",
) {
  /** Reads D1 on every call. */
  static readonly layer = (bindings: Bindings) =>
    Layer.succeed(
      Models,
      Models.of({
        choices: Effect.fn("Models.choices")(function* (person, target) {
          const choices = yield* Effect.tryPromise({
            try: async () =>
              (await modelRoutingServiceFor(bindings)).choices(person, target),
            catch: (cause) => new ModelsUnavailable({ cause }),
          });
          return yield* Schema.decodeUnknownEffect(ChoicesDataSchema)(
            choices,
          ).pipe(Effect.mapError((cause) => new ModelsUnavailable({ cause })));
        }),
      }),
    );

  /**
   * A test double: Choices by whose connections they are, a person's ID or,
   * for a workspace target, the workspace's. Anyone else's are unavailable.
   */
  static readonly inMemory = (
    choices: Readonly<Record<string, ChoicesDataEncoded>>,
  ) => {
    const byId = new Map(
      Object.entries(choices).map(([id, data]) => [
        id,
        Schema.decodeUnknownSync(ChoicesDataSchema)(data),
      ]),
    );
    return Layer.succeed(
      Models,
      Models.of({
        choices: (person, target) => {
          const id = target?.id ?? person;
          const found = byId.get(id);
          return found === undefined
            ? Effect.fail(
                new ModelsUnavailable({ cause: `No Choices for ${id}.` }),
              )
            : Effect.succeed(found);
        },
      }),
    );
  };
}
