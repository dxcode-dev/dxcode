import type {
  PluginCountedRate,
  PluginLimit,
  PluginOperationRate as TableRate,
} from "@dxcode/plugin-api";
import type { PluginGuardName } from "@dxcode/plugin-api/limits";

/** A rate as the dispatcher admits it: a guard's number already read. */
type PluginOperationRate = PluginCountedRate;

/**
 * Plugin operations' rates, counted for Core's dispatcher (plugin API step
 * 4, decided 2026-12-02): the only code that writes `plugin_rate_admission`.
 * Each rate in the operation table is a sliding window: a call is admitted
 * while fewer than `max` calls of the same install, rate, and subject were
 * admitted within `windowMs`. The check and the row are one statement, so
 * calls at once cannot all pass. A rate marked `countOnly` writes its row
 * without the check. A rate `by: "call"` counts one call of the plugin's
 * code in memory, before any wait (`admitInCall`).
 */

/**
 * An operation's rates with their numbers: a rate that reads a guard is
 * counted against the deployment's number (`guard(name)`), which the
 * operator may raise in DX_PLUGIN_GUARDS. Example: `exports.call`'s
 * `screen-calls` counts against `web.callsPerMinute`, 120 by default.
 */
export const countedRates = (
  rates: ReadonlyArray<TableRate>,
  /** The deployment's guard: `(name) => guard(bindings, name)`. */
  guardOf: (name: PluginGuardName) => PluginLimit,
): ReadonlyArray<PluginCountedRate> =>
  rates.map((rate) =>
    rate.guard === undefined ? rate : { ...rate, max: guardOf(rate.guard) },
  );

/** The longest window any rate counts over, and then some: the cron's cut. */
const KEPT_MS = 2 * 3_600_000;

/** What the call is counted against, as the dispatcher knows it. */
export interface RateCall {
  readonly pluginId: string;
  /** The person the call acts for, for a rate `by: "person"`. */
  readonly personId?: string;
  /** The Thread the call runs in, for a rate per Thread with no field. */
  readonly callingThreadId?: string;
  readonly input: Readonly<Record<string, unknown>>;
}

/** One rate's row for an admitted call, to give back. */
export interface AdmittedRate {
  readonly id: string;
  readonly rate: PluginOperationRate;
}

export type RateAdmission =
  | { readonly admitted: ReadonlyArray<AdmittedRate> }
  | { readonly refused: PluginOperationRate };

/** One call's own counts, by rate name. */
export type CallCounts = Map<string, number>;

/**
 * Admits one call against its operation's rates of one call, in memory and
 * synchronously, so operations a plugin starts together share the count in
 * the order they started. `counts` is absent where a call has no host to
 * keep them (a program), and those rates then do not apply. Answers the
 * rates to give back, or the first full one.
 */
export const admitInCall = (
  counts: CallCounts | undefined,
  rates: ReadonlyArray<PluginOperationRate>,
):
  | { readonly admitted: ReadonlyArray<PluginOperationRate> }
  | { readonly refused: PluginOperationRate } => {
  const own = counts === undefined ? [] : rates.filter(isInCall);
  const full = own.find((rate) => (counts?.get(rate.rate) ?? 0) >= rate.max);
  if (full !== undefined) return { refused: full };
  for (const rate of own)
    counts?.set(rate.rate, (counts.get(rate.rate) ?? 0) + 1);
  return { admitted: own };
};

/** Gives back a call's own counts. */
export const releaseInCall = (
  counts: CallCounts | undefined,
  rates: ReadonlyArray<PluginOperationRate>,
) => {
  for (const rate of rates)
    counts?.set(rate.rate, Math.max(0, (counts.get(rate.rate) ?? 0) - 1));
};

export const isInCall = (rate: PluginOperationRate) => rate.by === "call";

/** Whom a rate counts the call against: '' for the install. */
export const rateSubject = (rate: PluginOperationRate, call: RateCall) => {
  if (rate.by === "install" || rate.by === "call") return "";
  if (rate.by === "callingThread") return call.callingThreadId ?? "";
  if (rate.by === "person") return call.personId ?? "";
  const value = call.input[rate.by.field];
  if (typeof value === "string" && value !== "") return value.slice(0, 256);
  return rate.by.orCallingThread === true ? (call.callingThreadId ?? "") : "";
};

/**
 * Admits one call against each of its operation's rates, in one batch. When
 * any rate is full, the rows the others wrote are deleted and the first
 * full rate is the refusal.
 */
export const admitRates = async (
  db: D1Database,
  rates: ReadonlyArray<PluginOperationRate>,
  call: RateCall,
  now = Date.now(),
): Promise<RateAdmission> => {
  const windows = rates.filter((rate) => !isInCall(rate));
  if (windows.length === 0) return { admitted: [] };
  const admittedAt = new Date(now).toISOString();
  const rows = windows.map((rate) => ({
    id: `prl_${crypto.randomUUID()}`,
    rate,
    subject: rateSubject(rate, call),
  }));
  const results = await db.batch(
    rows.map(({ id, rate, subject }) =>
      rate.countOnly === true
        ? db
            .prepare(
              `INSERT INTO plugin_rate_admission
                 (id, plugin_id, rate, subject, admitted_at)
               VALUES (?1, ?2, ?3, ?4, ?5)`,
            )
            .bind(id, call.pluginId, rate.rate, subject, admittedAt)
        : db
            .prepare(
              `INSERT INTO plugin_rate_admission
                 (id, plugin_id, rate, subject, admitted_at)
               SELECT ?1, ?2, ?3, ?4, ?5
                WHERE (SELECT count(*) FROM plugin_rate_admission
                        WHERE plugin_id = ?2 AND rate = ?3 AND subject = ?4
                          AND admitted_at > ?6) < ?7`,
            )
            .bind(
              id,
              call.pluginId,
              rate.rate,
              subject,
              admittedAt,
              new Date(now - (rate.windowMs ?? 0)).toISOString(),
              rate.max,
            ),
    ),
  );
  const full = rows.findIndex((_, index) => results[index]?.meta.changes === 0);
  const admitted = rows
    .filter((_, index) => (results[index]?.meta.changes ?? 0) > 0)
    .map(({ id, rate }) => ({ id, rate }));
  if (full === -1) return { admitted };
  await releaseRates(db, admitted);
  // biome-ignore lint/style/noNonNullAssertion: findIndex found it.
  return { refused: rows[full]!.rate };
};

/** Gives back admitted calls: the call was refused or used none of them. */
export const releaseRates = async (
  db: D1Database,
  admitted: ReadonlyArray<AdmittedRate>,
) => {
  if (admitted.length === 0) return;
  await db
    .prepare(
      `DELETE FROM plugin_rate_admission
        WHERE id IN (${admitted.map(() => "?").join(", ")})`,
    )
    .bind(...admitted.map(({ id }) => id))
    .run();
};

/** The cron's sweep: rows older than every window. */
export const pruneRateAdmissions = async (db: D1Database, now = Date.now()) =>
  (
    await db
      .prepare(
        `DELETE FROM plugin_rate_admission
          WHERE id IN (SELECT id FROM plugin_rate_admission
                        WHERE admitted_at < ? LIMIT 5000)`,
      )
      .bind(new Date(now - KEPT_MS).toISOString())
      .run()
  ).meta.changes;
