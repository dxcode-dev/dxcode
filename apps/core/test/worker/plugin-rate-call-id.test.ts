import { env } from "cloudflare:test";
import { PLUGIN_CALL_ID_MAX_CHARS, PluginCallId } from "@dx/domain";
import {
  PLUGIN_OPERATIONS,
  type PluginOperationRate,
} from "@dxcode/plugin-api";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { insertPluginAudit } from "../../src/plugins/audit/audit.js";
import { guard } from "../../src/plugins/guards.js";
import { admitRates, countedRates } from "../../src/plugins/rates/admission.js";

/**
 * The longest id a plugin call runs under is counted and audited like any
 * other: the rate table and the audit table take every id PluginCallId
 * accepts (migration 0257 allowed only 128 characters, so a longer id failed
 * every counted call).
 */
describe("a plugin call id of the longest length", () => {
  const longest = `repository:${"p".repeat(PLUGIN_CALL_ID_MAX_CHARS - 11)}`;

  it("is an id PluginCallId accepts, and one longer is not", () => {
    expect(longest).toHaveLength(PLUGIN_CALL_ID_MAX_CHARS);
    expect(Schema.is(PluginCallId)(longest)).toBe(true);
    expect(Schema.is(PluginCallId)(`${longest}x`)).toBe(false);
  });

  it("is counted against every rate and audited", async () => {
    // Each with its number, as the dispatcher counts it (a guard's default).
    const rates = countedRates(
      Object.values(PLUGIN_OPERATIONS).flatMap((operation) =>
        (
          (operation as { readonly rates?: ReadonlyArray<PluginOperationRate> })
            .rates ?? []
        ).filter((rate) => rate.by !== "call"),
      ),
      (name) => guard({}, name),
    );
    expect(rates.length).toBeGreaterThan(0);
    const admission = await admitRates(env.DB, rates, {
      pluginId: longest,
      callingThreadId: "thr_rate_call_id",
      input: { threadId: "thr_rate_call_id" },
    });
    expect(admission).toMatchObject({
      admitted: expect.arrayContaining([expect.anything()]),
    });
    const counted = await env.DB.prepare(
      "SELECT count(*) AS rows FROM plugin_rate_admission WHERE plugin_id = ?",
    )
      .bind(longest)
      .first<{ rows: number }>();
    expect(counted?.rows).toBe(rates.length);
    await insertPluginAudit(env.DB, {
      pluginId: longest,
      pluginName: "long",
      pluginVersion: "1.0.0",
      scope: "repository",
      ownerUserId: "usr_rate_call_id",
      action: "thread.post",
      outcome: "success",
    });
    const audited = await env.DB.prepare(
      "SELECT count(*) AS rows FROM plugin_audit WHERE plugin_id = ?",
    )
      .bind(longest)
      .first<{ rows: number }>();
    expect(audited?.rows).toBe(1);
  });
});
