import {
  DX_CREDENTIAL_TEMPLATE_CHARS,
  type DxChangeItem,
  type TriggerPluginCapabilityData,
} from "@dx/api";
import {
  type ConnectionModelSpec,
  customModelEndpoint,
  DEFAULT_MCP_TIMEOUT_MS,
  MAX_PROJECT_ORB_SCRIPT_BYTES,
  MAX_SKILL_RESOURCE_FILES,
  orbAccountForProfile,
  orbSizeHourlyPrice,
  type PluginBundleCode,
  type PluginPermission,
  PROJECT_ORB_SCRIPT_KINDS,
  PROJECTLESS_PROJECT_NAME,
  type ProjectId,
  type ProjectOrbScriptKind,
  parseCustomModelLines,
  pluginCapabilities,
  pluginPermissionChangeText,
  type RunnerProfile,
  type RunnerResources,
  type UserId,
  type WorkspaceRole,
  workspaceRoleHasPermission,
} from "@dx/domain";
import { defineTool, type ToolDefinition } from "@flue/runtime";
import { getLogger } from "@logtape/logtape";
import { Effect, Result } from "effect";
import * as v from "valibot";
import pluginApiSource from "../../agents/built-in-skills/building-plugins/reference/plugin-api.ts.txt?raw";
import pluginOperationsSource from "../../agents/built-in-skills/building-plugins/reference/plugin-operations.ts.txt?raw";
import pluginUiReadme from "../../agents/built-in-skills/building-plugins/reference/plugin-ui.md?raw";
import pluginReadme from "../../agents/built-in-skills/building-plugins/reference/README.md?raw";
import { noteInstalledPluginChange } from "../../plugins/drafts/agent.js";
import { ensureRepositoryOrbFilesImported } from "../../projects/orb-script-import.js";
import {
  canManageProject,
  projectReachable,
  readProjectOrbScripts,
  writeProjectOrbScript,
} from "../../projects/orb-script-store.js";
import type { SourceControlShape } from "../../source-control/source-control.js";
import {
  actsAsOwner,
  responseActor,
} from "../../spaces/agent/response-actor.js";
import type { ResponseAuthors } from "../../spaces/agent/response-authors.js";
import type { ThreadToolsContext } from "../../threads/agent-tools.js";
import { ownerRequest } from "../../threads/owner-request.js";
import { readZipArchive } from "../plugins/bundles/zip.js";
import { writeZip } from "../plugins/bundles/zip-writer.js";
import { createSkillTools } from "../skills/agent-tools.js";
import { proposalBundle } from "../skills/proposals.js";
import { frontMatter } from "../skills/skill-files.js";
import { redactTriggerCapabilities } from "../triggers/direct.js";
import {
  CREDENTIAL_PLACEHOLDER,
  type DxChangePlan,
  type DxOutcome,
  type DxRequest,
  settingsPath,
} from "./apply.js";
import { askOwner, type DxPrompt } from "./ask.js";
import { unifiedDiff } from "./diff.js";
import { readWorkspaceFile, writeWorkspaceFile } from "./workspace-zip.js";

/**
 * `manage_dx`: the agent manages the Thread owner's dx settings for them:
 * skills, plugins (including plugins it writes from a description), secrets,
 * environment variables, agent instructions, and MCP servers.
 *
 * - Reads call the settings routes as the owner (`ownerRequest`).
 * - A low-risk change to the owner's own personal settings
 *   (a skill, their instructions, a plugin update with no new
 *   permission, turning something on or off) applies at once through the
 *   same settings routes, as the owner, and its result records the change.
 * - Every other change (workspace scope, variables and secrets, new code
 *   or permissions, any delete) waits on a card above the composer that shows exactly what
 *   changes; the owner's Apply runs it in their own browser request
 *   (apply.ts), so permissions, limits, and audit match the Settings page.
 * - A plugin moves as a whole ZIP through the Thread's workspace: `read`
 *   with `zip` writes its export there, and `create`/`update` with `zip`
 *   install that ZIP at once, with no card (workspace-zip.ts).
 * - A secret is asked for on such a card: the owner types it there and it
 *   is stored directly, never passing through the model or tool input.
 * - A Project's Orb scripts (`project_scripts`) change at once, without a
 *   card, and only when the owner may manage the Project; the change is
 *   audited like one saved in Project settings (projects/orb-script-store.ts).
 * - Any turn reads, but only a message the owner wrote in this Thread
 *   changes anything without their card: not a teammate's, another
 *   Thread's, or an automation's (schedule, GitHub, webhook), so injected
 *   instructions cannot change settings.
 * - In a Thread shared with the workspace, a turn the owner did not write
 *   reaches only this Thread's Project (`projectFor`), never the owner's
 *   other Projects' variables or Orb scripts.
 */

const logger = getLogger(["dx", "settings", "manage-dx"]);

const TOPICS = [
  "skills",
  "plugins",
  "secrets",
  "variables",
  "instructions",
  "mcp_servers",
  "project_scripts",
  "models",
  "triggers",
] as const;
type Topic = (typeof TOPICS)[number];

const OPERATIONS = [
  "list",
  "read",
  "create",
  "update",
  "enable",
  "disable",
  "delete",
  "request",
  "set",
  "propose",
  "docs",
  "discover",
  "rotate",
] as const;
type Operation = (typeof OPERATIONS)[number];

const ALLOWED: Record<Topic, ReadonlyArray<Operation>> = {
  skills: [
    "list",
    "read",
    "create",
    "update",
    "enable",
    "disable",
    "delete",
    "propose",
  ],
  plugins: [
    "list",
    "read",
    "docs",
    "create",
    "update",
    "enable",
    "disable",
    "delete",
    "propose",
  ],
  secrets: ["list", "request", "delete"],
  variables: ["list", "set", "delete"],
  instructions: ["read", "set"],
  mcp_servers: ["list", "create", "enable", "disable", "delete"],
  project_scripts: ["list", "read", "set", "delete"],
  models: [
    "list",
    "discover",
    "create",
    "update",
    "enable",
    "disable",
    "delete",
  ],
  triggers: ["list", "create", "rotate", "enable", "disable", "delete"],
};

const SCOPES: Record<
  Topic,
  ReadonlyArray<"personal" | "workspace" | "project">
> = {
  skills: ["personal", "workspace"],
  plugins: ["personal", "workspace"],
  secrets: ["personal", "project", "workspace"],
  variables: ["personal", "project", "workspace"],
  instructions: ["personal", "workspace"],
  mcp_servers: ["personal", "workspace"],
  project_scripts: ["project"],
  models: ["personal", "workspace"],
  triggers: ["personal", "workspace"],
};

/** Plugin files the tool accepts: text only, like the settings import. */
const MAX_PLUGIN_FILES = 32;
const MAX_PLUGIN_BYTES = 300_000;
const MAX_PATH_LENGTH = 150;
/** The most item text a card shows; a larger change is not offered on one. */
const CARD_BUDGET = 400_000;
/** The most text one card item shows. */
const CARD_ITEM_BUDGET = 200_000;
/** What `plugins read` returns at most, so the result stays readable. */
const MAX_READ_BYTES = 200_000;
/** The longest variable value manage_dx sets. */
const MAX_VARIABLE_VALUE = 16_000;

const Input = v.object({
  topic: v.pipe(
    v.picklist(TOPICS),
    v.description(
      "skills | plugins | secrets | variables (non-secret environment variables) | instructions (the agent's personal or workspace instructions) | mcp_servers | project_scripts (the Project's Orb setup scripts) | models (Custom URL model providers: an OpenAI- or Anthropic-compatible endpoint and the models it serves) | triggers (plugins' webhook trigger URLs).",
    ),
  ),
  operation: v.pipe(
    v.picklist(OPERATIONS),
    v.description(
      "skills, plugins: list, read, create, update, enable, disable, delete, propose (file it for review on the Settings page instead of a card; plugins: install from a public GitHub url or update a GitHub plugin to its latest commit). secrets: list, request (ask the owner to type it), delete. variables: list, set, delete. instructions: read, set. mcp_servers: list, create, enable, disable, delete. project_scripts: list, read, set, delete. models: list, discover (the models an endpoint lists, with the limits and prices it reports), create, update, enable, disable, delete. triggers: list, create, rotate (a new URL; the old one stops), enable, disable (pause), delete. plugins docs: the full @dxcode/plugin reference (README and types), or with query only the parts that mention it.",
    ),
  ),
  scope: v.optional(
    v.pipe(
      v.picklist(["personal", "workspace", "project"]),
      v.description(
        "personal (the owner's own; the default), workspace (every member's; workspace admins only), or project (secrets and variables only: this Thread's Project, or project_id).",
      ),
    ),
  ),
  name: v.optional(
    v.pipe(
      v.string(),
      v.maxLength(200),
      v.description(
        "The item's name: a skill's kebab-case name, a plugin's name from its plugin.json, a secret or variable such as OPENAI_API_KEY, an MCP server's name, a model provider connection's name such as SubQ, or a project script's kind: pre-clone, setup, resume, or desktop-resume.",
      ),
    ),
  ),
  description: v.optional(
    v.pipe(
      v.string(),
      v.description(
        "skills create/update: what the skill does and when to use it, at most 1,024 characters.",
      ),
    ),
  ),
  instructions: v.optional(
    v.pipe(
      v.string(),
      v.description(
        "skills create/update: the skill's Markdown body, at most 1 MiB. instructions set: the full new instructions text, replacing the old.",
      ),
    ),
  ),
  resources: v.optional(
    v.pipe(
      v.array(v.object({ path: v.string(), content: v.string() })),
      v.maxLength(MAX_SKILL_RESOURCE_FILES),
      v.description(
        "skills create/update: the skill's other text files at their paths in its folder, such as scripts/fill.py or references/api.md. At most 200 files of 1 MiB each, 5 MiB in all; no binary files.",
      ),
    ),
  ),
  mcp_server_ids: v.optional(
    v.pipe(
      v.array(v.string()),
      v.description(
        "skills create/update: IDs of MCP servers the skill needs.",
      ),
    ),
  ),
  files: v.optional(
    v.pipe(
      v.array(v.object({ path: v.string(), content: v.string() })),
      v.maxLength(MAX_PLUGIN_FILES),
      v.description(
        "plugins create/update: every text file of the plugin, each path relative to its root: plugin.json, dev.dxcode/index.js, skills/<name>/SKILL.md, mcp.json. update replaces all files, so start from read's files. skills create/update: may hold the skill's folder instead of instructions and resources: SKILL.md (its front matter's description and its body) and every other file at its path.",
      ),
    ),
  ),
  zip: v.optional(
    v.pipe(
      v.string(),
      v.minLength(1),
      v.maxLength(4_096),
      v.description(
        "plugins: a .zip path in this Thread's workspace, relative to its root or absolute. read: writes the installed plugin's whole ZIP there, as Settings exports it. create/update: installs or updates the plugin from that ZIP, byte for byte, instead of files, only in a turn the owner started.",
      ),
    ),
  ),
  value: v.optional(
    v.pipe(
      v.string(),
      v.maxLength(MAX_PROJECT_ORB_SCRIPT_BYTES),
      v.description(
        "variables set: the value, at most 16,000 characters. Never a secret: for keys, tokens, and passwords use secrets request. project_scripts set: the whole script, at most 32 KiB; a blank value removes it.",
      ),
    ),
  ),
  url: v.optional(
    v.pipe(
      v.string(),
      v.maxLength(2_048),
      v.description(
        "mcp_servers create: the server's https URL. models create/update/discover: the endpoint's base URL, such as https://api.subq.ai/v1. plugins propose: the plugin's public GitHub URL, a repository or a folder in one.",
      ),
    ),
  ),
  auth_secret: v.optional(
    v.pipe(
      v.string(),
      v.maxLength(128),
      v.description(
        "mcp_servers create: the name of a secret in the same scope sent as its bearer token. models create/update/discover: the name of a secret in the same scope holding the endpoint's API key. Request the secret first.",
      ),
    ),
  ),
  format: v.optional(
    v.pipe(
      v.picklist([
        "openai-completions",
        "openai-responses",
        "anthropic-messages",
      ]),
      v.description(
        "models create/update/discover: the API the endpoint speaks: openai-completions (OpenAI Chat Completions, the default and what most compatible servers speak), openai-responses, or anthropic-messages.",
      ),
    ),
  ),
  models: v.optional(
    v.pipe(
      v.array(
        v.object({
          model: v.pipe(
            v.string(),
            v.minLength(1),
            v.maxLength(385),
            v.description(
              "The model id the endpoint names, such as subq-savant-1.4 or meta-llama/Llama-3.1-70B.",
            ),
          ),
          upstream: v.optional(v.pipe(v.string(), v.maxLength(256))),
          context_window: v.optional(v.pipe(v.number(), v.integer())),
          output_limit: v.optional(v.pipe(v.number(), v.integer())),
          reasoning: v.optional(v.boolean()),
          vision: v.optional(v.boolean()),
          input_price: v.optional(v.number()),
          output_price: v.optional(v.number()),
          cached_input_price: v.optional(v.number()),
          cache_write_price: v.optional(v.number()),
        }),
      ),
      v.maxLength(100),
      v.description(
        "models create/update: every model the connection serves (update replaces the list, so start from list). upstream: the id sent to the endpoint when it differs from model. Details, all or none: context_window and output_limit (tokens), reasoning and vision (default false), input_price and output_price (USD per 1M tokens), cached_input_price and cache_write_price (default the input price). Without details dx uses its catalog's entry, or 128K context, 16K output and no price.",
      ),
    ),
  ),
  oauth: v.optional(
    v.pipe(
      v.boolean(),
      v.description(
        "mcp_servers create: the server signs in with OAuth; the owner signs in from the Settings link afterwards.",
      ),
    ),
  ),
  query: v.optional(
    v.pipe(
      v.string(),
      v.trim(),
      v.maxLength(100),
      v.description(
        "plugins docs: a word or name, such as registerCommand or trigger; only the parts of the reference that mention it return.",
      ),
    ),
  ),
  project_id: v.optional(
    v.pipe(
      v.string(),
      v.maxLength(128),
      v.description(
        "scope project, project_scripts: another Project's ID, from list_orbs or the owner. Defaults to this Thread's Project.",
      ),
    ),
  ),
  triggers: v.optional(
    v.pipe(
      v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(64))),
      v.minLength(1),
      v.maxLength(10),
      v.description(
        "triggers create/rotate/enable/disable/delete: the plugin's triggers by name, such as events and signed-in. Left out: all of the plugin's.",
      ),
    ),
  ),
  template: v.optional(
    v.pipe(
      v.string(),
      v.maxLength(DX_CREDENTIAL_TEMPLATE_CHARS),
      v.description(
        "triggers create/rotate: text the owner pastes elsewhere, with {{trigger:<name>}} where each new URL goes, such as a chat app's manifest. The card fills it in for the owner only; you never see the URLs.",
      ),
    ),
  ),
  reason: v.optional(
    v.pipe(
      v.string(),
      v.trim(),
      v.maxLength(500),
      v.description(
        "One sentence the owner reads on the card: why you make this change, or what the secret is for.",
      ),
    ),
  ),
});

