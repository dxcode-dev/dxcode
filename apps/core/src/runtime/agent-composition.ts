import { env } from "cloudflare:workers";
import { isClaudeCodeModel, type ThinkingLevel } from "@dx/domain";
import {
  FlueError,
  type ModelResolutionContext,
  type SandboxFactory,
} from "@flue/runtime";
import { Effect } from "effect";
import {
  ExecutionWorkspaces,
  type ExecutionWorkspacesShape,
  executionWorkspacesOf,
} from "../execution/execution-workspaces.js";
import type { Bindings } from "../http/types.js";
import { agentModelLogger } from "../logging.js";
import { askModels } from "../models/models.js";
import {
  loadRuntimeConfiguration,
  selectRuntimeAdapters,
} from "./composition.js";
import { LOCAL_MODEL_FIXTURE_ROUTE } from "./model-fixture-route.js";
import { markRunFailure, type RunFailureClass } from "./run-failure.js";
import { waitUntil } from "./wait-until.js";

export { LOCAL_MODEL_FIXTURE_ROUTE } from "./model-fixture-route.js";

/** Resolved once per submission by `DxAgent.resolvePromptData`. */
export interface DxPromptData {
  readonly model: string;
  readonly thinking: ThinkingLevel;
}

interface ModelSelection {
  readonly model: string;
  readonly options: { readonly thinkingLevel: ThinkingLevel } | undefined;
}

interface AgentModelAdapter {
  readonly select: (promptData: DxPromptData | undefined) => ModelSelection;
  readonly resolvePromptData: (
    context: ModelResolutionContext,
  ) => Promise<DxPromptData | undefined>;
}

/**
 * Prepare one durable route before rendering. The provider and coordinator
 * consume this same route; neither independently selects a connection.
 */
const resolvePromptData =
  (bindings: Bindings) =>
  async (
    context: ModelResolutionContext,
  ): Promise<DxPromptData | undefined> => {
    const namespace = bindings.BYOK_CREDENTIAL_COORDINATOR;
    if (namespace === undefined || context.scope?.kind !== "prompt")
      throw new Error("Model routing is not configured.");
    const response = await namespace
      .get(namespace.idFromName(`byok-${context.instanceId}`))
      .fetch("https://dx-byok.invalid/resolve", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          threadId: context.instanceId,
          submissionId: context.scope.submissionId,
          recovery: context.recovery,
        }),
        signal: context.signal,
      });
    if (!response.ok) {
      const text = await response.text();
      let body: { code?: string; class?: RunFailureClass; message?: string };
      try {
        body = JSON.parse(text);
      } catch {
        // A reset coordinator answers with Cloudflare's plain-text error.
        throw new Error(
          markRunFailure({
            class: "platform",
            code: "MODEL_ROUTING_UNAVAILABLE",
            message: `Model routing failed: ${text.slice(0, 300)}`,
            retryable: true,
          }),
        );
      }
      const { code = "UNKNOWN", message } = body;
      // Flue's own line for a failed submission carries only the stack;
      // this one names the run and why its route failed (#1849).
      agentModelLogger.warn("Model route resolution failed.", {
        event: "model_route_resolution_failed",
        threadId: context.instanceId,
        submissionId: context.scope.submissionId,
        status: response.status,
        code,
        ...(body.class === undefined ? {} : { class: body.class }),
      });
      // Flue keeps only a FlueError's message on the failed settlement, so
      // the texts the Thread's error card reads are thrown as one: the
      // Claude plan's limit text, and the coordinator's classified failures,
      // whose `(dx_failure:class:CODE)` stamp also drives the retry policy.
      if (code === "CLAUDE_PLAN_LIMIT" && message !== undefined)
        throw new FlueError({
          type: "claude_plan_limit",
          message,
          details: "",
          dev: "",
          meta: { code },
        });
      if (body.class !== undefined && message !== undefined)
        throw new FlueError({
          type: "model_routing_failure",
          message: markRunFailure({
            class: body.class,
            code,
            message,
            retryable: body.class === "transient" || body.class === "platform",
          }),
          details: "",
          dev: "",
          meta: { code, class: body.class },
        });
      if (code.startsWith("MODEL_NOT_SERVED:"))
        throw new Error(
          markRunFailure({
            class: "account",
            code: "MODEL_NOT_SERVED",
            message: `Model ${code.slice("MODEL_NOT_SERVED:".length).trim()} is not served. Add or enable a connection, then retry.`,
            retryable: false,
          }),
        );
      // The coordinator answers 400 for what fails the same way every time.
      const retryable = response.status !== 400;
      throw new Error(
        markRunFailure({
          class: retryable ? "platform" : "internal",
          code,
          message: `Model routing unavailable: ${code}`,
          retryable,
        }),
      );
    }
    return response.json<DxPromptData>();
  };

