import {
  CreatePluginTriggerRequestSchema,
  CreatePluginTriggerResponseSchema,
  ListPluginTriggersResponseSchema,
  PluginTriggerConflictResponseSchema,
  type PluginTriggerData,
  PluginTriggerDeliveryParamsSchema,
  PluginTriggerForbiddenResponseSchema,
  PluginTriggerLimitResponseSchema,
  PluginTriggerNotFoundResponseSchema,
  PluginTriggerParamsSchema,
  PluginTriggersBrowserSessionRequiredResponseSchema,
  PluginTriggersInvalidRequestResponseSchema,
  PluginTriggersPolicyDeniedResponseSchema,
  PluginTriggersScopeForbiddenResponseSchema,
  PluginTriggersUnavailableResponseSchema,
  PluginTriggerWebhookHeadersSchema,
  PluginTriggerWebhookPayloadSchema,
  RetryPluginTriggerDeliveryResponseSchema,
  RevokePluginTriggerResponseSchema,
  RotatePluginTriggerResponseSchema,
  type SettingsFieldError,
  UpdatePluginTriggerStateRequestSchema,
  UpdatePluginTriggerStateResponseSchema,
} from "@dx/api";
import {
  EnvironmentVariableRepository,
  MAX_TRIGGER_PAYLOAD_BYTES,
  PersistenceUnavailable,
  type PluginTarget,
  PluginTriggerCapability,
  PluginTriggerCapabilityForbidden,
  PluginTriggerConflict,
  PluginTriggerDelivery,
  PluginTriggerDeliverySummary,
  PluginTriggerDirectRequest,
  PluginTriggerId,
  PluginTriggerLimitExceeded,
  PluginTriggerNotFound,
  PluginTriggerRepository,
  SettingsScopeForbidden,
  type StoredPluginTrigger,
  TRIGGER_REPLAY_WINDOW_MS,
  type WorkspaceId,
  WorkspacePolicyDenied,
  WorkspaceSlug,
  workspaceRoleHasPermission,
} from "@dx/domain";
import { D1Client } from "@effect/sql-d1";
import { getLogger } from "@logtape/logtape";
import { DateTime, Effect, Layer, Option, Result, Schema } from "effect";
import { type Context, Hono } from "hono";
import { routePath } from "hono/route";
import {
  BrowserSessionRequired,
  requireBrowserSession,
} from "../../auth/browser-session.js";
import { requestAuth } from "../../auth/request-auth.js";
import { loadAuthenticationRequirements } from "../../auth/requirements.js";
import { readBoundedBody } from "../../http/bounded-body.js";
import {
  decodeJsonBody,
  decodeRequestInput,
} from "../../http/request-decoding.js";
import type { AppEnv } from "../../http/types.js";
import { decodeD1Binding } from "../../persistence/d1-binding.js";
import { CodePluginTriggerCapabilities } from "../../plugins/worker-host/triggers.js";
import { SettingsAudit } from "../audit.js";
import {
  decryptEnvironmentVariable,
  loadConfigEncryptionKeyring,
} from "../environment-variables/encryption.js";
import { EnvironmentVariableRepositoryD1 } from "../environment-variables/repository-d1.js";
import { SettingsService } from "../service.js";
import { WorkspaceRepositoryD1 } from "../workspace/repository-d1.js";
import { WorkspacePolicyRepositoryD1 } from "../workspace-policy/repository-d1.js";
import { WorkspacePolicyService } from "../workspace-policy/service.js";
import { directTriggerSecret, redactTriggerCapabilities } from "./direct.js";
import { answerDirectTrigger, sandboxed } from "./direct-ingress.js";
import { PluginTriggerRepositoryD1 } from "./repository-d1.js";
import {
  capabilityHashesEqual,
  capabilityMatchesTrigger,
  DirectTriggerSecret,
  hashPluginTriggerCapability,
  PluginTriggerService,
} from "./service.js";

const triggerIngressLogger = getLogger(["dx", "settings", "triggers"]);

class InvalidTriggerRequest extends Schema.TaggedError<InvalidTriggerRequest>()(
  "InvalidTriggerRequest",
  {
    fieldErrors: Schema.Array(
      Schema.Struct({ field: Schema.String, message: Schema.String }),
    ),
  },
) {}