type InputData = v.InferOutput<typeof Input>;

/**
 * A skill's input with a folder in `files` read as the skill: SKILL.md gives
 * the description and instructions the input leaves out, and every other
 * file becomes a resource at its path (an explicit resource of the same path
 * wins). Agents often send a skill folder the way they send a plugin's.
 */
const withSkillFolder = (input: InputData): InputData => {
  if (input.topic !== "skills" || input.files === undefined) return input;
  const skillMd = input.files.find(({ path }) =>
    /^(\.\/)?SKILL\.md$/i.test(path),
  );
  const parsed =
    skillMd === undefined ? undefined : frontMatter(skillMd.content);
  const folderResources = input.files
    .filter((file) => file !== skillMd)
    .map(({ path, content }) => ({ path: path.replace(/^\.\//, ""), content }))
    .filter(
      ({ path }) => !(input.resources ?? []).some((next) => next.path === path),
    );
  const description =
    input.description ??
    (typeof parsed?.data.description === "string"
      ? parsed.data.description.trim()
      : undefined);
  const instructions = input.instructions ?? (parsed?.body.trim() || undefined);
  return {
    ...input,
    ...(description === undefined ? {} : { description }),
    ...(instructions === undefined ? {} : { instructions }),
    resources: [...(input.resources ?? []), ...folderResources],
    files: undefined,
  };
};

const DESCRIPTION = [
  "Manage the owner's dx settings for them: skills, plugins, secrets, environment variables, agent instructions, MCP servers, model providers (Custom URL connections), the Project's Orb setup scripts, and plugins' webhook triggers. Use it when the owner asks you to add, change, or remove one, to build them a skill or plugin, or to set up the Project's Orbs.",
  "Do what the owner asks without asking them to confirm in chat first. Reads (list, read) answer at once. A change to the owner's own personal settings applies at once: creating, updating, or turning on or off a skill; their personal instructions; updating a plugin without new permissions; turning a plugin or MCP server on or off. Its result says what changed; tell the owner in one line. Every other change shows the owner a card above the composer with exactly what changes and waits until they apply or cancel it, up to 10 minutes: anything at workspace scope (workspace admins only), setting a variable or secret, a new plugin, a plugin update that asks for new permissions, adding an MCP server, making or rotating a trigger's URL, and every delete outside project scripts. The card is the confirmation. Once applied, a plugin change works in this Thread from your next tool call and in other Threads from their next message; a skill change reaches new Threads.",
  "Secrets: never put a secret value in any input or message. secrets request asks the owner to type it into a card above the composer; dx stores it directly (personal, project, or workspace) and you never see it. If the owner pastes a secret into chat, tell them to rotate it and use secrets request.",
  "Project scripts: the Project's Orb setup, saved in dx and run in the Orb of every Thread in the Project. Kinds: pre-clone runs in /home/user/workspace before dx clones the repository; setup runs once from the repository root when dx prepares a fresh Orb; resume runs from the repository root each time the Orb starts or wakes; desktop-resume runs when the Desktop starts. They replace the repository's .agents/setup, .agents/resume, and .agents/desktop/resume, which dx no longer runs, so change them here, not by committing those files. set and delete apply at once, with no card, in a turn the owner started when they may manage the Project (its creator or a workspace admin); otherwise they fail and the owner can only list and read. set replaces the whole script: read it first to edit it.",
  "Plugins: create one from the owner's description by writing its files. Load the building-plugins skill first for the format, permissions, and code API; plugins docs returns the full @dxcode/plugin reference (query narrows it) when the skill does not settle a detail. update: read the plugin, edit its files, and send all of them. Plugins installed from GitHub update from their source in Settings instead. A whole plugin as a ZIP: read with zip writes its ZIP into this workspace; create or update with zip (a workspace path, instead of files) installs that ZIP byte for byte, at once, without a card.",
  "Models: add any model provider with an OpenAI- or Anthropic-compatible endpoint, such as a hosted API or a self-hosted server, as a Custom URL connection. Ask the owner for its key with secrets request first, then discover with url, format and auth_secret to see the models it lists and the limits and prices it reports. create with name, url, format, auth_secret and models: each model's id as the endpoint names it, and its details (context window, output limit, reasoning, vision, USD prices per 1M tokens) from discover or the provider's documentation, so dx compacts at the right size and shows usage cost. Its models then appear in the owner's model picker. update replaces the whole model list; list first. Adding, updating or deleting a connection waits on a card; enable and disable apply at once.",
  "Triggers: list shows each of a plugin's webhook triggers by name, state, and last delivery, never its URL: the URL is the trigger's credential, so you never see one. create (a plugin's queued triggers) and rotate (a new URL; the old one stops at once) wait on a card that shows the new URLs only to the owner, with a copy button. When the owner must paste the URLs elsewhere, such as a chat app's manifest, pass template with {{trigger:<name>}} where each URL goes; the card shows it filled in. A trigger dx made with its plugin (delivery direct, such as a chat plugin's events and signed-in) has nothing to create: rotate it for a URL to show. A plugin with such triggers can read their URLs, so every change to one waits on the owner's card, and dx masks trigger URLs in its tool results. disable pauses at once; enable (resume) and delete wait on a card.",
  "Any turn can read. In a turn the owner did not start themselves (an automation, a GitHub or webhook event, an email, another Thread, or a teammate's message), every change waits on the owner's card, including the ones that would otherwise apply at once, and the card says what started the turn.",
].join("\n\n");

interface RunContext {
  readonly db: D1Database;
  readonly bindings: ThreadToolsContext["bindings"];
  /** Source control for this call, built once from its env. */
  readonly sourceControl: SourceControlShape;
  readonly threadId: string;
  readonly owner: UserId;
  readonly projectId: string;
  readonly projectName: string;
  readonly projectless: boolean;
  /** The Thread is shared with the workspace. */
  readonly shared: boolean;
  readonly workspace?: {
    readonly slug: string;
    readonly name: string;
    readonly role: WorkspaceRole;
  };
  readonly signal?: AbortSignal;
  /**
   * Every message this response read is the owner's own. Otherwise every
   * change waits on their card, which `askedIn` explains.
   */
  readonly ownerTurn: boolean;
  /** dx's line on a card raised in a turn the owner did not start. */
  readonly askedIn?: string;
}

/** The Thread, its Project, and the owner's workspace, in one D1 read. */
const loadRunContext = async (
  db: D1Database,
  threadId: string,
): Promise<
  Omit<
    RunContext,
    | "db"
    | "bindings"
    | "sourceControl"
    | "threadId"
    | "signal"
    | "ownerTurn"
    | "askedIn"
  >
> => {
  const row = await db
    .prepare(
      `SELECT t.owner_user_id, t.project_id, t.workspace_access,
              p.name AS project_name, p.name = ?2 AND p.owner_user_id = t.owner_user_id AS projectless,
              o.slug AS workspace_slug, o.name AS workspace_name,
              m.role AS workspace_role
         FROM threads t
         LEFT JOIN projects p ON p.id = t.project_id
         LEFT JOIN member m ON m.userId = t.owner_user_id
         LEFT JOIN organization o ON o.id = m.organizationId
        WHERE t.id = ?1
        LIMIT 1`,
    )
    .bind(threadId, PROJECTLESS_PROJECT_NAME)
    .first<{
      owner_user_id: string;
      project_id: string;
      workspace_access: string | null;
      project_name: string | null;
      projectless: number | null;
      workspace_slug: string | null;
      workspace_name: string | null;
      workspace_role: string | null;
    }>();
  if (row === null) throw new Error("This Thread is unavailable.");
  return {
    owner: row.owner_user_id as UserId,
    projectId: row.project_id,
    projectName: row.project_name ?? "this Project",
    projectless: row.projectless === 1,
    shared: row.workspace_access !== null && row.workspace_access !== "none",
    ...(row.workspace_slug === null || row.workspace_role === null
      ? {}
      : {
          workspace: {
            slug: row.workspace_slug,
            name: row.workspace_name ?? row.workspace_slug,
            role: row.workspace_role as WorkspaceRole,
          },
        }),
  };
};

const fail = (message: string): never => {
  throw new Error(message);
};

/**
 * The Project a call names: `project_id`, or this Thread's. In a shared
 * Thread, a turn the owner did not write reaches only this Thread's
 * Project, whose Orb its members already reach; the owner's other Projects
 * stay theirs.
 */
const projectFor = (run: RunContext, input: InputData) => {
  if (input.project_id === undefined) return run.projectId;
  if (run.shared && !run.ownerTurn && input.project_id !== run.projectId)
    fail(
      "In a shared Thread, only the owner's own message can name another Project. Leave out project_id to use this Thread's Project.",
    );
  return input.project_id;
};

const required = <T>(value: T | undefined, what: string): T =>
  value === undefined || (typeof value === "string" && value.trim() === "")
    ? fail(`Give ${what}.`)
    : value;

const origin = (bindings: ThreadToolsContext["bindings"]) => {
  try {
    return bindings.DX_AUTH_URL === undefined
      ? ""
      : new URL(bindings.DX_AUTH_URL).origin;
  } catch {
    return "";
  }
};

/** Settings calls as the owner; a failure becomes a plain message. */
const settings = async (
  run: RunContext,
  method: "GET" | "POST",
  path: string,
  options: { readonly json?: unknown; readonly zip?: Uint8Array } = {},
) => {
  // The platform's waitUntil keeps a route's work alive past its response,
  // as activation's own import of it did.
  const { waitUntil } = await import("../../runtime/wait-until.js");
  const { response, payload } = await ownerRequest(
    { bindings: run.bindings, ownerUserId: run.owner, waitUntil },
    method,
    `/v1/settings${path}`,
    options.json,
    options.zip,
  );
  if (!response.ok) {
    const data = (payload?.data ?? {}) as {
      message?: unknown;
      detail?: unknown;
      fieldErrors?: unknown;
      reason?: unknown;
    };
    const parts = [
      typeof data.message === "string"
        ? data.message
        : `Settings answered ${response.status}.`,
    ];
    for (const extra of [data.detail, data.reason])
      if (typeof extra === "string" && extra !== "") parts.push(extra);
    if (Array.isArray(data.fieldErrors))
      for (const field of data.fieldErrors as Array<{ message?: unknown }>)
        if (typeof field.message === "string") parts.push(field.message);
    throw new Error(parts.join(" "));
  }
  return { response, data: payload?.data as Record<string, unknown> };
};

/** Where a topic's settings live for a scope, and how the card names it. */
const target = (
  run: RunContext,
  topic: Topic,
  input: InputData,
  write: boolean,
) => {
  const scope = input.scope ?? "personal";
  if (!SCOPES[topic].includes(scope))
    fail(`${topic} have no ${scope} scope. Use ${SCOPES[topic].join(" or ")}.`);
  const area =
    topic === "secrets" || topic === "variables"
      ? "environment-variables"
      : topic === "instructions"
        ? "agent-instructions"
        : topic === "mcp_servers"
          ? "mcp-servers"
          : topic === "plugins"
            ? "plugin-bundles"
            : topic === "models"
              ? "model-routing"
              : topic;
  // The Settings page's section for the topic.
  const section =
    topic === "secrets" || topic === "variables"
      ? "environment-variables"
      : topic === "mcp_servers"
        ? "integrations"
        : topic;
  if (scope === "workspace") {
    const workspace =
      run.workspace ??
      fail("The owner belongs to no workspace. Use the personal scope.");
    if (
      write &&
      !workspaceRoleHasPermission(workspace.role, "workspace:update")
    )
      fail(
        `Only a workspace admin can change ${workspace.name}'s ${topic.replace("_", " ")}; the owner is a ${workspace.role}. Use the personal scope, or ask an admin.`,
      );
    return {
      scope,
      base: `/workspaces/${encodeURIComponent(workspace.slug)}/${area}`,
      query: "",
      createScope: { scope: "workspace" },
      label: `Workspace ${workspace.name}`,
      page: `/workspaces/${encodeURIComponent(workspace.slug)}/${section}`,
    };
  }
  if (scope === "project") {
    const projectId = projectFor(run, input);
    if (input.project_id === undefined && run.projectless)
      fail(
        "This Thread has no Project. Use the personal scope, or give project_id.",
      );
    return {
      scope,
      base: `/personal/${area}`,
      query: `?scope=project&projectId=${encodeURIComponent(projectId)}`,
      createScope: { scope: "project", projectId },
      label:
        input.project_id === undefined
          ? `Project ${run.projectName}`
          : `Project ${projectId}`,
      page: `/settings/environment-variables`,
    };
  }
  return {
    scope,
    base: `/personal/${area}`,
    query: "",
    createScope: { scope: "personal" },
    label: "Personal",
    page: `/settings/${section}`,
  };
};

const text = (label: string, content: string): DxChangeItem => ({
  label,
  format: "text",
  content,
});
/** An update card's item for what its new version may do. */
const permissionChangeItem = (permissions: UpdatePermissions) =>
  permissions.changes.length === 0
    ? text("What changes", "It does nothing new.")
    : text(
        permissions.widens ? "What it newly does" : "What changes",
        [
          ...permissions.changes.flatMap(({ permission, added }) =>
            added.map(
              (value) =>
                `New: ${pluginPermissionChangeText(permission as PluginPermission, value)}`,
            ),
          ),
          ...permissions.changes.flatMap(({ permission, removed }) =>
            removed.map(
              (value) =>
                `No longer: ${pluginPermissionChangeText(permission as PluginPermission, value)}`,
            ),
          ),
        ].join("\n"),
      );

/** An update preview's permission diff, as the settings route returns it. */
interface UpdatePermissions {
  readonly widens: boolean;
  readonly changes: ReadonlyArray<{
    readonly permission: string;
    readonly added: ReadonlyArray<string>;
    readonly removed: ReadonlyArray<string>;
  }>;
}

/**
 * The update request's `reviewedLosingSettings`: the settings the review
 * listed as needing a value, so the update applies only what it showed.
 */
const reviewedLosing = (preview: SettingsOnUpdate) => ({
  reviewedLosingSettings: (preview.settingsLosingValues ?? [])
    .map(({ key }) => key)
    .join(","),
});

/** What an update's review says about the install's settings (#3121). */
interface SettingsOnUpdate {
  readonly settingsKept?: ReadonlyArray<{
    readonly key: string;
    readonly label: string;
    readonly value: string;
  }>;
  readonly settingsLosingValues?: ReadonlyArray<{
    readonly key: string;
    readonly label: string;
    readonly previous?: string;
  }>;
}

/**
 * An update card's items for the install's settings, as the update review
 * lists them: each value kept from the previous version, in full, and each
 * setting left needing a value. Only the Thread's owner sees a card's items.
 * Example: "Kept from the previous version" → "AWS role: arn:aws:iam::…".
 */
const settingsOnUpdateItems = (preview: SettingsOnUpdate): DxChangeItem[] => [
  ...((preview.settingsKept ?? []).length === 0
    ? []
    : [
        text(
          "Kept from the previous version",
          [
            "This version gives these settings no default, so updating saves the values they run with today as the install's own.",
            ...(preview.settingsKept ?? []).map(
              ({ label, value }) => `${label}: ${value}`,
            ),
          ].join("\n"),
        ),
      ]),
  ...((preview.settingsLosingValues ?? []).length === 0
    ? []
    : [
        text(
          "Settings to fill in",
          [
            "This version can't take the values these have today, so they have none after updating. Enter each in the plugin's settings once it's updated.",
            ...(preview.settingsLosingValues ?? []).map(
              ({ label, previous }) =>
                previous === undefined
                  ? label
                  : `${label} (today: ${previous})`,
            ),
          ].join("\n"),
        ),
      ]),
];

/**
 * The same, for a result the agent reads, which may sit in a Thread others
 * read: the settings by name. An update applied at once also records its
 * card's items, kept values included; a kept value is the previous
 * version's manifest default, which its plugin.json already shows.
 */
const settingsOnUpdateNote = (preview: SettingsOnUpdate) =>
  [
    (preview.settingsKept ?? []).length === 0
      ? ""
      : ` It kept ${(preview.settingsKept ?? []).map(({ key }) => key).join(", ")} from the previous version as the install's own values.`,
    (preview.settingsLosingValues ?? []).length === 0
      ? ""
      : ` ${(preview.settingsLosingValues ?? []).map(({ key }) => key).join(", ")} now ${(preview.settingsLosingValues ?? []).length === 1 ? "has" : "have"} no value: the owner enters ${(preview.settingsLosingValues ?? []).length === 1 ? "it" : "them"} in the plugin's settings.`,
  ].join("");

const code = (label: string, content: string): DxChangeItem => ({
  label,
  format: "code",
  content,
});
/**
 * What a change replaces, as a diff; text too long to diff in full shows as
 * the whole new text, so the card never covers only part of what Apply
 * writes (`assertCardShowsAll` refuses what is still too large).
 */
const diff = (label: string, before: string, after: string): DxChangeItem[] => {
  const hunks = unifiedDiff(before, after);
  if (hunks === undefined) return [];
  if (hunks !== null) return [{ label, format: "diff", content: hunks }];
  return [
    after === ""
      ? text(`${label} (emptied)`, "The whole text is removed.")
      : code(`${label} (the whole new text: too long to diff)`, after),
  ];
};

/**
 * Whether a change applies at once instead of waiting on a card: only the
 * owner's own personal or Project settings, and only a change they can
 * read back and reverse. A workspace change reaches every member, so it
 * always asks; so does anything that adds code or permissions, removes
 * something, or takes a secret (the callers never pass those here).
 */
const appliesAtOnce = (scope: string, safe = true) =>
  scope !== "workspace" && safe;

/** What the result shows of an instant change: the card's items, as text. */
const changeRecord = (items: ReadonlyArray<DxChangeItem>) => {
  let record = items
    .map(({ label, content }) => `${label}:\n${content}`)
    .join("\n\n");
  if (record.length > 6_000) record = `${record.slice(0, 6_000)}\n… cut.`;
  return record;
};

/**
 * Runs a change's requests now, as the owner, through the same settings
 * routes a card's Apply calls, so validation, limits, and audit match.
 */
const applyNow = async (
  run: RunContext,
  plan: DxChangePlan,
): Promise<Extract<DxOutcome, { approved: true }>> => {
  const results: Array<{
    method: string;
    path: string;
    status: number;
    data?: unknown;
  }> = [];
  for (const request of plan.requests) {
    const { waitUntil } = await import("../../runtime/wait-until.js");
    const { response, payload } = await ownerRequest(
      { bindings: run.bindings, ownerUserId: run.owner, waitUntil },
      request.method,
      settingsPath(request.path),
      request.json,
      request.zip === undefined
        ? undefined
        : Uint8Array.from(atob(request.zip), (character) =>
            character.charCodeAt(0),
          ),
    );
    results.push({
      method: request.method,
      path: request.path.split("?")[0] ?? request.path,
      status: response.status,
    });
    if (!response.ok) {
      const data = (payload?.data ?? {}) as {
        message?: unknown;
        detail?: unknown;
      };
      return {
        approved: true,
        applied: false,
        results,
        error:
          [data.message, data.detail]
            .filter((part) => typeof part === "string" && part !== "")
            .join(" ")
            .slice(0, 1_000) || `Settings answered ${response.status}.`,
      };
    }
  }
  return { approved: true, applied: true, results };
};

/** The card's context: who waits on it, and dx's line on who asked. */
const cardContext = (run: RunContext) => ({
  db: run.db,
  bindings: run.bindings,
  threadId: run.threadId,
  ...(run.signal === undefined ? {} : { signal: run.signal }),
  ...(run.askedIn === undefined ? {} : { askedIn: run.askedIn }),
});

/**
 * Applies a low-risk change at once, or asks the owner on a card, and turns
 * the outcome into the tool's result. Only a turn the owner started applies
 * at once: in any other turn the text that asked may be injected (a webhook
 * body, an email, another Thread), so the owner applies every change.
 */
const confirm = async (
  run: RunContext,
  prompt: DxPrompt,
  after: (outcome: Extract<DxOutcome, { approved: true }>) => string,
  instant = false,
) => {
  if (instant && run.ownerTurn && prompt.kind === "change") {
    const outcome = await applyNow(run, prompt.plan);
    logger[outcome.applied ? "info" : "warn"](
      "manage_dx applied a change at once.",
      {
        event: outcome.applied ? "manage_dx_applied" : "manage_dx_refused",
        mode: "instant",
        threadId: run.threadId,
        topic: prompt.plan.topic,
        operation: prompt.plan.operation,
        requests: outcome.results.map(
          ({ method, path, status }) => `${method} ${path} ${status}`,
        ),
      },
    );
    if (!outcome.applied)
      return `dx refused the change, so nothing changed: ${outcome.error ?? "unknown error"}`;
    const record = changeRecord(prompt.items);
    return [
      after(outcome),
      "Applied at once without a card: it changes only the owner's own settings. Tell the owner in one line what changed; if they want it back, make the reverse change.",
      ...(record === "" ? [] : [`What changed:\n${record}`]),
    ].join("\n\n");
  }
  if (prompt.kind === "change") assertCardShowsAll(prompt.items);
  logger.info("manage_dx asked the owner.", {
    event: "manage_dx_prompted",
    threadId: run.threadId,
    kind: prompt.kind,
    topic: prompt.plan.topic,
    operation: prompt.plan.operation,
  });
  const outcome = await askOwner(cardContext(run), prompt);
  if (outcome === "expired")
    return "The owner did not answer the card within 10 minutes, so nothing changed. Ask whether they still want it before trying again.";
  if (!outcome.approved)
    return "The owner cancelled it on the card, so nothing changed. Ask what they would like instead; don't retry the same change.";
  if (!outcome.applied)
    return `The owner approved it, but dx refused the change, so nothing changed: ${outcome.error ?? "unknown error"}`;
  return after(outcome);
};

const changePrompt = (
  _run: RunContext,
  input: InputData,
  fields: {
    readonly title: string;
    readonly scope: string;
    readonly items: ReadonlyArray<DxChangeItem>;
    readonly requests: ReadonlyArray<DxRequest>;
    readonly destructive?: boolean;
    readonly confirmLabel?: string;
    readonly template?: string;
  },
): DxPrompt => ({
  kind: "change",
  title: fields.title.slice(0, 120),
  ...(input.reason === undefined || input.reason === ""
    ? {}
    : { message: input.reason.slice(0, 2_000) }),
  scope: fields.scope,
  ...(fields.confirmLabel === undefined
    ? {}
    : { confirmLabel: fields.confirmLabel }),
  ...(fields.destructive === true ? { destructive: true } : {}),
  items: fitItems(fields.items),
  plan: {
    topic: input.topic,
    operation: input.operation,
    requests: fields.requests,
    ...(fields.template === undefined ? {} : { template: fields.template }),
  } satisfies DxChangePlan,
});

/** Item labels stay short; an item's content is never cut. */
const fitItems = (items: ReadonlyArray<DxChangeItem>) =>
  items.map((item) => ({ ...item, label: item.label.slice(0, 160) }));

/**
 * A card shows every item in full, or dx doesn't offer the change on one:
 * Apply runs the stored plan, so a card that cut content would let the owner
 * approve what they were never shown. A card holds at most 40 items, none
 * over `CARD_ITEM_BUDGET` characters, and `CARD_BUDGET` in all.
 */
const assertCardShowsAll = (items: ReadonlyArray<DxChangeItem>) => {
  const size = items.reduce((total, item) => total + item.content.length, 0);
  if (
    items.length > 40 ||
    size > CARD_BUDGET ||
    items.some((item) => item.content.length > CARD_ITEM_BUDGET)
  )
    fail(
      "This change is too large to show in full on an approval card, so dx won't offer it there. Split it into smaller changes; for a plugin, use a source the owner reviews in Settings → Plugins.",
    );
};

// ─── Skills ──────────────────────────────────────────────────────────────────

interface SkillItem {
  readonly id: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly activeVersion: number;
  readonly effectiveState: string;
  readonly active: {
    readonly manifest: {
      readonly description: string;
      readonly mcpServerIds?: ReadonlyArray<string>;
    };
    readonly instructions: string;
    readonly resources: ReadonlyArray<{ readonly path: string }>;
  };
}

const listSkills = async (run: RunContext, base: string) =>
  ((await settings(run, "GET", base)).data.items ??
    []) as ReadonlyArray<SkillItem>;

const findByName = <T extends { readonly name: string }>(
  items: ReadonlyArray<T>,
  name: string,
  what: string,
) =>
  items.find((item) => item.name === name) ??
  fail(
    `No ${what} named ${name} here. Its ${what}s: ${items.map((item) => item.name).join(", ") || "none"}.`,
  );

const skills = async (run: RunContext, given: InputData) => {
  const input = withSkillFolder(given);
  const op = input.operation;
  if (op === "list") {
    const scopes = [
      target(run, "skills", { ...input, scope: "personal" }, false),
    ];
    if (run.workspace !== undefined)
      scopes.push(
        target(run, "skills", { ...input, scope: "workspace" }, false),
      );
    const listed = await Promise.all(
      scopes.map(async (where) => ({
        scope: where.label,
        skills: (await listSkills(run, where.base)).map((skill) => ({
          name: skill.name,
          enabled: skill.enabled,
          state: skill.effectiveState,
          version: skill.activeVersion,
          description: skill.active.manifest.description,
        })),
      })),
    );
    return JSON.stringify(listed);
  }
  const where = target(run, "skills", input, op !== "read");
  const name = required(input.name, "the skill's name");
  const items = await listSkills(run, where.base);
  if (op === "read") {
    const skill = findByName(items, name, "skill");
    return JSON.stringify({
      name: skill.name,
      enabled: skill.enabled,
      version: skill.activeVersion,
      description: skill.active.manifest.description,
      instructions: skill.active.instructions,
      resources: skill.active.resources.map(({ path }) => path),
    });
  }
  if (op === "create" || op === "update") {
    const existing = items.find((skill) => skill.name === name);
    if (op === "create" && existing !== undefined)
      fail(
        `A skill named ${name} exists here already. Use update to change it.`,
      );
    if (op === "update" && existing === undefined)
      fail(`No skill named ${name} here. Use create to add it.`);
    const description = required(input.description, "the skill's description");
    const instructions = required(
      input.instructions,
      "the skill's instructions",
    );
    const bundle = proposalBundle({
      name,
      description,
      instructions,
      resources: input.resources ?? [],
      mcpServerIds: input.mcp_server_ids ?? [
        ...(existing?.active.manifest.mcpServerIds ?? []),
      ],
      label: `${name} (dx agent)`,
    });
    const preview = await settings(run, "POST", `${where.base}/preview`, {
      json: bundle,
    });
    const integrity = String(preview.data.integrity);
    const card: DxChangeItem[] =
      existing === undefined
        ? [
            text("Description", description),
            code("instructions.md", instructions),
            ...(input.resources ?? []).map(({ path, content }) =>
              code(path, content),
            ),
          ]
        : [
            ...diff(
              "Description",
              existing.active.manifest.description,
              description,
            ),
            ...diff(
              "instructions.md",
              existing.active.instructions,
              instructions,
            ),
            ...(input.resources ?? []).map(({ path, content }) =>
              code(path, content),
            ),
            ...existing.active.resources
              .filter(
                ({ path }) =>
                  !(input.resources ?? []).some((next) => next.path === path),
              )
              .map(({ path }) =>
                text(`${path} (removed)`, "This file is removed."),
              ),
          ];
    if (card.length === 0)
      return `The skill ${name} already has exactly this content; nothing to change.`;
    return confirm(
      run,
      changePrompt(run, input, {
        title:
          existing === undefined
            ? `Create the skill ${name}`
            : `Update the skill ${name} to version ${existing.activeVersion + 1}`,
        scope: where.label,
        items: card,
        confirmLabel: existing === undefined ? "Create skill" : "Update skill",
        requests: [
          existing === undefined
            ? {
                method: "POST",
                path: where.base,
                json: { bundle, reviewedIntegrity: integrity, enabled: true },
              }
            : {
                method: "POST",
                path: `${where.base}/${encodeURIComponent(existing.id)}/versions`,
                json: { bundle, reviewedIntegrity: integrity, activate: true },
              },
        ],
      }),
      () =>
        `${existing === undefined ? "Created" : "Updated"} the ${where.label.toLowerCase()} skill ${name}. It loads in new Threads, not this one. Settings: ${origin(run.bindings)}${where.page}`,
      appliesAtOnce(where.scope),
    );
  }
  const skill = findByName(items, name, "skill");
  const enabled = op === "enable";
  if (op === "enable" || op === "disable") {
    if (skill.enabled === enabled)
      return `The skill ${name} is already ${enabled ? "on" : "off"}.`;
    return confirm(
      run,
      changePrompt(run, input, {
        title: `Turn ${enabled ? "on" : "off"} the skill ${name}`,
        scope: where.label,
        items: [text("Description", skill.active.manifest.description)],
        confirmLabel: enabled ? "Turn on" : "Turn off",
        requests: [
          {
            method: "PATCH",
            path: `${where.base}/${encodeURIComponent(skill.id)}`,
            json: { enabled },
          },
        ],
      }),
      () =>
        `Turned ${enabled ? "on" : "off"} the skill ${name} for new Threads.`,
      appliesAtOnce(where.scope),
    );
  }
  return confirm(
    run,
    changePrompt(run, input, {
      title: `Delete the skill ${name}`,
      scope: where.label,
      destructive: true,
      confirmLabel: "Delete skill",
      items: [
        text("Description", skill.active.manifest.description),
        code("instructions.md", skill.active.instructions),
      ],
      requests: [
        {
          method: "DELETE",
          path: `${where.base}/${encodeURIComponent(skill.id)}`,
        },
      ],
    }),
    () => `Deleted the skill ${name}.`,
  );
};

// ─── Plugins ─────────────────────────────────────────────────────────────────

interface PluginItem {
  readonly id: string;
  readonly name: string;
  readonly displayName: string;
  readonly description: string;
  readonly version?: string;
  readonly enabled: boolean;
  readonly source: { readonly type: string };
  readonly skills: ReadonlyArray<{ readonly name: string }>;
  readonly mcpServers: ReadonlyArray<{ readonly name: string }>;
  readonly code?: {
    readonly permissions?: Record<string, unknown>;
    readonly triggers?: ReadonlyArray<unknown>;
  };
}

/**
 * Whether a plugin's code declares direct triggers. Its code reads their
 * URLs (`ctx.triggers.url`), which are credentials, so a change to such a
 * plugin, or one that adds triggers, waits on the owner's card (#2422).
 */
const declaresTriggers = (code: unknown) => {
  const triggers = (code as { readonly triggers?: unknown } | undefined)
    ?.triggers;
  return Array.isArray(triggers) && triggers.length > 0;
};

const TRIGGERS_NEED_CARD =
  "declares trigger URLs its code reads, which are credentials, so it changes only on the owner's card. Send its files instead (create or update with files), which shows them the card.";

const listPlugins = async (run: RunContext, base: string) =>
  ((await settings(run, "GET", base)).data.items ??
    []) as ReadonlyArray<PluginItem>;

/** What a plugin can do, one sentence a line, as the Plugins page says it. */
const capabilityLines = (contents: {
  readonly skills?: ReadonlyArray<{ readonly name: string }>;
  readonly mcpServers?: ReadonlyArray<{
    readonly name: string;
    readonly endpoint?: string;
    readonly url?: string;
    readonly command?: string;
    readonly args?: ReadonlyArray<string>;
  }>;
  readonly localMcpServers?: ReadonlyArray<{
    readonly name: string;
    readonly command: string;
  }>;
  readonly code?: unknown;
}) => {
  const servers = contents.mcpServers ?? [];
  const lines = pluginCapabilities({
    skills: contents.skills ?? [],
    remoteServers: servers.flatMap(({ name, endpoint, url, command }) =>
      command !== undefined || (endpoint ?? url) === undefined
        ? []
        : [{ name, endpoint: String(endpoint ?? url) }],
    ),
    localServers: [
      ...servers.flatMap(({ name, command, args }) =>
        command === undefined
          ? []
          : [{ name, command: [command, ...(args ?? [])].join(" ") }],
      ),
      ...(contents.localMcpServers ?? []),
    ],
    code: contents.code as PluginBundleCode | undefined,
  }).map(({ text: line }) => line);
  return lines.length === 0 ? "Nothing yet." : lines.join("\n");
};

const toBase64 = (bytes: Uint8Array) => {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
};

const checkFiles = (
  files: ReadonlyArray<{ path: string; content: string }>,
) => {
  if (files.length === 0) fail("Give the plugin's files.");
  let bytes = 0;
  const seen = new Set<string>();
  for (const { path, content } of files) {
    if (
      path === "" ||
      path.startsWith("/") ||
      path.includes("\\") ||
      path
        .split("/")
        .some((part) => part === "" || part === "." || part === "..")
    )
      fail(`${path} is not a relative file path.`);
    if (path.length > MAX_PATH_LENGTH)
      fail(
        `${path.slice(0, 40)}… is longer than ${MAX_PATH_LENGTH} characters.`,
      );
    if (seen.has(path)) fail(`${path} is listed twice.`);
    seen.add(path);
    bytes += new TextEncoder().encode(content).byteLength;
  }
  if (!seen.has("plugin.json"))
    fail(
      "A plugin needs plugin.json at its root. Load the building-plugins skill for the format.",
    );
  if (bytes > MAX_PLUGIN_BYTES)
    fail(
      `The plugin's files hold ${bytes} bytes; at most ${MAX_PLUGIN_BYTES}.`,
    );
};

/** An installed plugin's text files, as dx exports it. */
const pluginFiles = async (run: RunContext, base: string, id: string) => {
  const { response } = await ownerRequest(
    { bindings: run.bindings, ownerUserId: run.owner },
    "GET",
    `/v1/settings${base}/${encodeURIComponent(id)}/export`,
  );
  if (!response.ok) fail("dx could not read the plugin's files.");
  const bytes = new Uint8Array(await response.arrayBuffer());
  const read = await Effect.runPromise(
    Effect.result(
      Effect.gen(function* () {
        const archive = yield* readZipArchive(bytes, {
          maxArchiveBytes: 16 * 1024 * 1024,
          maxEntries: 1_000,
        });
        const files: Array<{ path: string; content: string }> = [];
        const binary: string[] = [];
        for (const entry of archive.entries) {
          const opened = yield* archive.readText(entry, MAX_PLUGIN_BYTES);
          if (opened.ok) files.push({ path: entry.path, content: opened.text });
          else binary.push(entry.path);
        }
        return { files, binary };
      }),
    ),
  );
  return Result.isSuccess(read)
    ? read.success
    : fail("dx could not read the plugin's files.");
};

/** What the previewed plugin can do, for the card. */
const manifestItems = (manifest: Record<string, unknown>) => [
  text(
    "What it can do",
    capabilityLines(manifest as Parameters<typeof capabilityLines>[0]),
  ),
];

/**
 * For a plugin that runs a program: where it would run, that the owner who
 * installs it pays for its Orb time, and about how much. The installer pays
 * for a personal and a workspace install alike (owner decision 12).
 */
const payerItems = async (
  run: RunContext,
  base: string,
  manifest: Record<string, unknown>,
) => {
  const code = manifest.code as { readonly service?: unknown } | undefined;
  if (code?.service === undefined) return [];
  const choice = await settings(
    run,
    "GET",
    base.replace(/\/plugin-bundles$/, "/plugin-orb"),
  ).catch(() => undefined);
  const effective = choice?.data.effective as
    | { readonly kind: "orb"; readonly runnerProfileId: string }
    | { readonly kind: "none" }
    | undefined;
  if (effective === undefined) return [];
  if (effective.kind === "none")
    return [
      text(
        "Who pays",
        "It runs a program on an Orb, and none is chosen yet, so it won't run until one is. Choose one in Settings → Orb Providers → Plugins.",
      ),
    ];
  const scopeBase = base.replace(/\/plugin-bundles$/, "");
  const [defaults, providers] = await Promise.all([
    settings(run, "GET", "/personal/projects").catch(() => undefined),
    settings(run, "GET", `${scopeBase}/orb-providers`).catch(() => undefined),
  ]);
  const catalog = defaults?.data.catalog as
    | {
        readonly profiles?: ReadonlyArray<
          RunnerProfile & { readonly resources: RunnerResources }
        >;
      }
    | undefined;
  const profile = catalog?.profiles?.find(
    ({ id }) => id === effective.runnerProfileId,
  );
  // Who bills the size, as the Plugins page and the Orb picker decide it:
  // the deployment's account shows its own cost label or provides the Orb;
  // a person's or workspace's own account is priced by the provider.
  const account =
    profile === undefined
      ? undefined
      : orbAccountForProfile(
          profile,
          (providers?.data.resolved ?? []) as ReadonlyArray<{
            readonly providerId: string;
            readonly scope: string;
            readonly namedSizes?: true;
          }>,
        );
  const size = profile?.label ?? effective.runnerProfileId;
  const sleeps = `It runs a program on ${size}, which sleeps after 5 idle minutes.`;
  if (account?.scope === "deployment" && profile?.costLabel === undefined)
    return [text("Who pays", `${sleeps} This deployment provides its Orb.`)];
  const price =
    profile === undefined ||
    account === undefined ||
    account.scope === "deployment"
      ? undefined
      : orbSizeHourlyPrice(profile.adapter, profile.id, profile.resources);
  const cost =
    profile?.costLabel !== undefined && account?.scope === "deployment"
      ? `: about ${profile.costLabel}`
      : price === undefined
        ? ""
        : `: about ${price.maximum ? "up to " : ""}$${price.usd.toFixed(price.usd < 0.1 ? 3 : 2)}/hour, billed by the provider to your account; dx charges nothing`;
  return [
    text(
      "Who pays",
      `${sleeps} You pay for its Orb time while it's awake${cost}.`,
    ),
  ];
};

const zipQuery = (name: string, extra: Readonly<Record<string, string>> = {}) =>
  `?${new URLSearchParams({ name: `${name}.zip`, ...extra }).toString()}`;

/**
 * The @dxcode/plugin reference (the building-plugins skill's copy, which a
 * test keeps equal to packages/plugin): README sections and the types'
 * top-level declarations, each with its doc comment.
 */
const pluginReferenceParts = () => [
  ...pluginReadme.split(/\n(?=## )/).map((part) => ({
    source: "README.md",
    text: part.trim(),
  })),
  ...[pluginApiSource, pluginOperationsSource].flatMap((source) =>
    source
      .split(/\n\n(?=\/\*\*|\/\/ ───|export )/)
      .map((part) => part.trim())
      .filter((part) => part !== "")
      .map((text) => ({ source: "@dxcode/plugin types", text })),
  ),
  ...pluginUiReadme.split(/\n(?=##+ )/).map((part) => ({
    source: "@dxcode/plugin-ui",
    text: part.trim(),
  })),
];

/** The full reference, or the parts whose text mentions `query`. */
const pluginDocs = (query: string | undefined) => {
  if (query === undefined || query === "")
    return `The full @dxcode/plugin reference: README.md, then the API's types (src/index.ts), then each operation's types, generated from the operation table (src/operations.generated.ts), then the @dxcode/plugin-ui components for dx-views and MCP Apps cards.\n\n${pluginReadme}\n\n---\n\n${pluginApiSource}\n\n---\n\n${pluginOperationsSource}\n\n---\n\n${pluginUiReadme}`;
  const needle = query.toLowerCase();
  const matches = pluginReferenceParts().filter(({ text }) =>
    text.toLowerCase().includes(needle),
  );
  if (matches.length === 0)
    return `Nothing in the reference mentions ${query}. Read it whole with plugins docs and no query.`;
  let budget = MAX_READ_BYTES;
  const kept: string[] = [];
  for (const { source, text } of matches) {
    const part = `${source}\n\n${text}`.slice(0, budget);
    if (part === "") break;
    kept.push(part);
    budget -= part.length;
  }
  return [
    `${kept.length} of ${matches.length} parts of the @dxcode/plugin reference mention ${query}.`,
    ...kept,
  ].join("\n\n---\n\n");
};

const plugins = async (run: RunContext, input: InputData) => {
  const op = input.operation;
  if (op === "docs") return pluginDocs(input.query);
  if (op === "list") {
    const scopes = [
      target(run, "plugins", { ...input, scope: "personal" }, false),
    ];
    if (run.workspace !== undefined)
      scopes.push(
        target(run, "plugins", { ...input, scope: "workspace" }, false),
      );
    const listed = await Promise.all(
      scopes.map(async (where) => ({
        scope: where.label,
        plugins: (await listPlugins(run, where.base)).map((plugin) => ({
          name: plugin.name,
          displayName: plugin.displayName,
          version: plugin.version,
          enabled: plugin.enabled,
          source: plugin.source.type,
          description: plugin.description,
          skills: plugin.skills.map(({ name }) => name),
          mcpServers: plugin.mcpServers.map(({ name }) => name),
          ...(plugin.code?.permissions === undefined
            ? {}
            : { permissions: plugin.code.permissions }),
        })),
      })),
    );
    return JSON.stringify(listed);
  }
  // A ZIP installs at once, permissions accepted, with no card; its files
  // need not be text the card could show. So a turn the owner did not
  // start takes the files path, whose card shows every file.
  if (
    (op === "create" || op === "update") &&
    input.zip !== undefined &&
    !run.ownerTurn
  )
    fail(
      "This turn was not started by the owner, so a plugin installs or updates only on their card, which shows every file. Send the plugin's files with create or update instead of zip, or ask the owner to install the ZIP. Nothing changed.",
    );
  const where = target(run, "plugins", input, op !== "read");
  const installed = await listPlugins(run, where.base);
  if (op === "create" && input.zip !== undefined)
    return installZip(run, where, installed, input.zip);
  if (op === "create") {
    const files = required(input.files, "the plugin's files");
    checkFiles(files);
    const zip = await writeZip(files);
    const label = required(input.name, "the plugin's name");
    const preview = await settings(
      run,
      "POST",
      `${where.base}/preview${zipQuery(label)}`,
      { zip },
    );
    const manifest = preview.data.manifest as Record<string, unknown>;
    const conflicts = (preview.data.conflicts ?? []) as ReadonlyArray<string>;
    if (conflicts.length > 0)
      fail(`dx cannot install it: ${conflicts.join(" ")}`);
    const name = String(manifest.name);
    if (installed.some((plugin) => plugin.name === name))
      fail(
        `A plugin named ${name} is installed here already. Use update to change it.`,
      );
    const integrity = String(preview.data.integrity);
    return confirm(
      run,
      changePrompt(run, input, {
        title: `Install the plugin ${String(manifest.displayName ?? name)}`,
        scope: where.label,
        confirmLabel: "Install plugin",
        items: [
          text(
            "Plugin",
            `${name}${manifest.version === undefined ? "" : ` ${String(manifest.version)}`}\n${String(manifest.description ?? "")}`,
          ),
          ...manifestItems(manifest),
          ...(await payerItems(run, where.base, manifest)),
          ...files.map(({ path, content }) => code(path, content)),
        ],
        requests: [
          {
            method: "POST",
            path: `${where.base}${zipQuery(label, { integrity, acceptPermissions: "1" })}`,
            zip: toBase64(zip),
          },
        ],
      }),
      () =>
        pluginChanged(
          run,
          name,
          `Installed the ${where.label.toLowerCase()} plugin ${name}. Its tools work in this Thread from your next tool call, replacing a draft of the same name, and in other Threads from their next message; its skills load in new Threads. Settings: ${origin(run.bindings)}${where.page}`,
        ),
    );
  }
  const name = required(input.name, "the plugin's name");
  const plugin = findByName(installed, name, "plugin");
  const path = `${where.base}/${encodeURIComponent(plugin.id)}`;
  if (op === "read" && input.zip !== undefined)
    return exportZip(run, where.base, plugin, input.zip);
  if (op === "update" && input.zip !== undefined)
    return updateZip(run, input, where.label, path, plugin, input.zip);
  if (op === "read") {
    const { files, binary } = await pluginFiles(run, where.base, plugin.id);
    let budget = MAX_READ_BYTES;
    const shown = files.map(({ path: file, content }) => {
      const kept = content.slice(0, Math.max(0, budget));
      budget -= kept.length;
      return kept.length < content.length
        ? { path: file, content: kept, truncated: true }
        : { path: file, content };
    });
    return JSON.stringify({
      name: plugin.name,
      version: plugin.version,
      enabled: plugin.enabled,
      source: plugin.source.type,
      files: shown,
      ...(binary.length === 0 ? {} : { binaryFiles: binary }),
    });
  }
  if (op === "update") {
    if (plugin.source.type !== "zip")
      fail(
        `${name} was installed from ${plugin.source.type === "github" ? "GitHub" : "a share link"}; it updates from its source on the Plugins settings page, not from edited files.`,
      );
    const files = required(input.files, "the plugin's files");
    checkFiles(files);
    const before = await pluginFiles(run, where.base, plugin.id);
    const zip = await writeZip(files);
    const preview = await settings(
      run,
      "POST",
      `${path}/update/preview${zipQuery(name)}`,
      { zip },
    );
    const conflicts = (preview.data.conflicts ?? []) as ReadonlyArray<string>;
    if (conflicts.length > 0)
      fail(`dx cannot update it: ${conflicts.join(" ")}`);
    const manifest = preview.data.manifest as Record<string, unknown>;
    if (String(manifest.name) !== plugin.name)
      fail(
        `plugin.json names ${String(manifest.name)}, not ${plugin.name}. Keep the name to update it.`,
      );
    const permissions = preview.data.permissions as UpdatePermissions;
    const fileItems: DxChangeItem[] = [];
    const old = new Map(before.files.map((file) => [file.path, file.content]));
    for (const file of files) {
      const previous = old.get(file.path);
      if (previous === undefined)
        fileItems.push(code(`${file.path} (new)`, file.content));
      else fileItems.push(...diff(file.path, previous, file.content));
    }
    for (const file of before.files)
      if (!files.some(({ path: next }) => next === file.path))
        fileItems.push(text(`${file.path} (removed)`, "This file is removed."));
    if (fileItems.length === 0)
      return `The plugin ${name} already has exactly these files; nothing to change.`;
    const integrity = String(preview.data.integrity);
    const permissionItem = permissionChangeItem(permissions);
    return confirm(
      run,
      changePrompt(run, input, {
        title: `Update the plugin ${plugin.displayName}${manifest.version === undefined ? "" : ` to ${String(manifest.version)}`}`,
        scope: where.label,
        confirmLabel: "Update plugin",
        items: [
          permissionItem,
          ...settingsOnUpdateItems(preview.data as SettingsOnUpdate),
          ...(await payerItems(run, where.base, manifest)),
          ...fileItems,
        ],
        requests: [
          {
            method: "POST",
            path: `${path}/update${zipQuery(name, { integrity, acceptPermissions: "1", ...reviewedLosing(preview.data as SettingsOnUpdate) })}`,
            zip: toBase64(zip),
          },
        ],
      }),
      () =>
        pluginChanged(
          run,
          name,
          `Updated the plugin ${name}.${settingsOnUpdateNote(preview.data as SettingsOnUpdate)} This Thread uses the new version from your next tool call, and other Threads from their next message.`,
        ),
      // The same code trust the owner gave at install: no new permission,
      // and no code that reads a trigger's URL. A setting the update would
      // leave with no value goes on the card, as one-click Update opens the
      // review for it.
      appliesAtOnce(
        where.scope,
        !permissions.widens &&
          !declaresTriggers(plugin.code) &&
          !declaresTriggers(manifest.code) &&
          ((preview.data as SettingsOnUpdate).settingsLosingValues ?? [])
            .length === 0,
      ),
    );
  }
  if (op === "enable" || op === "disable") {
    const enabled = op === "enable";
    if (plugin.enabled === enabled)
      return `The plugin ${name} is already ${enabled ? "on" : "off"}.`;
    return confirm(
      run,
      changePrompt(run, input, {
        title: `Turn ${enabled ? "on" : "off"} the plugin ${plugin.displayName}`,
        scope: where.label,
        confirmLabel: enabled ? "Turn on" : "Turn off",
        items: enabled ? [text("What it can do", capabilityLines(plugin))] : [],
        requests: [{ method: "PATCH", path, json: { enabled } }],
      }),
      () =>
        pluginChanged(
          run,
          name,
          `Turned ${enabled ? "on" : "off"} the plugin ${name}: in this Thread from your next tool call, and in other Threads from their next message.`,
        ),
      appliesAtOnce(where.scope),
    );
  }
  return confirm(
    run,
    changePrompt(run, input, {
      title: `Remove the plugin ${plugin.displayName}`,
      scope: where.label,
      destructive: true,
      confirmLabel: "Remove plugin",
      items: [
        text(
          "What goes with it",
          [
            ...plugin.skills.map(({ name: skill }) => `Skill ${skill}`),
            ...plugin.mcpServers.map(
              ({ name: server }) => `MCP server ${server}`,
            ),
          ].join("\n") || "Its code.",
        ),
      ],
      requests: [{ method: "DELETE", path }],
    }),
    () =>
      pluginChanged(
        run,
        name,
        `Removed the plugin ${name}. Its tools are gone from your next tool call.`,
      ),
  );
};

// ─── Plugins as ZIP files in the workspace ───────────────────────────────────

const sha256 = async (bytes: Uint8Array) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes.slice()))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

