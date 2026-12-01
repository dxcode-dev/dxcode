/*
 * A new Space's route, read through the models entry with no database. Ways
 * it could go wrong once Spaces ask Models instead of Model Routing's files:
 *
 * 1. A person with an enabled Claude plan and a model Claude Code serves
 *    does not get Claude Code, because the plans are read wrong.
 * 2. The route names the connection that serves the model, not the plan dx
 *    picked, so Create Space shows one plan and binds another.
 * 3. With several plans and none picked, the Space is not bound to dx's pick.
 * 4. A picked plan the person does not have is not refused.
 * 5. A person with no plan who picked one is refused, where before the pick
 *    was ignored and the Space ran on Model Routing.
 * 6. Every plan used up throws, instead of a route that says why.
 * 7. Claude Code not served (plans, but no Claude Code connection served)
 *    does not fall back to Model Routing.
 * 8. Nothing serving the model throws, instead of a route that says why.
 */
import type { SpaceAgentModel, UserId } from "@dx/domain";
import { describe, expect, it } from "vitest";
import type { Bindings } from "../http/types.js";
import { type ChoicesDataEncoded, Models } from "../models/models.js";
import { resolveSpaceAgentRoute, SpacePlanRefused } from "./agent-model.js";

const OPUS = {
  model: "anthropic/claude-opus-5-5",
  thinking: "medium",
} as SpaceAgentModel;
const PLAN_A = "mcon_00000000-0000-4000-8000-00000000000a";
const PLAN_B = "mcon_00000000-0000-4000-8000-00000000000b";
const ANTHROPIC = "mcon_00000000-0000-4000-8000-0000000000a1";

const served = (canonical: string, connectionId: string, name: string) => ({
  canonical,
  name: canonical,
  connectionId,
  connectionName: name,
  contextWindow: 200000,
  reasoning: true,
  vision: true,
});

const plan = (
  connectionId: string,
  name: string,
  more: { readonly load?: number; readonly usedUpUntil?: number } = {},
) => ({
  connectionId,
  name,
  enabled: true,
  allowExtraUsage: false,
  load: more.load ?? 0,
  ...(more.usedUpUntil === undefined
    ? {}
    : {
        usage: {
          status: "rejected",
          limit: { id: "five_hour", resetsAt: more.usedUpUntil },
          windows: [
            { id: "five_hour", utilization: 1, resetsAt: more.usedUpUntil },
          ],
          extraUsage: { status: "rejected", inUse: false },
          observedAt: Math.floor(Date.now() / 1000) - 60,
        } as const,
      }),
});

const inTwoHours = Math.floor(Date.now() / 1000) + 7200;
const claudeOn = (connectionId: string, name: string) =>
  served("claude-code/claude-opus-5-5", connectionId, name);
const anthropic = served("anthropic/claude-opus-5-5", ANTHROPIC, "Anthropic");

const people: Record<string, ChoicesDataEncoded> = {
  // Plan A serves Claude Code first, but Plan B has more room.
  usr_two_plans: {
    modes: [],
    models: [claudeOn(PLAN_A, "Plan A"), anthropic],
    claudePlans: [
      plan(PLAN_A, "Plan A", { load: 3 }),
      plan(PLAN_B, "Plan B", { load: 0 }),
    ],
  },
  usr_used_up: {
    modes: [],
    models: [claudeOn(PLAN_A, "Plan A"), anthropic],
    claudePlans: [
      plan(PLAN_A, "Plan A", { usedUpUntil: inTwoHours }),
      plan(PLAN_B, "Plan B", { usedUpUntil: inTwoHours + 60 }),
    ],
  },
  usr_no_plan: { modes: [], models: [anthropic], claudePlans: [] },
  usr_plan_not_served: {
    modes: [],
    models: [anthropic],
    claudePlans: [plan(PLAN_A, "Plan A")],
  },
  usr_nothing: { modes: [], models: [], claudePlans: [] },
};

const bindings = { DB: {} as D1Database } as Bindings;
const route = (person: string, picked?: string) =>
  resolveSpaceAgentRoute(
    bindings,
    person as UserId,
    picked,
    OPUS,
    Models.inMemory(people),
  );

describe("A new Space's route, from the models entry", () => {
  it("runs on Claude Code, bound to dx's pick, and names that plan (1, 2, 3)", async () => {
    const { route: chosen, creation } = await route("usr_two_plans");
    expect(chosen).toMatchObject({
      kind: "claude-code",
      model: "claude-code/claude-opus-5-5",
      connectionName: "Plan B",
    });
    expect(creation?.claudeConnectionId).toBe(PLAN_B);
  });

  it("binds the plan picked in Create Space and refuses one not the person's (4)", async () => {
    const picked = await route("usr_two_plans", PLAN_A);
    expect(picked.route).toMatchObject({
      kind: "claude-code",
      connectionName: "Plan A",
    });
    expect(picked.creation?.claudeConnectionId).toBe(PLAN_A);
    await expect(
      route("usr_two_plans", "mcon_00000000-0000-4000-8000-000000000000"),
    ).rejects.toBeInstanceOf(SpacePlanRefused);
  });

  it("ignores a pick from a person with no plan and runs on Model Routing (5)", async () => {
    const { route: chosen, creation } = await route("usr_no_plan", PLAN_A);
    expect(chosen).toMatchObject({
      kind: "model-routing",
      model: "anthropic/claude-opus-5-5",
      connectionName: "Anthropic",
    });
    expect(creation?.claudeConnectionId).toBeUndefined();
  });

  it("says every plan is used up, and creates nothing (6)", async () => {
    const { route: chosen, creation } = await route("usr_used_up");
    expect(chosen.kind).toBe("unavailable");
    expect(chosen.kind === "unavailable" && chosen.message).toContain(
      "used up",
    );
    expect(creation).toBeUndefined();
  });

  it("falls back to Model Routing when no plan serves Claude Code (7)", async () => {
    const { route: chosen } = await route("usr_plan_not_served");
    expect(chosen).toMatchObject({
      kind: "model-routing",
      connectionName: "Anthropic",
    });
  });

  it("says nothing serves the model, and creates nothing (8)", async () => {
    const { route: chosen, creation } = await route("usr_nothing");
    expect(chosen.kind).toBe("unavailable");
    expect(chosen.kind === "unavailable" && chosen.message).toContain(
      "No connection serves",
    );
    expect(creation).toBeUndefined();
  });
});
