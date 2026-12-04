import { parseMessageAuthor } from "@dx/api";
import type { Context } from "@earendil-works/pi-ai";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
  configureRetryPolicy,
  dispatch,
  observe,
  setProvider,
} from "@flue/runtime";
import { createAgentRouter } from "@flue/runtime/routing";
import { Hono } from "hono";
import { authenticate } from "../../../src/auth/authenticate.js";
import { authorizeThread } from "../../../src/auth/authorize-thread.js";
import {
  errorHandler,
  notFoundHandler,
} from "../../../src/http/http-errors.js";
import { requestId } from "../../../src/http/request-id.js";
import { requestLogging } from "../../../src/http/request-logging.js";
import type { AppEnv } from "../../../src/http/types.js";
import { installFlueObservation } from "../../../src/observability/flue.js";
import { projectRoutes } from "../../../src/projects/routes.js";
import { settingsRoutes } from "../../../src/settings/routes.js";
import { attributeSubmission } from "../../../src/thread-sharing/middleware.js";
import { createThreadMessageEditRoutes } from "../../../src/threads/message-edit-route.js";
import { createThreadMessageQueueRoutes } from "../../../src/threads/message-queue-routes.js";
import { createThreadRoutes } from "../../../src/threads/routes.js";
import { FixtureClaudeCodeAgent } from "./agents/fixture-claude-code-agent.js";
import { FixtureDxHistoryAgent } from "./agents/fixture-dx-history-agent.js";
import { FixtureLifecycleAgent } from "./agents/fixture-lifecycle-agent.js";
import { FixturePlanAgent } from "./agents/fixture-plan-agent.js";
import { armAttachmentPoison } from "./attachment-poison.js";
import { claudeCodeCalls } from "./claude-code-history.js";
import { dxHistoryCalls } from "./dx-history.js";
import { heavyTurnResponses } from "./heavy-history.js";
import { planLimitRoutes } from "./plan-limit.js";
import { recoveryWakes } from "./recovery-probe.js";
import {
  commandRuns,
  failNextActivation,
  hangNextActivation,
  isHoldingTurn,
  releaseHeldTurn,
  settleDelayedCommand,
} from "./sandbox.js";

// A context window large enough that the heavy-history Thread never compacts.
const faux = fauxProvider({
  models: [{ id: "faux-1", contextWindow: 100_000_000 }],
});
faux.setResponses([
  fauxAssistantMessage(
    [
      fauxToolCall("write", {
        path: "/home/user/dx-reference-marker.txt",
        content: "reference-lifecycle",
      }),
    ],
    { stopReason: "toolUse" },
  ),
  fauxAssistantMessage("first-complete"),
  fauxAssistantMessage(
    [
      fauxToolCall("read", { path: "/home/user/dx-reference-marker.txt" }),
      fauxToolCall("read", { path: "/.dx/initialization-count" }),
      fauxToolCall("read", { path: "/.dx/instance-id" }),
    ],
    { stopReason: "toolUse" },
  ),
  fauxAssistantMessage("continuation-complete"),
  fauxAssistantMessage(
    [fauxToolCall("bash", { command: "delayed-reference-command" })],
    { stopReason: "toolUse" },
  ),
  fauxAssistantMessage([fauxToolCall("read", { path: "/.dx/orphan-state" })], {
    stopReason: "toolUse",
  }),
  fauxAssistantMessage([fauxToolCall("read", { path: "/.dx/orphan-state" })], {
    stopReason: "toolUse",
  }),
  fauxAssistantMessage([fauxText("post-abort-complete")]),
  fauxAssistantMessage("retry-admission-complete"),
  fauxAssistantMessage("follow-up-image-complete"),
  fauxAssistantMessage("activation-first-complete"),
  fauxAssistantMessage("activation-resume-complete"),
]);
setProvider(faux.provider);
installFlueObservation();
// Recovery that keeps failing retries after 1, 2 and 4 s, then gives up
// (dx keeps Flue's default: 30 s doubling to 8 minutes).
configureRetryPolicy({
  recoveryRetryPolicy: ({ attempt }) =>
    attempt <= 3 ? 1_000 * 2 ** (attempt - 1) : undefined,
});

