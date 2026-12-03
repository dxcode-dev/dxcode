import {
  CatalogResponseSchema,
  ChoicesResponseSchema,
  ConnectionResponseSchema,
  CreateConnectionRequestSchema,
  DeleteConnectionResponseSchema,
  type DiscoveredModelData,
  DiscoverModelsRequestSchema,
  DiscoverModelsResponseSchema,
  GraphResponseSchema,
  ListConnectionsResponseSchema,
  ModelConnectionNotFoundResponseSchema,
  ModelRoutingForbiddenResponseSchema,
  ModelRoutingInvalidRequestResponseSchema,
  ModelRoutingMutationForbiddenResponseSchema,
  ModelRoutingRateLimitedResponseSchema,
  ModelRoutingUnavailableResponseSchema,
  ProfileResponseSchema,
  PutModeRequestSchema,
  ReorderConnectionsRequestSchema,
  ReorderConnectionsResponseSchema,
  SetClaudePlanRequestSchema,
  SetConnectionEnabledRequestSchema,
  UpdateConnectionRequestSchema,
  WorkspaceModelRoutingParamsSchema,
} from "@dx/api";
import {
  type CustomApiFormat,
  ModeId,
  type ModelConnectionTarget,
  SettingsScopeForbidden,
  type StoredModelConnection,
  workspaceRoleHasPermission,
} from "@dx/domain";
import { D1Client } from "@effect/sql-d1";
import { Effect, Layer, Result, Schema } from "effect";
import { type Context, Hono } from "hono";
import { readBoundedJson } from "../../http/bounded-body.js";
import type { AppEnv, Bindings } from "../../http/types.js";
import { Models } from "../../models/models.js";
import { decodeD1Binding } from "../../persistence/d1-binding.js";
import {
  type RequestBudget,
  takeRequestBudget,
} from "../../security/request-budget.js";
import { SettingsService } from "../service.js";
import { WorkspaceRepositoryD1 } from "../workspace/repository-d1.js";
import { secretApiKey } from "./secret-api-key.js";
import {
  ModelConnectionNotFoundError,
  type ModelRoutingService,
  ModelRoutingValidationError,
  modelRoutingServiceFor,
} from "./service.js";

const respond = (schema: Schema.ConstraintEncoder<unknown>, data: unknown) =>
  Schema.encodeUnknownSync(schema)({ status: "success", data });

class MutationForbidden extends Error {}
class ModelRoutingUnavailableError extends Error {}
class ModelRoutingRateLimited extends Error {}

const HOUR_MS = 60 * 60 * 1000;

/**
 * Saving a key and checking a connection ask the provider whether the key
 * works, so without a limit anyone signed in could test stolen keys through
 * dx's addresses (#2688, as #2623 for Orb providers). Each person, personal
 * and workspace together, may submit this many keys an hour.
 */
export const MODEL_CONNECTION_KEY_BUDGET: RequestBudget = {
  maximum: 10,
  windowMs: HOUR_MS,
};

/**
 * Checks re-test a key already saved, which the key budget meters. A Claude
 * plan's panel runs one each time it opens, so this budget is wider.
 */
export const MODEL_CONNECTION_CHECK_BUDGET: RequestBudget = {
  maximum: 60,
  windowMs: HOUR_MS,
};

const spendBudget = async (
  c: Context<AppEnv>,
  kind: "key" | "check",
  budget: RequestBudget,
) => {
  const db = c.env.DB;
  // Without D1 the route answers that model routing is unavailable.
  if (db === undefined) return;
  if (
    !(await takeRequestBudget(
      db,
      `model-connection-${kind}:${c.get("principal").userId}`,
      budget,
    ))
  )
    throw new ModelRoutingRateLimited();
};