class TriggerDeliveryUnavailable extends Schema.TaggedError<TriggerDeliveryUnavailable>()(
  "TriggerDeliveryUnavailable",
  {},
) {}

interface DurableStatus {
  readonly deliverySummary: typeof PluginTriggerDeliverySummary.Type;
  readonly deliveries: PluginTriggerData["deliveries"];
  readonly requests?: PluginTriggerData["requests"];
}

const emptyStatus: DurableStatus = {
  deliverySummary: {
    pending: 0,
    inFlight: 0,
    succeeded: 0,
    deadLetter: 0,
    cancelled: 0,
  },
  deliveries: [],
};

const fieldError = (field: string, message: string): SettingsFieldError => ({
  field,
  message,
});

const invalid = (field: string, message: string) =>
  new InvalidTriggerRequest({ fieldErrors: [fieldError(field, message)] });

const layers = (db: D1Database, secret: string | undefined) => {
  const d1 = D1Client.layer({ db });
  const triggers = PluginTriggerRepositoryD1(db);
  const environment = EnvironmentVariableRepositoryD1(db);
  const workspace = WorkspaceRepositoryD1(db).pipe(Layer.provide(d1));
  const settings = SettingsService.layer.pipe(Layer.provide(workspace));
  const policy = WorkspacePolicyService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        workspace,
        settings,
        WorkspacePolicyRepositoryD1(db),
        SettingsAudit.layer,
      ),
    ),
  );
  const service = PluginTriggerService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        triggers,
        environment,
        policy,
        SettingsAudit.layer,
        CodePluginTriggerCapabilities.layer(db),
        Layer.succeed(DirectTriggerSecret, { value: secret }),
      ),
    ),
  );
  return Layer.mergeAll(
    triggers,
    environment,
    workspace,
    settings,
    policy,
    service,
  );
};

const triggerStub = (context: Context<AppEnv>, triggerId: string) => {
  const namespace = context.env.PLUGIN_TRIGGER_DELIVERY;
  if (namespace === undefined) throw new TriggerDeliveryUnavailable();
  return namespace.get(namespace.idFromName(triggerId));
};

const durableFetch = Effect.fn("pluginTriggerDurableFetch")(function* (
  context: Context<AppEnv>,
  triggerId: string,
  path: string,
  init?: RequestInit,
) {
  const response = yield* Effect.tryPromise({
    try: () =>
      triggerStub(context, triggerId).fetch(
        `https://trigger.invalid${path}`,
        init,
      ),
    catch: () => new TriggerDeliveryUnavailable(),
  });
  const body = yield* Effect.tryPromise({
    try: () => response.json() as Promise<unknown>,
    catch: () => new TriggerDeliveryUnavailable(),
  });
  return { response, body };
});

const durableStatus = Effect.fn("pluginTriggerDurableStatus")(function* (
  context: Context<AppEnv>,
  triggerId: string,
) {
  const { response, body } = yield* durableFetch(context, triggerId, "/status");
  if (!response.ok) return yield* new TriggerDeliveryUnavailable();
  // The object sends ISO strings; decoding them to the API's types lets the
  // response encode them back.
  return yield* Schema.decodeUnknownEffect(
    Schema.Struct({
      deliverySummary: PluginTriggerDeliverySummary,
      deliveries: Schema.Array(PluginTriggerDelivery),
      requests: Schema.optional(Schema.Array(PluginTriggerDirectRequest)),
    }),
  )(body).pipe(Effect.mapError(() => new TriggerDeliveryUnavailable()));
});

