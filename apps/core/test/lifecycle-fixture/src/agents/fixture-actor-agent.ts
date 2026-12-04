"use agent";

import { env } from "cloudflare:workers";
import {
  type AgentProps,
  defineTool,
  type ModelResolutionContext,
  useModel,
  usePromptData,
  useSandbox,
  useTool,
} from "@flue/runtime";
import * as v from "valibot";
import type { Bindings } from "../../../../src/http/types.js";
import { AGENT_RUN_LIMIT_MS } from "../../../../src/runtime/agent-run-limit.js";
import { createManageDxTool } from "../../../../src/settings/manage-dx/tool.js";
import {
  SourceControl,
  sourceControlOf,
} from "../../../../src/source-control/source-control.js";
import { responseActor } from "../../../../src/spaces/agent/response-actor.js";
import { useResponseRequesters } from "../../../../src/spaces/agent/response-requesters.js";
import { fixtureSandboxFactory } from "../sandbox.js";

/**
 * Who a response acts for, wired as DxAgent wires it: the submission from
 * `resolvePromptData`, the authors each delivery brings (`deliveryAuthors`,
 * chat copied ahead included), `useResponseRequesters` over a real Flue
 * join, and the real manage_dx. `response_actor` reports what the tools
 * were handed.
 */
export function FixtureActorAgent(props: AgentProps) {
  useModel("actor-fixture/actor-1");
  useSandbox(fixtureSandboxFactory);
  const promptData = usePromptData<{ submissionId?: string } | undefined>();
  const requesters = useResponseRequesters(promptData?.submissionId);
  const bindings = env as unknown as Bindings;
  const db = bindings.DB as D1Database;
  useTool(
    defineTool({
      name: "response_actor",
      description:
        "Report whose words this response read and whom it acts for.",
      input: v.object({}),
      run: async () => {
        const owner = await db
          .prepare("SELECT owner_user_id FROM threads WHERE id = ?")
          .bind(props.id)
          .first<string>("owner_user_id");
        return {
          output: JSON.stringify({
            requesters: requesters.map((id) => id ?? null),
            actor: responseActor(owner ?? "", requesters) ?? null,
          }),
        };
      },
    }),
  );
  useTool(
    createManageDxTool(
      props.id,
      () => ({
        db,
        bindings,
        sourceControl: sourceControlOf(SourceControl.fromEnv(bindings)),
      }),
      requesters,
      promptData?.submissionId,
    ),
  );
  return "Follow the scripted steps.";
}

FixtureActorAgent.agentName = "fixture-actor-agent";
FixtureActorAgent.durability = { timeoutMs: AGENT_RUN_LIMIT_MS };
FixtureActorAgent.resolvePromptData = async (
  _initialData: unknown,
  context: ModelResolutionContext,
) => ({
  ...(context.scope?.kind === "prompt"
    ? { submissionId: context.scope.submissionId }
    : {}),
});