const failure = (c: Context<AppEnv>, error: unknown): Response => {
  const requestId = c.get("requestId");
  if (error instanceof ModelRoutingValidationError) {
    return c.json(
      Schema.encodeUnknownSync(ModelRoutingInvalidRequestResponseSchema)({
        status: "error",
        data: {
          code: "INVALID_MODEL_ROUTING_REQUEST",
          message: "Model routing validation failed.",
          requestId,
          fieldErrors: error.fieldErrors,
        },
      }),
      400,
    );
  }
  if (error instanceof ModelConnectionNotFoundError) {
    return c.json(
      Schema.encodeUnknownSync(ModelConnectionNotFoundResponseSchema)({
        status: "error",
        data: {
          code: "MODEL_CONNECTION_NOT_FOUND",
          message: "Model connection not found.",
          requestId,
        },
      }),
      404,
    );
  }
  if (error instanceof ModelRoutingRateLimited) {
    c.header("Retry-After", "3600");
    return c.json(
      Schema.encodeUnknownSync(ModelRoutingRateLimitedResponseSchema)({
        status: "error",
        data: {
          code: "MODEL_ROUTING_RATE_LIMITED",
          message: "Too many model connection checks. Try again later.",
          requestId,
        },
      }),
      429,
    );
  }
  if (error instanceof MutationForbidden) {
    return c.json(
      Schema.encodeUnknownSync(ModelRoutingMutationForbiddenResponseSchema)({
        status: "error",
        data: {
          code: "MODEL_ROUTING_MUTATION_FORBIDDEN",
          message: "This workspace role has read-only model routing access.",
          requestId,
        },
      }),
      403,
    );
  }
  if (error instanceof SettingsScopeForbidden) {
    return c.json(
      Schema.encodeUnknownSync(ModelRoutingForbiddenResponseSchema)({
        status: "error",
        data: {
          code: "SETTINGS_SCOPE_FORBIDDEN",
          message: "The settings scope is unavailable for this user.",
          requestId,
        },
      }),
      403,
    );
  }
  return c.json(
    Schema.encodeUnknownSync(ModelRoutingUnavailableResponseSchema)({
      status: "error",
      data: {
        code: "MODEL_ROUTING_UNAVAILABLE",
        message: "Model routing is not configured.",
        requestId,
      },
    }),
    503,
  );
};

interface Deps {
  readonly service: ModelRoutingService;
  readonly checkAccess: (
    target: ModelConnectionTarget,
    connectionId: string,
  ) => Promise<StoredModelConnection["health"]>;
}

const checkAccessProbe =
  (env: Bindings): Deps["checkAccess"] =>
  async (target, connectionId) => {
    const namespace = env.BYOK_CREDENTIAL_COORDINATOR;
    if (namespace === undefined) throw new ModelRoutingUnavailableError();
    // An access check calls the provider from wherever its object lives, and
    // Anthropic refuses some Cloudflare locations ("Request not allowed").
    // The objects keep no state, so they start in North America instead of
    // next to whoever checked first; the `access-` names leave behind the
    // earlier, unhinted ones.
    const name = `access-check-${target.scope}-${target.id}-${connectionId}`;
    const response = await namespace
      .get(namespace.idFromName(name), { locationHint: "enam" })
      .fetch("https://dx-byok.invalid/check", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          target: { scope: target.scope, id: target.id },
          connectionId,
        }),
      });
    if (!response.ok) throw new ModelRoutingUnavailableError();
    const body = (await response.json()) as {
      health: StoredModelConnection["health"];
    };
    return body.health;
  };

const dependencies = async (c: Context<AppEnv>): Promise<Deps> => ({
  service: await modelRoutingServiceFor(c.env),
  checkAccess: checkAccessProbe(c.env),
});

interface ResolvedTarget {
  readonly target: ModelConnectionTarget;
  readonly canMutate: boolean;
}

const personalTarget = (c: Context<AppEnv>): ResolvedTarget => ({
  target: { scope: "personal", id: c.get("principal").userId },
  canMutate: true,
});

const workspaceTarget = async (c: Context<AppEnv>): Promise<ResolvedTarget> => {
  const { workspaceSlug } = Schema.decodeUnknownSync(
    WorkspaceModelRoutingParamsSchema,
  )({ workspaceSlug: c.req.param("workspaceSlug") });
  const db = await Effect.runPromise(decodeD1Binding(c.env.DB));
  const access = await Effect.runPromise(
    Effect.result(
      Effect.gen(function* () {
        const settings = yield* SettingsService;
        return yield* settings.workspace(c.get("principal"), workspaceSlug);
      }).pipe(
        Effect.provide(
          SettingsService.layer.pipe(
            Layer.provide(
              WorkspaceRepositoryD1(db).pipe(
                Layer.provide(D1Client.layer({ db })),
              ),
            ),
          ),
        ),
      ),
    ),
  );
  if (Result.isFailure(access)) throw access.failure;
  const workspace = access.success.workspace;
  return {
    target: { scope: "workspace", id: workspace.workspace.id },
    canMutate: workspaceRoleHasPermission(workspace.role, "workspace:update"),
  };
};