const triggerData = (
  trigger: StoredPluginTrigger,
  available: ReadonlyArray<
    typeof import("@dx/api").TriggerPluginCapabilityDataSchema.Type
  >,
  status: DurableStatus,
): PluginTriggerData => {
  const capability = available.find((item) =>
    capabilityMatchesTrigger(item, trigger),
  );
  return {
    id: trigger.id,
    pluginId: trigger.pluginId,
    pluginName: capability?.pluginName ?? trigger.pluginId,
    pluginDisplayName: capability?.pluginDisplayName ?? "Unavailable plugin",
    pluginVersion: trigger.pluginVersion,
    source: "webhook",
    sourceLabel: capability?.sourceLabel ?? "Unavailable source",
    capabilityName: trigger.capabilityName,
    event: trigger.event,
    action: trigger.action,
    permission: "trigger-delivery",
    idempotent: trigger.idempotent,
    status: trigger.status,
    hmacConfigured: trigger.hmacSecretReference !== undefined,
    createdAt: trigger.createdAt,
    updatedAt: trigger.updatedAt,
    rotatedAt: trigger.rotatedAt,
    ...(trigger.deliveryMode === "direct"
      ? { deliveryMode: "direct" as const }
      : {}),
    ...status,
  };
};

const listData = Effect.fn("pluginTriggersListData")(function* (
  context: Context<AppEnv>,
  target: PluginTarget,
) {
  const service = yield* PluginTriggerService;
  const [triggers, available] = yield* Effect.all([
    service.list(target),
    service.availableCapabilities(target),
  ]);
  const statuses = yield* Effect.all(
    triggers.map((trigger) => durableStatus(context, trigger.id)),
    { concurrency: 8 },
  );
  return {
    items: triggers.map((trigger, index) =>
      triggerData(trigger, available, statuses[index] ?? emptyStatus),
    ),
    availableCapabilities: available,
    webhookContract: {
      timestampHeader: "x-dx-timestamp" as const,
      eventIdHeader: "x-dx-event-id" as const,
      idempotencyKeyHeader: "x-dx-idempotency-key" as const,
      signatureHeader: "x-dx-signature" as const,
      replayWindowSeconds: TRIGGER_REPLAY_WINDOW_MS / 1_000,
      maxPayloadBytes: MAX_TRIGGER_PAYLOAD_BYTES,
    },
  };
});

const parseTriggerId = (context: Context<AppEnv>) =>
  decodeRequestInput(
    PluginTriggerParamsSchema,
    { triggerId: context.req.param("triggerId") },
    () => invalid("triggerId", "Use a valid trigger identifier."),
  ).pipe(Effect.map(({ triggerId }) => triggerId));

const failureResponse = (context: Context<AppEnv>, failure: unknown) => {
  const requestId = context.get("requestId");
  const response = (
    schema: Schema.ConstraintEncoder<unknown>,
    status: 401 | 403 | 404 | 409 | 503,
    code: string,
    message: string,
  ) =>
    context.json(
      Schema.encodeUnknownSync(schema)({
        status: "error",
        data: { code, message, requestId },
      }),
      status,
    );
  if (failure instanceof InvalidTriggerRequest) {
    return context.json(
      Schema.encodeUnknownSync(PluginTriggersInvalidRequestResponseSchema)({
        status: "error",
        data: {
          code: "INVALID_TRIGGER_REQUEST",
          message: "Trigger validation failed.",
          requestId,
          fieldErrors: failure.fieldErrors,
        },
      }),
      400,
    );
  }
  if (failure instanceof BrowserSessionRequired)
    return response(
      PluginTriggersBrowserSessionRequiredResponseSchema,
      403,
      "BROWSER_SESSION_REQUIRED",
      "A browser session is required to manage trigger credentials.",
    );
  if (failure instanceof PluginTriggerNotFound)
    return response(
      PluginTriggerNotFoundResponseSchema,
      404,
      "PLUGIN_TRIGGER_NOT_FOUND",
      "Plugin trigger not found.",
    );
  if (failure instanceof PluginTriggerLimitExceeded)
    return response(
      PluginTriggerLimitResponseSchema,
      409,
      "PLUGIN_TRIGGER_LIMIT_EXCEEDED",
      "The personal trigger limit has been reached.",
    );
  if (failure instanceof PluginTriggerCapabilityForbidden)
    return response(
      PluginTriggerForbiddenResponseSchema,
      403,
      "PLUGIN_TRIGGER_FORBIDDEN",
      "The plugin trigger capability is unavailable.",
    );
  if (failure instanceof WorkspacePolicyDenied) {
    return context.json(
      Schema.encodeUnknownSync(PluginTriggersPolicyDeniedResponseSchema)({
        status: "error",
        data: {
          code: "WORKSPACE_POLICY_DENIED",
          message:
            "Workspace policy does not allow this personal trigger resource.",
          requestId,
          reason: failure.reason,
        },
      }),
      403,
    );
  }
  if (failure instanceof SettingsScopeForbidden)
    return response(
      PluginTriggersScopeForbiddenResponseSchema,
      403,
      "SETTINGS_SCOPE_FORBIDDEN",
      "The settings scope is unavailable for this user.",
    );
  if (failure instanceof PluginTriggerConflict)
    return response(
      PluginTriggerConflictResponseSchema,
      409,
      "PLUGIN_TRIGGER_CONFLICT",
      "The trigger or delivery cannot perform that transition.",
    );
  if (
    failure instanceof PersistenceUnavailable ||
    failure instanceof TriggerDeliveryUnavailable ||
    Schema.isSchemaError(failure)
  ) {
    return response(
      PluginTriggersUnavailableResponseSchema,
      503,
      "PLUGIN_TRIGGERS_UNAVAILABLE",
      "Plugin triggers are temporarily unavailable.",
    );
  }
  throw failure;
};

