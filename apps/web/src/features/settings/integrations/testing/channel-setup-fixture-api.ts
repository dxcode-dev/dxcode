import type { PluginBundleSettingData } from "@dx/api";
import {
  installNotificationsApi,
  type PhoneStage,
  type SlackStage,
} from "../../channels/testing/channel-fixture-api.js";

/**
 * A channel plugin's setup on Integrations & MCP, from memory, for its
 * Storybook stories: the workspace Acme's Slack install (the same install
 * id as the notifications fixture's), its settings for those who may
 * change it, and the person's channels and phone from that fixture.
 * `admin` says whether the viewer may change the workspace's plugins;
 * the workspace `acme-member` is Acme as a member sees it.
 */

export const SLACK_INSTALL = "plg_00000000-0000-4000-8000-000000000004";

const slack = {
  id: SLACK_INSTALL,
  scope: "workspace",
  name: "slack",
  displayName: "Slack",
  description: "dx in Slack: mention the bot in a channel, or DM it.",
  version: "0.2.0",
  enabled: true,
  source: { type: "zip", label: "slack.zip" },
  integrity: "4".padStart(64, "0"),
  skills: [],
  mcpServers: [],
  localMcpServers: [],
  skipped: [],
  installedAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
  code: {
    apiVersion: 1,
    host: "worker",
    entry: "dev.dxcode/index.js",
    modules: [
      {
        path: "dev.dxcode/index.js",
        bytes: 900,
        integrity: "5".padStart(64, "0"),
      },
    ],
    permissions: {
      hooks: [],
      network: ["slack.com"],
      secrets: [],
      tools: [],
      ai: false,
    },
    channels: [
      {
        kind: "slack",
        title: "Slack",
        address: "account",
        receive: true,
        updates: ["reply"],
      },
    ],
    settings: [
      {
        key: "updates",
        label: "Replies in Slack",
        type: "string",
        required: false,
      },
      {
        key: "channels",
        label: "Channels",
        type: "list",
        required: false,
        places: "slack",
        columns: [
          { key: "project", label: "Project", type: "project" },
          { key: "connect", label: "Slack Connect", type: "boolean" },
        ],
      },
    ],
  },
};

const settings: ReadonlyArray<PluginBundleSettingData> = [
  {
    key: "updates",
    label: "Replies in Slack",
    type: "string",
    required: false,
    default: "summary",
  },
  {
    key: "channels",
    label: "Channels",
    type: "list",
    required: false,
    value: { C1: { project: "prj_7a3c1e2b-4d5f-4a6b-8c9d-000000000002" } },
    columns: [
      {
        key: "project",
        label: "Project",
        type: "project",
        options: [
          { value: "prj_7a3c1e2b-4d5f-4a6b-8c9d-000000000002", label: "api" },
        ],
      },
      { key: "connect", label: "Slack Connect", type: "boolean" },
    ],
    rows: [
      { id: "C1", name: "#infra", private: false, listed: true },
      { id: "C2", name: "#oncall", private: true, listed: true },
    ],
  },
];

const ok = (data: unknown) =>
  Response.json({ status: "success", data }, { status: 200 });

/** Answers the setup cards' reads; the person's channels as `slack` says. */
export const installChannelSetupApi = ({
  phone,
  slack: slackStage,
  admin,
}: {
  readonly phone: PhoneStage;
  readonly slack: SlackStage;
  readonly admin: boolean;
}) => {
  const restoreNotifications = installNotificationsApi(phone, slackStage);
  const inner = window.fetch;
  const settingsReads: Array<string> = [];
  window.fetch = async (input, init) => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
      window.location.origin,
    );
    const declared =
      slackStage !== "no plugin" && slackStage !== "plugin removed";
    // `acme-member` is the same workspace seen by a member, for the grid.
    if (url.pathname === "/v1/settings/workspaces/acme/plugin-bundles")
      return ok({ items: declared ? [slack] : [], canMutate: admin });
    if (url.pathname === "/v1/settings/workspaces/acme-member/plugin-bundles")
      return ok({ items: declared ? [slack] : [], canMutate: false });
    if (url.pathname === "/v1/settings/personal/plugin-bundles")
      return ok({ items: [], canMutate: true });
    if (url.pathname.endsWith(`/plugin-bundles/${SLACK_INSTALL}/settings`)) {
      settingsReads.push(url.pathname);
      return ok({ settings });
    }
    return inner(input, init);
  };
  return Object.assign(
    () => {
      window.fetch = inner;
      if (typeof restoreNotifications === "function") restoreNotifications();
    },
    { settingsReads },
  );
};
