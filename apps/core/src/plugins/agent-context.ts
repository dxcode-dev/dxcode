import { env } from "cloudflare:workers";
import { mcpModuleIdFor } from "@dx/domain";
import { FlueError } from "@flue/runtime";
import { getLogger } from "@logtape/logtape";
import { Effect, type Layer } from "effect";
import { readOrbThreadState } from "../agents/orb-free.js";
import { mayUseBugReportTools } from "../bug-reports/agent-tools.js";
import {
  additionalRepositoryDirectories,
  readAdditionalRepositories,
} from "../execution/source-preparation.js";
import type { Bindings } from "../http/types.js";
import { resolveAgentMailbox as resolveMailboxScope } from "../mail/agent-tools.js";
import { LinkedAccounts } from "../notifications/notifications.js";
import { threadRunner } from "../runners/repository.js";
import { markRunFailure } from "../runtime/run-failure.js";
import { waitUntil } from "../runtime/wait-until.js";
import {
  type McpAgentConnectionData,
  resolveMcpAgentConnections,
} from "../settings/mcp-servers/execution.js";
import { resolveLocalMcpAgentConnections } from "../settings/mcp-servers/local-servers.js";
import { loadThreadWorkspaceAgentInstructions } from "../settings/workspace-agent-instructions/thread.js";
import {
  SourceControl,
  type SourceControlShape,
  sourceControlOf,
} from "../source-control/source-control.js";
import { readSpaceAgentPromptData } from "../spaces/agent/prompt-data.js";
import { readStartingSpace } from "../spaces/agent-prompt.js";
import { spacesEnabled } from "../spaces/availability.js";
import { Threads, type ThreadsLayer } from "../threads/threads.js";
import type { PluginAgentDefinition } from "./agents/agents.js";
import { pluginAgentThreadOf } from "./agents/agents.js";
import type { PluginHostContext } from "./host.js";
import {
  clearRepositoryLocalMcpServers,
  clearRepositoryMcpServers,
  discoverRepositoryMcpServers,
  type RepositoryPluginSandbox,
  readRepositoryPlugins,
  recordRepositoryLocalMcpServers,
  resolveRepositoryPlugins,
} from "./repository/repository.js";
import { resolveSubmissionPluginTools } from "./submission-tools.js";
import {
  describeCodePlugins,
  repositoryCodePluginPlaces,
  resolveThreadCodePlugins,
} from "./worker-host/resolve.js";

/** The Worker bindings first-party plugin tools resolve against at call time. */
export const agentPluginHostContext = (): PluginHostContext => {
  const bindings = env as Bindings;
  if (bindings.DB === undefined)
    throw new Error("Plugin host requires the D1 binding.");
  return { db: bindings.DB, bindings };
};

/**
 * What the Thread tools resolve against: the plugin host context, plus the
 * runtime's `waitUntil` for work a route starts and finishes later.
 */
export const agentThreadToolsContext = () => ({
  ...agentPluginHostContext(),
  waitUntil,
  threads: agentThreads(),
  accounts: agentAccounts(),
  sourceControl: agentSourceControl(),
});

let builtSourceControl: SourceControlShape | undefined;

/**
 * Source control for the agent's tools, built once where the agent's Durable
 * Object starts, from its `env` and the runtime's `waitUntil`.
 */
const agentSourceControl = () => {
  builtSourceControl ??= sourceControlOf(
    SourceControl.fromEnv(env as Bindings, { waitUntil }),
  );
  return builtSourceControl;
};

let builtThreads: ThreadsLayer | undefined;
let builtAccounts: Layer.Layer<LinkedAccounts> | undefined;

/** Linked accounts for the agent's tools, built once from its `env`. */
const agentAccounts = () => {
  builtAccounts ??= LinkedAccounts.fromEnv(env as Bindings);
  return builtAccounts;
};

/**
 * The Threads service the agent's tools use, built once where the agent's
 * Durable Object starts, from its `env` and the runtime's `waitUntil`.
 */