const decodeBody = async <A>(
  c: Context<AppEnv>,
  schema: Schema.Codec<A, unknown>,
): Promise<A> => {
  try {
    const body = await readBoundedJson(c.req.raw);
    return Schema.decodeUnknownSync(schema)(body);
  } catch {
    throw new ModelRoutingValidationError([
      { field: "body", message: "Request body is invalid." },
    ]);
  }
};

const handle = async (
  c: Context<AppEnv>,
  run: () => Promise<Response>,
): Promise<Response> => {
  try {
    return await run();
  } catch (error) {
    return failure(c, error);
  }
};

/**
 * `GET /choices`: what the person can run, read from the models entry; with
 * `resolveTarget`, only that workspace's. `models` gives the entry over a
 * request's bindings.
 */
export const choicesRoute =
  (
    models: (bindings: Bindings) => Layer.Layer<Models> = Models.layer,
    resolveTarget?: (c: Context<AppEnv>) => Promise<ResolvedTarget>,
  ) =>
  (c: Context<AppEnv>) =>
    handle(c, async () => {
      const target =
        resolveTarget === undefined
          ? undefined
          : (await resolveTarget(c)).target;
      const choices = await Effect.runPromise(
        Effect.gen(function* () {
          const entry = yield* Models;
          return yield* entry.choices(c.get("principal").userId, target);
        }).pipe(Effect.provide(models(c.env))),
      );
      return c.json(respond(ChoicesResponseSchema, choices), 200);
    });

/**
 * A request whose key is a dx secret of the connection's scope
 * (`apiKeySecret`), with the secret's value as its `apiKey`.
 */
const withSecretKey = async <
  Input extends {
    readonly apiKey?: string;
    readonly apiKeySecret?: { readonly id: string };
  },
>(
  c: Context<AppEnv>,
  target: ModelConnectionTarget,
  input: Input,
): Promise<Omit<Input, "apiKeySecret">> => {
  const { apiKeySecret, ...rest } = input;
  if (apiKeySecret === undefined) return rest;
  if (input.apiKey !== undefined)
    throw new ModelRoutingValidationError([
      { field: "apiKeySecret", message: "Give the key or a secret, not both." },
    ]);
  const apiKey = await secretApiKey(c.env, target, apiKeySecret.id);
  if (apiKey === undefined)
    throw new ModelRoutingValidationError([
      {
        field: "apiKeySecret",
        message: "No turned-on secret with that reference in this scope.",
      },
    ]);
  return { ...rest, apiKey };
};

/** What a model list refusal means for the person, by the coordinator's code. */
const DISCOVERY_REFUSALS: Readonly<
  Record<string, { readonly field: string; readonly message: string }>
> = {
  AUTH_REJECTED: { field: "apiKey", message: "The endpoint refused the key." },
  ENDPOINT_NOT_ALLOWED: {
    field: "baseUrl",
    message: "This deployment does not allow that endpoint.",
  },
  NETWORK_ERROR: { field: "baseUrl", message: "The endpoint did not answer." },
  MODEL_LIST_UNREADABLE: {
    field: "baseUrl",
    message: "The endpoint's model list is not one dx can read.",
  },
  CREDENTIAL_UNAVAILABLE: {
    field: "apiKey",
    message: "The connection's stored key could not be read.",
  },
  CONNECTION_NOT_FOUND: {
    field: "connectionId",
    message: "No such Custom URL connection here.",
  },
};

/**
 * Lists an endpoint's models through the coordinator, which applies the
 * endpoint policy, public DNS, and no redirects, as an access check does.
 */
