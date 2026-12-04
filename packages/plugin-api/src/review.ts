import type { PluginReviewPermission } from "./operation.js";
import { PLUGIN_OPERATIONS, type PluginOperation } from "./operations.js";
import type { PluginOperationReview } from "./sentences.js";

export { listInWords, type PluginReviewManifest } from "./sentences.js";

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

/** The first operation's sentence under each permission, in table order. */
const sentenceOf = (
  permission: PluginReviewPermission,
): PluginOperationReview => {
  const operation = Object.values(PLUGIN_OPERATIONS).find(
    (candidate) =>
      (candidate as { readonly permission?: string }).permission === permission,
  );
  if (operation === undefined)
    throw new Error(`No operation is under the permission ${permission}.`);
  return operation.review;
};

/**
 * What each permission lets a plugin's operations do, as the sentence a
 * person reads before installing or updating it, taken from the operations
 * under it in `PLUGIN_OPERATIONS`.
 */
export const PLUGIN_PERMISSION_REVIEW = Object.fromEntries(
  (
    [
      "network",
      "secrets",
      "tools",
      "ai",
      "agents",
      "threads:create",
      "threads:read",
      "threads:post",
      "shell",
      "notifications",
      "ui:prompt",
      "ui:notify",
      "ui:quick-action",
      "plugins",
      "events",
    ] as const
  ).map((permission) => [
    permission,
    {
      install: sentenceOf(permission),
      ...(CHANGE[permission] === undefined
        ? {}
        : { change: CHANGE[permission] }),
    },
  ]),
) as {
  readonly [Permission in PluginReviewPermission]: Permission extends keyof typeof CHANGE
    ? Required<PermissionReview>
    : PermissionReview;
};

type PermissionOf<Operation> = Operation extends {
  readonly permission: infer Permission;
}
  ? Permission
  : never;
/** Fails to compile when a permission's sentence covers no operation. */
type EveryPermissionCovers<Uncovered extends never> = Uncovered;
export type PluginReviewCoverage = EveryPermissionCovers<
  Exclude<PluginReviewPermission, PermissionOf<PluginOperation>>
>;
