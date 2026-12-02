import type { PluginReviewPermission } from "./operation.js";
import type { PluginOperation } from "./operations.js";

/** "a", "a and b", "a, b, and c". */
export const listInWords = (items: ReadonlyArray<string>) =>
  items.length <= 2
    ? items.join(" and ")
    : `${items.slice(0, -1).join(", ")}, and ${items.at(-1)}`;

/** The parts of a manifest an operation's review sentence reads. */
export interface PluginReviewManifest {
  readonly permissions: {
    readonly network: ReadonlyArray<string>;
    readonly secrets: ReadonlyArray<string>;
    readonly tools: ReadonlyArray<string>;
    readonly models?: ReadonlyArray<string> | undefined;
    readonly plugins?: ReadonlyArray<string> | undefined;
  };
  readonly agentModes?: ReadonlyArray<{ readonly label: string }> | undefined;
}

interface PermissionReview {
  /** The install review's sentence, for a manifest that grants it. */
  readonly install: (manifest: PluginReviewManifest) => string;
  /**
   * The update review's sentence for one value an update adds or drops,
   * when the permission diff names this permission's values one by one.
   */
  readonly change?: (value: string) => string;
}

/**
 * What each permission lets a plugin's operations do, as the sentence a
 * person reads before installing or updating it: "Calls api.linear.app",
 * never "Permission: network". Each operation names its permission in
 * `PLUGIN_OPERATIONS`, so a new operation under a permission is
 * already covered by its sentence.
 */
export const PLUGIN_PERMISSION_REVIEW = {
  network: {
    install: ({ permissions }) =>
      `Calls ${listInWords(permissions.network.map((host) => (host.startsWith("*.") ? `any address under ${host.slice(2)}` : host)))}`,
    change: (value) => `Calls ${value}`,
  },
  secrets: {
    install: ({ permissions }) =>
      `Uses your ${permissions.secrets.length === 1 ? "secret" : "secrets"} ${listInWords(permissions.secrets)}`,
    change: (value) => `Uses your secret ${value}`,
  },
  tools: {
    install: ({ permissions }) =>
      `Uses dx's ${listInWords(permissions.tools)} tools`,
    change: (value) => `Uses dx's ${value} tool`,
  },
  ai: {
    install: ({ permissions }) =>
      (permissions.models ?? []).length === 0
        ? "Asks the Thread's model questions"
        : `Asks models questions: the Thread's model, or ${listInWords(permissions.models ?? [])}`,
    change: () => "Asks the Thread's model questions",
  },
  agents: {
    install: ({ agentModes }) =>
      `Runs its own agents as Threads, on your model connections${
        (agentModes ?? []).length === 0
          ? ""
          : `, in ${listInWords((agentModes ?? []).map(({ label }) => label))} mode`
      }`,
    change: (value) => value,
  },
  "threads:create": { install: () => "Starts Threads as you" },
  "threads:read": { install: () => "Reads Threads you can open" },
  "threads:post": { install: () => "Posts messages into Threads" },
  shell: {
    install: () => "Runs commands in each Thread's Orb, as you",
    change: () => "Runs commands in each Thread's Orb, as you",
  },
  notifications: {
    install: () =>
      "Notifies people about Threads, and may ask them to acknowledge an alert by phone, push, email, or in dx: your workspace's members for a workspace install, you for your own",
  },
  "ui:prompt": { install: () => "Asks you questions above the message box" },
  "ui:notify": { install: () => "Shows notifications" },
  "ui:quick-action": { install: () => "Adds buttons above the message box" },
  plugins: {
    install: ({ permissions }) =>
      `Calls the ${listInWords(permissions.plugins ?? [])} ${(permissions.plugins ?? []).length === 1 ? "plugin" : "plugins"}`,
    change: (value) => `Calls the ${value} plugin`,
  },
} as const satisfies Record<PluginReviewPermission, PermissionReview>;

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
