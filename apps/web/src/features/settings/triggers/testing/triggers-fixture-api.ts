import type { WorkspaceSlug } from "@dx/domain";

/**
 * Settings → Triggers' routes from memory, for its Storybook stories: a
 * trigger a person made for a plugin's webhook, and a plugin's own direct
 * trigger with its recent requests. Answers the person's list and the
 * workspace's alike, and New URL on the plugin's own trigger.
 */

export const WORKSPACE = "acme" as WorkspaceSlug;
const now = "2026-11-30T10:00:00.000Z";

const summary = {
  pending: 0,
  inFlight: 0,
  succeeded: 0,
  deadLetter: 0,
  cancelled: 0,
};

/** A trigger a person made for a plugin's webhook. */
const queued = {
  id: "trg_00000000-0000-4000-8000-000000000001",
  pluginId: "plg_00000000-0000-4000-8000-000000000001",
  pluginName: "com.example.build-notifier",
  pluginDisplayName: "Build notifier",
  pluginVersion: "1.0.0",
  source: "webhook",
  sourceLabel: "build-notifier.zip",
  capabilityName: "webhook",
  event: "trigger.received",
  action: "webhook",
  permission: "trigger-delivery",
  idempotent: false,
  status: "active",
  hmacConfigured: false,
  createdAt: now,
  updatedAt: now,
  rotatedAt: now,
  deliverySummary: { ...summary, succeeded: 3 },
  deliveries: [],
};

/** A plugin's own trigger, made with its install, answering each caller. */
export const direct = {
  ...queued,
  id: "trg_00000000-0000-4000-8000-000000000002",
  pluginId: "plg_00000000-0000-4000-8000-000000000002",
  pluginName: "phone-calls",
  pluginDisplayName: "Phone Calls",
  sourceLabel: "phone-calls.zip",
  capabilityName: "calls",
  event: "trigger.request",
  action: "calls",
  deliverySummary: summary,
  deliveryMode: "direct",
  requests: [
    {
      method: "POST",
      path: "/hangup/c_0123456789abcdef",
      status: 200,
      createdAt: "2026-11-30T09:59:40.000Z",
    },
    {
      method: "POST",
      path: "/answer/c_0123456789abcdef",
      status: 200,
      createdAt: "2026-11-30T09:59:10.000Z",
    },
  ],
};

const capability = (trigger: typeof queued) => ({
  pluginId: trigger.pluginId,
  pluginName: trigger.pluginName,
  pluginDisplayName: trigger.pluginDisplayName,
  version: trigger.pluginVersion,
  source: "webhook",
  sourceLabel: trigger.sourceLabel,
  capabilityName: trigger.capabilityName,
  description: "Sends each webhook delivery to the plugin's code.",
  event: trigger.event,
  action: trigger.action,
  permission: "trigger-delivery",
  idempotent: false,
});

const list = {
  items: [direct, queued],
  availableCapabilities: [
    capability(queued),
    { ...capability(direct), deliveryMode: "direct" },
  ],
  webhookContract: {
    timestampHeader: "x-dx-timestamp",
    eventIdHeader: "x-dx-event-id",
    idempotencyKeyHeader: "x-dx-idempotency-key",
    signatureHeader: "x-dx-signature",
    replayWindowSeconds: 300,
    maxPayloadBytes: 65_536,
  },
};

const ok = (data: unknown) =>
  Response.json({ status: "success", data }, { status: 200 });

/** Answers the page's own calls; everything else goes out as usual. */
export const installTriggersApi = () => {
  const original = window.fetch;
  window.fetch = (input, init) => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
      window.location.origin,
    );
    const path = url.pathname;
    if (
      path === "/v1/settings/personal/triggers" ||
      path === `/v1/settings/workspaces/${WORKSPACE}/triggers`
    )
      return Promise.resolve(ok(list));
    if (path.endsWith("/environment-variables"))
      return Promise.resolve(
        ok({ items: [], precedence: ["personal", "project", "workspace"] }),
      );
    if (path.endsWith(`/${direct.id}/rotate`))
      return Promise.resolve(
        ok({
          trigger: direct,
          capability: {
            capabilityUrl: `https://dx.example/api/triggers/${direct.id}/dxt_${"A".repeat(43)}`,
            token: `dxt_${"A".repeat(43)}`,
          },
        }),
      );
    return original(input, init);
  };
  return () => {
    window.fetch = original;
  };
};
