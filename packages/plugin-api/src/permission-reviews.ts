import type { PluginReviewPermission } from "./operation.js";
import { type PluginOperationReview, REVIEW } from "./sentences.js";

export {
  listInWords,
  type PluginOperationReview,
  type PluginReviewManifest,
} from "./sentences.js";

/**
 * What each permission lets a plugin's operations do, as the sentence a
 * person reads before installing or updating it, apart from the operation
 * table (`operations.ts`), which names the same sentences as its operations'
 * `review`. The web app reads these, as `@dxcode/plugin-api/permission-reviews`,
 * without the table's input and output schemas, so a screen that shows an
 * install review carries none of them. Example: "Calls api.linear.app" for
 * `network`. `review.test.ts` checks each matches the first operation under
 * its permission.
 */

interface PermissionReview {
  /** The install review's sentence, for a manifest that grants it. */
  readonly install: PluginOperationReview;
  /**
   * The update review's sentence for one value an update adds or drops,
   * when the permission diff names this permission's values one by one.
   */
  readonly change?: (value: string) => string;
}

/** The update review's sentences, for the permissions it lists by value. */
const CHANGE: Partial<
  Record<PluginReviewPermission, (value: string) => string>
> = {
  network: (value) => `Calls ${value}`,
  secrets: (value) => `Uses your secret ${value}`,
  tools: (value) => `Uses dx's ${value} tool`,
  ai: () => "Asks the Thread's model questions",
  agents: (value) => value,
  shell: () => "Runs commands in each Thread's Orb, as you",
  plugins: (value) => `Calls the ${value} plugin`,
  events: (value) => `Tells your other plugins about ${value}`,
};

/** The install review's sentence under each permission. */
const INSTALL = {
  network: REVIEW.network,
  secrets: REVIEW.secrets,
  tools: REVIEW.tools,
  ai: REVIEW.ai,
  agents: REVIEW.agents,
  "threads:create": REVIEW.threadsCreate,
  "threads:read": REVIEW.threadsRead,
  "threads:post": REVIEW.threadsPost,
  shell: REVIEW.shell,
  notifications: REVIEW.notifications,
  "ui:prompt": REVIEW.prompt,
  "ui:notify": REVIEW.notify,
  "ui:quick-action": REVIEW.quickActions,
  plugins: REVIEW.plugins,
  events: REVIEW.events,
  files: REVIEW.files,
  "files:uploads": REVIEW.fileUploads,
} as const satisfies Record<PluginReviewPermission, PluginOperationReview>;

export const PLUGIN_PERMISSION_REVIEW = Object.fromEntries(
  Object.entries(INSTALL).map(([permission, install]) => [
    permission,
    {
      install,
      ...(CHANGE[permission as PluginReviewPermission] === undefined
        ? {}
        : { change: CHANGE[permission as PluginReviewPermission] }),
    },
  ]),
) as {
  readonly [Permission in PluginReviewPermission]: Permission extends keyof typeof CHANGE
    ? Required<PermissionReview>
    : PermissionReview;
};

/** What `conversations.receive` lets a plugin do, as the install review says it. */
export const CONVERSATIONS_RECEIVE_REVIEW: PluginOperationReview =
  REVIEW.conversations;
