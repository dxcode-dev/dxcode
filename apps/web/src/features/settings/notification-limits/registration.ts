import { Bell } from "lucide-react";
import type { SettingsSectionRegistration } from "../settings-registration.js";
import { WorkspaceNotificationLimitsSettings } from "./notification-limits-settings.js";

export const workspaceNotificationsSettingsSection = {
  id: "workspace-notifications",
  scope: "workspace",
  slug: "notifications",
  group: "interface",
  label: "Notifications",
  title: "Notifications",
  adminOnly: true,
  description:
    "How much the workspace's plugins may call and alert its members.",
  icon: Bell,
  component: WorkspaceNotificationLimitsSettings,
} satisfies SettingsSectionRegistration;
