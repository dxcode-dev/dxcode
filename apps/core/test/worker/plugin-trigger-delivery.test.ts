import {
  env,
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { actingUserOf } from "../../src/plugins/services/installs.js";
import { actingInstallOf } from "../../src/plugins/services/requests.js";
import {
  findCodePluginTriggerInstall,
  listCodePluginTriggerCapabilities,
} from "../../src/plugins/worker-host/triggers.js";
import { triggerDeliveryBackoffMs } from "../../src/settings/triggers/durable-object.js";
import {
  pluginTriggerOwner,
  setupPluginTrigger,
} from "./plugin-trigger-fixture.js";

const setup = (idempotent = true) => setupPluginTrigger({ idempotent });

const enqueue = (
  stub: DurableObjectStub,
  triggerId: string,
  eventId: string,
  idempotencyKey = eventId,
) =>
  stub.fetch("https://trigger.invalid/enqueue", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      triggerId,
      eventId,
      idempotencyKey,
      payload: { accepted: true },
    }),
  });

const status = async (stub: DurableObjectStub) =>
  (await (await stub.fetch("https://trigger.invalid/status")).json()) as {
    deliverySummary: Record<string, number>;
    deliveries: Array<{
      id: string;
      status: string;
      attempts: number;
      failureCode?: string;
    }>;
  };