const run = async <A, E>(
  context: Context<AppEnv>,
  operation: Effect.Effect<A, E>,
  status: 200 | 201 = 200,
) => {
  const result = await Effect.runPromise(Effect.result(operation));
  return Result.isSuccess(result)
    ? context.json(result.success, status)
    : failureResponse(context, result.failure);
};

type TriggerRouteMode = "personal" | "workspace";

/**
 * Whose triggers a request manages: the person's own, with no read, or the
 * workspace in its path, for a member who may manage its integrations.
 */
const triggerTarget = Effect.fn("pluginTriggerTarget")(function* (
  context: Context<AppEnv>,
  mode: TriggerRouteMode,
) {
  const principal = context.get("principal");
  if (mode === "personal")
    return { scope: "personal", id: principal.userId } as PluginTarget;
  const slug = Schema.decodeOption(WorkspaceSlug)(
    context.req.param("workspaceSlug") ?? "",
  );
  if (Option.isNone(slug))
    return yield* new SettingsScopeForbidden({ scope: "workspace" });
  const settings = yield* SettingsService;
  const access = yield* settings.workspace(principal, slug.value);
  if (!workspaceRoleHasPermission(access.workspace.role, "integrations:manage"))
    return yield* new SettingsScopeForbidden({ scope: "workspace" });
  return {
    scope: "workspace",
    id: access.workspace.workspace.id,
  } as PluginTarget;
});

/**
 * A trigger's URL is its credential, so making, replacing, resuming, or
 * revoking one
 * needs a person signed in to the browser (#2422): an API key alone gets
 * 403 `BROWSER_SESSION_REQUIRED`, and so does the agent calling settings as
 * the owner. A `manage_dx` card's Apply runs inside the owner's own browser
 * request (manage-dx/apply.ts), so pressing it counts.
 */
const browserSession = (context: Context<AppEnv>) =>
  Effect.gen(function* () {
    const requirements = yield* loadAuthenticationRequirements(
      context.env,
    ).pipe(Effect.mapError(() => new BrowserSessionRequired()));
    yield* requireBrowserSession(context, requestAuth(context, requirements));
  });

const operation = <A, E, R>(
  context: Context<AppEnv>,
  mode: TriggerRouteMode,
  use: (target: PluginTarget) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const db = yield* decodeD1Binding(context.env.DB);
    return yield* Effect.gen(function* () {
      const target = yield* triggerTarget(context, mode);
      return yield* use(target);
    }).pipe(Effect.provide(layers(db, directTriggerSecret(context.env))));
  });

const currentData = Effect.fn("pluginTriggerCurrentData")(function* (
  context: Context<AppEnv>,
  target: PluginTarget,
  trigger: StoredPluginTrigger,
) {
  const service = yield* PluginTriggerService;
  const available = yield* service.availableCapabilities(target);
  const status = yield* durableStatus(context, trigger.id);
  return triggerData(trigger, available, status);
});

