import type { PluginHookName } from "./hook-names.js";

/**
 * What each hook does, as the install review says it, and the review line
 * that already covers it (`reviewedWith`), apart from the hook table
 * (`hooks.ts`), which takes them from here. The web app reads these, as
 * `@dxcode/plugin-api/hook-reviews`, without the table's payload schemas
 * and the limits their descriptions state, so its first load carries none
 * of them. Example: "Runs when a Thread starts" for `thread.created`.
 */
export const PLUGIN_HOOK_REVIEWS = {
  "session.start": { review: "Runs when a Thread starts" },
  "agent.start": { review: "Runs before each agent turn" },
  "agent.end": { review: "Runs after each agent turn" },
  "tool.call": {
    review: "Sees each tool call before it runs, and can stop it",
  },
  "tool.result": { review: "Sees what each tool call returns" },
  "trigger.received": {
    review: "Runs when one of its web addresses receives a request",
  },
  "changes.prompt": {
    review: "Can change the prompt Changes sends to the agent",
  },
  "job.run": { review: "Runs on its schedules" },
  "timer.fired": { review: "Runs when its own timers are due" },
  "listener.event": { review: "Hears each message its listeners receive" },
  "trigger.request": { review: "Answers requests to its URLs on the internet" },
  "notification.deliver": {
    review: "Delivers dx's notifications on the channels it provides",
  },
  "notification.withdraw": {
    review:
      "Stops a delivery on its channel once nobody needs an answer from it",
    reviewedWith: "channel",
  },
  "account.link": {
    review: "Signs people in to link their account on its channel",
    reviewedWith: "channel",
  },
  "account.unlinked": {
    review: "Hears when someone removes the account they linked",
    reviewedWith: "channel",
  },
  "conversation.reply": {
    review: "Posts the agent's replies to the conversations it brings in",
    reviewedWith: "channel",
  },
  "conversation.places": {
    review: "Lists the conversations it is in, so Settings can set each one up",
    reviewedWith: "channel",
  },
  "ask.answered": {
    review: "Hears when someone acknowledges one of its alerts",
    reviewedWith: "notifications",
  },
  "ask.deadline": {
    review: "Hears when nobody acknowledged one of its alerts in time",
    reviewedWith: "notifications",
  },
  "ask.expired": {
    review: "Hears when one of its alerts was never acknowledged",
    reviewedWith: "notifications",
  },
  "notification.outcome": {
    review: "Hears how each call or message about its alerts ended",
    reviewedWith: "notifications",
  },
} as const satisfies Readonly<
  Record<
    PluginHookName,
    {
      readonly review: string;
      readonly reviewedWith?: "notifications" | "channel";
    }
  >
>;