const zipLabel = (path: string) =>
  (path.split("/").at(-1) ?? "plugin.zip").replace(/\.zip$/i, "") || "plugin";

/** Writes an installed plugin's ZIP, exactly as Settings exports it. */
const exportZip = async (
  run: RunContext,
  base: string,
  plugin: PluginItem,
  path: string,
) => {
  const { response } = await ownerRequest(
    { bindings: run.bindings, ownerUserId: run.owner },
    "GET",
    `/v1/settings${base}/${encodeURIComponent(plugin.id)}/export`,
  );
  if (!response.ok) fail("dx could not export the plugin.");
  const bytes = new Uint8Array(await response.arrayBuffer());
  const written = await writeWorkspaceFile(
    run.bindings,
    run.db,
    run.threadId,
    path,
    bytes,
  );
  return JSON.stringify({
    name: plugin.name,
    version: plugin.version,
    source: plugin.source.type,
    zip: written.path,
    bytes: written.size,
    sha256: await sha256(bytes),
  });
};

/**
 * Installs a plugin from a workspace ZIP at once, through the same preview
 * and install routes as an upload in Settings, so the stored package is the
 * ZIP's exact bytes (the install repeats the preview's integrity).
 */
const installZip = async (
  run: RunContext,
  where: {
    readonly base: string;
    readonly label: string;
    readonly page: string;
  },
  installed: ReadonlyArray<PluginItem>,
  path: string,
) => {
  const zip = await readWorkspaceFile(run.bindings, run.db, run.threadId, path);
  const label = zipLabel(path);
  const preview = await settings(
    run,
    "POST",
    `${where.base}/preview${zipQuery(label)}`,
    { zip },
  );
  const manifest = preview.data.manifest as Record<string, unknown>;
  const conflicts = (preview.data.conflicts ?? []) as ReadonlyArray<string>;
  if (conflicts.length > 0)
    fail(`dx cannot install it: ${conflicts.join(" ")}`);
  const name = String(manifest.name);
  if (installed.some((plugin) => plugin.name === name))
    fail(
      `A plugin named ${name} is installed here already. Use update with name ${name} and this zip.`,
    );
  if (declaresTriggers(manifest.code)) fail(`${name} ${TRIGGERS_NEED_CARD}`);
  const integrity = String(preview.data.integrity);
  await settings(
    run,
    "POST",
    `${where.base}${zipQuery(label, { integrity, acceptPermissions: "1" })}`,
    { zip },
  );
  logger.info("manage_dx installed a plugin from a ZIP.", {
    event: "manage_dx_applied",
    mode: "zip",
    threadId: run.threadId,
    topic: "plugins",
    operation: "create",
  });
  return pluginChanged(
    run,
    name,
    `Installed the ${where.label.toLowerCase()} plugin ${name}${manifest.version === undefined ? "" : ` ${String(manifest.version)}`} from ${path} (sha256 ${await sha256(zip)}). Its tools work in this Thread from your next tool call, replacing a draft of the same name, and in other Threads from their next message; its skills load in new Threads. Tell the owner in one line. Settings: ${origin(run.bindings)}${where.page}`,
  );
};

