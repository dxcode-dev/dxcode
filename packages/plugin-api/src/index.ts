/**
 * The dx plugin API as data: one definition per operation a plugin calls
 * (wiki/plugin-api-design.md). Core's dispatcher, the plugin runtime's
 * `ctx`, the hosts' allowlists, and the install review are derived from it.
 */

export {
  CORE_AUDIT_ACTIONS,
  type CoreAuditAction,
  type OperationAuditAction,
  type OperationAuditActionOf,
  operationAuditAction,
  type PluginAuditAction,
} from "./audit-actions.js";
export {
  DX_EVENT_EMITTER,
  defineEvent,
  PLUGIN_EVENT_NAME,
  PLUGIN_EVENT_NAMES,
  PLUGIN_EVENTS,
  type PluginEventAudience,
  type PluginEventName,
  type PluginEventSpec,
  type PluginEventsAreNotHooks,
  RESERVED_PLUGIN_NAMES,
} from "./events.js";
export { PLUGIN_HOOK_NAMES, type PluginHookName } from "./hook-names.js";
export {
  CONVERSATION_REPLY_REASONS,
  ConversationPlace,
  ConversationReplyEvent,
  type ConversationReplyReason,
  defineHook,
  PLUGIN_HOOKS,
  type PluginHookContext,
  type PluginHookSpec,
  type PluginHooks,
  type PluginHookTimeout,
  pluginHook,
} from "./hooks.js";
export {
  type LimitRefusal,
  limitRefusal,
  PLUGIN_LIMITS,
  type PluginLimit,
  type PluginLimits,
} from "./limits.js";
export {
  DISPATCHER_REFUSALS,
  defineOperation,
  PLUGIN_EXPORT_NAME,
  PLUGIN_REFUSAL_CODES,
  PLUGIN_REFUSAL_STATUS,
  PLUGIN_REFUSALS,
  type PlainRefusal,
  type PluginCallGrant,
  type PluginCallGrants,
  type PluginOperationArgument,
  type PluginOperationAudit,
  type PluginOperationForm,
  type PluginCountedRate,
  type PluginOperationRate,
  type PluginOperationSpec,
  type PluginRefusal,
  type PluginReviewPermission,
  type PluginRuntime,
} from "./operation.js";
export {
  PLUGIN_OPERATIONS,
  type PluginOperation,
  type PluginOperationIn,
  type PluginOperationInput,
  type PluginOperationName,
  type PluginOperationOutput,
  type PluginOperations,
  pluginOperation,
  pluginOperationsIn,
  type WebOperationName,
} from "./operations.js";
export {
  listInWords,
  PLUGIN_PERMISSION_REVIEW,
  type PluginReviewManifest,
} from "./review.js";
export { PluginSettingValue } from "./schemas.js";
