/**
 * dx's agent tools: one entry per tool dx defines for an agent, keyed by the
 * name the model sees (wiki/agent-tools.md). Every list of tool names Core,
 * the transcript, and the web app keep is derived from it; a factory-level
 * test in Core fails when a tool is mounted under a name missing here.
 *
 * Each tool's description, input, and run stay with the module that runs
 * it, written once there. An entry holds only facts other components read,
 * and a field is added by the change that first reads it.
 *
 * Plugin tools are not here: their names belong to the plugin. Claude
 * Code's own tools (`Bash`, `Read`, …) are not here either.
 */

export interface AgentToolEntry {
  /**
   * `named`: the agent sees the tool's name and looks up its description
   * and parameters before it calls it (wiki/agent-tools.md). Left out, the
   * tool is sent to the model in full.
   */
  readonly loading?: "named";
  /**
   * Running the tool again only reads current state, so a call cut off by a
   * restart may be run again. Claude Code mode makes these `durable`.
   */
  readonly repeatSafe?: true;
  /**
   * In a Space's main thread: `own` for the Space's own tools, `kept` for a
   * dx tool the Space keeps beside them.
   */
  readonly space?: "own" | "kept";
  /**
   * What the transcript shows a call as, when its name decides it: `thread`
   * acts on the owner's other Threads, `read` only reads, `code` runs code.
   */
  readonly activity?: "thread" | "read" | "code";
  /**
   * An agent calls it after it answers, to report or follow up, so the
   * call does not end the answer.
   */
  readonly followUp?: true;
}

export const AGENT_TOOLS = {
  // Threads
  create_thread: { space: "kept", activity: "thread" },
  send_thread_message: { space: "kept", activity: "thread", followUp: true },
  get_thread_status: { space: "kept", activity: "thread", repeatSafe: true },
  wait_for_threads: { activity: "thread", repeatSafe: true },
  update_thread: { space: "kept", activity: "thread", followUp: true },
  list_orbs: { space: "kept", activity: "thread", repeatSafe: true },
  list_agent_modes: { space: "kept", activity: "thread", repeatSafe: true },
  find_thread: { space: "kept", activity: "thread", repeatSafe: true },
  read_thread: { space: "kept", activity: "thread", repeatSafe: true },
  download_thread_file: { activity: "thread" },
  upload_thread_file: { activity: "thread" },
  download_thread_changes: { activity: "thread" },
  thread_file_url: { space: "kept", activity: "thread" },
  // Artifacts
  artifact: { space: "kept", activity: "read" },
  // Schedules and notifications
  set_schedule: { space: "kept", followUp: true },
  get_schedule: { space: "kept" },
  update_schedule: { space: "kept", followUp: true },
  clear_schedule: { space: "kept" },
  notify_user: { space: "kept", followUp: true },
  // GitHub
  create_github_subscription: { loading: "named", followUp: true },
  list_github_subscriptions: { loading: "named" },
  get_github_subscription: { loading: "named" },
  update_github_subscription: { loading: "named", followUp: true },
  delete_github_subscription: { loading: "named" },
  link_github_issue: { loading: "named", followUp: true },
  // Bug reports
  list_bug_reports: { space: "kept", repeatSafe: true },
  read_bug_report: { space: "kept", repeatSafe: true },
  // Mail. list_emails may make the Thread's alias, which a second run finds
  // made.
  list_emails: { activity: "read", repeatSafe: true },
  read_email: { activity: "read", repeatSafe: true },
  wait_for_email: { activity: "read", repeatSafe: true },
  // Settings and skills
  manage_dx: {},
  read_skill_file: {},
  // Code
  code_exec: { space: "kept", activity: "code" },
  tool_search: { space: "kept", activity: "read" },
  // Web
  web_search: { space: "kept", activity: "read" },
  read_web_page: { space: "kept", activity: "read" },
  // Workspace
  shell_command: {},
  shell_command_status: {},
  shell_command_kill: {},
  create_file: {},
  edit_file: {},
  view_media: {},
  // Plugins
  plugin_tool: {},
  // A Space's own tools, in the order the Space lists them
  post: { space: "own" },
  edit_post: { space: "own" },
  read_posts: { space: "own" },
  react: { space: "own" },
  unreact: { space: "own" },
  list_space_threads: { space: "own" },
  update_space: { space: "own" },
  add_thread_to_space: { space: "own" },
  set_thread_status: { space: "own" },
  archive_threads: { space: "own" },
  get_current_time: { space: "own" },
  get_current_user_identity: { space: "own" },
  list_workspace_members: { space: "own" },
  search_dx_documentation: { space: "own" },
} as const satisfies Readonly<Record<string, AgentToolEntry>>;

type Catalog = typeof AGENT_TOOLS;

export type AgentToolName = keyof Catalog;

/** The tools whose entry has `field` set to `value`. */
export type AgentToolNameWhere<
  Field extends keyof AgentToolEntry,
  Value extends AgentToolEntry[Field],
> = {
  readonly [Name in AgentToolName]: Catalog[Name] extends {
    readonly [K in Field]: Value;
  }
    ? Name
    : never;
}[AgentToolName];

const entries = Object.entries(AGENT_TOOLS) as ReadonlyArray<
  readonly [AgentToolName, AgentToolEntry]
>;

/** Every dx agent tool name, in catalog order. */
export const AGENT_TOOL_NAMES: ReadonlyArray<AgentToolName> = entries.map(
  ([name]) => name,
);

/**
 * A tool name, checked against the catalog when it compiles. Write a dx
 * tool's name through this, not as a bare string, so a rename or a typo
 * fails the build and the tool-name-literals count holds.
 */
export const agentTool = <Name extends AgentToolName>(name: Name): Name => name;

/** Whether a string is a dx agent tool's name. */
export const isAgentToolName = (name: string): name is AgentToolName =>
  Object.hasOwn(AGENT_TOOLS, name);

/** The tool's entry, or undefined for a name dx does not define. */
export const agentToolEntry = (name: string): AgentToolEntry | undefined =>
  isAgentToolName(name) ? AGENT_TOOLS[name] : undefined;

/** The names whose entry has `field` set to `value`, in catalog order. */
export const agentToolsWhere = <
  Field extends keyof AgentToolEntry,
  Value extends NonNullable<AgentToolEntry[Field]>,
>(
  field: Field,
  value: Value,
): ReadonlyArray<AgentToolNameWhere<Field, Value>> =>
  entries
    .filter(([, entry]) => entry[field] === value)
    .map(([name]) => name as AgentToolNameWhere<Field, Value>);
