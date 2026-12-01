import type { WorkspaceNotificationLimitsData } from "@dx/api";
import type { WorkspaceSlug } from "@dx/domain";

/**
 * A workspace's notification limits from memory, for the Storybook
 * stories: the deployment's defaults, the workspace's own, and a save that
 * answers as the server does (or refuses, for the error story).
 */

export const WORKSPACE = "acme" as WorkspaceSlug;

const deployment = {
  urgentPerHour: 10,
  pluginAlertsPerHour: 30,
  phoneTestsPerDay: 5,
  phoneTestIntervalSeconds: 60,
};

const ok = (data: unknown) =>
  Response.json({ status: "success", data }, { status: 200 });

export const installNotificationLimitsApi = (options: {
  readonly urgentPerHour: number | null;
  readonly refuseSave?: boolean;
}) => {
  let overrides: WorkspaceNotificationLimitsData["overrides"] = {
    urgentPerHour: options.urgentPerHour,
    pluginAlertsPerHour: null,
    phoneTestsPerDay: null,
    phoneTestIntervalSeconds: null,
  };
  const state = () => ({
    deployment,
    overrides,
    effective: Object.fromEntries(
      Object.entries(deployment).map(([key, value]) => [
        key,
        overrides[key as keyof typeof overrides] ?? value,
      ]),
    ),
  });
  const original = window.fetch;
  window.fetch = async (input, init) => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
      window.location.origin,
    );
    if (
      url.pathname !==
      `/v1/settings/workspaces/${WORKSPACE}/notification-limits`
    )
      return original(input, init);
    if ((init?.method ?? "GET").toUpperCase() === "PUT") {
      if (options.refuseSave === true)
        return Response.json(
          {
            status: "error",
            data: {
              code: "INVALID_REQUEST",
              message:
                "Each limit is a whole number in its range, or empty for the default.",
              requestId: "req_story",
            },
          },
          { status: 400 },
        );
      overrides = (
        JSON.parse(String(init?.body)) as {
          overrides: WorkspaceNotificationLimitsData["overrides"];
        }
      ).overrides;
    }
    return ok(state());
  };
  return () => {
    window.fetch = original;
  };
};
