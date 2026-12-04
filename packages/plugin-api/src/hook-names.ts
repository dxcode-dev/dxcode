/**
 * Every hook's name, in the manifest's order, with no schema: what a
 * manifest check needs, cheap to import anywhere (the web app's first load
 * reads it through `@dx/domain`). `PLUGIN_HOOKS` in `hooks.ts` defines each
 * one and fails to compile when the two disagree.
 */
export const PLUGIN_HOOK_NAMES = [
  "session.start",
  "agent.start",
  "agent.end",
  "tool.call",
  "tool.result",
  "trigger.received",
  "changes.prompt",
  "job.run",
  "listener.event",
  "timer.fired",
  "trigger.request",
  "notification.deliver",
  "notification.withdraw",
  "account.link",
  "account.unlinked",
  "conversation.reply",
  "conversation.places",
  "ask.answered",
  "ask.deadline",
  "ask.expired",
  "notification.outcome",
] as const;

export type PluginHookName = (typeof PLUGIN_HOOK_NAMES)[number];
