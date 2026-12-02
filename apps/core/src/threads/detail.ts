/**
 * A Thread as its routes and its start answer with it: the list item, the
 * detail the agent starts from, and the services both read it through.
 */
import {
  type ThreadData,
  type ThreadDetailData,
  threadAgentUrl,
} from "@dx/api";
import {
  isThreadTitlePending,
  PersistenceUnavailable,
  type Thread,
  type ThreadColor,
  type ThreadId,
} from "@dx/domain";
import { D1Client } from "@effect/sql-d1";
import { Effect, Layer } from "effect";
import { readExecutionWorkspaceReadiness } from "../execution/workspace-readiness.js";
import {
  threadPluginAgentData,
  threadPluginAgentStatement,
} from "../plugins/agents/threads.js";
import { ProjectRepositoryD1 } from "../projects/repository-d1.js";
import { PersonalAgentInstructionsRepositoryD1 } from "../settings/agent-instructions/repository-d1.js";
import { SettingsAudit } from "../settings/audit.js";
import { resolveMcpAgentConnectionsFor } from "../settings/mcp-servers/execution.js";
import { McpServerRepositoryD1 } from "../settings/mcp-servers/repository-d1.js";
import { SettingsService } from "../settings/service.js";
import { resolveSkillAgentData } from "../settings/skills/execution.js";
import { SkillRepositoryD1 } from "../settings/skills/repository-d1.js";
import { SkillService } from "../settings/skills/service.js";
import { WorkspaceRepositoryD1 } from "../settings/workspace/repository-d1.js";
import { WorkspacePolicyRepositoryD1 } from "../settings/workspace-policy/repository-d1.js";
import { WorkspacePolicyService } from "../settings/workspace-policy/service.js";
import {
  initialDispatchStateOf,
  initialDispatchStateStatement,
} from "./initial-dispatch.js";
import { readInboundMessages, readParentColors } from "./list-projection-d1.js";
import { ThreadRepositoryD1 } from "./repository-d1.js";
import { ThreadService } from "./service.js";
import { threadSnoozeData } from "./snooze.js";

/** A child's parent's chosen color, which it shows until it has its own. */
export const parentColorField = (
  parentColors: ReadonlyMap<ThreadId, ThreadColor>,
  thread: Pick<Thread, "parentThreadId">,
) => {
  const color =
    thread.parentThreadId === undefined
      ? undefined
      : parentColors.get(thread.parentThreadId);
  return color === undefined ? {} : { parentColor: color };
};

export const threadData = (thread: Thread): ThreadData => ({
  id: thread.id,
  title: thread.title,
  projectId: thread.projectId,
  visibility: thread.visibility ?? "private",
  createdAt: thread.createdAt,
  updatedAt: thread.updatedAt,
  lastActivityAt: thread.lastActivityAt,
  activityStatus: thread.activityStatus,
  lifecycleState: thread.lifecycleState,
  pinnedAt: thread.pinnedAt,
  ...threadSnoozeData(thread),
  ...(thread.color === undefined ? {} : { color: thread.color }),
  ...(thread.pluginThreadType === undefined
    ? {}
    : { pluginThreadType: thread.pluginThreadType }),
  ...(isThreadTitlePending(thread) ? { titlePending: true } : {}),
  agentUrl: threadAgentUrl(thread.id),
  ...(thread.parentThreadId === undefined
    ? {}
    : { parentThreadId: thread.parentThreadId }),
  ...(thread.startedByThreadId === undefined
    ? {}
    : { startedByThreadId: thread.startedByThreadId }),
  ...(thread.kind === "space" ? { kind: "space" as const } : {}),
});

/** A Thread that was just created: no workspace yet and no messages. */
const NEW_THREAD_WORKSPACE = { ready: false, preparationStatus: null };