const control = Effect.fn("pluginTriggerControl")(function* (
  context: Context<AppEnv>,
  triggerId: string,
  operationName: "pause" | "resume" | "revoke",
) {
  const { response } = yield* durableFetch(context, triggerId, "/control", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ operation: operationName }),
  });
  if (!response.ok) return yield* new TriggerDeliveryUnavailable();
});

/**
 * Settings → Triggers, for a person's own triggers (`/personal/triggers`)
 * or a workspace's (`/workspaces/:workspaceSlug/triggers`, for members who
 * may manage its integrations). The same calls either way.
 */
const pluginTriggerRoutes = (mode: TriggerRouteMode) => {
  const router = new Hono<AppEnv>();

  router.get("/", (context) =>
    run(
      context,
      operation(context, mode, (target) =>
        Effect.gen(function* () {
          const data = yield* listData(context, target);
          return yield* Schema.encodeUnknownEffect(
            ListPluginTriggersResponseSchema,
          )({ status: "success", data });
        }),
      ),
    ),
  );

  router.post("/", (context) =>
    run(
      context,
      operation(context, mode, (target) =>
        Effect.gen(function* () {
          yield* browserSession(context);
          const body = yield* decodeJsonBody(
            context.req,
            CreatePluginTriggerRequestSchema,
            () => invalid("request", "Choose an available plugin trigger."),
          );
          const service = yield* PluginTriggerService;
          const available = yield* service.availableCapabilities(target);
          const created = yield* service.create(target, body, {
            userId: context.get("principal").userId,
            requestId: context.get("requestId"),
          });
          const origin = new URL(context.req.url).origin;
          return yield* Schema.encodeUnknownEffect(
            CreatePluginTriggerResponseSchema,
          )({
            status: "success",
            data: {
              trigger: triggerData(created.trigger, available, emptyStatus),
              capability: {
                capabilityUrl: `${origin}/api/triggers/${created.trigger.id}/${created.capability}`,
                token: created.capability,
              },
            },
          });
        }),
      ),
      201,
    ),
  );

  router.patch("/:triggerId", (context) =>
    run(
      context,
      operation(context, mode, (target) =>
        Effect.gen(function* () {
          const triggerId = yield* parseTriggerId(context);
          const body = yield* decodeJsonBody(
            context.req,
            UpdatePluginTriggerStateRequestSchema,
            () => invalid("status", "Choose active or paused."),
          );
          // Resuming may reopen a URL paused after it leaked; pausing only
          // stops one, so any credential may pause.
          if (body.status === "active") yield* browserSession(context);
          const service = yield* PluginTriggerService;
          const trigger = yield* service.changeStatus(
            target,
            triggerId,
            body.status,
            {
              userId: context.get("principal").userId,
              requestId: context.get("requestId"),
            },
          );
          yield* control(
            context,
            triggerId,
            body.status === "active" ? "resume" : "pause",
          );
          return yield* Schema.encodeUnknownEffect(
            UpdatePluginTriggerStateResponseSchema,
          )({
            status: "success",
            data: yield* currentData(context, target, trigger),
          });
        }),
      ),
    ),
  );

  router.post("/:triggerId/rotate", (context) =>
    run(
      context,
      operation(context, mode, (target) =>
        Effect.gen(function* () {
          yield* browserSession(context);
          const triggerId = yield* parseTriggerId(context);
          const service = yield* PluginTriggerService;
          const current = yield* service.list(target).pipe(
            Effect.flatMap((triggers) => {
              const trigger = triggers.find(({ id }) => id === triggerId);
              return trigger === undefined
                ? Effect.fail(new PluginTriggerNotFound())
                : currentData(context, target, trigger);
            }),
          );
          const rotated = yield* service.rotate(target, triggerId, {
            userId: context.get("principal").userId,
            requestId: context.get("requestId"),
          });
          const origin = new URL(context.req.url).origin;
          return yield* Schema.encodeUnknownEffect(
            RotatePluginTriggerResponseSchema,
          )({
            status: "success",
            data: {
              trigger: {
                ...current,
                updatedAt: rotated.trigger.updatedAt,
                rotatedAt: rotated.trigger.rotatedAt,
              },
              capability: {
                capabilityUrl: `${origin}/api/triggers/${rotated.trigger.id}/${rotated.capability}`,
                token: rotated.capability,
              },
            },
          });
        }),
      ),
    ),
  );

  router.delete("/:triggerId", (context) =>
    run(
      context,
      operation(context, mode, (target) =>
        Effect.gen(function* () {
          yield* browserSession(context);
          const triggerId = yield* parseTriggerId(context);
          const service = yield* PluginTriggerService;
          yield* service.revoke(target, triggerId, {
            userId: context.get("principal").userId,
            requestId: context.get("requestId"),
          });
          yield* control(context, triggerId, "revoke").pipe(
            Effect.catchTag("TriggerDeliveryUnavailable", () => Effect.void),
          );
          return yield* Schema.encodeUnknownEffect(
            RevokePluginTriggerResponseSchema,
          )({ status: "success", data: { revokedTriggerId: triggerId } });
        }),
      ),
    ),
  );

  router.post("/:triggerId/deliveries/:deliveryId/retry", (context) =>
    run(
      context,
      operation(context, mode, (target) =>
        Effect.gen(function* () {
          const params = yield* decodeRequestInput(
            PluginTriggerDeliveryParamsSchema,
            {
              triggerId: context.req.param("triggerId"),
              deliveryId: context.req.param("deliveryId"),
            },
            () => invalid("deliveryId", "Use a valid delivery identifier."),
          );
          const repository = yield* PluginTriggerRepository;
          const trigger = yield* repository.find(target, params.triggerId);
          const { response } = yield* durableFetch(
            context,
            params.triggerId,
            "/retry",
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ deliveryId: params.deliveryId }),
            },
          );
          if (response.status === 409)
            return yield* new PluginTriggerConflict();
          if (!response.ok) return yield* new TriggerDeliveryUnavailable();
          const now = yield* DateTime.now;
          yield* repository.recordAudit({
            auditId: `taud_${crypto.randomUUID()}`,
            triggerId: params.triggerId,
            ownerUserId: trigger.ownerUserId,
            action: "plugin_trigger.delivery_retried",
            outcome: "success",
            requestId: context.get("requestId"),
            createdAt: now,
          });
          return yield* Schema.encodeUnknownEffect(
            RetryPluginTriggerDeliveryResponseSchema,
          )({
            status: "success",
            data: yield* currentData(context, target, trigger),
          });
        }),
      ),
    ),
  );
  return router;
};

