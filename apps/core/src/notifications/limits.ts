import type { NotificationLimitsData } from "@dx/api";
import type { Bindings } from "../http/types.js";
import { notificationLogger } from "../logging.js";

/**
 * How much a plugin's channel may call and alert. Nothing here is fixed:
 * dx's defaults below apply only where the deployment
 * (`DX_NOTIFICATION_LIMITS`) and the workspace that pays (its admins, in
 * Settings → Notifications) set nothing. A workspace's limits apply to what
 * its own installs deliver; a person's own install uses the deployment's.
 */
export type NotificationLimits = NotificationLimitsData;

/** Each limit's allowed range, as migration 0253 checks it. */
export const NOTIFICATION_LIMIT_RANGES = {
  urgentPerHour: { min: 1, max: 100 },
  pluginAlertsPerHour: { min: 1, max: 1_000 },
  phoneTestsPerDay: { min: 1, max: 50 },
  phoneTestIntervalSeconds: { min: 10, max: 3_600 },
} as const satisfies Record<keyof NotificationLimits, unknown>;

/** dx's own, for a deployment and a workspace that set nothing. */
export const DX_DEFAULT_NOTIFICATION_LIMITS: NotificationLimits = {
  urgentPerHour: 10,
  pluginAlertsPerHour: 30,
  phoneTestsPerDay: 5,
  phoneTestIntervalSeconds: 60,
};

const KEYS = Object.keys(NOTIFICATION_LIMIT_RANGES) as Array<
  keyof NotificationLimits
>;

const inRange = (key: keyof NotificationLimits, value: unknown) =>
  typeof value === "number" &&
  Number.isInteger(value) &&
  value >= NOTIFICATION_LIMIT_RANGES[key].min &&
  value <= NOTIFICATION_LIMIT_RANGES[key].max;

/** Each limit of `given` that is a whole number in its range, else dx's. */
const limitsFrom = (given: Readonly<Record<string, unknown>>) => {
  const pick = (key: keyof NotificationLimits) =>
    inRange(key, given[key])
      ? (given[key] as number)
      : DX_DEFAULT_NOTIFICATION_LIMITS[key];
  return {
    urgentPerHour: pick("urgentPerHour"),
    pluginAlertsPerHour: pick("pluginAlertsPerHour"),
    phoneTestsPerDay: pick("phoneTestsPerDay"),
    phoneTestIntervalSeconds: pick("phoneTestIntervalSeconds"),
  } satisfies NotificationLimits;
};

/** The last value read, so a bad one is parsed and reported once. */
let parsedOnce: { readonly raw: string; readonly limits: NotificationLimits } =
  { raw: "", limits: DX_DEFAULT_NOTIFICATION_LIMITS };

/** The deployment's limits: `DX_NOTIFICATION_LIMITS` over dx's own. */
export const deploymentNotificationLimits = (
  bindings: Pick<Bindings, "DX_NOTIFICATION_LIMITS">,
): NotificationLimits => {
  const raw = bindings.DX_NOTIFICATION_LIMITS?.trim() ?? "";
  if (raw === parsedOnce.raw) return parsedOnce.limits;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  const object =
    parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  const rejected =
    object === undefined
      ? ["(not a JSON object)"]
      : KEYS.filter(
          (key) => object[key] !== undefined && !inRange(key, object[key]),
        );
  if (rejected.length > 0)
    notificationLogger.warn("DX_NOTIFICATION_LIMITS is partly ignored.", {
      event: "notification_limits_invalid",
      rejected,
    });
  parsedOnce = { raw, limits: limitsFrom(object ?? {}) };
  return parsedOnce.limits;
};

/** A workspace's stored limits; each absent one is the deployment's. */
export type WorkspaceLimitOverrides = {
  readonly [Key in keyof NotificationLimits]: number | null;
};

export interface LimitsRow {
  readonly workspace_id: string;
  readonly urgent_per_hour: number | null;
  readonly plugin_alerts_per_hour: number | null;
  readonly phone_tests_per_day: number | null;
  readonly phone_test_interval_seconds: number | null;
}

export const LIMITS_COLUMNS = `workspace_id, urgent_per_hour,
  plugin_alerts_per_hour, phone_tests_per_day, phone_test_interval_seconds`;

export const overridesFromRow = (
  row: Partial<LimitsRow> | null | undefined,
): WorkspaceLimitOverrides => ({
  urgentPerHour: row?.urgent_per_hour ?? null,
  pluginAlertsPerHour: row?.plugin_alerts_per_hour ?? null,
  phoneTestsPerDay: row?.phone_tests_per_day ?? null,
  phoneTestIntervalSeconds: row?.phone_test_interval_seconds ?? null,
});

/** What applies: the workspace's where it set one, else the deployment's. */
export const effectiveLimits = (
  deployment: NotificationLimits,
  overrides: WorkspaceLimitOverrides | undefined,
): NotificationLimits => ({
  urgentPerHour: overrides?.urgentPerHour ?? deployment.urgentPerHour,
  pluginAlertsPerHour:
    overrides?.pluginAlertsPerHour ?? deployment.pluginAlertsPerHour,
  phoneTestsPerDay: overrides?.phoneTestsPerDay ?? deployment.phoneTestsPerDay,
  phoneTestIntervalSeconds:
    overrides?.phoneTestIntervalSeconds ?? deployment.phoneTestIntervalSeconds,
});

export const readWorkspaceLimits = async (
  db: D1Database,
  workspaceId: string,
): Promise<WorkspaceLimitOverrides> =>
  overridesFromRow(
    await db
      .prepare(
        `SELECT ${LIMITS_COLUMNS} FROM notification_limits WHERE workspace_id = ?1`,
      )
      .bind(workspaceId)
      .first<LimitsRow>(),
  );

/** The limits that apply to what `install` delivers or sends. */
export const installLimits = async (
  bindings: Pick<Bindings, "DX_NOTIFICATION_LIMITS">,
  db: D1Database,
  install: { readonly scope: string; readonly targetId: string },
) =>
  effectiveLimits(
    deploymentNotificationLimits(bindings),
    install.scope === "workspace"
      ? await readWorkspaceLimits(db, install.targetId)
      : undefined,
  );

export const writeWorkspaceLimits = async (
  db: D1Database,
  workspaceId: string,
  overrides: WorkspaceLimitOverrides,
  userId: string,
  now = new Date(),
) => {
  await db
    .prepare(
      `INSERT INTO notification_limits (${LIMITS_COLUMNS}, updated_at, updated_by_user_id)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
       ON CONFLICT (workspace_id) DO UPDATE SET
         urgent_per_hour = excluded.urgent_per_hour,
         plugin_alerts_per_hour = excluded.plugin_alerts_per_hour,
         phone_tests_per_day = excluded.phone_tests_per_day,
         phone_test_interval_seconds = excluded.phone_test_interval_seconds,
         updated_at = excluded.updated_at,
         updated_by_user_id = excluded.updated_by_user_id`,
    )
    .bind(
      workspaceId,
      overrides.urgentPerHour,
      overrides.pluginAlertsPerHour,
      overrides.phoneTestsPerDay,
      overrides.phoneTestIntervalSeconds,
      now.toISOString(),
      userId,
    )
    .run();
};