/** An answer listing the user messages the model was given, tags removed. */
const seenMessages = (context: {
  readonly messages: ReadonlyArray<{ role: string; content: unknown }>;
}) =>
  fauxAssistantMessage(
    `seen: ${context.messages
      .flatMap((message) =>
        message.role !== "user"
          ? []
          : [
              parseMessageAuthor(
                typeof message.content === "string"
                  ? message.content
                  : (message.content as Array<{ type: string; text?: string }>)
                      .filter((block) => block.type === "text")
                      .map((block) => block.text ?? "")
                      .join(""),
              ).text,
            ],
      )
      .join(" | ")}`,
  );

/**
 * What each model call of the edit-cache scenario was given: the parts of
 * the request a provider's prompt cache keys on.
 */
const modelRequests: Array<{
  readonly systemPrompt: string | undefined;
  readonly tools: string;
  readonly messages: ReadonlyArray<string>;
}> = [];
/** JSON with object keys in one order, so equal values print equal. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, inner: unknown) =>
    inner !== null && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(
          Object.entries(inner).sort(([left], [right]) =>
            left < right ? -1 : left > right ? 1 : 0,
          ),
        )
      : inner,
  );
/**
 * A message as a provider receives it: its role and content, and a tool
 * result's call and outcome. Timestamps, usage and durations stay in dx.
 */
const sentToProvider = (message: Context["messages"][number]) =>
  canonical({
    role: message.role,
    content: message.content,
    ...("toolsAdded" in message ? { toolsAdded: message.toolsAdded } : {}),
    ...(message.role === "toolResult"
      ? {
          toolCallId: message.toolCallId,
          toolName: message.toolName,
          isError: message.isError,
        }
      : {}),
  });
const recorded =
  (answer: (context: Context) => ReturnType<typeof fauxAssistantMessage>) =>
  (context: Context) => {
    modelRequests.push({
      systemPrompt: context.systemPrompt,
      tools: canonical(context.tools ?? []),
      messages: context.messages.map(sentToProvider),
    });
    return answer(context);
  };

/** The long Thread of the recovery-loop scenario: steps × parallel calls. */
const RECOVERY_HISTORY_STEPS = 20;
const RECOVERY_HISTORY_CALLS = 260;

