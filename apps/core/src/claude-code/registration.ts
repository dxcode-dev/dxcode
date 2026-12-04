import { CLAUDE_CODE_PROVIDER_ID } from "@dx/domain";
import {
  getModelInvocationContext,
  type SandboxFactory,
  setProvider,
} from "@flue/runtime";
import { claudeCodeExecutor, executorSandbox } from "../executor/sandbox.js";
import type { ClaudePlanAccess } from "./plan.js";
import {
  type ClaudeCodeProviderDeps,
  claudeCodeContextAttachments,
  claudeCodeContextMessages,
  claudeCodeRuntimeModel,
  createClaudeCodeProvider,
} from "./provider.js";
import { claudeCodeSandbox } from "./runs.js";

/**
 * Registers the `claude-code` provider. The OAuth token and the plan's extra
 * usage choice come from the Thread's credential coordinator for the pinned
 * Claude Code route only, which also records the plan limits a run reports;
 * the workspace comes from the agent's own execution factory.
 */
export const registerClaudeCodeProvider = (input: {
  readonly coordinator: DurableObjectNamespace;
  readonly execution: () => SandboxFactory;
  readonly title?: ClaudeCodeProviderDeps["title"];
}) => {
  const coordinator = (threadId: string) =>
    input.coordinator.get(input.coordinator.idFromName(`byok-${threadId}`));
  setProvider(
    createClaudeCodeProvider({
      invocation: getModelInvocationContext,
      ...(input.title === undefined ? {} : { title: input.title }),
      sandbox: (threadId) =>
        claudeCodeSandbox(threadId, async () =>
          claudeCodeExecutor(threadId) !== undefined
            ? executorSandbox(threadId)
            : input.execution().createSandbox({ id: threadId }),
        ),
      credential: async (threadId, submissionId, canonical) => {
        const response = await coordinator(threadId).fetch(
          "https://dx-byok.invalid/claude-code-credential",
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ threadId, submissionId, canonical }),
          },
        );
        if (!response.ok) {
          const { code } = await response
            .json<{ code?: string }>()
            .catch(() => ({ code: undefined }));
          // An archived Thread keeps its plan; only a removed plan asks the
          // owner to connect it again (#1668).
          throw new Error(
            code === "THREAD_ARCHIVED"
              ? "This Thread is archived. Restore it to continue."
              : code === "CONNECTION_REMOVED"
                ? "The Claude Pro/Max connection was removed. Connect it again in Settings → Model Routing."
                : `Claude Pro/Max credential unavailable (${code ?? response.status}).`,
          );
        }
        return response.json<{ token: string; plan: ClaudePlanAccess }>();
      },
      recordUsage: async (
        threadId,
        submissionId,
        canonical,
        reading,
        observedAt,
      ) => {
        const response = await coordinator(threadId).fetch(
          "https://dx-byok.invalid/claude-code-usage",
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              threadId,
              submissionId,
              canonical,
              reading,
              observedAt,
            }),
          },
        );
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error(
            `Claude plan usage not recorded (${response.status}).`,
          );
        }
        return (await response.json<{ plan: ClaudePlanAccess }>()).plan;
      },
    }),
    // Flue loads only the images Claude Code is sent, and keeps only the
    // messages it reads: a long Thread's history of screenshots and tool
    // output would not fit in the Durable Object (#2184, #3039).
    {
      selectContextAttachments: claudeCodeContextAttachments,
      selectContextMessages: claudeCodeContextMessages,
      // A Claude model the plan listed after this isolate loaded its
      // catalog: the coordinator already checked the pin against the
      // runtime catalog (live-catalog.ts), so any Claude id runs.
      resolveModel: async ({ providerId, modelId }) =>
        providerId === CLAUDE_CODE_PROVIDER_ID
          ? claudeCodeRuntimeModel(modelId)
          : undefined,
    },
  );
};