const agentThreads = () => {
  builtThreads ??= Threads.fromEnv(env as Bindings, {
    waitUntil,
    sourceControl: agentSourceControl(),
  });
  return builtThreads;
};

/**
 * The plugin tool set for one agent submission, recorded with it, and the
 * MCP servers Code offers in it. Both come from current settings, never from
 * the agent's creation data, so a server connected or signed in to after the
 * Thread started reaches its next submission.
 */
export const resolveAgentPluginTools = async (
  threadId: string,
  submissionId: string,
) => {
  const context = agentPluginHostContext();
  const [tools, mcpConnections, localConnections] = await Promise.all([
    resolveSubmissionPluginTools(context, threadId, submissionId),
    Effect.runPromise(resolveMcpAgentConnections(context.db, threadId)),
    // A failed read of local servers leaves the remote ones working.
    resolveLocalMcpAgentConnections(context.db, threadId).catch(() => []),
  ]);
  // A remote server keeps its module name; a local one with the same name
  // is left out rather than take calls meant for the remote server.
  const moduleOf = (connection: McpAgentConnectionData) =>
    connection.moduleId ??
    mcpModuleIdFor(connection.displayName ?? connection.name);
  const remoteModules = new Set(mcpConnections.map(moduleOf));
  return {
    submissionId,
    tools,
    mcpConnections: [
      ...mcpConnections,
      ...localConnections.filter(
        (connection) => !remoteModules.has(moduleOf(connection)),
      ),
    ],
  };
};

/**
 * Whether this submission's Thread gets the bug report tools: its owner is
 * one of the deployment's report readers. A failed read mounts none.
 */
export const resolveAgentBugReportReader = async (threadId: string) => {
  try {
    return await mayUseBugReportTools(agentPluginHostContext(), threadId);
  } catch {
    return false;
  }
};

/**
 * What the Thread's agent may read of its owner's dx Mail, read from
 * current settings for each submission; undefined when mail is off, the
 * owner turned agent reading off or has no Mail yet, or the read fails
 * (no mailbox tools are mounted then).
 */
export const resolveAgentMailbox = async (threadId: string) => {
  try {
    return await resolveMailboxScope(
      agentPluginHostContext().bindings,
      threadId,
    );
  } catch {
    return undefined;
  }
};

/**
 * The workspace's AGENTS.md as the Thread started with it: an admin's change
 * reaches new Threads only, so open Threads keep their prompt cache.
 * Async, so a missing binding rejects with the other reads instead of
 * throwing while they are already in flight.
 */
export const resolveAgentWorkspaceInstructions = async (threadId: string) =>
  loadThreadWorkspaceAgentInstructions(agentPluginHostContext().db, threadId);

/**
 * The Project's additional repositories with their directories under
 * ~/workspace/repos, for the prompt; empty when it has none or the read
 * failed (logged by the read).
 */
export const resolveAgentAdditionalRepositories = async (threadId: string) => {
  const rows =
    (await readAdditionalRepositories(agentPluginHostContext().db, threadId)) ??
    [];
  const directories = additionalRepositoryDirectories(
    rows.map(({ full_name }) => full_name),
  );
  return rows.map(({ full_name }, index) => ({
    fullName: full_name,
    directory: directories[index] ?? full_name,
  }));
};

/**
 * The Space this submission's Thread is, read from current settings so a
 * renamed Space or a new goal reaches the next message; undefined for any
 * other Thread.
 */
export const resolveAgentSpace = async (threadId: string) => {
  const { db, bindings } = agentPluginHostContext();
  if (!spacesEnabled(bindings)) return undefined;
  return readSpaceAgentPromptData(db, bindings, threadId);
};

/**
 * The Thread's Orb-relevant state (`runsWithoutOrb`), from D1: the server's
 * record, never the creation data a client sent. A Space runs without an Orb.
 */