/** Updates an installed plugin from a workspace ZIP at once. */
const updateZip = async (
  run: RunContext,
  input: InputData,
  scope: string,
  path: string,
  plugin: PluginItem,
  zipPath: string,
) => {
  const zip = await readWorkspaceFile(
    run.bindings,
    run.db,
    run.threadId,
    zipPath,
  );
  const preview = await settings(
    run,
    "POST",
    `${path}/update/preview${zipQuery(plugin.name)}`,
    { zip },
  );
  const conflicts = (preview.data.conflicts ?? []) as ReadonlyArray<string>;
  if (conflicts.length > 0) fail(`dx cannot update it: ${conflicts.join(" ")}`);
  const manifest = preview.data.manifest as Record<string, unknown>;
  if (String(manifest.name) !== plugin.name)
    fail(
      `The ZIP's plugin.json names ${String(manifest.name)}, not ${plugin.name}. Keep the name to update it.`,
    );
  if (declaresTriggers(plugin.code) || declaresTriggers(manifest.code))
    fail(`${plugin.name} ${TRIGGERS_NEED_CARD}`);
  const integrity = String(preview.data.integrity);
  const settingsLists = preview.data as SettingsOnUpdate;
  const request = `${path}/update${zipQuery(plugin.name, { integrity, acceptPermissions: "1", ...reviewedLosing(settingsLists) })}`;
  const version =
    manifest.version === undefined ? "" : ` to ${String(manifest.version)}`;
  const done = async () =>
    pluginChanged(
      run,
      plugin.name,
      `Updated the plugin ${plugin.name}${version} from ${zipPath} (sha256 ${await sha256(zip)}).${settingsOnUpdateNote(settingsLists)} This Thread uses the new version from your next tool call, and other Threads from their next message. Tell the owner in one line.`,
    );
  // A setting it would leave with no value waits on the owner's card, as
  // the edited-files path and one-click Update do: a ZIP never empties a
  // setting unseen.
  if ((settingsLists.settingsLosingValues ?? []).length > 0) {
    const hash = await sha256(zip);
    return confirm(
      run,
      changePrompt(run, input, {
        title: `Update the plugin ${plugin.displayName}${version}`,
        scope,
        confirmLabel: "Update plugin",
        items: [
          text("From", `${zipPath} (sha256 ${hash})`),
          permissionChangeItem(preview.data.permissions as UpdatePermissions),
          ...settingsOnUpdateItems(settingsLists),
        ],
        requests: [{ method: "POST", path: request, zip: toBase64(zip) }],
      }),
      () => {
        noteInstalledPluginChange(run.threadId, plugin.name);
        return `Updated the plugin ${plugin.name}${version} from ${zipPath} (sha256 ${hash}).${settingsOnUpdateNote(settingsLists)} This Thread uses the new version from your next tool call, and other Threads from their next message.`;
      },
    );
  }
  await settings(run, "POST", request, { zip });
  logger.info("manage_dx updated a plugin from a ZIP.", {
    event: "manage_dx_applied",
    mode: "zip",
    threadId: run.threadId,
    topic: "plugins",
    operation: "update",
  });
  return done();
};