const discoverModels = async (
  namespace: Bindings["BYOK_CREDENTIAL_COORDINATOR"],
  target: ModelConnectionTarget,
  request:
    | { readonly connectionId: string }
    | {
        readonly draft: {
          readonly baseUrl: string;
          readonly format: CustomApiFormat;
          readonly apiKey: string;
        };
      },
) => {
  if (namespace === undefined) throw new ModelRoutingUnavailableError();
  const name = `model-list-${target.scope}-${target.id}`;
  const response = await namespace
    .get(namespace.idFromName(name), { locationHint: "enam" })
    .fetch("https://dx-byok.invalid/list-models", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        target: { scope: target.scope, id: target.id },
        ...request,
      }),
    });
  const body = (await response.json().catch(() => ({}))) as {
    readonly models?: ReadonlyArray<DiscoveredModelData>;
    readonly code?: string;
  };
  if (response.ok && body.models !== undefined) return body.models;
  const refusal =
    DISCOVERY_REFUSALS[body.code ?? ""] ?? DISCOVERY_REFUSALS.NETWORK_ERROR;
  if (refusal === undefined) throw new ModelRoutingUnavailableError();
  throw new ModelRoutingValidationError([refusal]);
};

/** Connection CRUD shared by personal and workspace mounts. */
const mountConnectionRoutes = (
  app: Hono<AppEnv>,
  resolveTarget: (c: Context<AppEnv>) => Promise<ResolvedTarget>,
) => {
  app.get("/connections", (c) =>
    handle(c, async () => {
      const { target } = await resolveTarget(c);
      const deps = await dependencies(c);
      return c.json(
        respond(ListConnectionsResponseSchema, {
          connections: await deps.service.listConnections(target),
        }),
        200,
      );
    }),
  );

  app.post("/connections", (c) =>
    handle(c, async () => {
      const { target, canMutate } = await resolveTarget(c);
      if (!canMutate) throw new MutationForbidden();
      const input = await withSecretKey(
        c,
        target,
        await decodeBody(c, CreateConnectionRequestSchema),
      );
      if (input.apiKey !== undefined && input.apiKey !== "")
        await spendBudget(c, "key", MODEL_CONNECTION_KEY_BUDGET);
      const deps = await dependencies(c);
      return c.json(
        respond(
          ConnectionResponseSchema,
          await deps.service.createConnection(target, input),
        ),
        200,
      );
    }),
  );

  app.patch("/connections/:connectionId", (c) =>
    handle(c, async () => {
      const { target, canMutate } = await resolveTarget(c);
      if (!canMutate) throw new MutationForbidden();
      const input = await withSecretKey(
        c,
        target,
        await decodeBody(c, UpdateConnectionRequestSchema),
      );
      if (input.apiKey !== undefined && input.apiKey !== "")
        await spendBudget(c, "key", MODEL_CONNECTION_KEY_BUDGET);
      const deps = await dependencies(c);
      return c.json(
        respond(
          ConnectionResponseSchema,
          await deps.service.updateConnection(
            target,
            c.req.param("connectionId"),
            input,
          ),
        ),
        200,
      );
    }),
  );

  app.post("/connections/:connectionId/enabled", (c) =>
    handle(c, async () => {
      const { target, canMutate } = await resolveTarget(c);
      if (!canMutate) throw new MutationForbidden();
      const input = await decodeBody(c, SetConnectionEnabledRequestSchema);
      const deps = await dependencies(c);
      return c.json(
        respond(
          ConnectionResponseSchema,
          await deps.service.setEnabled(
            target,
            c.req.param("connectionId"),
            input.enabled,
          ),
        ),
        200,
      );
    }),
  );

  app.post("/connections/:connectionId/claude-plan", (c) =>
    handle(c, async () => {
      const { target, canMutate } = await resolveTarget(c);
      if (!canMutate) throw new MutationForbidden();
      const input = await decodeBody(c, SetClaudePlanRequestSchema);
      const deps = await dependencies(c);
      return c.json(
        respond(
          ConnectionResponseSchema,
          await deps.service.setClaudeExtraUsage(
            target,
            c.req.param("connectionId"),
            input.allowExtraUsage,
          ),
        ),
        200,
      );
    }),
  );

  app.post("/connections/reorder", (c) =>
    handle(c, async () => {
      const { target, canMutate } = await resolveTarget(c);
      if (!canMutate) throw new MutationForbidden();
      const input = await decodeBody(c, ReorderConnectionsRequestSchema);
      const deps = await dependencies(c);
      return c.json(
        respond(ReorderConnectionsResponseSchema, {
          connections: await deps.service.reorderConnections(
            target,
            input.orderedIds,
          ),
        }),
        200,
      );
    }),
  );

  app.post("/discover-models", (c) =>
    handle(c, async () => {
      const { target, canMutate } = await resolveTarget(c);
      if (!canMutate) throw new MutationForbidden();
      const input = await withSecretKey(
        c,
        target,
        await decodeBody(c, DiscoverModelsRequestSchema),
      );
      if (input.connectionId !== undefined) {
        await spendBudget(c, "check", MODEL_CONNECTION_CHECK_BUDGET);
        return c.json(
          respond(DiscoverModelsResponseSchema, {
            models: await discoverModels(
              c.env.BYOK_CREDENTIAL_COORDINATOR,
              target,
              {
                connectionId: input.connectionId,
              },
            ),
          }),
          200,
        );
      }
      const missing = [
        ...(input.baseUrl === undefined
          ? [{ field: "baseUrl", message: "Base URL is required." }]
          : []),
        ...(input.format === undefined
          ? [{ field: "format", message: "Pick the API format." }]
          : []),
        ...(input.apiKey === undefined
          ? [{ field: "apiKey", message: "API key is required." }]
          : []),
      ];
      if (
        missing.length > 0 ||
        input.baseUrl === undefined ||
        input.format === undefined ||
        input.apiKey === undefined
      )
        throw new ModelRoutingValidationError(missing);
      // A draft key has not been saved, so it spends the key budget (#2964).
      await spendBudget(c, "key", MODEL_CONNECTION_KEY_BUDGET);
      return c.json(
        respond(DiscoverModelsResponseSchema, {
          models: await discoverModels(
            c.env.BYOK_CREDENTIAL_COORDINATOR,
            target,
            {
              draft: {
                baseUrl: input.baseUrl,
                format: input.format,
                apiKey: input.apiKey,
              },
            },
          ),
        }),
        200,
      );
    }),
  );

  app.post("/connections/:connectionId/check-access", (c) =>
    handle(c, async () => {
      const { target, canMutate } = await resolveTarget(c);
      if (!canMutate) throw new MutationForbidden();
      await spendBudget(c, "check", MODEL_CONNECTION_CHECK_BUDGET);
      const deps = await dependencies(c);
      return c.json(
        respond(
          ConnectionResponseSchema,
          await deps.service.checkAccess(
            target,
            c.req.param("connectionId"),
            deps.checkAccess,
          ),
        ),
        200,
      );
    }),
  );

  app.delete("/connections/:connectionId", (c) =>
    handle(c, async () => {
      const { target, canMutate } = await resolveTarget(c);
      if (!canMutate) throw new MutationForbidden();
      const deps = await dependencies(c);
      const connectionId = c.req.param("connectionId");
      await deps.service.removeConnection(target, connectionId);
      return c.json(
        respond(DeleteConnectionResponseSchema, {
          deletedConnectionId: connectionId,
        }),
        200,
      );
    }),
  );
};