export const resolveAgentOrbThreadState = async (threadId: string) =>
  readOrbThreadState(agentPluginHostContext().db, threadId);

/**
 * The person's own machine a runner Thread runs on, for the prompt;
 * undefined on an Orb.
 */
export const resolveAgentRunner = async (threadId: string) =>
  threadRunner(agentPluginHostContext().db, threadId);

/**
 * The Space that started this Thread, for the child's prompt; undefined
 * when no Space did, or while Spaces are off (nothing would read a report).
 */
export const resolveAgentStartingSpace = async (threadId: string) => {
  const { db, bindings } = agentPluginHostContext();
  if (!spacesEnabled(bindings)) return undefined;
  return readStartingSpace(db, threadId);
};

/**
 * Installed plugins with code for this submission, with what each one's
 * Dynamic Worker handles. Undefined when none is installed, so a Thread
 * without plugin code records nothing.
 */
/** The plugin agent a Thread runs, as its submission applies it. */
export interface ResolvedThreadAgent {
  readonly pluginId: string;
  readonly pluginName: string;
  readonly pluginDisplayName: string;
  readonly modeKey?: string;
  readonly definition: PluginAgentDefinition;
}

export const resolveAgentCodePlugins = async (threadId: string) => {
  const { db, bindings } = agentPluginHostContext();
  // Independent reads: one round trip instead of two. The owner's row
  // carries the plugin agent the Thread runs, when it runs one.
  const [owner, plugins] = await Promise.all([
    db
      .prepare(
        `SELECT thread.owner_user_id, agent.plugin_id, agent.plugin_name,
                agent.plugin_display_name, agent.plugin_version, agent.mode_key,
                agent.definition_json
           FROM threads thread
           LEFT JOIN plugin_agent_thread agent
             ON agent.thread_id = thread.id
            AND agent.owner_user_id = thread.owner_user_id
          WHERE thread.id = ? LIMIT 1`,
      )
      .bind(threadId)
      .first<{
        owner_user_id: string;
        plugin_id: string | null;
        plugin_name: string | null;
        plugin_display_name: string | null;
        plugin_version: string | null;
        mode_key: string | null;
        definition_json: string | null;
      }>(),
    resolveThreadCodePlugins(bindings, db, threadId),
  ]);
  if (owner === null) return undefined;
  const bound =
    owner.plugin_id === null ||
    owner.plugin_name === null ||
    owner.plugin_version === null ||
    owner.definition_json === null
      ? undefined
      : pluginAgentThreadOf({
          plugin_id: owner.plugin_id,
          plugin_name: owner.plugin_name,
          plugin_version: owner.plugin_version,
          mode_key: owner.mode_key,
          definition_json: owner.definition_json,
        });
  let agent: ResolvedThreadAgent | undefined;
  if (bound !== undefined) {
    // Fail closed: without its plugin the Thread would run as a plain dx
    // agent, without the agent's instructions or tool limits.
    const plugin = plugins.find(
      ({ pluginId, loadError }) =>
        pluginId === bound.pluginId && loadError === undefined,
    );
    if (plugin === undefined || plugin.code.permissions.agents !== true)
      // Flue keeps only a FlueError's message on the failed settlement,
      // and the Thread's error card reads its stamp.
      throw new FlueError({
        type: "plugin_agent_unavailable",
        message: markRunFailure({
          class: "account",
          code: "PLUGIN_AGENT_UNAVAILABLE",
          message: `This Thread runs the ${bound.definition.display?.label ?? bound.definition.name} agent from the ${owner.plugin_display_name ?? bound.pluginName} plugin, which no longer runs for you or no longer may run agents. Enable or reinstall the plugin in Settings → Plugins, then retry.`,
          retryable: false,
        }),
        details: "",
        dev: "",
        meta: { code: "PLUGIN_AGENT_UNAVAILABLE", pluginId: bound.pluginId },
      });
    agent = {
      pluginId: bound.pluginId,
      pluginName: bound.pluginName,
      pluginDisplayName: plugin.displayName,
      ...(bound.modeKey === undefined ? {} : { modeKey: bound.modeKey }),
      definition: bound.definition,
    };
  }
  return plugins.length === 0
    ? undefined
    : {
        ownerUserId: owner.owner_user_id,
        plugins,
        ...(agent === undefined ? {} : { agent }),
      };
};