/**
 * An applied plugin change: this Thread's agent resolves its plugins again
 * before its next tool call, and a draft of the same name gives way.
 */
const pluginChanged = (run: RunContext, name: string, message: string) => {
  noteInstalledPluginChange(run.threadId, name);
  return message;
};

// ─── Secrets and variables ───────────────────────────────────────────────────

interface VariableItem {
  /** From the item's `reference`: the routes name it nowhere else. */
  readonly id: string;
  readonly reference: {
    readonly version: 1;
    readonly kind: "environment-variable";
    readonly id: string;
  };
  readonly name: string;
  readonly kind: "secret" | "variable";
  readonly value: string;
  readonly enabled: boolean;
  readonly updatedAt?: string;
}

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

const listVariables = async (
  run: RunContext,
  where: { readonly base: string; readonly query: string },
) =>
  (
    ((await settings(run, "GET", `${where.base}${where.query}`)).data.items ??
      []) as ReadonlyArray<Omit<VariableItem, "id">>
  ).map((item) => ({ ...item, id: item.reference.id }));

const variables = async (run: RunContext, input: InputData) => {
  const secrets = input.topic === "secrets";
  const op = input.operation;
  const where = target(run, input.topic, input, op !== "list");
  const items = (await listVariables(run, where)).filter(
    ({ kind }) => kind === (secrets ? "secret" : "variable"),
  );
  if (op === "list")
    return JSON.stringify({
      scope: where.label,
      [secrets ? "secrets" : "variables"]: items.map((item) =>
        secrets
          ? {
              name: item.name,
              enabled: item.enabled,
              updatedAt: item.updatedAt,
            }
          : { name: item.name, value: item.value, enabled: item.enabled },
      ),
    });
  const name = required(
    input.name,
    `the ${secrets ? "secret" : "variable"}'s name`,
  );
  if (!NAME.test(name) || name.length > 128)
    fail(
      `${name} is not a valid name: letters, digits, and underscores, not starting with a digit.`,
    );
  if (op === "request") {
    const existing = items.find((item) => item.name === name);
    logger.info("manage_dx asked the owner.", {
      event: "manage_dx_prompted",
      threadId: run.threadId,
      kind: "secret",
      topic: "secrets",
      operation: "request",
    });
    const outcome = await askOwner(cardContext(run), {
      kind: "secret",
      title: `${existing === undefined ? "Add" : "Replace"} the secret ${name}`,
      ...(input.reason === undefined || input.reason === ""
        ? {}
        : { message: input.reason.slice(0, 2_000) }),
      name,
      scope: where.label,
      replaces: existing !== undefined,
      plan: {
        topic: "secrets",
        operation: "request",
        path: where.base,
        query: where.query,
        name,
        scope: where.createScope,
      },
    });
    if (outcome === "expired")
      return `The owner did not enter ${name} within 10 minutes, so nothing was stored.`;
    if (!outcome.approved)
      return `The owner dismissed the card, so ${name} was not stored.`;
    if (!outcome.applied)
      return `dx could not store ${name}: ${outcome.error ?? "unknown error"}`;
    return `Stored the secret ${name} (${where.label}); you never see its value. New Threads and Orb commands get it as $${name}, and plugins granted ${name} read it with ctx.secrets.get("${name}").`;
  }
  if (op === "set") {
    const value = required(input.value, "the variable's value");
    if (value.length > MAX_VARIABLE_VALUE)
      fail(`A variable's value is at most ${MAX_VARIABLE_VALUE} characters.`);
    const existingAny = (await listVariables(run, where)).find(
      (item) => item.name === name,
    );
    if (existingAny?.kind === "secret")
      fail(`${name} is a secret here. Use secrets request to replace it.`);
    if (existingAny !== undefined && existingAny.value === value)
      return `${name} is already ${value}.`;
    return confirm(
      run,
      changePrompt(run, input, {
        title: `${existingAny === undefined ? "Add" : "Change"} the variable ${name}`,
        scope: where.label,
        confirmLabel:
          existingAny === undefined ? "Add variable" : "Change variable",
        items:
          existingAny === undefined
            ? [code(name, value)]
            : diff(name, existingAny.value, value),
        requests: [
          existingAny === undefined
            ? {
                method: "POST",
                path: where.base,
                json: { ...where.createScope, name, kind: "variable", value },
              }
            : {
                method: "POST",
                path: `${where.base}/${encodeURIComponent(existingAny.id)}/rotate${where.query}`,
                json: { value },
              },
        ],
      }),
      () => `Set ${name} (${where.label}) for new Threads.`,
      // Environment variables change only from a signed-in browser (the
      // routes require its session), so a variable always asks.
    );
  }
  const item = findByName(items, name, secrets ? "secret" : "variable");
  return confirm(
    run,
    changePrompt(run, input, {
      title: `Delete the ${secrets ? "secret" : "variable"} ${name}`,
      scope: where.label,
      destructive: true,
      confirmLabel: "Delete",
      items: [
        text(
          name,
          secrets
            ? "Its value is deleted for good. Plugins, MCP servers, and Threads that use it lose it."
            : item.value,
        ),
      ],
      requests: [
        {
          method: "DELETE",
          path: `${where.base}/${encodeURIComponent(item.id)}${where.query}`,
        },
      ],
    }),
    () => `Deleted ${name} (${where.label}).`,
  );
};