export const personalPluginTriggerRoutes = pluginTriggerRoutes("personal");
export const workspacePluginTriggerRoutes = pluginTriggerRoutes("workspace");

const forbiddenIngress = (context: Context<AppEnv>) =>
  context.json(
    {
      status: "error",
      data: {
        code: "TRIGGER_REJECTED",
        message: "The trigger request was rejected.",
        requestId: context.get("requestId"),
      },
    },
    403,
  );

const invalidIngress = (context: Context<AppEnv>, status: 400 | 413 | 415) =>
  context.json(
    {
      status: "error",
      data: {
        code: "INVALID_TRIGGER_REQUEST",
        message: "The trigger request is invalid.",
        requestId: context.get("requestId"),
      },
    },
    status,
  );

const bytesToHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const verifyHmac = async (
  secret: string,
  message: Uint8Array<ArrayBuffer>,
  value: string,
) => {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const expected = bytesToHex(
    new Uint8Array(await crypto.subtle.sign("HMAC", key, message)),
  );
  return capabilityHashesEqual(`sha256=${expected}`, value);
};

export const pluginTriggerIngressRoutes = new Hono<AppEnv>();

/**
 * One request to a trigger's URL. A queued trigger takes only a POST to the
 * URL itself, exactly as before; a direct trigger also takes a GET and a
 * sub-path, and its plugin answers (direct-ingress.ts).
 */
