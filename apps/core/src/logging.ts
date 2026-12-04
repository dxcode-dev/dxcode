import {
  configureSync,
  getConsoleSink,
  getLogger,
  type LogRecord,
} from "@logtape/logtape";

const structuredConsoleFormatter = (record: LogRecord) => [
  {
    ...record.properties,
    timestamp: new Date(record.timestamp).toISOString(),
    level: record.level,
    category: record.category.join("."),
    message:
      typeof record.rawMessage === "string"
        ? record.rawMessage
        : record.message.join(""),
  },
];

configureSync({
  reset: true,
  sinks: {
    console: getConsoleSink({ formatter: structuredConsoleFormatter }),
  },
  loggers: [
    {
      category: ["dx"],
      lowestLevel: "info",
      sinks: ["console"],
    },
    {
      category: ["logtape", "meta"],
      lowestLevel: "error",
      sinks: ["console"],
    },
  ],
});

export const readinessLogger = getLogger(["dx", "readiness"]);
export const offCloudflareLogger = getLogger(["dx", "off-cloudflare"]);
export const transcriptLogger = getLogger(["dx", "transcript"]);
export const claudeCodeLogger = getLogger(["dx", "claude-code"]);
export const builtInSkillsLogger = getLogger([
  "dx",
  "agents",
  "built-in-skills",
]);
export const requestLogger = getLogger(["dx", "http", "request"]);
export const httpErrorLogger = getLogger(["dx", "http", "error"]);
export const authenticationLogger = getLogger(["dx", "auth", "authentication"]);
export const betterAuthLogger = getLogger(["dx", "auth", "better-auth"]);
export const authorizationLogger = getLogger(["dx", "auth", "authorization"]);
export const applicationAuditLogger = getLogger([
  "dx",
  "applications",
  "audit",
]);
export const projectPersistenceLogger = getLogger([
  "dx",
  "persistence",
  "project",
]);
export const threadPersistenceLogger = getLogger([
  "dx",
  "persistence",
  "thread",
]);
export const settingsPersistenceLogger = getLogger([
  "dx",
  "persistence",
  "settings",
]);
export const settingsAuditLogger = getLogger(["dx", "settings", "audit"]);
export const executionWorkspaceLogger = getLogger(["dx", "execution", "e2b"]);
export const threadDaemonLogger = getLogger(["dx", "execution", "dxd"]);
export const orbContainerLogger = getLogger(["dx", "execution", "cloudflare"]);
export const orbProvidersLogger = getLogger(["dx", "execution", "providers"]);
export const workloadIdentityLogger = getLogger([
  "dx",
  "workload-identity",
  "audit",
]);
export const threadChangesLogger = getLogger(["dx", "thread-changes"]);
export const realtimeLogger = getLogger(["dx", "realtime"]);
export const threadSharingLogger = getLogger(["dx", "threads", "sharing"]);
export const threadDeletionLogger = getLogger(["dx", "threads", "deletion"]);
export const notificationLogger = getLogger(["dx", "notifications"]);
export const conversationLogger = getLogger(["dx", "conversations"]);
export const sidebarLayoutLogger = getLogger(["dx", "sidebar-layout"]);
export const threadPaneLayoutLogger = getLogger(["dx", "threads", "layout"]);
export const mcpAppsLogger = getLogger(["dx", "plugins", "mcp-apps"]);
export const pluginSettingsLogger = getLogger(["dx", "plugins", "settings"]);
export const threadDraftLogger = getLogger(["dx", "threads", "draft"]);
export const agentLifecycleLogger = getLogger(["dx", "agent", "lifecycle"]);
export const agentModelLogger = getLogger(["dx", "agent", "model"]);
export const agentToolLogger = getLogger(["dx", "agent", "tool"]);
export const startupObservabilityLogger = getLogger([
  "dx",
  "observability",
  "startup",
]);
export const sourceControlLogger = getLogger(["dx", "source-control"]);
export const traceLogger = getLogger(["dx", "trace"]);
export const dictationLogger = getLogger(["dx", "dictation"]);
export const bugReportLogger = getLogger(["dx", "bug-reports"]);
export const attachmentLogger = getLogger(["dx", "attachments"]);
export const threadStorageLogger = getLogger(["dx", "thread-storage"]);
export const portalLogger = getLogger(["dx", "portals"]);
export const feedbackWidgetLogger = getLogger(["dx", "feedback-widget"]);
export const mailLogger = getLogger(["dx", "mail"]);
export const sourceControlAuditLogger = getLogger([
  "dx",
  "source-control",
  "audit",
]);
export const automationLogger = getLogger(["dx", "automations"]);
export const spaceLogger = getLogger(["dx", "spaces"]);
export const onboardingLogger = getLogger(["dx", "onboarding"]);