// ─── Instructions ────────────────────────────────────────────────────────────

const instructions = async (run: RunContext, input: InputData) => {
  const where = target(run, "instructions", input, input.operation === "set");
  const current = (await settings(run, "GET", where.base)).data as {
    instructions?: string;
    revision?: number;
  };
  if (input.operation === "read")
    return JSON.stringify({
      scope: where.label,
      instructions: current.instructions ?? "",
    });
  const next = input.instructions ?? fail("Give the full new instructions.");
  const items = diff("Instructions", current.instructions ?? "", next);
  if (items.length === 0) return "The instructions already say exactly this.";
  return confirm(
    run,
    changePrompt(run, input, {
      title: `Change the ${where.scope} agent instructions`,
      scope: where.label,
      confirmLabel: "Save instructions",
      items,
      requests: [
        {
          method: where.scope === "workspace" ? "PUT" : "PATCH",
          path: where.base,
          json: { instructions: next, expectedRevision: current.revision ?? 0 },
        },
      ],
    }),
    () => `Saved the ${where.scope} instructions. New Threads follow them.`,
    appliesAtOnce(where.scope),
  );
};

// ─── Models (Custom URL connections) ────────────────────────────────────────

interface ModelConnectionItem {
  readonly id: string;
  readonly name: string;
  readonly kind: string;
  readonly providerId: string;
  readonly baseUrl?: string;
  readonly format?: string;
  readonly enabled: boolean;
  readonly health: { readonly state: string; readonly code: string };
  readonly models: ReadonlyArray<{
    readonly canonical: string;
    readonly upstream?: string;
    readonly spec?: ConnectionModelSpec;
  }>;
}

type ModelInput = NonNullable<InputData["models"]>[number];

/** A model line as the connection stores it, with its details. */
const connectionModelOf = (model: ModelInput) => {
  const [parsed] = parseCustomModelLines(
    model.upstream === undefined || model.upstream === ""
      ? model.model
      : `${model.model} -> ${model.upstream}`,
  ).models;
  if (parsed === undefined)
    return fail(
      `${model.model} is not a model id: no spaces, at most 385 characters.`,
    );
  const details = [
    model.context_window,
    model.output_limit,
    model.input_price,
    model.output_price,
    model.cached_input_price,
    model.cache_write_price,
    model.reasoning,
    model.vision,
  ];
  if (details.every((value) => value === undefined)) return parsed;
  if (
    model.context_window === undefined ||
    model.output_limit === undefined ||
    model.input_price === undefined ||
    model.output_price === undefined
  )
    return fail(
      `${model.model}: details need context_window, output_limit, input_price and output_price together.`,
    );
  return {
    ...parsed,
    spec: {
      contextWindow: model.context_window,
      maxTokens: model.output_limit,
      reasoning: model.reasoning ?? false,
      vision: model.vision ?? false,
      price: {
        input: model.input_price,
        output: model.output_price,
        ...(model.cached_input_price === undefined
          ? {}
          : { cacheRead: model.cached_input_price }),
        ...(model.cache_write_price === undefined
          ? {}
          : { cacheWrite: model.cache_write_price }),
      },
    },
  };
};

/** "subq-savant-1.4: 200K context, 32K output, reasons, $2 / $8 per 1M". */
const modelLine = (model: {
  readonly canonical: string;
  readonly upstream?: string;
  readonly spec?: ConnectionModelSpec;
}) => {
  const name = model.canonical.startsWith("custom/")
    ? model.canonical.slice("custom/".length)
    : model.canonical;
  const sent =
    model.upstream === undefined ? "" : ` (sent as ${model.upstream})`;
  const spec = model.spec;
  if (spec === undefined)
    return `${name}${sent}: dx's limits for it, no price set`;
  const tokens = (count: number) =>
    count % 1_000 === 0 ? `${count / 1_000}K` : String(count);
  return `${name}${sent}: ${tokens(spec.contextWindow)} context, ${tokens(spec.maxTokens)} output${spec.reasoning ? ", reasons" : ""}${spec.vision ? ", reads images" : ""}, $${spec.price.input} in / $${spec.price.output} out per 1M${spec.price.cacheRead === undefined ? "" : `, $${spec.price.cacheRead} cached`}`;
};

const modelConnections = async (run: RunContext, input: InputData) => {
  const op = input.operation;
  const scopes = (write: boolean) => [
    target(run, "models", { ...input, scope: "personal" }, write),
    ...(run.workspace === undefined
      ? []
      : [target(run, "models", { ...input, scope: "workspace" }, write)]),
  ];
  const connectionsIn = async (base: string) =>
    ((await settings(run, "GET", `${base}/connections`)).data.connections ??
      []) as ReadonlyArray<ModelConnectionItem>;
  if (op === "list") {
    const listed = await Promise.all(
      scopes(false).map(async (where) => ({
        scope: where.label,
        connections: (await connectionsIn(where.base)).map((connection) => ({
          name: connection.name,
          kind:
            connection.kind === "custom"
              ? "Custom URL"
              : `${connection.kind} (${connection.providerId}); manage it in Settings`,
          ...(connection.baseUrl === undefined
            ? {}
            : { url: connection.baseUrl }),
          ...(connection.format === undefined
            ? {}
            : { format: connection.format }),
          enabled: connection.enabled,
          health: connection.health.code,
          models: connection.models.map(modelLine),
        })),
      })),
    );
    return JSON.stringify(listed);
  }
  const where = target(run, "models", input, op !== "discover");
  const secretReference = async () => {
    if (input.auth_secret === undefined) return undefined;
    const secrets = target(run, "secrets", input, false);
    const secret = (await listVariables(run, secrets)).find(
      (item) => item.kind === "secret" && item.name === input.auth_secret,
    );
    return (
      secret?.reference ??
      fail(
        `No secret named ${input.auth_secret} in ${where.label}. Ask the owner for the key with secrets request first.`,
      )
    );
  };
  const connections = await connectionsIn(where.base);
  if (op === "discover") {
    const saved =
      input.name === undefined
        ? undefined
        : connections.find((connection) => connection.name === input.name);
    const reference = await secretReference();
    const body =
      saved !== undefined && reference === undefined && input.url === undefined
        ? { connectionId: saved.id }
        : {
            baseUrl: required(
              input.url ?? saved?.baseUrl,
              "the endpoint's url",
            ),
            format: input.format ?? saved?.format ?? "openai-completions",
            apiKeySecret: required(reference, "auth_secret, the key's secret"),
          };
    const found = ((
      await settings(run, "POST", `${where.base}/discover-models`, {
        json: body,
      })
    ).data.models ?? []) as ReadonlyArray<Record<string, unknown>>;
    return JSON.stringify({
      count: found.length,
      models: found.slice(0, 200),
      note:
        found.length > 200
          ? "Showing the first 200 ids; the rest exist too."
          : "Limits and prices appear only where the endpoint's list reports them; take the rest from the provider's documentation.",
    });
  }
  const name = required(input.name, "the connection's name, such as SubQ");
  const existing = connections.find((connection) => connection.name === name);
  if (op === "create") {
    if (existing !== undefined)
      fail(`A model connection named ${name} exists here already; use update.`);
    const url = required(input.url, "the endpoint's url");
    const format = input.format ?? "openai-completions";
    const reference = required(
      await secretReference(),
      "auth_secret, the name of the secret holding the API key",
    );
    const models = required(input.models, "the models it serves").map(
      connectionModelOf,
    );
    if (models.length === 0) fail("Give at least one model.");
    return confirm(
      run,
      changePrompt(run, input, {
        title: `Add the model provider ${name}`,
        scope: where.label,
        confirmLabel: "Add provider",
        items: [
          text(
            "Endpoint",
            `${customModelEndpoint(format, url)}\nAPI key: the secret ${input.auth_secret}`,
          ),
          text("Models", models.map(modelLine).join("\n")),
        ],
        requests: [
          {
            method: "POST",
            path: `${where.base}/connections`,
            json: {
              name,
              kind: "custom",
              providerId: "dx-custom",
              baseUrl: url,
              format,
              apiKeySecret: reference,
              models,
              enabled: true,
            },
          },
        ],
      }),
      () =>
        `Added ${name} with ${models.length} model${models.length === 1 ? "" : "s"}. They appear in the owner's model picker for new messages.`,
    );
  }
  const connection =
    existing ??
    fail(
      `No model connection named ${name} in ${where.label}. Names: ${connections.map((item) => item.name).join(", ") || "none"}.`,
    );
  if (connection.kind !== "custom")
    fail(
      `${name} is a ${connection.kind} connection; manage_dx changes Custom URL connections only. The owner manages it in Settings → Models & Routing.`,
    );
  const path = `${where.base}/connections/${encodeURIComponent(connection.id)}`;
  if (op === "enable" || op === "disable") {
    const enabled = op === "enable";
    if (connection.enabled === enabled)
      return `${name} is already ${enabled ? "on" : "off"}.`;
    return confirm(
      run,
      changePrompt(run, input, {
        title: `Turn ${enabled ? "on" : "off"} the model provider ${name}`,
        scope: where.label,
        confirmLabel: enabled ? "Turn on" : "Turn off",
        items: [text("Provider", connection.baseUrl ?? name)],
        requests: [
          { method: "POST", path: `${path}/enabled`, json: { enabled } },
        ],
      }),
      () => `Turned ${enabled ? "on" : "off"} ${name}.`,
      appliesAtOnce(where.scope),
    );
  }
  if (op === "update") {
    const reference = await secretReference();
    const models = input.models?.map(connectionModelOf);
    if (models !== undefined && models.length === 0)
      fail("Give at least one model.");
    const json = {
      ...(input.url === undefined ? {} : { baseUrl: input.url }),
      ...(input.format === undefined ? {} : { format: input.format }),
      ...(reference === undefined ? {} : { apiKeySecret: reference }),
      ...(models === undefined ? {} : { models }),
    };
    if (Object.keys(json).length === 0)
      fail("Give what changes: url, format, auth_secret, or models.");
    return confirm(
      run,
      changePrompt(run, input, {
        title: `Change the model provider ${name}`,
        scope: where.label,
        confirmLabel: "Save changes",
        items: [
          ...(input.url === undefined && input.format === undefined
            ? []
            : diff(
                "Endpoint",
                `${connection.baseUrl ?? ""} (${connection.format ?? ""})\n`,
                `${input.url ?? connection.baseUrl ?? ""} (${input.format ?? connection.format ?? ""})\n`,
              )),
          ...(reference === undefined
            ? []
            : [text("API key", `Replaced by the secret ${input.auth_secret}`)]),
          ...(models === undefined
            ? []
            : diff(
                "Models",
                `${connection.models.map(modelLine).join("\n")}\n`,
                `${models.map(modelLine).join("\n")}\n`,
              )),
        ],
        requests: [{ method: "PATCH", path, json }],
      }),
      () => `Updated ${name}.`,
    );
  }
  return confirm(
    run,
    changePrompt(run, input, {
      title: `Remove the model provider ${name}`,
      scope: where.label,
      destructive: true,
      confirmLabel: "Remove provider",
      items: [
        text(
          "Provider",
          `${connection.baseUrl ?? name}\n${connection.models.map(modelLine).join("\n")}`,
        ),
      ],
      requests: [{ method: "DELETE", path }],
    }),
    () =>
      `Removed ${name}. Threads and modes that used its models need another model.`,
  );
};

