import { type ChoicesData, ChoicesResponseSchema } from "@dx/api";
import {
  CLAUDE_CODE_PROVIDER_ID,
  ClaudePlanRefused,
  CUSTOM_MODEL_PROVIDER,
  isClaudeCodeModel,
  type ModelConnectionTarget,
  ModelNotServed,
  pickClaudePlan,
  type ResolvedSubmissionModel,
  type ThreadModelSelection,
  type UserId,
} from "@dx/domain";
import { Context, Effect, Layer, Schema } from "effect";
import type { Bindings } from "../http/types.js";
import { findCatalogModel } from "../settings/model-routing/catalog.js";
import {
  lastThreadClaudeConnection,
  loadRoutableConnections,
  loadThreadClaudePlan,
  loadThreadRoute,
} from "../settings/model-routing/connection-store-d1.js";
import { effectiveContextWindow } from "../settings/model-routing/context-window.js";
import { RAW_MODEL_THINKING } from "../settings/model-routing/resolver.js";
import { modelRoutingServiceFor } from "../settings/model-routing/service.js";
import {
  pluginAgentClaudePlan,
  resolveSelectionForUser,
} from "../settings/model-routing/submission.js";

/**
 * The models concern's one way in for Core code: what a person can run.
 * Routes and agent tools read models here, never through Core's own HTTP
 * routes. The code behind it still lives in settings/model-routing/.
 */

// Catalog facts that callers outside the models concern read as they are.
export {
  CLAUDE_CODE_API,
  catalogProviderModels,
} from "../settings/model-routing/catalog.js";
export { CLAUDE_CODE_SMALL_MODEL } from "../settings/model-routing/claude-code-token.js";
export {
  DX_CONNECTION_NAME,
  isDxConnectionId,
  loadDeploymentModels,
} from "../settings/model-routing/deployment-models.js";
export type { ChoicesData };

const ChoicesDataSchema = ChoicesResponseSchema.fields.data;

/** Choices as JSON writes them, such as a test fixture. */
export type ChoicesDataEncoded = typeof ChoicesDataSchema.Encoded;

/** The models could not be read: no D1 or keyring, or a store failure. */
export class ModelsUnavailable extends Schema.TaggedError<ModelsUnavailable>()(
  "ModelsUnavailable",
  { cause: Schema.Defect() },
) {}

/** What a selection runs on now, as a new Thread is created with it. */
export interface ResolvedModel extends ResolvedSubmissionModel {
  /**
   * The Claude plan a new Thread is bound to at creation: the one picked,
   * or dx's pick among several. Absent with one plan or none, when the
   * Thread takes its plan at its first submission.
   */
  readonly claudeConnectionId?: string;
}

export interface ResolveOptions {
  /** The Claude plan the person picked for a new Claude Code Thread. */
  readonly claudeConnectionId?: string;
  /**
   * False for an existing Thread changing its model: it keeps its own Claude
   * plan, bound on its first Claude Code turn, so none is picked.
   */
  readonly pickClaudePlan?: boolean;
}

/** A Claude Pro/Max plan of a person's that is turned on. */
export interface ClaudePlan {
  readonly id: string;
  readonly name: string;
}

/**
 * The model catalog's display name for `canonical`, else the model's own
 * name, as a Custom URL's unlisted `custom/subq-savant-1.4` shows
 * `subq-savant-1.4`.
 */
export const modelName = (canonical: string): string => {
  const slash = canonical.indexOf("/");
  const model = canonical.slice(slash + 1);
  return (
    findCatalogModel(canonical.slice(0, slash), model)?.name ??
    (canonical.startsWith(`${CUSTOM_MODEL_PROVIDER}/`) ? model : canonical)
  );
};

/**
 * The context window dx gives `providerId/modelId`, when the catalog knows
 * the model; null otherwise.
 */
export const modelContextWindow = (
  providerId: string,
  modelId: string,
): number | null => {
  const native = findCatalogModel(providerId, modelId)?.contextWindow;
  return native === undefined || native <= 0
    ? null
    : effectiveContextWindow(`${providerId}/${modelId}`, native);
};