const ingress = async (context: Context<AppEnv>): Promise<Response> => {
  const dbResult = await Effect.runPromise(
    Effect.result(decodeD1Binding(context.env.DB)),
  );
  if (Result.isFailure(dbResult)) return forbiddenIngress(context);
  const path = Schema.decodeUnknownOption(
    Schema.Struct({
      triggerId: PluginTriggerId,
      capability: PluginTriggerCapability,
    }),
  )({
    triggerId: context.req.param("triggerId"),
    capability: context.req.param("capability"),
  });
  if (Option.isNone(path)) return forbiddenIngress(context);
  const triggerResult = await Effect.runPromise(
    Effect.result(
      Effect.gen(function* () {
        const repository = yield* PluginTriggerRepository;
        return yield* repository.findIngress(path.value.triggerId);
      }).pipe(Effect.provide(PluginTriggerRepositoryD1(dbResult.success))),
    ),
  );
  if (Result.isFailure(triggerResult)) return forbiddenIngress(context);
  const trigger = triggerResult.success;
  const hash = await Effect.runPromise(
    hashPluginTriggerCapability(path.value.capability),
  );
  if (
    trigger.status !== "active" ||
    !capabilityHashesEqual(trigger.capabilityHash, hash)
  ) {
    return forbiddenIngress(context);
  }
  // What follows the capability, from the raw path's segments: the params
  // are decoded, so a percent-encoded capability must not move the split.
  // The mount is fixed, `/api/triggers/<id>/<capability>`, so take the
  // segments by position: the route's own segment may be encoded too.
  const segments = new URL(context.req.url).pathname.split("/");
  const rest = segments.length > 5 ? `/${segments.slice(5).join("/")}` : "";
  if (trigger.deliveryMode === "direct")
    return answerDirectTrigger(context, trigger, rest === "" ? "/" : rest);
  if (context.req.method !== "POST" || rest !== "") return context.notFound();
  const contentType = context.req.header("content-type");
  if (!/^application\/json(?:\s*;.*)?$/i.test(contentType ?? "")) {
    return invalidIngress(context, 415);
  }
  // Anyone holding the URL can post here, so the cap holds while the body
  // streams in: a chunked body with no Content-Length stops at the limit.
  const raw = await readBoundedBody(context.req.raw, MAX_TRIGGER_PAYLOAD_BYTES);
  if (raw === undefined) return invalidIngress(context, 413);
  const headers = Schema.decodeUnknownOption(PluginTriggerWebhookHeadersSchema)(
    {
      timestamp: context.req.header("x-dx-timestamp"),
      eventId: context.req.header("x-dx-event-id"),
      idempotencyKey: context.req.header("x-dx-idempotency-key"),
      signature: context.req.header("x-dx-signature"),
    },
  );
  if (Option.isNone(headers)) return invalidIngress(context, 400);
  const timestampNumber = Number(headers.value.timestamp);
  const requestTime =
    headers.value.timestamp.length === 10
      ? timestampNumber * 1_000
      : timestampNumber;
  if (
    !Number.isSafeInteger(requestTime) ||
    Math.abs(Date.now() - requestTime) > TRIGGER_REPLAY_WINDOW_MS
  ) {
    return forbiddenIngress(context);
  }
  let text: string;
  let input: unknown;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
    input = JSON.parse(text) as unknown;
  } catch {
    return invalidIngress(context, 400);
  }
  const payload = Schema.decodeUnknownOption(
    PluginTriggerWebhookPayloadSchema,
    {
      onExcessProperty: "error",
    },
  )(input);
  if (Option.isNone(payload) || payload.value.event !== trigger.event) {
    return invalidIngress(context, 400);
  }
  const hmacSecretReference = trigger.hmacSecretReference;
  if (hmacSecretReference !== undefined) {
    if (headers.value.signature === undefined) return forbiddenIngress(context);
    const hmacResult = await Effect.runPromise(
      Effect.result(
        Effect.gen(function* () {
          const repository = yield* EnvironmentVariableRepository;
          const variable = yield* repository.find(
            // A workspace's trigger signs with the workspace's secret.
            trigger.workspaceId === undefined
              ? { scope: "personal", id: trigger.ownerUserId }
              : {
                  scope: "workspace",
                  id: trigger.workspaceId as WorkspaceId,
                },
            hmacSecretReference.id,
          );
          if (variable.kind !== "secret" || !variable.enabled) {
            return yield* new TriggerDeliveryUnavailable();
          }
          const keyring = yield* loadConfigEncryptionKeyring(context.env);
          return yield* decryptEnvironmentVariable(
            keyring,
            {
              id: variable.id,
              target: variable.target,
              name: variable.name,
              kind: variable.kind,
            },
            variable.envelope,
          );
        }).pipe(
          Effect.provide(EnvironmentVariableRepositoryD1(dbResult.success)),
        ),
      ),
    );
    if (Result.isFailure(hmacResult)) return forbiddenIngress(context);
    const prefix = new TextEncoder().encode(
      `${headers.value.timestamp}.${headers.value.eventId}.${headers.value.idempotencyKey}.`,
    );
    const signed = new Uint8Array(prefix.length + raw.length);
    signed.set(prefix);
    signed.set(raw, prefix.length);
    if (
      !(await verifyHmac(hmacResult.success, signed, headers.value.signature))
    ) {
      return forbiddenIngress(context);
    }
  }
  const delivery = await Effect.runPromise(
    Effect.result(
      durableFetch(context, trigger.id, "/enqueue", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          triggerId: trigger.id,
          eventId: headers.value.eventId,
          idempotencyKey: headers.value.idempotencyKey,
          payload: payload.value.data,
        }),
      }),
    ),
  );
  if (Result.isFailure(delivery)) {
    return context.json(
      {
        status: "error",
        data: {
          code: "TRIGGER_UNAVAILABLE",
          message: "The trigger is temporarily unavailable.",
          requestId: context.get("requestId"),
        },
      },
      503,
    );
  }
  if (delivery.success.response.status >= 500) {
    return context.json(
      {
        status: "error",
        data: {
          code: "TRIGGER_UNAVAILABLE",
          message: "The trigger is temporarily unavailable.",
          requestId: context.get("requestId"),
        },
      },
      503,
    );
  }
  if (delivery.success.response.status === 429) {
    return context.json(
      {
        status: "error",
        data: {
          code: "TRIGGER_QUOTA_EXCEEDED",
          message: "The trigger quota has been reached.",
          requestId: context.get("requestId"),
        },
      },
      429,
    );
  }
  if (!delivery.success.response.ok) return forbiddenIngress(context);
  const accepted = delivery.success.body as {
    readonly id?: unknown;
    readonly duplicate?: unknown;
  };
  if (
    typeof accepted.id !== "string" ||
    typeof accepted.duplicate !== "boolean"
  ) {
    return invalidIngress(context, 400);
  }
  return context.json(
    {
      status: "success",
      data: {
        deliveryId: accepted.id,
        duplicate: accepted.duplicate,
      },
    },
    accepted.duplicate ? 200 : 202,
  );
};

