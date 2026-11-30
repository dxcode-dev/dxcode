/*
 * The composer's picker reads GET /choices; list_agent_modes reads the
 * models entry. Ways they could list different models for one person:
 *
 * 1. The tool reads models some other way than the route, so the two drift
 *    apart (#2704's bug).
 * 2. The tool keeps only the models a mode uses, dropping one no mode
 *    uses, as list_agent_modes did before #2704.
 * 3. The tool orders or filters models unlike the picker, which shows
 *    threadModelOptions over the route's Choices (Claude Code first).
 * 4. The route's encoding drops or renames a field the tool reads, such as
 *    a model's name or its connection.
 * 5. The route and the tool ask for different people: the route for the
 *    signed-in person, the tool for the calling Thread's owner.
 * 6. Modes differ: a mode's model, or whether a connection serves it.
 *
 * Both run here against one in-memory entry, for two people.
 */
import { threadModelOptions } from "@dx/api";
import { CLAUDE_CODE_DEFAULT_MODEL, type UserId } from "@dx/domain";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { AppEnv } from "../http/types.js";

vi.mock("@flue/runtime", () => ({
  defineTool: (tool: unknown) => tool,
}));

// Plugin agent modes come from the owner's plugins; these owners have none.
vi.mock("../plugins/agents/modes.js", () => ({
  listPluginAgentModes: async () => [],
}));

import { choicesRoute } from "../settings/model-routing/routes.js";
import { createThreadTools } from "../threads/agent-tools.js";
import { type ChoicesDataEncoded, Models } from "./models.js";

const ADA = "usr_ada";
const BO = "usr_bo";
const THREAD_OF: Record<string, string> = {
  [ADA]: "thr_11111111-1111-4111-8111-111111111111",
  [BO]: "thr_22222222-2222-4222-8222-222222222222",
};

const mode = (
  name: "low" | "medium" | "high" | "ultra",
  model: string,
  servedBy: string | null,
) => ({
  mode: name,
  config: { model, thinking: "medium" as const },
  modelName: model,
  source: "default" as const,
  served: servedBy !== null,
  servingConnectionName: servedBy,
});

const served = (
  canonical: string,
  connectionName: string,
  reasoning: boolean,
) => ({
  canonical,
  name: `${canonical} name`,
  connectionId: `mc_${connectionName.toLowerCase()}`,
  connectionName,
  connectionKind: "provider" as const,
  contextWindow: 128000,
  reasoning,
  vision: false,
});

const choices: Record<string, ChoicesDataEncoded> = {
  // Claude Fable belongs to no mode; Claude Code is listed after it here
  // and goes first in the picker.
  [ADA]: {
    modes: [
      mode("low", "openai/gpt-mini", "OpenAI"),
      mode("high", "anthropic/claude-opus", null),
    ],
    models: [
      served("openai/gpt-mini", "OpenAI", false),
      served("anthropic/claude-fable-5-2", "Copilot", true),
      served(CLAUDE_CODE_DEFAULT_MODEL, "Claude", true),
    ],
    claudePlans: [],
  },
  [BO]: {
    modes: [mode("medium", "google/gemini-pro", "Google")],
    models: [served("google/gemini-pro", "Google", true)],
    claudePlans: [],
  },
};

const models = Models.inMemory(choices);

/** What the composer's picker lists for `person`, from the route. */
const pickerFor = async (person: string) => {
  const app = new Hono<AppEnv>();
  app.use(async (context, next) => {
    context.set("principal", { userId: person as UserId });
    context.set("requestId", "req_models");
    await next();
  });
  app.get(
    "/choices",
    choicesRoute(() => models),
  );
  const response = await app.request("/choices", {}, {});
  expect(response.status).toBe(200);
  const { data } = (await response.json()) as { data: ChoicesDataEncoded };
  return {
    models: threadModelOptions(data as never).map((option) => ({
      model: option.model,
      name: option.name,
      connection: option.connection,
    })),
    modes: data.modes.map(({ mode, config, served }) => ({
      mode,
      model: config.model,
      served,
    })),
  };
};

/** What list_agent_modes lists for a Thread `person` owns. */
const toolFor = async (person: string) => {
  const threadId = THREAD_OF[person] as string;
  const db = {
    prepare: () => ({
      bind: () => ({
        first: async () => ({
          owner_user_id: person,
          project_id: "prj_app",
          model_selection: JSON.stringify({
            kind: "mode",
            profileId: "default",
            mode: "medium",
          }),
          parent_thread_id: null,
          workspace_access: "none",
          kind: null,
          projectless: 0,
          thread_model: null,
          thread_thinking: null,
        }),
      }),
    }),
  } as unknown as D1Database;
  const tool = createThreadTools(threadId, () => ({
    db,
    bindings: { DB: db },
    models,
  })).find(({ name }) => name === "list_agent_modes") as unknown as {
    run: (input: { data: object; toolCallId: string }) => Promise<{
      output: {
        models: ReadonlyArray<{
          mode: string;
          name: string;
          connection: string;
        }>;
        modes: ReadonlyArray<{ mode: string; model: string; served: boolean }>;
      };
    }>;
  };
  const { output } = await tool.run({ data: {}, toolCallId: "call_modes" });
  return {
    models: output.models.map(({ mode, name, connection }) => ({
      model: mode,
      name,
      connection,
    })),
    modes: output.modes.map(({ mode, model, served }) => ({
      mode,
      model,
      served,
    })),
  };
};

describe("Models", () => {
  it("lists the same models and modes in the composer's picker and list_agent_modes, for each person", async () => {
    for (const person of [ADA, BO]) {
      const picker = await pickerFor(person);
      expect(await toolFor(person)).toEqual(picker);
    }
    const ada = await toolFor(ADA);
    expect(ada.models.map(({ model }) => model)).toEqual([
      CLAUDE_CODE_DEFAULT_MODEL,
      "openai/gpt-mini",
      "anthropic/claude-fable-5-2",
    ]);
    // Listed although no mode runs it.
    expect(ada.modes.map(({ model }) => model)).not.toContain(
      "anthropic/claude-fable-5-2",
    );
    expect((await toolFor(BO)).models.map(({ model }) => model)).toEqual([
      "google/gemini-pro",
    ]);
  });
});