/**
 * Which Claude plan a Thread is on: the plan it is bound to; none, for a
 * Thread that never ran Claude Code; or removed, for one whose plan was
 * deleted (it takes no other).
 */
export type ThreadClaudePlanState =
  | { readonly state: "bound"; readonly connectionId: string }
  | { readonly state: "none" }
  | { readonly state: "removed" };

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
  /**
   * What `selection` runs on for `person` now, and the Claude plan a new
   * Thread on it is bound to. Reads no credential, pins nothing, and writes
   * nothing. Fails with `ModelNotServed` when no connection serves the
   * model, and `ClaudePlanRefused` when the picked plan is not the person's
   * enabled plan or is used up, or every plan is used up.
   */
  readonly resolve: (
    person: UserId,
    selection: ThreadModelSelection,
    options?: ResolveOptions,
  ) => Effect.Effect<
    ResolvedModel,
    ModelNotServed | ClaudePlanRefused | ModelsUnavailable
  >;
  /** `person`'s enabled Claude Pro/Max plans, in routing order. */
  readonly claudePlans: (
    person: UserId,
  ) => Effect.Effect<ReadonlyArray<ClaudePlan>, ModelsUnavailable>;
  /**
   * The Claude plan a plugin agent's Thread on a Claude Code `selection`
   * runs on when nobody picked one: with several enabled plans, the one
   * with the most room that resets soonest, from the readings as they
   * stand (no stale reading is rechecked first). Undefined with one plan or
   * none, or a model Claude Code does not run. Fails with
   * `ClaudePlanRefused` when every plan reads used up.
   */
  readonly agentClaudePlan: (
    person: UserId,
    selection: ThreadModelSelection | undefined,
  ) => Effect.Effect<string | undefined, ClaudePlanRefused | ModelsUnavailable>;
  /**
   * The model selection an active Thread runs on, as its owner last set it;
   * undefined for a Thread that is not active.
   */
  readonly threadSelection: (
    threadId: string,
  ) => Effect.Effect<ThreadModelSelection | undefined, ModelsUnavailable>;
  /**
   * The Claude plan `owner`'s Thread is on. A Thread from before plans were
   * bound is on the plan of its latest Claude Code turn, which its next
   * turn binds.
   */
  readonly threadClaudePlan: (
    owner: UserId,
    threadId: string,
  ) => Effect.Effect<ThreadClaudePlanState, ModelsUnavailable>;
}

/**
 * Asks the models entry one question from async code. Rejects with the
 * entry's own failure (such as ClaudePlanRefused), or, when the models could
 * not be read, with the error that stopped them.
 */