// Personal -------------------------------------------------------------------

export const personalModelRoutingRoutes = new Hono<AppEnv>();
mountConnectionRoutes(personalModelRoutingRoutes, async (c) =>
  personalTarget(c),
);

personalModelRoutingRoutes.get("/catalog", (c) =>
  handle(c, async () => {
    const deps = await dependencies(c);
    return c.json(respond(CatalogResponseSchema, deps.service.catalog()), 200);
  }),
);

personalModelRoutingRoutes.get("/graph", (c) =>
  handle(c, async () => {
    const deps = await dependencies(c);
    return c.json(
      respond(
        GraphResponseSchema,
        await deps.service.graph(c.get("principal").userId),
      ),
      200,
    );
  }),
);

personalModelRoutingRoutes.get("/choices", choicesRoute());

personalModelRoutingRoutes.get("/profile", (c) =>
  handle(c, async () => {
    const deps = await dependencies(c);
    return c.json(
      respond(
        ProfileResponseSchema,
        await deps.service.profile(c.get("principal").userId),
      ),
      200,
    );
  }),
);

personalModelRoutingRoutes.put("/profile/modes/:mode", (c) =>
  handle(c, async () => {
    let mode: typeof ModeId.Type;
    try {
      mode = Schema.decodeUnknownSync(ModeId)(c.req.param("mode"));
    } catch {
      throw new ModelRoutingValidationError([
        { field: "mode", message: "Mode must be low, medium, high, or ultra." },
      ]);
    }
    const config = await decodeBody(c, PutModeRequestSchema);
    const deps = await dependencies(c);
    return c.json(
      respond(
        ProfileResponseSchema,
        await deps.service.putMode(c.get("principal").userId, mode, config),
      ),
      200,
    );
  }),
);