// ─── MCP servers ─────────────────────────────────────────────────────────────

interface ServerItem {
  readonly id: string;
  readonly name: string;
  readonly endpoint: string;
  readonly enabled: boolean;
  readonly authType: string;
  readonly signedIn: boolean;
  readonly tools: ReadonlyArray<{ readonly name: string }>;
}

const mcpServers = async (run: RunContext, input: InputData) => {
  const op = input.operation;
  if (op === "list") {
    const scopes = [
      target(run, "mcp_servers", { ...input, scope: "personal" }, false),
    ];
    if (run.workspace !== undefined)
      scopes.push(
        target(run, "mcp_servers", { ...input, scope: "workspace" }, false),
      );
    const listed = await Promise.all(
      scopes.map(async (where) => ({
        scope: where.label,
        servers: (
          ((await settings(run, "GET", where.base)).data.items ??
            []) as ReadonlyArray<ServerItem>
        ).map((server) => ({
          id: server.id,
          name: server.name,
          url: server.endpoint,
          enabled: server.enabled,
          auth: server.authType,
          signedIn: server.signedIn,
          tools: server.tools.length,
        })),
      })),
    );
    return JSON.stringify(listed);
  }
  const where = target(run, "mcp_servers", input, true);
  const servers = ((await settings(run, "GET", where.base)).data.items ??
    []) as ReadonlyArray<ServerItem>;
  const name = required(input.name, "the server's name");
  if (op === "create") {
    if (servers.some((server) => server.name === name))
      fail(`An MCP server named ${name} exists here already.`);
    const url = required(input.url, "the server's URL");
    let authReference: unknown;
    if (input.auth_secret !== undefined) {
      // Secrets live in the environment variables of the same scope.
      const secret = (
        await listVariables(run, target(run, "secrets", input, false))
      ).find(
        (item) => item.kind === "secret" && item.name === input.auth_secret,
      );
      if (secret === undefined)
        fail(
          `No secret named ${input.auth_secret} in ${where.label}. Ask for it with secrets request first.`,
        );
      authReference = secret?.reference;
    }
    const authType =
      input.oauth === true
        ? "oauth"
        : authReference === undefined
          ? "none"
          : "bearer";
    return confirm(
      run,
      changePrompt(run, input, {
        title: `Add the MCP server ${name}`,
        scope: where.label,
        confirmLabel: "Add server",
        items: [
          text(
            "Server",
            `${url}\nSign-in: ${
              authType === "oauth"
                ? "OAuth, after it is added"
                : authType === "bearer"
                  ? `bearer token from the secret ${input.auth_secret}`
                  : "none"
            }`,
          ),
        ],
        requests: [
          {
            method: "POST",
            path: where.base,
            json: {
              name,
              endpoint: url,
              authType,
              ...(authReference === undefined ? {} : { authReference }),
              timeoutMs: DEFAULT_MCP_TIMEOUT_MS,
            },
          },
        ],
      }),
      () =>
        `Added the MCP server ${name} for new Threads.${
          authType === "oauth"
            ? ` The owner signs in to it at ${origin(run.bindings)}${where.page}.`
            : ""
        }`,
    );
  }
  const server = findByName(servers, name, "MCP server");
  const path = `${where.base}/${encodeURIComponent(server.id)}`;
  if (op === "enable" || op === "disable") {
    const enabled = op === "enable";
    if (server.enabled === enabled)
      return `The MCP server ${name} is already ${enabled ? "on" : "off"}.`;
    return confirm(
      run,
      changePrompt(run, input, {
        title: `Turn ${enabled ? "on" : "off"} the MCP server ${name}`,
        scope: where.label,
        confirmLabel: enabled ? "Turn on" : "Turn off",
        items: [text("Server", server.endpoint)],
        requests: [{ method: "PATCH", path, json: { enabled } }],
      }),
      () => `Turned ${enabled ? "on" : "off"} the MCP server ${name}.`,
      appliesAtOnce(where.scope),
    );
  }
  return confirm(
    run,
    changePrompt(run, input, {
      title: `Remove the MCP server ${name}`,
      scope: where.label,
      destructive: true,
      confirmLabel: "Remove server",
      items: [
        text("Server", `${server.endpoint}\n${server.tools.length} tools`),
      ],
      requests: [{ method: "DELETE", path }],
    }),
    () => `Removed the MCP server ${name}.`,
  );
};

// ─── Triggers ────────────────────────────────────────────────────────────────

/**
 * Plugins' webhook triggers. A trigger's URL is its credential, so the
 * agent lists triggers by name, state, and last delivery, and never sees a
 * URL: create and rotate wait on a card, and Apply runs inside the owner's
 * browser request (the routes refuse anything else, #2422), whose response
 * alone carries the new URLs, with the agent's `template` filled in.
 */
const triggerPlugin = (
  item: { readonly pluginName: string; readonly pluginDisplayName: string },
  name: string,
) =>
  item.pluginName === name ||
  item.pluginDisplayName.toLowerCase() === name.toLowerCase();

/** A trigger's latest request (direct) or delivery (queued), or null. */
const lastDelivery = (trigger: TriggerItem) => {
  const [request] = trigger.requests ?? [];
  if (request !== undefined)
    return { at: request.createdAt, status: request.status };
  const latest = [...trigger.deliveries].sort((left, right) =>
    right.updatedAt.localeCompare(left.updatedAt),
  )[0];
  return latest === undefined
    ? null
    : {
        at: latest.updatedAt,
        status: latest.status,
        attempts: latest.attempts,
      };
};

/** A trigger as the list route answers it: times as ISO text. */
interface TriggerItem {
  readonly id: string;
  readonly pluginName: string;
  readonly pluginDisplayName: string;
  readonly capabilityName: string;
  readonly status: "active" | "paused" | "revoked";
  readonly hmacConfigured: boolean;
  readonly rotatedAt: string;
  readonly deliveryMode?: "direct";
  readonly deliveries: ReadonlyArray<{
    readonly status: string;
    readonly attempts: number;
    readonly updatedAt: string;
  }>;
  readonly requests?: ReadonlyArray<{
    readonly status: number;
    readonly createdAt: string;
  }>;
}

const triggerSummary = (trigger: TriggerItem) => ({
  id: trigger.id,
  plugin: trigger.pluginName,
  name: trigger.capabilityName,
  state: trigger.status,
  delivery: trigger.deliveryMode === "direct" ? "direct" : "queued",
  signed: trigger.hmacConfigured,
  rotatedAt: trigger.rotatedAt,
  lastDelivery: lastDelivery(trigger),
});

const listTriggers = async (run: RunContext, base: string) => {
  const data = (await settings(run, "GET", base)).data as unknown as {
    readonly items: ReadonlyArray<TriggerItem>;
    readonly availableCapabilities: ReadonlyArray<
      Omit<TriggerPluginCapabilityData, "pluginId" | "version"> & {
        readonly pluginId: string;
        readonly version: string;
      }
    >;
  };
  return data;
};

/** The template's placeholders, each naming one of the card's triggers. */
const checkTemplate = (
  template: string | undefined,
  names: ReadonlyArray<string>,
) => {
  if (template === undefined) return undefined;
  const used = [...template.matchAll(CREDENTIAL_PLACEHOLDER)].map(
    ([, name]) => name ?? "",
  );
  if (used.length === 0)
    fail(
      `The template names no trigger. Put {{trigger:<name>}} where each URL goes; this card makes ${names.join(", ")}.`,
    );
  const unknown = used.filter((name) => !names.includes(name));
  if (unknown.length > 0)
    fail(
      `The template names ${[...new Set(unknown)].join(", ")}, which this card does not make. It makes ${names.join(", ")}.`,
    );
  return template;
};

/**
 * The card's items for a template: each line that takes a URL, so the
 * owner sees where every URL will go before they apply (a host other than
 * the service's stands out), then the whole text.
 */
const templateItems = (template: string | undefined) =>
  template === undefined
    ? []
    : [
        text(
          "Where each URL goes",
          template
            .split("\n")
            .flatMap((line) =>
              [...line.matchAll(new RegExp(CREDENTIAL_PLACEHOLDER))].map(
                (match) => {
                  // About 60 characters each side: a one-line template
                  // still shows each spot on its own.
                  const start = Math.max(0, match.index - 60);
                  const end = Math.min(
                    line.length,
                    match.index + match[0].length + 60,
                  );
                  return `${start > 0 ? "…" : ""}${line.slice(start, end).trim()}${end < line.length ? "…" : ""}`;
                },
              ),
            )
            .join("\n"),
        ),
        code("Filled in with the URLs for you", template),
      ];

const ONLY_OWNER_SEES =
  "The URL is the trigger's credential: dx shows it only to you, here, once you apply. The agent never sees it.";