// Model steps for scenarios that run after the scripted lifecycle above.
const scenarioResponses = {
  // Messages sent while the turn holds wait in the queue, where they are
  // edited and withdrawn; the turn's next step reads what is left.
  "queue-edit": () => [
    fauxAssistantMessage(
      [fauxToolCall("bash", { command: "hold-until-released" })],
      { stopReason: "toolUse" },
    ),
    seenMessages,
    seenMessages,
    seenMessages,
  ],
  "stop-queue": () => [
    fauxAssistantMessage([fauxToolCall("bash", { command: "hold-turn" })], {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("after-stop-complete"),
  ],
  "archive-queue": () => [
    fauxAssistantMessage([fauxToolCall("bash", { command: "hold-turn" })], {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("after-restore-complete"),
  ],
  "stop-deaf": () => [
    fauxAssistantMessage([fauxToolCall("bash", { command: "deaf-hold" })], {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("after-deaf-stop-complete"),
  ],
  // #1770: one reply calls two tools under the same ID. Neither may run;
  // the retry's single call runs once, and the Thread takes its next message.
  "duplicate-tool-calls": () => [
    fauxAssistantMessage(
      [
        fauxToolCall(
          "bash",
          { command: "fixture-count duplicate" },
          { id: "call_duplicate" },
        ),
        fauxToolCall(
          "bash",
          { command: "fixture-count duplicate" },
          { id: "call_duplicate" },
        ),
      ],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage(
      [fauxToolCall("bash", { command: "fixture-count retried" })],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("duplicate-retry-complete"),
    fauxAssistantMessage("after-duplicate-complete"),
  ],
  // #1770: one reply asks for four images at once, and storing one fails,
  // as storage does once its Durable Object resets. The run must fail with
  // that error, never write its failure on the open batch, and the Thread
  // must answer its next message.
  "interrupted-tool-batch": () => [
    fauxAssistantMessage(
      ["one", "two", "poisoned", "four"].map((name) =>
        fauxToolCall("fixture_image", { name }, { id: `call_image_${name}` }),
      ),
      { stopReason: "toolUse" },
    ),
    recorded(() => fauxAssistantMessage("after-interrupted-batch")),
  ],
  // thr_71d32d94: mid-loop, the provider answers with no text, thinking, or
  // tool call but reports usage (faux usage counts the prompt). The turn must
  // ask again and finish its work, not settle on the empty reply.
  "empty-reply-with-usage": () => [
    recorded(() =>
      fauxAssistantMessage(
        [fauxToolCall("bash", { command: "fixture-count before-empty" })],
        { stopReason: "toolUse" },
      ),
    ),
    recorded(() => fauxAssistantMessage([])),
    recorded(() =>
      fauxAssistantMessage(
        [fauxToolCall("bash", { command: "fixture-count after-empty" })],
        { stopReason: "toolUse" },
      ),
    ),
    recorded(() => fauxAssistantMessage("empty-reply-recovered")),
  ],
  // #1934: a long Thread whose next turn is wedged in recovery. The first
  // turn writes over 5,000 history items; the second holds until the probe
  // wedges it; the third runs once recovery has given up.
  "recovery-loop": () => [
    ...Array.from({ length: RECOVERY_HISTORY_STEPS }, (_, step) =>
      fauxAssistantMessage(
        Array.from({ length: RECOVERY_HISTORY_CALLS }, (_, call) =>
          fauxToolCall(
            "fixture_fetch",
            { bytes: 64, seed: step * RECOVERY_HISTORY_CALLS + call },
            { id: `long-${step}-${call}` },
          ),
        ),
        { stopReason: "toolUse" },
      ),
    ),
    fauxAssistantMessage("long-history-complete"),
    fauxAssistantMessage([fauxToolCall("bash", { command: "hold-turn" })], {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("after-recovery-complete"),
  ],
  unready: () => [
    fauxAssistantMessage("unready-first-complete"),
    fauxAssistantMessage("unready-follow-up-complete"),
  ],
  // An edit's first model call, against the original call it replaces. The
  // second turn writes a file at the workspace root, a side effect the edit
  // keeps; every call is recorded.
  "edit-cache": () => [
    recorded(seenMessages),
    recorded(() =>
      fauxAssistantMessage(
        [
          fauxToolCall("write", {
            path: "/home/user/edit-cache-kept.txt",
            content: "kept",
          }),
        ],
        { stopReason: "toolUse" },
      ),
    ),
    recorded(seenMessages),
    recorded(seenMessages),
    recorded(seenMessages),
  ],
  // Editing an earlier message: each answer names the user messages the
  // model was given, so the test sees what the rewind left in its context.
  // The second turn runs a command, a side effect the edit does not undo;
  // the last turn holds until the edit stops it.
  "edit-rewind": () => [
    seenMessages,
    fauxAssistantMessage(
      [fauxToolCall("bash", { command: "fixture-count edit-side-effect" })],
      { stopReason: "toolUse" },
    ),
    seenMessages,
    seenMessages,
    seenMessages,
    fauxAssistantMessage([fauxToolCall("bash", { command: "hold-turn" })], {
      stopReason: "toolUse",
    }),
    seenMessages,
  ],
  // Deleting a read message: as editing, but nothing replaces it; the
  // second turn's command is a side effect the delete does not undo.
  "delete-rewind": () => [
    seenMessages,
    fauxAssistantMessage(
      [fauxToolCall("bash", { command: "fixture-count delete-side-effect" })],
      { stopReason: "toolUse" },
    ),
    seenMessages,
    seenMessages,
    seenMessages,
    seenMessages,
  ],
};

/** Every settlement Flue reports, as live observers see it. */
const settlements: Array<{
  threadId: string;
  submissionId: string;
  outcome: string;
  error?: string;
  at: number;
}> = [];
/** Each agent model call: what it answered, the usage it reported, and its error. */
const modelTurns: Array<{
  threadId: string;
  isError: boolean;
  outputBlocks: number;
  usage?: unknown;
  error?: string;
}> = [];
observe((event) => {
  if (
    event.type !== "turn" ||
    event.purpose !== "agent" ||
    event.instanceId === undefined
  )
    return;
  modelTurns.push({
    threadId: event.instanceId,
    isError: event.isError,
    outputBlocks: event.response.output?.content.length ?? 0,
    usage: event.response.usage,
    ...(event.response.error === undefined
      ? {}
      : { error: event.response.error.message }),
  });
});
/** Flue's error and warning log lines, by Thread: rule names only, no content. */
const flueLogs: Array<{
  threadId: string;
  level: string;
  message: string;
  attributes?: unknown;
}> = [];
observe((event) => {
  if (
    event.type !== "log" ||
    event.instanceId === undefined ||
    event.level === "info"
  )
    return;
  flueLogs.push({
    threadId: event.instanceId,
    level: event.level,
    message: event.message,
    ...(event.attributes === undefined ? {} : { attributes: event.attributes }),
  });
});
observe((event) => {
  if (event.type !== "submission_settled" || event.instanceId === undefined)
    return;
  settlements.push({
    threadId: event.instanceId,
    submissionId: event.submissionId,
    outcome: event.outcome,
    ...(event.error === undefined ? {} : { error: event.error.message }),
    at: Date.now(),
  });
});

const observedReferenceHeaders: string[] = [];
const observedUpdateOffsets: string[] = [];
const nativeAdmissionStatuses: number[] = [];
let injectedUpdatesFailure = false;
let rejectNextInitialDispatch = false;
const initialThreadRows = new Map<string, unknown>();
const fixtureDb = (bindings: AppEnv["Bindings"]) => {
  if (bindings.DB === undefined)
    throw new Error("Fixture D1 binding is missing.");
  return bindings.DB;
};
const fixtureAi = { run: async () => ({}) } as unknown as Ai;
const threadRoutes = createThreadRoutes(
  (request) => {
    if (rejectNextInitialDispatch) {
      rejectNextInitialDispatch = false;
      return Promise.reject(new Error("Fixture rejected initial admission."));
    }
    return dispatch(FixtureLifecycleAgent, request);
  },
  // The reference lifecycle makes no model calls beyond its faux provider.
  async () => undefined,
  undefined,
  undefined,
  // Archiving stops the fixture's agent, as it stops DxAgent in Core.
  async (threadId, env) => {
    const response = await createAgentRouter(FixtureLifecycleAgent).request(
      `/${threadId}/abort`,
      { method: "POST" },
      env,
    );
    if (!response.ok) throw new Error(`Abort failed (${response.status}).`);
  },
);
const app = new Hono<AppEnv>();
app.use("*", async (context, next) => {
  (context.env as { AI?: Ai }).AI ??= fixtureAi;
  await next();
});
app.use("*", requestId);
app.use("*", requestLogging);
app.use("*", async (context, next) => {
  const sequence = context.req.header("x-dx-reference-request");
  if (sequence !== undefined) observedReferenceHeaders.push(sequence);
  const url = new URL(context.req.url);
  if (url.searchParams.get("view") === "updates") {
    const offset = url.searchParams.get("offset");
    if (offset !== null) observedUpdateOffsets.push(offset);
  }
  if (
    !injectedUpdatesFailure &&
    url.searchParams.get("view") === "updates" &&
    sequence !== undefined
  ) {
    injectedUpdatesFailure = true;
    return context.json({ fixture: "injected_updates_failure" }, 503);
  }
  await next();
  const nativeAbortThreadId = /^\/v1\/agents\/dx\/([^/]+)\/abort$/.exec(
    url.pathname,
  )?.[1];
  if (
    context.req.method === "POST" &&
    /^\/v1\/agents\/dx\/[^/]+$/.test(url.pathname)
  ) {
    nativeAdmissionStatuses.push(context.res.status);
  }
  if (
    context.req.method === "POST" &&
    context.res.status === 200 &&
    nativeAbortThreadId !== undefined
  ) {
    // Release the signal-deaf command only after Flue has produced the abort receipt.
    settleDelayedCommand(nativeAbortThreadId);
  }
  if (
    context.req.method === "POST" &&
    url.pathname === "/v1/threads" &&
    context.res.status === 201
  ) {
    const body = await context.res.clone().json<{ data: { id: string } }>();
    const row = await fixtureDb(context.env)
      .prepare(
        "SELECT id, project_id, owner_user_id, created_at, updated_at, last_activity_at, activity_status FROM threads WHERE id = ?",
      )
      .bind(body.data.id)
      .first();
    initialThreadRows.set(body.data.id, row);
  }
});
app.get("/__fixture/reference-headers", (context) =>
  context.json({
    sequences: observedReferenceHeaders,
    updateOffsets: observedUpdateOffsets,
    nativeAdmissionStatuses,
    injectedUpdatesFailure,
  }),
);
app.get("/__fixture/state/:threadId", async (context) => {
  const threadId = context.req.param("threadId");
  const currentThreadRow = await fixtureDb(context.env)
    .prepare(
      "SELECT id, project_id, owner_user_id, created_at, updated_at, last_activity_at, activity_status FROM threads WHERE id = ?",
    )
    .bind(threadId)
    .first();
  const activities = await fixtureDb(context.env)
    .prepare(
      "SELECT kind, occurred_at FROM thread_activity WHERE thread_id = ? ORDER BY sequence",
    )
    .bind(threadId)
    .all<{ kind: string; occurred_at: string }>();
  const submissions = await fixtureDb(context.env)
    .prepare(
      "SELECT state FROM thread_activity_submission WHERE thread_id = ? ORDER BY submission_id",
    )
    .bind(threadId)
    .all<{ state: string }>();
  const matchingThreadCount = await fixtureDb(context.env)
    .prepare("SELECT count(*) AS count FROM threads WHERE id = ?")
    .bind(threadId)
    .first<{ count: number }>();
  const startupPhases = await fixtureDb(context.env)
    .prepare(
      "SELECT journey, phase, submission_id FROM startup_phase_event WHERE thread_id = ? ORDER BY ordinal",
    )
    .bind(threadId)
    .all<{ journey: string; phase: string; submission_id: string }>();
  const schema = await fixtureDb(context.env)
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all<{ name: string }>();
  return context.json({
    initialThreadRow: initialThreadRows.get(threadId),
    currentThreadRow,
    activities: activities.results,
    submissionStates: submissions.results.map(({ state }) => state),
    matchingThreadCount: matchingThreadCount?.count ?? 0,
    startupPhases: startupPhases.results,
    tables: schema.results.map(({ name }) => name),
  });
});
// Queues the model steps for one heavy-history turn once the queue is empty.
app.post("/__fixture/heavy-turn/:turn", (context) => {
  if (faux.getPendingResponseCount() !== 0)
    return context.json({ pending: faux.getPendingResponseCount() }, 409);
  faux.appendResponses(heavyTurnResponses(Number(context.req.param("turn"))));
  return context.body(null, 204);
});
// Queues one scenario's model steps once the scripted queue is empty. A
// scenario replaces steps an earlier scenario left unused, so one failing
// case does not fail the next.
let scenarioStarted = false;
app.post("/__fixture/scenario/:name", (context) => {
  const name = context.req.param("name");
  if (!(name in scenarioResponses)) return context.notFound();
  // `?force=1` lets one case run alone (`-t`), before the scripted steps.
  if (
    !scenarioStarted &&
    context.req.query("force") !== "1" &&
    faux.getPendingResponseCount() !== 0
  )
    return context.json({ pending: faux.getPendingResponseCount() }, 409);
  scenarioStarted = true;
  modelRequests.length = 0;
  faux.setResponses(
    scenarioResponses[name as keyof typeof scenarioResponses](),
  );
  return context.body(null, 204);
});
app.get("/__fixture/model-requests", (context) => context.json(modelRequests));
app.get("/__fixture/flue-logs/:threadId", (context) =>
  context.json(
    flueLogs.filter(
      ({ threadId }) => threadId === context.req.param("threadId"),
    ),
  ),
);
app.get("/__fixture/model-turns/:threadId", (context) =>
  context.json(
    modelTurns.filter(
      ({ threadId }) => threadId === context.req.param("threadId"),
    ),
  ),
);
app.get("/__fixture/claude-code-calls", (context) =>
  context.json(claudeCodeCalls()),
);
app.get("/__fixture/dx-history-calls", (context) =>
  context.json(dxHistoryCalls()),
);
app.get("/__fixture/command-runs/:threadId", (context) =>
  context.json(commandRuns(context.req.param("threadId"))),
);
app.post("/__fixture/release/:threadId", (context) =>
  context.body(
    null,
    releaseHeldTurn(context.req.param("threadId")) ? 204 : 409,
  ),
);
app.get("/__fixture/holding/:threadId", (context) =>
  context.json({ holding: isHoldingTurn(context.req.param("threadId")) }),
);
app.get("/__fixture/settlements/:threadId", (context) =>
  context.json(
    settlements.filter(
      ({ threadId }) => threadId === context.req.param("threadId"),
    ),
  ),
);
app.post("/__fixture/poison-attachments", (context) => {
  armAttachmentPoison();
  return context.body(null, 204);
});
app.post("/__fixture/reject-next-initial-admission", (context) => {
  rejectNextInitialDispatch = true;
  return context.body(null, 204);
});
app.post("/__fixture/hang-next-activation/:threadId", (context) => {
  hangNextActivation(context.req.param("threadId"));
  return context.body(null, 204);
});
app.post("/__fixture/fail-next-activation/:threadId", (context) => {
  failNextActivation(context.req.param("threadId"));
  return context.body(null, 204);
});
app.post("/__fixture/seed-cross-owner", async (context) => {
  const projectId = "prj_00000000-0000-4000-8000-000000000098";
  const threadId = "thr_00000000-0000-4000-8000-000000000098";
  const ownerUserId = "00000000-0000-4000-8000-000000000002";
  const timestamp = "2026-08-20T00:00:00.000Z";
  await fixtureDb(context.env)
    .prepare(
      "INSERT INTO projects (id, owner_user_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(projectId, ownerUserId, "Other", timestamp, timestamp)
    .run();
  await fixtureDb(context.env)
    .prepare(
      "INSERT INTO threads (id, project_id, owner_user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(threadId, projectId, ownerUserId, timestamp, timestamp)
    .run();
  return context.json({ threadId });
});
type RecoveryProbeStub = {
  wedgeRecovery(): Promise<{ submissionId: string } | null>;
  healAppends(): Promise<void>;
  submissionRow(
    submissionId: string,
  ): Promise<{ status: string; error: string | null } | null>;
  storageShape(): Promise<{
    batches: number;
    historyEntries: number;
    checkpointOffset: string | null;
  }>;
};
const recoveryProbe = (env: AppEnv["Bindings"], threadId: string) => {
  const namespace = (
    env as unknown as {
      FLUE_FIXTURE_LIFECYCLE_AGENT_AGENT: DurableObjectNamespace;
    }
  ).FLUE_FIXTURE_LIFECYCLE_AGENT_AGENT;
  const id = namespace.idFromName(threadId);
  return {
    id: id.toString(),
    stub: namespace.get(id) as unknown as RecoveryProbeStub,
  };
};
app.post("/__fixture/recovery/wedge/:threadId", async (context) =>
  context.json(
    await recoveryProbe(
      context.env,
      context.req.param("threadId"),
    ).stub.wedgeRecovery(),
  ),
);
app.post("/__fixture/recovery/heal/:threadId", async (context) => {
  await recoveryProbe(
    context.env,
    context.req.param("threadId"),
  ).stub.healAppends();
  return context.body(null, 204);
});
app.get("/__fixture/recovery/shape/:threadId", async (context) =>
  context.json(
    await recoveryProbe(
      context.env,
      context.req.param("threadId"),
    ).stub.storageShape(),
  ),
);
app.get(
  "/__fixture/recovery/submission/:threadId/:submissionId",
  async (context) =>
    context.json(
      await recoveryProbe(
        context.env,
        context.req.param("threadId"),
      ).stub.submissionRow(context.req.param("submissionId")),
    ),
);
app.get("/__fixture/recovery/wakes/:threadId", (context) =>
  context.json(
    recoveryWakes(recoveryProbe(context.env, context.req.param("threadId")).id),
  ),
);
app.route("/__fixture/plan", planLimitRoutes);
app.use("/v1/*", authenticate);
app.route("/v1/projects", projectRoutes);
app.route("/v1/settings", settingsRoutes);
app.route("/v1/threads", threadRoutes);
// Editing a message, wired to the fixture's agent. Its messages carry dx's
// author tags only on the attributed route below, which the edit sends
// through and the edit case sends its messages through.
const fixtureAgentRouter = createAgentRouter(FixtureLifecycleAgent);
const attributedAgentRoutes = new Hono<AppEnv>();
attributedAgentRoutes.use("/:threadId", authorizeThread);
attributedAgentRoutes.use("/:threadId", attributeSubmission);
attributedAgentRoutes.route("/", fixtureAgentRouter);
app.route("/v1/agents/dx-attributed", attributedAgentRoutes);
app.use("/v1/threads/:threadId/messages/*", authorizeThread);
const fixtureMessageAgent = {
  stop: async (threadId: string, env: AppEnv["Bindings"]) => {
    const response = await fixtureAgentRouter.request(
      `/${threadId}/abort`,
      { method: "POST" },
      env,
    );
    if (!response.ok) throw new Error(`Abort failed (${response.status}).`);
  },
  rewind: (
    threadId: string,
    input: { entryId: string; idempotencyKey: string; expectText: string },
    env: AppEnv["Bindings"],
  ) =>
    fixtureAgentRouter.request(
      `/${encodeURIComponent(threadId)}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "rewind", ...input }),
      },
      env,
    ),
  routes: async () => attributedAgentRoutes,
  withdraw: async (
    threadId: string,
    submissionId: string,
    expectBody: string,
    env: AppEnv["Bindings"],
  ) => {
    const response = await fixtureAgentRouter.request(
      `/${encodeURIComponent(threadId)}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "withdraw", submissionId, expectBody }),
      },
      env,
    );
    if (response.status === 404)
      return { withdrawn: false as const, status: "absent" as const };
    return (await response.json()) as never;
  },
  replace: async (
    threadId: string,
    submissionId: string,
    expectBody: string,
    body: string,
    env: AppEnv["Bindings"],
  ) => {
    const response = await fixtureAgentRouter.request(
      `/${encodeURIComponent(threadId)}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "replace",
          submissionId,
          expectBody,
          body,
        }),
      },
      env,
    );
    if (response.status === 404)
      return { replaced: false as const, status: "absent" as const };
    return (await response.json()) as never;
  },
  queued: async (threadId: string, env: AppEnv["Bindings"]) => {
    const response = await fixtureAgentRouter.request(
      `/${encodeURIComponent(threadId)}?view=queued`,
      { method: "GET" },
      env,
    );
    if (!response.ok) return [];
    return ((await response.json()) as { submissions: never[] }).submissions;
  },
};
app.route("/v1/threads", createThreadMessageEditRoutes(fixtureMessageAgent));
app.route("/v1/threads", createThreadMessageQueueRoutes(fixtureMessageAgent));
app.use("/v1/agents/dx/:threadId", authorizeThread);
app.use("/v1/agents/dx/:threadId/:subpath{.+}", authorizeThread);
app.route("/v1/agents/dx", createAgentRouter(FixtureLifecycleAgent));
app.use("/v1/agents/plan/:threadId", authorizeThread);
app.use("/v1/agents/plan/:threadId/:subpath{.+}", authorizeThread);
app.route("/v1/agents/plan", createAgentRouter(FixturePlanAgent));
app.use("/v1/agents/claude-code/:threadId", authorizeThread);
app.use("/v1/agents/claude-code/:threadId/:subpath{.+}", authorizeThread);
app.route("/v1/agents/claude-code", createAgentRouter(FixtureClaudeCodeAgent));
app.use("/v1/agents/dx-history/:threadId", authorizeThread);
app.use("/v1/agents/dx-history/:threadId/:subpath{.+}", authorizeThread);
app.route("/v1/agents/dx-history", createAgentRouter(FixtureDxHistoryAgent));
app.notFound(notFoundHandler);
app.onError(errorHandler);

export default app;