const repositoryLogger = getLogger(["dx", "plugins", "repository"]);

/**
 * The plugins the Thread's repository carries, read from its Orb once the
 * submission's activation is ready, with their code started. Skills named
 * like a `.agents/skills` skill or one in `reservedSkillNames` are left out.
 * Reading never fails the submission: a failure loads none and is logged.
 */
export const resolveAgentRepositoryPlugins = async (
  threadId: string,
  activation: Promise<RepositoryPluginSandbox>,
  reservedSkillNames: ReadonlySet<string>,
  /** Installed plugins with code this submission already runs. */
  installedCodePlugins = 0,
) => {
  // Whatever doesn't reach discovery below loads no repository server.
  const forgetServers = () =>
    Promise.all([
      clearRepositoryMcpServers(agentPluginHostContext().db, threadId),
      clearRepositoryLocalMcpServers(agentPluginHostContext().db, threadId),
    ]).catch(() => undefined);
  try {
    const sandbox = await activation;
    const read = await readRepositoryPlugins(sandbox);
    if (read === undefined) {
      await forgetServers();
      return undefined;
    }
    // Flue discovers `.agents/skills` under the sandbox's working folder.
    const repositorySkills = await sandbox
      .readdir(`${sandbox.cwd.replace(/\/$/, "")}/.agents/skills`)
      .catch(() => [] as string[]);
    const { db, bindings } = agentPluginHostContext();
    const resolution = await resolveRepositoryPlugins(
      db,
      threadId,
      read,
      new Set([...reservedSkillNames, ...repositorySkills]),
    );
    if (resolution === undefined) {
      await forgetServers();
      return undefined;
    }
    // Only as many as a Thread runs start a worker; a gate past them
    // stays to refuse tool calls.
    const places = repositoryCodePluginPlaces(
      threadId,
      resolution.plugins.flatMap(({ code: install }) =>
        install === undefined ? [] : [install],
      ),
      installedCodePlugins,
    );
    const code = [
      ...(await describeCodePlugins(bindings, db, places.placed)),
      ...places.refusing,
    ];
    const mcp = await discoverRepositoryMcpServers(
      db,
      threadId,
      resolution.projectId,
      resolution.plugins.map(({ name, mcpServers }) => ({
        name,
        servers: mcpServers,
      })),
    );
    const local = await recordRepositoryLocalMcpServers(
      db,
      bindings.DX_STORAGE,
      threadId,
      resolution.projectId,
      resolution.plugins.map(({ name, mcpServers, package: pkg }) => ({
        name,
        servers: mcpServers,
        ...(pkg === undefined ? {} : { package: pkg }),
      })),
    );
    const skipped = [...resolution.skipped, ...mcp.skipped, ...local.skipped];
    if (skipped.length > 0)
      repositoryLogger.info("Some repository plugins were skipped.", {
        event: "repository_plugins_skipped",
        threadId,
        skipped,
      });
    return {
      ownerUserId: resolution.ownerUserId,
      commit: resolution.commit,
      plugins: resolution.plugins.map(
        ({ name, displayName, folder, integrity, skills }) => ({
          name,
          displayName,
          folder,
          integrity,
          skills,
        }),
      ),
      skipped,
      code,
      mcpConnections: [...mcp.connections, ...local.connections],
    };
  } catch (error) {
    await forgetServers();
    repositoryLogger.warn("The repository's plugins could not be read.", {
      event: "repository_plugins_unavailable",
      threadId,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
};