export const askModels = <A, E>(
  bindings: Bindings,
  question: (models: ModelsShape) => Effect.Effect<A, E>,
  layer: Layer.Layer<Models> = Models.layer(bindings),
): Promise<A> =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* question(yield* Models);
    }).pipe(Effect.provide(layer)),
  ).catch((error: unknown) => {
    throw error instanceof ModelsUnavailable ? error.cause : error;
  });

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
        resolve: Effect.fn("Models.resolve")(function* (
          person,
          selection,
          options = {},
        ) {
          return yield* Effect.tryPromise({
            try: (): Promise<ResolvedModel> =>
              resolveSelectionForUser(
                bindings,
                person,
                selection,
                options.claudeConnectionId,
                options.pickClaudePlan === undefined
                  ? {}
                  : { pickClaudePlan: options.pickClaudePlan },
              ),
            catch: (cause) =>
              cause instanceof ModelNotServed ||
              cause instanceof ClaudePlanRefused
                ? cause
                : new ModelsUnavailable({ cause }),
          });
        }),
        agentClaudePlan: Effect.fn("Models.agentClaudePlan")(
          function* (person, selection) {
            return yield* Effect.tryPromise({
              try: () => pluginAgentClaudePlan(bindings, person, selection),
              catch: (cause) =>
                cause instanceof ClaudePlanRefused
                  ? cause
                  : new ModelsUnavailable({ cause }),
            });
          },
        ),
        threadSelection: Effect.fn("Models.threadSelection")(
          function* (threadId) {
            const db = bindings.DB;
            if (db === undefined)
              return yield* new ModelsUnavailable({
                cause: new Error("Model routing is not configured."),
              });
            const route = yield* Effect.tryPromise({
              try: () => loadThreadRoute(db, threadId),
              catch: (cause) => new ModelsUnavailable({ cause }),
            });
            return route?.selection;
          },
        ),
        threadClaudePlan: Effect.fn("Models.threadClaudePlan")(
          function* (owner, threadId) {
            const db = bindings.DB;
            if (db === undefined)
              return yield* new ModelsUnavailable({
                cause: new Error("Model routing is not configured."),
              });
            return yield* Effect.tryPromise({
              try: async (): Promise<ThreadClaudePlanState> => {
                const plan = await loadThreadClaudePlan(db, threadId);
                const connectionId =
                  plan.connectionId ??
                  (plan.boundAt === undefined
                    ? await lastThreadClaudeConnection(db, owner, threadId)
                    : undefined);
                return connectionId !== undefined
                  ? { state: "bound", connectionId }
                  : { state: plan.boundAt === undefined ? "none" : "removed" };
              },
              catch: (cause) => new ModelsUnavailable({ cause }),
            });
          },
        ),
        claudePlans: Effect.fn("Models.claudePlans")(function* (person) {
          const db = bindings.DB;
          if (db === undefined)
            return yield* new ModelsUnavailable({
              cause: "Model routing is not configured.",
            });
          const connections = yield* Effect.tryPromise({
            try: () => loadRoutableConnections(db, person),
            catch: (cause) => new ModelsUnavailable({ cause }),
          });
          return connections
            .filter(
              ({ providerId, enabled }) =>
                providerId === CLAUDE_CODE_PROVIDER_ID && enabled,
            )
            .map(({ id, name }) => ({ id, name }));
        }),
      }),
    );

  /**
   * A test double: Choices by whose connections they are, a person's ID or,
   * for a workspace target, the workspace's. Anyone else's are unavailable.
   * `resolve` answers from the person's Choices: a mode's model from its
   * mode, served by the connection Choices names for it, and Claude plans
   * picked from `claudePlans` by their usage, as dx picks them.
   */
  static readonly inMemory = (
    choices: Readonly<Record<string, ChoicesDataEncoded>>,
    /** Threads by ID: their selection and Claude plan. */
    threads: Readonly<
      Record<
        string,
        {
          readonly selection?: ThreadModelSelection;
          readonly claudePlan?: ThreadClaudePlanState;
        }
      >
    > = {},
  ) => {
    const byId = new Map(
      Object.entries(choices).map(([id, data]) => [
        id,
        Schema.decodeUnknownSync(ChoicesDataSchema)(data),
      ]),
    );
    const choicesOf = (
      id: string,
    ): Effect.Effect<ChoicesData, ModelsUnavailable> => {
      const found = byId.get(id);
      return found === undefined
        ? Effect.fail(new ModelsUnavailable({ cause: `No Choices for ${id}.` }))
        : Effect.succeed(found);
    };
    const enabledPlans = (data: ChoicesData) =>
      data.claudePlans.filter(({ enabled }) => enabled);
    return Layer.succeed(
      Models,
      Models.of({
        choices: (person, target) => choicesOf(target?.id ?? person),
        resolve: (person, selection, options = {}) =>
          Effect.gen(function* () {
            const data = yield* choicesOf(person);
            const slot =
              selection.kind === "mode"
                ? data.modes.find(({ mode }) => mode === selection.mode)?.config
                : {
                    model: selection.model,
                    thinking: selection.thinking ?? RAW_MODEL_THINKING,
                  };
            if (slot === undefined)
              return yield* new ModelsUnavailable({
                cause: `No ${selection.kind === "mode" ? selection.mode : ""} mode in ${person}'s Choices.`,
              });
            const model = slot.model;
            const picked = options.claudeConnectionId;
            const plans = enabledPlans(data);
            const pick = (candidates: typeof plans) =>
              pickClaudePlan(
                candidates,
                model.slice(model.indexOf("/") + 1),
                Math.floor(Date.now() / 1000),
              );
            let claudeConnectionId: string | undefined;
            if (options.pickClaudePlan !== false) {
              if (!isClaudeCodeModel(model)) {
                if (picked !== undefined)
                  return yield* new ClaudePlanRefused({
                    reason: "unavailable",
                    message:
                      "A Claude plan applies only to a Thread that runs Claude Code.",
                  });
              } else if (picked !== undefined) {
                const plan = plans.find(
                  ({ connectionId }) => connectionId === picked,
                );
                if (plan === undefined)
                  return yield* new ClaudePlanRefused({
                    reason: "unavailable",
                    message:
                      "That Claude plan is not one of your enabled Claude Pro/Max plans.",
                  });
                const auto = pick([plan]);
                if (auto?.kind === "used-up")
                  return yield* new ClaudePlanRefused({
                    reason: "used-up",
                    message: `${plan.name} is used up.`,
                    resetsAt: auto.resetsAt,
                  });
                claudeConnectionId = plan.connectionId;
              } else if (plans.length > 1) {
                const auto = pick(plans);
                if (auto?.kind === "used-up")
                  return yield* new ClaudePlanRefused({
                    reason: "used-up",
                    message: `Every Claude plan is used up; ${auto.name} resets first.`,
                    resetsAt: auto.resetsAt,
                  });
                claudeConnectionId = auto?.connectionId;
              }
            }
            const served = data.models.find(
              ({ canonical }) => canonical === model,
            );
            if (served === undefined)
              return yield* new ModelNotServed({
                model: model as ModelNotServed["model"],
                reason: "no-connection",
              });
            return {
              model,
              upstreamModel: model.slice(model.indexOf("/") + 1),
              thinking: slot.thinking,
              connection: {
                id: served.connectionId,
                scope: served.connectionScope ?? "personal",
                kind: served.connectionKind ?? "provider",
                providerId:
                  served.connectionProviderId ??
                  model.slice(0, model.indexOf("/")),
                name: served.connectionName,
              },
              capabilities: {
                contextWindow: served.contextWindow,
                maxOutputTokens: 0,
                reasoning: served.reasoning,
                vision: served.vision,
              },
              ...(claudeConnectionId === undefined
                ? {}
                : { claudeConnectionId }),
            } as ResolvedModel;
          }),
        agentClaudePlan: (person, selection) =>
          Effect.gen(function* () {
            if (
              selection?.kind !== "model" ||
              !isClaudeCodeModel(selection.model)
            )
              return undefined;
            const plans = enabledPlans(yield* choicesOf(person));
            if (plans.length <= 1) return undefined;
            const auto = pickClaudePlan(
              plans,
              selection.model.slice(selection.model.indexOf("/") + 1),
              Math.floor(Date.now() / 1000),
            );
            if (auto?.kind === "used-up")
              return yield* new ClaudePlanRefused({
                reason: "used-up",
                message: `Every Claude plan is used up; ${auto.name} resets first.`,
                resetsAt: auto.resetsAt,
              });
            return auto?.connectionId;
          }),
        threadSelection: (threadId) =>
          Effect.succeed(threads[threadId]?.selection),
        threadClaudePlan: (_owner, threadId) =>
          Effect.succeed(threads[threadId]?.claudePlan ?? { state: "none" }),
        claudePlans: (person) =>
          choicesOf(person).pipe(
            Effect.map((data) =>
              enabledPlans(data).map(({ connectionId, name }) => ({
                id: connectionId,
                name,
              })),
            ),
          ),
      }),
    );
  };
}