/**
 * Every response on a trigger's URL, queued or direct, refusals included, is
 * sandboxed and sets no cookie: the URL opens in a browser on dx's origin.
 * An unexpected failure is a sandboxed 500, never the app's bare one.
 */
const guarded = async (context: Context<AppEnv>) => {
  context.set("cookieless", true);
  try {
    return sandboxed(await ingress(context));
  } catch (error) {
    // The path holds the capability: log the route's pattern instead, and
    // the error with any capability masked.
    triggerIngressLogger.error("Trigger ingress failed.", {
      event: "plugin_trigger_ingress_failed",
      requestId: context.get("requestId"),
      route: routePath(context, -1),
      error: redactTriggerCapabilities(
        error instanceof Error ? error.message : String(error),
      ).slice(0, 500),
    });
    return sandboxed(
      context.json(
        {
          status: "error",
          data: {
            code: "TRIGGER_UNAVAILABLE",
            message: "The trigger is temporarily unavailable.",
            requestId: context.get("requestId"),
          },
        },
        500,
      ),
    );
  }
};

pluginTriggerIngressRoutes.post("/:triggerId/:capability", guarded);
// A direct trigger's GET and sub-paths; a queued one answers them 404.
pluginTriggerIngressRoutes.get("/:triggerId/:capability", guarded);
pluginTriggerIngressRoutes.on(
  ["GET", "POST"],
  "/:triggerId/:capability/*",
  guarded,
);