export const threadDetailData = Effect.fn("threadDetailData")(function* (
  binding: unknown,
  db: D1Database,
  thread: Thread,
  /** Creation resolves the detail before it inserts the Thread's row. */
  unpersisted = false,
) {
  const [
    mcpConnections,
    skills,
    plugins,
    executionWorkspace,
    parentColors,
    inboundMessages,
    { dispatch: initialDispatch, agent: pluginAgent },
  ] = yield* Effect.all(
    [
      // The Thread in hand names its owner and Project, so the policy does
      // not read the Thread's row again (#1156).
      resolveMcpAgentConnectionsFor(
        binding,
        thread.ownerUserId,
        thread.projectId,
      ).pipe(
        Effect.mapError(
          () => new PersistenceUnavailable({ operation: "resolve MCP policy" }),
        ),
      ),
      resolveSkillAgentData(binding, thread).pipe(
        Effect.mapError(
          () =>
            new PersistenceUnavailable({
              operation: "resolve skill snapshot",
            }),
        ),
      ),
      Effect.succeed([] as const),
      unpersisted
        ? Effect.succeed(NEW_THREAD_WORKSPACE)
        : Effect.tryPromise({
            try: () => readExecutionWorkspaceReadiness(db, thread.id),
            catch: () =>
              new PersistenceUnavailable({
                operation: "resolve execution workspace readiness",
              }),
          }),
      Effect.tryPromise({
        try: () =>
          readParentColors(
            db,
            thread.parentThreadId === undefined ? [] : [thread.parentThreadId],
          ),
        catch: () =>
          new PersistenceUnavailable({
            operation: "resolve parent Thread color",
          }),
      }),
      unpersisted
        ? Effect.succeed([])
        : Effect.tryPromise({
            try: () => readInboundMessages(db, thread.id),
            catch: () =>
              new PersistenceUnavailable({
                operation: "resolve inbound Thread messages",
              }),
          }),
      unpersisted
        ? Effect.succeed({ dispatch: null, agent: undefined })
        : Effect.tryPromise({
            // The plugin agent it runs as, in the same round trip.
            try: async () => {
              const [dispatchRows, agentRows] = await db.batch([
                initialDispatchStateStatement(db, thread.id),
                threadPluginAgentStatement(db, thread.id),
              ]);
              return {
                dispatch: initialDispatchStateOf(dispatchRows?.results[0]),
                agent: threadPluginAgentData(
                  agentRows?.results[0] as
                    | Parameters<typeof threadPluginAgentData>[0]
                    | undefined,
                ),
              };
            },
            catch: () =>
              new PersistenceUnavailable({
                operation: "resolve the first message's admission",
              }),
          }),
    ],
    // Seven reads, each at most one D1 round trip: one round, not two.
    { concurrency: "unbounded" },
  );
  return {
    ...threadData(thread),
    ...parentColorField(parentColors, thread),
    ...(inboundMessages.length === 0 ? {} : { inboundMessages }),
    ...(pluginAgent === undefined ? {} : { pluginAgent }),
    ...(initialDispatch === null
      ? {}
      : {
          initialDispatch:
            initialDispatch.state === "pending"
              ? { state: "pending" as const }
              : {
                  state: "failed" as const,
                  failureCode:
                    initialDispatch.failureCode ??
                    "INITIAL_ADMISSION_UNAVAILABLE",
                },
        }),
    agentInitialization: {
      personalInstructions: thread.agentInstructions.content,
      settingsRevision: thread.agentInstructions.revision,
      settingsVersion: thread.agentInstructions.version,
      selection: thread.selection,
      mcpConnections,
      plugins,
      skills,
    },
    executionWorkspace: {
      ready: executionWorkspace.ready,
      preparationStatus: executionWorkspace.preparationStatus,
    },
    ...("runner" in executionWorkspace &&
    executionWorkspace.runner !== undefined
      ? { runner: executionWorkspace.runner }
      : {}),
  } satisfies ThreadDetailData;
});

export const threadServiceLayer = (db: D1Database) => {
  const d1 = D1Client.layer({ db });
  const workspace = WorkspaceRepositoryD1(db).pipe(Layer.provide(d1));
  const repositories = Layer.mergeAll(
    ProjectRepositoryD1,
    ThreadRepositoryD1,
    PersonalAgentInstructionsRepositoryD1,
    workspace,
  ).pipe(Layer.provide(d1));
  const settings = SettingsService.layer.pipe(Layer.provide(workspace));
  const policy = WorkspacePolicyService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        workspace,
        settings,
        WorkspacePolicyRepositoryD1(db),
        SettingsAudit.layer,
      ),
    ),
  );
  const skillService = SkillService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        SkillRepositoryD1(db),
        McpServerRepositoryD1(db),
        SettingsAudit.layer,
      ),
    ),
  );
  const threads = ThreadService.layer.pipe(
    Layer.provide(Layer.mergeAll(repositories, skillService)),
  );
  return Layer.merge(threads, policy);
};
