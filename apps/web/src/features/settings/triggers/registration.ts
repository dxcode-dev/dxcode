import { Webhook } from "lucide-react";
import type { SettingsSectionRegistration } from "../settings-registration.js";
import { PluginTriggersSettings } from "./triggers-settings.js";

const common = {
  slug: "triggers",
  group: "library",
  label: "Triggers",
  title: "Triggers",
  icon: Webhook,
  component: PluginTriggersSettings,
} as const;

export const personalPluginTriggersSettingsSection = {
  ...common,
  id: "personal-triggers",
  scope: "personal",
  description: "Webhook URLs that send deliveries to your plugins' code.",
} satisfies SettingsSectionRegistration;

export const workspacePluginTriggersSettingsSection = {
  ...common,
  id: "workspace-triggers",
  scope: "workspace",
  adminOnly: true,
  description:
    "Webhook URLs for the workspace's plugins, which its admins manage.",
} satisfies SettingsSectionRegistration;
