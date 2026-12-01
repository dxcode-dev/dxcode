import {
  NotificationErrorResponseSchema,
  UpdateWorkspaceNotificationLimitsRequestSchema,
  WorkspaceNotificationLimitsResponseSchema,
} from "@dx/api";
import {
  SettingsScopeForbidden,
  WorkspaceSlug,
  workspaceRoleHasPermission,
} from "@dx/domain";
import { Effect, Option, Result, Schema } from "effect";
import { type Context, Hono } from "hono";
import { readBoundedJson } from "../http/bounded-body.js";
import type { AppEnv } from "../http/types.js";
import { notificationLogger, settingsAuditLogger } from "../logging.js";
import { workspacePolicyLayer } from "../plugins/resolution.js";
import { SettingsService } from "../settings/service.js";
import {
  deploymentNotificationLimits,
  effectiveLimits,
  readWorkspaceLimits,
  writeWorkspaceLimits,
} from "./limits.js";

/**
 * Mounted at `/v1/settings/workspaces/:workspaceSlug/notification-limits`:
 * how much the workspace's installs may call and alert, which its admins
 * (`integrations:manage`, as for its plugins) set. The workspace pays its
 * provider, so it decides.
 */

const refusal = (
  context: Context<AppEnv>,
  status: 400 | 403 | 503,
  code:
    | "INVALID_REQUEST"
    | "NOTIFICATION_LIMITS_FORBIDDEN"
    | "PERSISTENCE_UNAVAILABLE",
  message: string,
) =>
  context.json(
    Schema.encodeUnknownSync(NotificationErrorResponseSchema)({
      status: "error",
      data: { code, message, requestId: context.get("requestId") },
    }),
    status,
  );

/** The workspace an admin of it names, or undefined when they may not. */
const adminWorkspace = async (context: Context<AppEnv>, db: D1Database) => {
  const slug = Schema.decodeUnknownOption(WorkspaceSlug)(
    context.req.param("workspaceSlug"),
  );
  if (Option.isNone(slug)) return { forbidden: true as const };
  const result = await Effect.runPromise(
    Effect.result(
      Effect.gen(function* () {
        const settings = yield* SettingsService;
        return yield* settings.workspace(context.get("principal"), slug.value);
      }).pipe(Effect.provide(workspacePolicyLayer(db))),
    ),
  );
  if (Result.isFailure(result)) {
    if (result.failure instanceof SettingsScopeForbidden)
      return { forbidden: true as const };
    throw result.failure;
  }
  const { workspace, role } = result.success.workspace;
  return workspaceRoleHasPermission(role, "integrations:manage")
    ? { workspaceId: workspace.id }
    : { forbidden: true as const };
};

const respond = async (
  context: Context<AppEnv>,
  db: D1Database,
  workspaceId: string,
) => {
  const deployment = deploymentNotificationLimits(context.env);
  const overrides = await readWorkspaceLimits(db, workspaceId);
  return context.json(
    Schema.encodeUnknownSync(WorkspaceNotificationLimitsResponseSchema)({
      status: "success",
      data: {
        deployment,
        overrides,
        effective: effectiveLimits(deployment, overrides),
      },
    }),
    200,
  );
};

const handle = async (
  context: Context<AppEnv>,
  run: (db: D1Database, workspaceId: string) => Promise<Response>,
) => {
  const db = context.env.DB;
  if (db === undefined)
    return refusal(
      context,
      503,
      "PERSISTENCE_UNAVAILABLE",
      "Persistence is temporarily unavailable.",
    );
  try {
    const target = await adminWorkspace(context, db);
    if ("forbidden" in target)
      return refusal(
        context,
        403,
        "NOTIFICATION_LIMITS_FORBIDDEN",
        "Only the workspace's admins set its notification limits.",
      );
    return await run(db, target.workspaceId);
  } catch (cause) {
    notificationLogger.error("Notification limits request failed.", {
      event: "notification_limits_failed",
      requestId: context.get("requestId"),
      cause,
    });
    return refusal(
      context,
      503,
      "PERSISTENCE_UNAVAILABLE",
      "Persistence is temporarily unavailable.",
    );
  }
};

export const workspaceNotificationLimitsRoutes = new Hono<AppEnv>()
  .get("/", (context) =>
    handle(context, (db, workspaceId) => respond(context, db, workspaceId)),
  )
  .put("/", (context) =>
    handle(context, async (db, workspaceId) => {
      const body = Schema.decodeUnknownOption(
        UpdateWorkspaceNotificationLimitsRequestSchema,
      )(await readBoundedJson(context.req.raw).catch(() => undefined));
      if (Option.isNone(body))
        return refusal(
          context,
          400,
          "INVALID_REQUEST",
          "Each limit is a whole number in its range, or empty for the default.",
        );
      const userId = context.get("principal").userId;
      await writeWorkspaceLimits(db, workspaceId, body.value.overrides, userId);
      settingsAuditLogger.info("Workspace notification limits changed.", {
        event: "notification_limits_updated",
        workspaceId,
        actorUserId: userId,
        overrides: body.value.overrides,
      });
      return respond(context, db, workspaceId);
    }),
  );