personalModelRoutingRoutes.delete("/profile/modes/:mode", (c) =>
  handle(c, async () => {
    let mode: typeof ModeId.Type;
    try {
      mode = Schema.decodeUnknownSync(ModeId)(c.req.param("mode"));
    } catch {
      throw new ModelRoutingValidationError([
        { field: "mode", message: "Mode must be low, medium, high, or ultra." },
      ]);
    }
    const deps = await dependencies(c);
    return c.json(
      respond(
        ProfileResponseSchema,
        await deps.service.resetMode(c.get("principal").userId, mode),
      ),
      200,
    );
  }),
);

// Workspace ------------------------------------------------------------------

export const workspaceModelRoutingRoutes = new Hono<AppEnv>();
mountConnectionRoutes(workspaceModelRoutingRoutes, workspaceTarget);

workspaceModelRoutingRoutes.get("/catalog", (c) =>
  handle(c, async () => {
    await workspaceTarget(c);
    const deps = await dependencies(c);
    return c.json(
      respond(
        CatalogResponseSchema,
        deps.service.catalog({ includeSubscriptions: false }),
      ),
      200,
    );
  }),
);

workspaceModelRoutingRoutes.get("/graph", (c) =>
  handle(c, async () => {
    const { target } = await workspaceTarget(c);
    const deps = await dependencies(c);
    return c.json(
      respond(
        GraphResponseSchema,
        await deps.service.graph(c.get("principal").userId, target),
      ),
      200,
    );
  }),
);

const modeParam = (c: Context<AppEnv>) => {
  try {
    return Schema.decodeUnknownSync(ModeId)(c.req.param("mode"));
  } catch {
    throw new ModelRoutingValidationError([
      { field: "mode", message: "Mode must be low, medium, high, or ultra." },
    ]);
  }
};

// Models the workspace's own connections serve, for the workspace Mode Dial.
workspaceModelRoutingRoutes.get(
  "/choices",
  choicesRoute(Models.layer, workspaceTarget),
);

// Workspace Mode Dial: applies to members who have not set that mode in
// their personal Mode Dial. Only admins change it.
workspaceModelRoutingRoutes.get("/profile", (c) =>
  handle(c, async () => {
    const { target } = await workspaceTarget(c);
    const deps = await dependencies(c);
    return c.json(
      respond(
        ProfileResponseSchema,
        await deps.service.workspaceProfile(
          c.get("principal").userId,
          target.id,
        ),
      ),
      200,
    );
  }),
);

workspaceModelRoutingRoutes.put("/profile/modes/:mode", (c) =>
  handle(c, async () => {
    const { target, canMutate } = await workspaceTarget(c);
    if (!canMutate) throw new MutationForbidden();
    const mode = modeParam(c);
    const config = await decodeBody(c, PutModeRequestSchema);
    const deps = await dependencies(c);
    return c.json(
      respond(
        ProfileResponseSchema,
        await deps.service.putWorkspaceMode(
          c.get("principal").userId,
          target.id,
          mode,
          config,
        ),
      ),
      200,
    );
  }),
);

workspaceModelRoutingRoutes.delete("/profile/modes/:mode", (c) =>
  handle(c, async () => {
    const { target, canMutate } = await workspaceTarget(c);
    if (!canMutate) throw new MutationForbidden();
    const mode = modeParam(c);
    const deps = await dependencies(c);
    return c.json(
      respond(
        ProfileResponseSchema,
        await deps.service.resetWorkspaceMode(
          c.get("principal").userId,
          target.id,
          mode,
        ),
      ),
      200,
    );
  }),
);