const selectModel = (
  promptData: DxPromptData | undefined,
  fallback: () => ModelSelection,
): ModelSelection =>
  promptData === undefined
    ? fallback()
    : {
        model: promptData.model,
        options: { thinkingLevel: promptData.thinking },
      };

/** Routine local development cannot invoke paid providers. */
const localModelAdapter: AgentModelAdapter = {
  select: () => ({
    model: LOCAL_MODEL_FIXTURE_ROUTE,
    options: undefined,
  }),
  resolvePromptData: async () => undefined,
};

/**
 * Local development with the Claude Code opt-in: a Thread pinned to a Claude
 * Code model resolves its route like a deployment, on the owner's own
 * Claude plan. Every other Thread keeps the fixture.
 */
const localClaudeCodeModelAdapter = (
  bindings: Bindings,
): AgentModelAdapter => ({
  select: (promptData) =>
    selectModel(promptData, () => localModelAdapter.select(undefined)),
  resolvePromptData: async (context) => {
    const db = bindings.DB;
    if (db === undefined || context.scope?.kind !== "prompt") return undefined;
    const selection = await askModels(bindings, (models) =>
      models.threadSelection(context.instanceId),
    );
    if (selection?.kind !== "model" || !isClaudeCodeModel(selection.model))
      return undefined;
    return resolvePromptData(bindings)(context);
  },
});

const defaultCloudflareModel = "cloudflare/@cf/zai-org/glm-4.7-flash";

/** Deployed threads must resolve; a missing route fails visibly. */
const cloudflareModelAdapter: AgentModelAdapter = {
  select: (promptData) =>
    selectModel(promptData, () => {
      throw new Error(
        "Model routing unavailable — no thread route or selection resolved.",
      );
    }),
  resolvePromptData: resolvePromptData(env as Bindings),
};

const localModelPreviewAdapter: AgentModelAdapter = {
  select: () => ({ model: defaultCloudflareModel, options: undefined }),
  resolvePromptData: async () => undefined,
};

export const makeAgentRuntimeComposition = (
  bindings: Bindings,
  execution: SandboxFactory,
) => {
  if (
    bindings.DX_RUNTIME_MODE === "local" &&
    bindings.DX_LOCAL_MODEL_PREVIEW === "1"
  ) {
    return {
      capabilities: "model-only" as const,
      execution: undefined,
      model: localModelPreviewAdapter,
    };
  }
  const selected = selectRuntimeAdapters(
    Effect.runSync(loadRuntimeConfiguration(bindings)),
    {
      local: {
        execution,
        model:
          bindings.DX_LOCAL_CLAUDE_CODE === "1"
            ? localClaudeCodeModelAdapter(bindings)
            : localModelAdapter,
      },
      deployed: {
        execution,
        model: {
          ...cloudflareModelAdapter,
          resolvePromptData: resolvePromptData(bindings),
        },
      },
    },
  );
  return { ...selected, capabilities: "workspace" as const };
};

/**
 * The Thread workspaces the agent's runs use, built once where the agent's
 * Durable Object starts (Flue generates it from agents/dx-agent.ts), from its
 * `env`, at the first sandbox it opens.
 */
let builtExecutionWorkspaces: ExecutionWorkspacesShape | undefined;
const agentExecutionWorkspaces = () => {
  builtExecutionWorkspaces ??= executionWorkspacesOf(
    ExecutionWorkspaces.fromEnv(env as Bindings, { waitUntil }),
  );
  return builtExecutionWorkspaces;
};

export const agentRuntimeComposition = makeAgentRuntimeComposition(
  env as Bindings,
  {
    createSandbox: (options) =>
      agentExecutionWorkspaces().sandboxFactory.createSandbox(options),
    // The shell and file tools the agent gets with its sandbox. Without them
    // a Thread's agent has no shell (the #2936 preview caught it).
    get tools() {
      return agentExecutionWorkspaces().sandboxFactory.tools;
    },
  },
);