const seedDelivery = (
  stub: DurableObjectStub,
  triggerId: string,
  options: {
    readonly status?: "pending" | "in-flight";
    readonly attempts?: number;
    readonly leaseToken?: string;
    readonly leaseExpiresAt?: number;
    readonly idempotent?: boolean;
  } = {},
) => {
  const deliveryId = `tdl_${crypto.randomUUID()}`;
  const now = Date.now();
  return runInDurableObject(stub, async (_instance, state) => {
    state.storage.sql.exec(
      "INSERT OR IGNORE INTO trigger_metadata (trigger_id) VALUES (?)",
      triggerId,
    );
    state.storage.sql.exec(
      `INSERT INTO trigger_delivery (
         id, event_id, idempotency_key, payload_json, status, attempts,
         idempotent, available_at, lease_token, lease_expires_at,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      deliveryId,
      `event-${deliveryId}`,
      `intent-${deliveryId}`,
      // The fixture's handler throws for this data: the delivery fails.
      JSON.stringify({ fail: true }),
      options.status ?? "pending",
      options.attempts ?? 0,
      options.idempotent === false ? 0 : 1,
      now,
      options.leaseToken ?? null,
      options.leaseExpiresAt ?? null,
      now,
      now,
    );
    await state.storage.setAlarm(Date.now() + 60_000);
  }).then(() => deliveryId);
};

const deferDeliveryAlarm = (stub: DurableObjectStub) =>
  runInDurableObject(stub, async (_instance, state) => {
    const availableAt = Date.now() + 60_000;
    await state.storage.deleteAlarm();
    state.storage.sql.exec(
      "UPDATE trigger_delivery SET available_at = ? WHERE status = 'pending'",
      availableAt,
    );
    await state.storage.setAlarm(availableAt);
  });

const makeDue = (stub: DurableObjectStub) =>
  runInDurableObject(stub, async (_instance, state) => {
    state.storage.sql.exec(
      "UPDATE trigger_delivery SET available_at = 0 WHERE status = 'pending'",
    );
    await state.storage.setAlarm(Date.now() + 60_000);
  });

describe("plugin trigger durable delivery", () => {
  it("deduplicates either upstream identity and enforces the per-minute quota", async () => {
    const { triggerId, stub } = await setup();
    // Each accepted event sets the alarm for now, so the object may deliver
    // some before deferDeliveryAlarm runs; a slow machine delivers more. Let
    // a delivery already started finish here, not in the next test.
    onTestFinished(async () => {
      await deferDeliveryAlarm(stub);
      await vi.waitFor(
        async () =>
          expect((await status(stub)).deliverySummary.inFlight).toBe(0),
        { timeout: 20_000, interval: 50 },
      );
    });
    const first = await enqueue(stub, triggerId, "event-1", "intent-1");
    expect(first.status).toBe(202);
    const firstBody = await first.json<{ id: string }>();
    await deferDeliveryAlarm(stub);
    for (const [eventId, key] of [
      ["event-1", "intent-1"],
      ["event-2", "intent-1"],
      ["event-1", "intent-2"],
    ]) {
      const duplicate = await enqueue(stub, triggerId, eventId, key);
      expect(duplicate.status).toBe(200);
      await expect(duplicate.json()).resolves.toMatchObject({
        id: firstBody.id,
        duplicate: true,
      });
    }
    const accepted = await Promise.all(
      Array.from({ length: 59 }, (_, index) =>
        enqueue(stub, triggerId, `event-${index + 2}`, `intent-${index + 2}`),
      ),
    );
    for (const response of accepted) expect(response.status).toBe(202);
    await deferDeliveryAlarm(stub);
    expect(
      (await enqueue(stub, triggerId, "event-61", "intent-61")).status,
    ).toBe(429);
    // Every accepted event is kept once, delivered yet or not: the quota
    // counts the minute's events, whatever their status.
    const { deliverySummary } = await status(stub);
    expect(
      Object.values(deliverySummary).reduce((sum, count) => sum + count, 0),
    ).toBe(60);
    expect(deliverySummary.deadLetter + deliverySummary.cancelled).toBe(0);
  });

  it("recovers an expired lease after eviction without losing the attempt", async () => {
    const { triggerId, stub } = await setup();
    await seedDelivery(stub, triggerId, {
      status: "in-flight",
      attempts: 1,
      leaseToken: "abandoned-lease",
      leaseExpiresAt: 0,
    });
    await evictDurableObject(stub);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await status(stub)).deliveries[0]).toMatchObject({
      status: "pending",
      attempts: 2,
      failureCode: "execution-unavailable",
    });
  });

  it("backs off deterministically, dead-letters, and guards manual retry", async () => {
    const { triggerId, stub } = await setup();
    await seedDelivery(stub, triggerId);
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      await makeDue(stub);
      expect(await runDurableObjectAlarm(stub)).toBe(true);
    }
    const [deadLetter] = (await status(stub)).deliveries;
    if (deadLetter === undefined) throw new Error("delivery not found");
    expect(deadLetter).toMatchObject({
      status: "dead-letter",
      attempts: 6,
      failureCode: "execution-unavailable",
    });
    const firstBackoff = triggerDeliveryBackoffMs(deadLetter.id, 1);
    const secondBackoff = triggerDeliveryBackoffMs(deadLetter.id, 2);
    const cappedBackoff = triggerDeliveryBackoffMs(deadLetter.id, 20);
    expect(firstBackoff).toBe(triggerDeliveryBackoffMs(deadLetter.id, 1));
    expect(firstBackoff).toBeGreaterThanOrEqual(800);
    expect(firstBackoff).toBeLessThanOrEqual(1_200);
    expect(secondBackoff).toBeGreaterThanOrEqual(1_600);
    expect(secondBackoff).toBeLessThanOrEqual(2_400);
    expect(cappedBackoff).toBeGreaterThanOrEqual(240_000);
    expect(cappedBackoff).toBeLessThanOrEqual(300_000);
    const retried = await stub.fetch("https://trigger.invalid/retry", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deliveryId: deadLetter.id }),
    });
    expect(retried.status).toBe(200);
    const retriedStatus = (await retried.json()) as Awaited<
      ReturnType<typeof status>
    >;
    expect(retriedStatus.deliveries[0]).toMatchObject({
      status: "pending",
      attempts: 0,
    });

    const nonIdempotent = await setup(false);
    await seedDelivery(nonIdempotent.stub, nonIdempotent.triggerId, {
      idempotent: false,
    });
    expect(await runDurableObjectAlarm(nonIdempotent.stub)).toBe(true);
    const [terminal] = (await status(nonIdempotent.stub)).deliveries;
    if (terminal === undefined) throw new Error("delivery not found");
    expect(terminal).toMatchObject({ status: "dead-letter", attempts: 1 });
    expect(
      (
        await nonIdempotent.stub.fetch("https://trigger.invalid/retry", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ deliveryId: terminal.id }),
        })
      ).status,
    ).toBe(409);
  });

  it("keeps in-flight state honest across pause and schedules on resume", async () => {
    const { triggerId, stub } = await setup();
    await enqueue(stub, triggerId, "pause-event");
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        `UPDATE trigger_delivery
            SET status = 'in-flight', attempts = 1,
                lease_token = 'active-lease', lease_expires_at = ?`,
        Date.now() + 30_000,
      );
    });
    await env.DB.prepare(
      "UPDATE plugin_trigger SET status = 'paused' WHERE id = ?",
    )
      .bind(triggerId)
      .run();
    expect(
      (
        await stub.fetch("https://trigger.invalid/control", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ operation: "pause" }),
        })
      ).status,
    ).toBe(200);
    expect((await status(stub)).deliverySummary.inFlight).toBe(1);
    await env.DB.prepare(
      "UPDATE plugin_trigger SET status = 'active' WHERE id = ?",
    )
      .bind(triggerId)
      .run();
    await stub.fetch("https://trigger.invalid/control", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ operation: "resume" }),
    });
    await runInDurableObject(stub, async (_instance, state) => {
      expect(await state.storage.getAlarm()).not.toBeNull();
    });
  });

  it("cancels queued work after revoke or plugin disable", async () => {
    const revoked = await setup();
    // Queued with its alarm a minute out, so it is still queued at revoke.
    await seedDelivery(revoked.stub, revoked.triggerId);
    await revoked.stub.fetch("https://trigger.invalid/control", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ operation: "revoke" }),
    });
    expect((await status(revoked.stub)).deliverySummary.cancelled).toBe(1);

    const disabled = await setup();
    await seedDelivery(disabled.stub, disabled.triggerId);
    await env.DB.prepare("UPDATE trusted_plugin SET enabled = 0 WHERE id = ?")
      .bind(disabled.pluginId)
      .run();
    expect(await runDurableObjectAlarm(disabled.stub)).toBe(true);
    expect((await status(disabled.stub)).deliveries[0]).toMatchObject({
      status: "cancelled",
      failureCode: "plugin-disabled",
    });

    const policyRestricted = await setupPluginTrigger({
      hmacReference: {
        version: 1,
        kind: "environment-variable",
        id: "plugin-trigger-policy-secret",
      },
    });
    await seedDelivery(policyRestricted.stub, policyRestricted.triggerId);
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)",
      ).bind(
        "plugin-trigger-policy-workspace",
        "Trigger policy workspace",
        "trigger-policy",
        1,
      ),
      env.DB.prepare(
        "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'owner', ?)",
      ).bind(
        "plugin-trigger-policy-membership",
        "plugin-trigger-policy-workspace",
        "plugin-trigger-owner",
        1,
      ),
      env.DB.prepare(
        "UPDATE workspace_policy SET allow_personal_secret_overrides = 0 WHERE workspace_id = ?",
      ).bind("plugin-trigger-policy-workspace"),
    ]);
    expect(await runDurableObjectAlarm(policyRestricted.stub)).toBe(true);
    expect((await status(policyRestricted.stub)).deliveries[0]).toMatchObject({
      status: "cancelled",
      failureCode: "plugin-disabled",
    });
  });

  it("retains queued payloads and backs off when authorization storage is unavailable", async () => {
    const { triggerId, stub } = await setup();
    const deliveryId = await seedDelivery(stub, triggerId);
    await env.DB.prepare(
      "ALTER TABLE plugin_trigger RENAME TO plugin_trigger_unavailable",
    ).run();

    try {
      expect((await enqueue(stub, triggerId, "unavailable-event")).status).toBe(
        503,
      );
      expect(
        (
          await stub.fetch("https://trigger.invalid/retry", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ deliveryId }),
          })
        ).status,
      ).toBe(503);
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      expect((await status(stub)).deliveries[0]).toMatchObject({
        id: deliveryId,
        status: "pending",
        attempts: 0,
      });
      await runInDurableObject(stub, async (_instance, state) => {
        const row = state.storage.sql
          .exec<{ payload_json: string | null }>(
            "SELECT payload_json FROM trigger_delivery WHERE id = ?",
            deliveryId,
          )
          .one();
        expect(row.payload_json).not.toBeNull();
        const alarm = await state.storage.getAlarm();
        expect(alarm).not.toBeNull();
        expect(alarm as number).toBeGreaterThan(Date.now());
        expect(alarm as number).toBeLessThanOrEqual(Date.now() + 30_000);
      });
    } finally {
      await env.DB.prepare(
        "ALTER TABLE plugin_trigger_unavailable RENAME TO plugin_trigger",
      ).run();
    }
  });

  it("refuses a former member's trigger for the workspace's plugin, with a log line and an audit row", async () => {
    const workspaceId = `ws-trigger-${crypto.randomUUID().slice(0, 8)}`;
    const { triggerId, stub, pluginId, membershipId } =
      await setupPluginTrigger({ workspaceId });
    // While a member, the delivery runs the workspace's plugin.
    const accepted = await enqueue(stub, triggerId, "member-event");
    expect(accepted.status).toBe(202);
    await runDurableObjectAlarm(stub);
    let delivered = (await status(stub)).deliveries[0];
    for (
      let wait = 0;
      wait < 100 && delivered?.status !== "succeeded";
      wait++
    ) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      await runDurableObjectAlarm(stub);
      delivered = (await status(stub)).deliveries[0];
    }
    expect(delivered).toMatchObject({ status: "succeeded" });
    expect(
      await listCodePluginTriggerCapabilities(env.DB, pluginTriggerOwner),
    ).toEqual(expect.arrayContaining([expect.objectContaining({ pluginId })]));

    // Removed from the workspace: the same trigger reaches nothing.
    await env.DB.prepare("DELETE FROM member WHERE id = ?")
      .bind(membershipId)
      .run();
    const refused = await enqueue(stub, triggerId, "former-member-event");
    expect(refused.status).toBe(403);
    await expect(refused.json()).resolves.toMatchObject({
      code: "plugin-disabled",
    });
    expect(
      await findCodePluginTriggerInstall(env.DB, pluginId, pluginTriggerOwner),
    ).toBeUndefined();
    expect(
      (await listCodePluginTriggerCapabilities(env.DB, pluginTriggerOwner)).map(
        (capability) => capability.pluginId,
      ),
    ).not.toContain(pluginId);
    const audit = await env.DB.prepare(
      `SELECT action, outcome FROM plugin_trigger_audit
        WHERE trigger_id = ? AND outcome = 'rejected'`,
    )
      .bind(triggerId)
      .all<{ action: string; outcome: string }>();
    expect(audit.results).toEqual([
      { action: "plugin_trigger.delivery_refused", outcome: "rejected" },
    ]);
    // Posting again is refused too, without another audit row this minute.
    const again = await enqueue(stub, triggerId, "former-member-again");
    expect(again.status).toBe(403);
    const audited = await env.DB.prepare(
      `SELECT COUNT(*) AS rows FROM plugin_trigger_audit
        WHERE trigger_id = ? AND action = 'plugin_trigger.delivery_refused'`,
    )
      .bind(triggerId)
      .first<{ rows: number }>();
    expect(audited?.rows).toBe(1);
  });

  it("runs a member's trigger for a workspace install as the installer, never the trigger owner", async () => {
    const workspaceId = `ws-trigger-${crypto.randomUUID().slice(0, 8)}`;
    const installerUserId = `admin-${crypto.randomUUID().slice(0, 8)}`;
    const { pluginId } = await setupPluginTrigger({
      workspaceId,
      installerUserId,
    });
    const install = await findCodePluginTriggerInstall(
      env.DB,
      pluginId,
      pluginTriggerOwner,
    );
    expect(install).toMatchObject({
      scope: "workspace",
      installedByUserId: installerUserId,
    });
    if (install === undefined) throw new Error("The install is missing.");
    // Install actions a delivery takes (ctx.threads.open, ctx.identity)
    // act as the installer: the member who owns the trigger does not take
    // them over.
    const acting = actingInstallOf(install);
    expect(acting === undefined ? undefined : actingUserOf(acting)).toBe(
      installerUserId,
    );
    // A workspace install with no installer acts as nobody, never as the
    // caller.
    const { installedByUserId: _installer, ...unowned } = install;
    const orphan = actingInstallOf(unowned);
    expect(orphan === undefined ? "none" : actingUserOf(orphan)).toBe(
      undefined,
    );
  });

  // #2422: whoever holds a URL decides how many deliveries run, and audit
  // rows are permanent, so deliveries write at most one row a minute per
  // trigger and outcome.
  it("audits a burst of deliveries with one row a minute, however many run", async () => {
    const { triggerId, stub } = await setup();
    for (const eventId of ["burst-1", "burst-2", "burst-3", "burst-4"]) {
      const accepted = await enqueue(stub, triggerId, eventId);
      expect(accepted.status).toBe(202);
    }
    await vi.waitFor(
      async () => {
        await makeDue(stub);
        await runDurableObjectAlarm(stub);
        expect((await status(stub)).deliverySummary.succeeded).toBe(4);
      },
      { timeout: 20_000, interval: 50 },
    );
    const audited = await env.DB.prepare(
      `SELECT COUNT(*) AS rows FROM plugin_trigger_audit
        WHERE trigger_id = ? AND action = 'plugin_trigger.delivery_succeeded'`,
    )
      .bind(triggerId)
      .first<{ rows: number }>();
    expect(audited?.rows).toBe(1);
  });

  // The cap is one row a minute, not one row ever: a row means "at least
  // one delivery with this outcome in this minute".
  it("writes another audit row for a delivery after the minute, and none for a second in the same minute", async () => {
    const { triggerId, stub } = await setup();
    const rows = async () =>
      (
        await env.DB.prepare(
          `SELECT COUNT(*) AS rows FROM plugin_trigger_audit
            WHERE trigger_id = ? AND action = 'plugin_trigger.delivery_succeeded'`,
        )
          .bind(triggerId)
          .first<{ rows: number }>()
      )?.rows;
    // A row from two minutes ago, as an earlier delivery wrote it.
    await env.DB.prepare(
      `INSERT INTO plugin_trigger_audit (
         audit_id, trigger_id, owner_user_id, action, outcome, request_id,
         created_at
       ) VALUES (?, ?, ?, 'plugin_trigger.delivery_succeeded', 'success', ?, ?)`,
    )
      .bind(
        `taud_${crypto.randomUUID()}`,
        triggerId,
        pluginTriggerOwner,
        "earlier-delivery",
        new Date(Date.now() - 120_000).toISOString(),
      )
      .run();
    expect(await rows()).toBe(1);
    const deliver = async (eventId: string, succeeded: number) => {
      expect((await enqueue(stub, triggerId, eventId)).status).toBe(202);
      await vi.waitFor(
        async () => {
          await makeDue(stub);
          await runDurableObjectAlarm(stub);
          expect((await status(stub)).deliverySummary.succeeded).toBe(
            succeeded,
          );
        },
        { timeout: 20_000, interval: 50 },
      );
    };
    await deliver("after-the-minute", 1);
    expect(await rows()).toBe(2);
    await deliver("same-minute", 2);
    expect(await rows()).toBe(2);
  });
});