const triggers = async (run: RunContext, input: InputData) => {
  const op = input.operation;
  if (op === "list") {
    const scopes =
      input.scope === undefined
        ? [
            target(run, "triggers", { ...input, scope: "personal" }, false),
            ...(run.workspace === undefined
              ? []
              : [
                  target(
                    run,
                    "triggers",
                    { ...input, scope: "workspace" },
                    false,
                  ),
                ]),
          ]
        : [target(run, "triggers", input, false)];
    const matches = (item: Parameters<typeof triggerPlugin>[0]) =>
      input.name === undefined || triggerPlugin(item, input.name);
    const listed = await Promise.all(
      scopes.map(async (where) => {
        try {
          const data = await listTriggers(run, where.base);
          return {
            scope: where.label,
            triggers: data.items.filter(matches).map(triggerSummary),
            // Queued triggers a person may still make; direct ones come
            // with their plugin.
            canCreate: data.availableCapabilities
              .filter(
                (capability) =>
                  matches(capability) && capability.deliveryMode !== "direct",
              )
              .map((capability) => ({
                plugin: capability.pluginName,
                name: capability.capabilityName,
              })),
          };
        } catch (error) {
          return {
            scope: where.label,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }),
    );
    // A list holds no URL; masked all the same, should one ever appear.
    return redactTriggerCapabilities(JSON.stringify(listed));
  }
  const where = target(run, "triggers", input, true);
  const plugin = required(input.name, "name: the plugin's name");
  const data = await listTriggers(run, where.base);
  const wanted = (name: string) =>
    input.triggers === undefined || input.triggers.includes(name);
  const refuseUnknown = (names: ReadonlyArray<string>) => {
    const missing = (input.triggers ?? []).filter(
      (name) => !names.includes(name),
    );
    if (missing.length > 0)
      fail(
        `${plugin} has no trigger named ${missing.join(", ")} in ${where.label}. Its triggers: ${names.join(", ") || "none"}.`,
      );
  };
  if (op === "create") {
    const offered = data.availableCapabilities.filter((capability) =>
      triggerPlugin(capability, plugin),
    );
    if (offered.length === 0)
      fail(
        `No installed plugin named ${plugin} offers a trigger in ${where.label}. List triggers to see which do.`,
      );
    refuseUnknown(offered.map(({ capabilityName }) => capabilityName));
    const chosen = offered
      .filter(({ capabilityName }) => wanted(capabilityName))
      .sort((left, right) =>
        left.capabilityName.localeCompare(right.capabilityName),
      );
    const direct = chosen.filter(
      ({ deliveryMode }) => deliveryMode === "direct",
    );
    if (direct.length > 0)
      fail(
        `dx made ${direct.map(({ capabilityName }) => capabilityName).join(", ")} with the plugin, so there is nothing to create. Use rotate to show the owner a new URL.`,
      );
    let hmacSecretReference: unknown;
    if (input.auth_secret !== undefined) {
      // Secrets live in the environment variables of the same scope.
      const secret = (
        await listVariables(run, target(run, "secrets", input, false))
      ).find(
        (item) => item.kind === "secret" && item.name === input.auth_secret,
      );
      if (secret === undefined)
        fail(
          `No secret named ${input.auth_secret} in ${where.label}. Ask for it with secrets request first.`,
        );
      hmacSecretReference = secret?.reference;
    }
    const names = chosen.map(({ capabilityName }) => capabilityName);
    const template = checkTemplate(input.template, names);
    return confirm(
      run,
      changePrompt(run, input, {
        title: `Make ${chosen[0]?.pluginDisplayName ?? plugin}'s trigger ${names.length === 1 ? "URL" : "URLs"}`,
        scope: where.label,
        confirmLabel: names.length === 1 ? "Make URL" : "Make URLs",
        items: [
          text(
            "Triggers",
            chosen
              .map(
                (capability) =>
                  `${capability.capabilityName}: ${capability.description}${
                    input.auth_secret === undefined
                      ? ""
                      : ` (deliveries signed with ${input.auth_secret})`
                  }`,
              )
              .join("\n"),
          ),
          text("Who sees the URL", ONLY_OWNER_SEES),
          ...templateItems(template),
        ],
        requests: chosen.map((capability) => ({
          method: "POST" as const,
          path: where.base,
          json: {
            pluginId: capability.pluginId,
            pluginVersion: capability.version,
            capabilityName: capability.capabilityName,
            ...(hmacSecretReference === undefined
              ? {}
              : { hmacSecretReference }),
          },
          credential: capability.capabilityName,
        })),
        ...(template === undefined ? {} : { template }),
      }),
      (outcome) =>
        `Made ${plugin}'s ${names.join(" and ")} (${outcome.results
          .map(({ data }) => (data as { id?: string } | undefined)?.id)
          .filter(Boolean)
          .join(
            ", ",
          )}). dx showed the URLs${template === undefined ? "" : " and the filled-in template"} only to the owner, on the card; you never see them. Tell the owner to copy them from there.`,
    );
  }
  const live = data.items.filter(
    (trigger) => triggerPlugin(trigger, plugin) && trigger.status !== "revoked",
  );
  if (live.length === 0)
    fail(
      `${plugin} has no trigger in ${where.label}. List triggers to see which plugins do.`,
    );
  refuseUnknown(live.map(({ capabilityName }) => capabilityName));
  // By name, then id: the card and its title read the same every time.
  const chosen = live
    .filter(({ capabilityName }) => wanted(capabilityName))
    .sort(
      (left, right) =>
        left.capabilityName.localeCompare(right.capabilityName) ||
        left.id.localeCompare(right.id),
    );
  // Two triggers of one name each get their id on the card.
  const labelOf = (trigger: TriggerItem) =>
    chosen.filter((item) => item.capabilityName === trigger.capabilityName)
      .length > 1
      ? `${trigger.capabilityName} ${trigger.id}`
      : trigger.capabilityName;
  const labels = chosen.map(labelOf);
  const display = chosen[0]?.pluginDisplayName ?? plugin;
  const path = (trigger: TriggerItem) =>
    `${where.base}/${encodeURIComponent(trigger.id)}`;
  if (op === "rotate") {
    const template = checkTemplate(input.template, labels);
    return confirm(
      run,
      changePrompt(run, input, {
        title: `Give ${display}'s ${labels.join(" and ")} ${labels.length === 1 ? "trigger a new URL" : "triggers new URLs"}`,
        scope: where.label,
        destructive: true,
        confirmLabel: labels.length === 1 ? "New URL" : "New URLs",
        items: [
          text(
            "Triggers",
            chosen
              .map((trigger) => `${labelOf(trigger)} (${trigger.status})`)
              .join("\n"),
          ),
          text(
            "What changes",
            `Each old URL stops at once: whatever sends to it is refused until it has the new one.${
              chosen.some(({ deliveryMode }) => deliveryMode === "direct")
                ? " The plugin reads its new URL itself."
                : ""
            }`,
          ),
          text("Who sees the URL", ONLY_OWNER_SEES),
          ...templateItems(template),
        ],
        requests: chosen.map((trigger) => ({
          method: "POST" as const,
          path: `${path(trigger)}/rotate`,
          credential: labelOf(trigger),
        })),
        ...(template === undefined ? {} : { template }),
      }),
      () =>
        `Gave ${display}'s ${labels.join(" and ")} new URLs; the old ones stopped. dx showed them${template === undefined ? "" : " and the filled-in template"} only to the owner, on the card; you never see them. Tell the owner to put them where the old ones were.`,
    );
  }
  if (op === "enable" || op === "disable") {
    const status = op === "enable" ? "active" : "paused";
    const changing = chosen.filter((trigger) => trigger.status !== status);
    if (changing.length === 0)
      return `${display}'s ${labels.join(" and ")} ${labels.length === 1 ? "is" : "are"} already ${status}.`;
    const changed = changing.map(labelOf).join(" and ");
    return confirm(
      run,
      changePrompt(run, input, {
        title: `${op === "enable" ? "Resume" : "Pause"} ${display}'s ${changed}`,
        scope: where.label,
        confirmLabel: op === "enable" ? "Resume" : "Pause",
        items: [text("Triggers", changing.map(labelOf).join("\n"))],
        requests: changing.map((trigger) => ({
          method: "PATCH" as const,
          path: path(trigger),
          json: { status },
        })),
      }),
      () =>
        `${op === "enable" ? "Resumed" : "Paused"} ${display}'s ${changed}.`,
      // Resuming may reopen a URL the owner paused after it leaked, so it
      // waits on their card; pausing only stops one.
      op === "disable" && appliesAtOnce(where.scope),
    );
  }
  const direct = chosen.filter(({ deliveryMode }) => deliveryMode === "direct");
  if (direct.length > 0)
    fail(
      `${direct.map(labelOf).join(", ")} came with the plugin and goes when it is removed. Pause it with disable instead.`,
    );
  return confirm(
    run,
    changePrompt(run, input, {
      title: `Delete ${display}'s ${labels.join(" and ")} ${labels.length === 1 ? "trigger" : "triggers"}`,
      scope: where.label,
      destructive: true,
      confirmLabel: labels.length === 1 ? "Delete trigger" : "Delete triggers",
      items: [
        text("Triggers", labels.join("\n")),
        text("What changes", "Each URL stops at once, for good."),
      ],
      requests: chosen.map((trigger) => ({
        method: "DELETE" as const,
        path: path(trigger),
      })),
    }),
    () => `Deleted ${display}'s ${labels.join(" and ")}.`,
  );
};

// ─── Project scripts ─────────────────────────────────────────────────────────

const SCRIPT_TIMING: Record<ProjectOrbScriptKind, string> = {
  "pre-clone": "It runs before the clone in Orbs dx prepares from now on.",
  setup: "It runs in Orbs dx prepares from now on; existing Orbs keep theirs.",
  resume: "It runs the next time each Orb starts or wakes.",
  "desktop-resume": "It runs the next time a Desktop starts.",
};

const scriptKind = (name: string | undefined) => {
  const kind = required(name, "name: the script's kind").trim();
  return (PROJECT_ORB_SCRIPT_KINDS as ReadonlyArray<string>).includes(kind)
    ? (kind as ProjectOrbScriptKind)
    : fail(
        `${kind} is no project script. Kinds: ${PROJECT_ORB_SCRIPT_KINDS.join(", ")}.`,
      );
};

/**
 * A Project's Orb scripts, read by anyone who reaches the Project (in a
 * shared Thread, only this Thread's unless the owner asked) and
 * changed at once, through the same store and audit as Project settings,
 * only by someone who may manage it. The repository's deprecated Orb files
 * are imported first, so the agent never edits around them.
 */
const projectScripts = async (run: RunContext, input: InputData) => {
  if (input.project_id === undefined && run.projectless)
    fail("This Thread has no Project. Give project_id.");
  const projectId = projectFor(run, input);
  const project = await run.db
    .prepare(
      `SELECT project.name, owner.name AS owner_name FROM projects AS project
         LEFT JOIN "user" AS owner ON owner.id = project.owner_user_id
        WHERE project.id = ?`,
    )
    .bind(projectId)
    .first<{ name: string; owner_name: string | null }>();
  if (
    project === null ||
    !(await projectReachable(run.db, run.owner, projectId as ProjectId))
  )
    return fail(
      `Project ${projectId} is not found, or the owner cannot open it.`,
    );
  await ensureRepositoryOrbFilesImported({
    db: run.db,
    sourceControl: run.sourceControl,
    projectId,
    userId: run.owner,
  });
  const canManage = await canManageProject(run.db, projectId, run.owner);
  const whoManages = `Only ${project.name}'s creator${project.owner_name ? ` (${project.owner_name})` : ""} or a workspace admin can change its scripts`;
  if (input.operation === "list") {
    const scripts = await readProjectOrbScripts(run.db, projectId);
    return JSON.stringify({
      project: project.name,
      canManage,
      ...(canManage ? {} : { note: `${whoManages}; the owner cannot.` }),
      scripts: scripts.map((script) => ({
        kind: script.kind,
        bytes: new TextEncoder().encode(script.body).length,
        updatedAt: script.updatedAt,
      })),
    });
  }
  const kind = scriptKind(input.name);
  if (input.operation === "read") {
    const script = (await readProjectOrbScripts(run.db, projectId)).find(
      (saved) => saved.kind === kind,
    );
    return script === undefined
      ? `${project.name} has no ${kind} script.`
      : JSON.stringify({ project: project.name, kind, body: script.body });
  }
  if (!canManage)
    fail(
      `${whoManages}; the owner cannot, so nothing changed. Give the owner the script to pass on to one of them.`,
    );
  const value = input.operation === "set" ? (input.value ?? "") : "";
  if (value.includes("\0")) fail("A script cannot contain NUL characters.");
  if (new TextEncoder().encode(value).length > MAX_PROJECT_ORB_SCRIPT_BYTES)
    fail(`A script is at most ${MAX_PROJECT_ORB_SCRIPT_BYTES} bytes.`);
  const body = value.trim() === "" ? undefined : value;
  const done =
    body === undefined
      ? `Removed ${project.name}'s ${kind} script.`
      : `Saved ${project.name}'s ${kind} script. ${SCRIPT_TIMING[kind]}`;
  if (!run.ownerTurn) {
    // A script runs in every Orb of the Project, so a turn the owner did
    // not start changes one only through their card, which runs the
    // Project settings route in their own request.
    const before =
      (await readProjectOrbScripts(run.db, projectId)).find(
        (saved) => saved.kind === kind,
      )?.body ?? "";
    if (before === (body ?? ""))
      return `${project.name}'s ${kind} script already says exactly this.`;
    return confirm(
      run,
      changePrompt(run, input, {
        title:
          body === undefined
            ? `Remove ${project.name}'s ${kind} script`
            : `${before === "" ? "Add" : "Change"} ${project.name}'s ${kind} script`,
        scope: `Project ${project.name}`,
        confirmLabel: body === undefined ? "Remove script" : "Save script",
        ...(body === undefined ? { destructive: true } : {}),
        items: diff(`${kind} script`, before, body ?? ""),
        requests: [
          {
            method: "PUT",
            path: `/v1/projects/${encodeURIComponent(projectId)}/orb-scripts/${kind}`,
            json: { body: body ?? "" },
          },
        ],
      }),
      () => done,
    );
  }
  const written = await writeProjectOrbScript(run.db, {
    projectId,
    kind,
    body,
    userId: run.owner,
    requestId: `manage_dx_${crypto.randomUUID()}`,
  });
  if (!written) fail(`${whoManages}; nothing changed.`);
  logger.info("manage_dx changed a project script.", {
    event: "manage_dx_project_script",
    threadId: run.threadId,
    projectId,
    kind,
    action: body === undefined ? "clear" : "set",
  });
  return done;
};

// ─── Tool ────────────────────────────────────────────────────────────────────

/**
 * dx's own line on a card raised in a turn the owner did not start, so they
 * can tell a change they never asked for. The agent cannot write it.
 */
const askedIn = async (db: D1Database, requesterUserId: UserId | undefined) => {
  if (requesterUserId === undefined)
    return "Asked in a turn you did not start: an automation, a GitHub or webhook event, an email, or another Thread.";
  // The handle, which is unique, not only the display name, which a
  // teammate could set to the owner's.
  const person = await db
    .prepare(
      `SELECT u.name, a.username FROM "user" u
         LEFT JOIN personal_account a ON a.user_id = u.id
        WHERE u.id = ?`,
    )
    .bind(requesterUserId)
    .first<{ name: string | null; username: string | null }>();
  const name = person?.name?.trim().slice(0, 80) ?? "";
  const who =
    person?.username == null
      ? name === ""
        ? "a teammate"
        : `${name}, a teammate,`
      : name === ""
        ? `@${person.username}`
        : `${name} (@${person.username})`;
  return `Asked in a turn ${who} started, not you.`;
};

/**
 * `propose` files a change for review on the Settings page, the path the
 * Skills and Plugins pages review (skills/agent-tools.ts), for a change
 * the owner wants to look at later or a plugin from GitHub.
 */
const propose = async (
  legacy: ToolDefinition | undefined,
  given: InputData,
  signal: AbortSignal | undefined,
  asked: string | undefined,
) => {
  const input = withSkillFolder(given);
  // The reviewer reads dx's line on who asked before the agent's note.
  const note =
    asked === undefined
      ? input.reason
      : [asked, input.reason ?? ""]
          .filter((part) => part !== "")
          .join("\n\n")
          .slice(0, 1_000);
  if (legacy === undefined) fail("Proposals are unavailable here.");
  const data =
    input.topic === "skills"
      ? {
          action: "propose",
          scope: input.scope ?? "personal",
          name: input.name,
          description: input.description,
          instructions: input.instructions,
          resources: input.resources,
          mcp_server_ids: input.mcp_server_ids,
          note,
        }
      : {
          action: "propose_plugin",
          scope: input.scope ?? "personal",
          ...(input.url === undefined
            ? { name: input.name }
            : { url: input.url }),
          note,
        };
  const result = (await (legacy as ToolDefinition).run({
    data: Object.fromEntries(
      Object.entries(data).filter(([, value]) => value !== undefined),
    ),
    signal,
  } as never)) as unknown;
  const output =
    typeof result === "object" && result !== null && "output" in result
      ? (result as { output: unknown }).output
      : result;
  return typeof output === "string" ? output : JSON.stringify(output);
};

/**
 * The source control the agent's Durable Object built where it started
 * (`plugins/agent-context.ts`); a tool never builds its own.
 */
const requireSourceControl = (context: ThreadToolsContext) => {
  if (context.sourceControl === undefined)
    throw new Error("manage_dx needs the agent's source-control service.");
  return context.sourceControl;
};

export const createManageDxTool = (
  threadId: string,
  getContext: () => ThreadToolsContext,
  /**
   * Everyone whose message this response has read, the waking one and each
   * that joined it (`useResponseRequesters`); undefined for a message no
   * person wrote.
   */
  responseRequesters: ResponseAuthors,
  submissionId?: string,
): ToolDefinition =>
  defineTool({
    name: "manage_dx",
    description: DESCRIPTION,
    input: Input,
    run: async ({ data, signal }) => {
      const { db, bindings } = getContext();
      const loaded = await loadRunContext(db, threadId);
      // Any turn reads; a turn the owner did not start changes nothing
      // without their card (`confirm`). The response acts for the owner
      // only when every author it read is the owner: a member's request
      // stays theirs when the owner's message joins the same response.
      // A schedule or subscription firing acts for whoever set it up, the
      // owner too, yet a settings change it asks for still waits on the
      // owner's card, as it always has (`actsAsOwner`).
      const actor = responseActor(loaded.owner, responseRequesters);
      const ownerTurn = actsAsOwner(loaded.owner, responseRequesters);
      // The card names the teammate the response acts for.
      const requesterUserId = actor === loaded.owner ? undefined : actor;
      if (!ownerTurn)
        logger.info("manage_dx ran in a turn the owner did not start.", {
          event: "manage_dx_other_turn",
          threadId,
          topic: data.topic,
          operation: data.operation,
          requester: requesterUserId === undefined ? "none" : "not-owner",
        });
      if (!ALLOWED[data.topic].includes(data.operation))
        fail(
          `${data.topic} supports ${ALLOWED[data.topic].join(", ")}; not ${data.operation}.`,
        );
      const asked = ownerTurn ? undefined : await askedIn(db, requesterUserId);
      if (data.operation === "propose")
        return propose(
          createSkillTools(threadId, getContext, submissionId)[0],
          data,
          signal,
          asked,
        );
      const run: RunContext = {
        db,
        bindings,
        sourceControl: requireSourceControl(getContext()),
        threadId,
        ...loaded,
        ...(signal === undefined ? {} : { signal }),
        ownerTurn,
        ...(asked === undefined ? {} : { askedIn: asked }),
      };
      switch (data.topic) {
        case "skills":
          return skills(run, data);
        case "plugins":
          return plugins(run, data);
        case "secrets":
        case "variables":
          return variables(run, data);
        case "instructions":
          return instructions(run, data);
        case "mcp_servers":
          return mcpServers(run, data);
        case "project_scripts":
          return projectScripts(run, data);
        case "models":
          return modelConnections(run, data);
        case "triggers":
          return triggers(run, data);
      }
    },
  });
