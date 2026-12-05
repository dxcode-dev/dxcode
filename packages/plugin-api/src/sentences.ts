/**
 * What each operation lets a plugin do, as the install review says it:
 * "Calls api.linear.app", never "Permission: network". Every operation in
 * the table names one of these as its `review`; the operations under one
 * permission share theirs, so the install review shows one line for it.
 */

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
    /** Secrets the install holds itself, by name. */
    readonly secretSources?:
      | Readonly<Record<string, "install" | "admin">>
      | undefined;
    readonly tools: ReadonlyArray<string>;
    readonly models?: ReadonlyArray<string> | undefined;
    readonly plugins?: ReadonlyArray<string> | undefined;
  };
  /** The events it declares, which `events.emit` sends. */
  readonly events?:
    | ReadonlyArray<{ readonly name: string; readonly description: string }>
    | undefined;
  readonly agentModes?: ReadonlyArray<{ readonly label: string }> | undefined;
}

/** An operation's review sentence, for the manifest that grants it. */
export type PluginOperationReview = (manifest: PluginReviewManifest) => string;

const sentence =
  (text: string): PluginOperationReview =>
  () =>
    text;

/**
 * The sentences the install review shows for a granted permission, and the
 * ones the reference states for what every install may do.
 */
export const REVIEW = {
  network: (({ permissions }) =>
    `Calls ${listInWords(permissions.network.map((host) => (host.startsWith("*.") ? `any address under ${host.slice(2)}` : host)))}`) as PluginOperationReview,
  secrets: (({ permissions }) => {
    const sources = permissions.secretSources ?? {};
    const from = (source: "install" | "admin" | undefined) =>
      permissions.secrets.filter((name) =>
        source === undefined
          ? !Object.hasOwn(sources, name)
          : Object.hasOwn(sources, name) && sources[name] === source,
      );
    const plural = (names: ReadonlyArray<string>) =>
      names.length === 1 ? "secret" : "secrets";
    const yours = from(undefined);
    const kept = from("install");
    const entered = from("admin");
    return [
      yours.length === 0
        ? undefined
        : `Uses your ${plural(yours)} ${listInWords(yours)}`,
      kept.length === 0
        ? undefined
        : `Keeps its own ${plural(kept)} ${listInWords(kept)}, which no Thread's commands receive`,
      entered.length === 0
        ? undefined
        : `Uses the ${plural(entered)} ${listInWords(entered)} that an admin enters on its card, which no Thread's commands receive`,
    ]
      .filter((part) => part !== undefined)
      .join("; ");
  }) as PluginOperationReview,
  tools: (({ permissions }) =>
    `Uses dx's ${listInWords(permissions.tools)} tools`) as PluginOperationReview,
  ai: (({ permissions }) =>
    (permissions.models ?? []).length === 0
      ? "Asks the Thread's model questions"
      : `Asks models questions: the Thread's model, or ${listInWords(permissions.models ?? [])}`) as PluginOperationReview,
  agents: (({ agentModes }) =>
    `Runs its own agents as Threads, on your model connections${
      (agentModes ?? []).length === 0
        ? ""
        : `, in ${listInWords((agentModes ?? []).map(({ label }) => label))} mode`
    }`) as PluginOperationReview,
  threadsCreate: sentence("Starts Threads as you"),
  threadsRead: sentence("Reads Threads you can open"),
  threadsPost: sentence("Posts messages into Threads"),
  shell: sentence("Runs commands in each Thread's Orb, as you"),
  notifications: sentence(
    "Notifies people about Threads, and may ask them to acknowledge an alert by phone, push, email, or in dx: your workspace's members for a workspace install, you for your own",
  ),
  prompt: sentence("Asks you questions above the message box"),
  notify: sentence("Shows notifications"),
  quickActions: sentence("Adds buttons above the message box"),
  plugins: (({ permissions }) =>
    `Calls the ${listInWords(permissions.plugins ?? [])} ${(permissions.plugins ?? []).length === 1 ? "plugin" : "plugins"}`) as PluginOperationReview,
  events: (({ events }) =>
    `Tells your other plugins when ${listInWords((events ?? []).map(({ name, description }) => `${description.replace(/\.$/, "").replace(/^./, (first) => first.toLowerCase())} (${name})`))}`) as PluginOperationReview,
  files: sentence(
    "Stores files in dx that the people it runs for can open by their address",
  ),
  fileUploads: sentence(
    "Lets the people it runs for upload files to it from its screens",
  ),
  // What every install may do, which the install review does not list.
  log: sentence("Writes to dx's log"),
  storage: sentence("Keeps its own data in dx"),
  timers: sentence("Sets its own timers"),
  objects: sentence("Keeps its own data in objects dx runs for it"),
  settings: sentence("Reads the settings you give it"),
  views: sentence("Updates the views it declares"),
  screens: sentence(
    "Runs its exported functions as the person using one of its screens",
  ),
  triggers: sentence("Reads the URLs dx made for its triggers"),
  hosts: sentence("Runs its code in each of the places its manifest names"),
  channel: sentence("Reports how each delivery on its channel ended"),
  identity: sentence("Gets a cloud identity token that names this install"),
  mcp: sentence("Reads the MCP servers people add for its program"),
  accounts: sentence("Links the accounts people connect on its channel"),
  conversations: sentence(
    "Starts Threads for people who linked their account when they ask for dx there, and posts their messages into those Threads as them",
  ),
} as const;
