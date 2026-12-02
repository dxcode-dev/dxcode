import { readFileSync } from "node:fs";
import { E2B_ORB_PROFILES } from "@dx/domain";
import { Template } from "e2b";
import { describe, expect, it, vi } from "vitest";
import {
  advanceTeamTemplates,
  E2BKeyRejected,
  E2BSizeRefused,
  type E2BTeamApi,
  inlineOrbDockerfile,
  type ListedTeamTemplate,
  liveE2BTeamApi,
  orbTemplateRecipe,
  readyProfileTemplates,
  startTeamTemplates,
  teamOf,
  teamTemplateName,
  unavailableProfiles,
} from "./team-templates.js";

const repo = new URL("../../../../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, repo), "utf8");

describe("Orb template recipe for a person's own E2B team", () => {
  it("inlines exactly the files the Dockerfile copies, byte for byte", () => {
    const dockerfile = read("deploy/orb/Dockerfile");
    const inlined = inlineOrbDockerfile();
    expect(inlined).not.toMatch(/^COPY /m);
    const copies = [...dockerfile.matchAll(/^COPY\s+(\S+)\s+(\S+)$/gm)];
    expect(copies.length).toBeGreaterThan(0);
    for (const [, source, destination] of copies) {
      const encoded = new RegExp(
        `echo (\\S+) \\| base64 -d >${destination?.replaceAll(".", "\\.")}$`,
        "m",
      ).exec(inlined)?.[1];
      expect(
        Buffer.from(encoded ?? "", "base64").toString("utf8"),
        `${source}`,
      ).toBe(read(source ?? ""));
    }
    // Everything else is the same recipe.
    expect(
      inlined.split("\n").filter((line) => !line.startsWith("RUN mkdir -p")),
    ).toEqual(
      dockerfile.split("\n").filter((line) => !line.startsWith("COPY")),
    );
    expect(() =>
      inlineOrbDockerfile("FROM debian\nCOPY unknown /x\n", {}),
    ).toThrow("does not inline unknown");
  });

  it("parses as the same E2B template steps as the deployment's, minus uploads", async () => {
    const template = Template({ fileContextPath: "." }).fromDockerfile(
      inlineOrbDockerfile(),
    );
    const steps = JSON.parse(await Template.toJSON(template, false)) as {
      readonly fromImage?: string;
      readonly steps: ReadonlyArray<{ readonly type: string }>;
    };
    expect(steps.fromImage).toMatch(/^debian:13-slim@sha256:/);
    expect(steps.steps.some(({ type }) => type === "COPY")).toBe(false);
  });

  it("versions template names by recipe", async () => {
    const recipe = await orbTemplateRecipe();
    expect(recipe).toMatch(/^[0-9a-f]{16}$/);
    expect(await orbTemplateRecipe("FROM other")).not.toBe(recipe);
    expect(teamTemplateName(recipe)).toBe(`dx-orb-${recipe}-base`);
    expect(teamTemplateName(recipe, E2B_ORB_PROFILES[0])).toBe(
      `dx-orb-${recipe}-a1-tiny`,
    );
  });
});

const recipe = "0123456789abcdef";

const fakeTeam = (initial: Array<ListedTeamTemplate> = []) => {
  const templates = [...initial];
  const statuses = new Map<string, "building" | "ready" | "error">();
  let next = 0;
  const start = (name: string) => {
    next += 1;
    const build = { templateId: `t${next}`, buildId: `b${next}` };
    statuses.set(build.buildId, "building");
    templates.push({
      templateID: build.templateId,
      buildID: build.buildId,
      buildStatus: "building",
      names: [`team-a/${name}`],
      aliases: [name],
    });
    return build;
  };
  const api: E2BTeamApi = {
    listTemplates: vi.fn(async () => templates),
    buildBase: vi.fn(async (_account, name) => start(name)),
    buildProfile: vi.fn(async (_account, name, base) => {
      expect(base.name).toBe(teamTemplateName(recipe));
      return start(name);
    }),
    buildStatus: vi.fn(
      async (_account, build) => statuses.get(build.buildId) ?? "error",
    ),
  };
  return { api, statuses };
};

describe("building the Orb templates into a key's team", () => {
  it("builds the base, then each size from it, one at a time, naming the team", async () => {
    const { api, statuses } = fakeTeam();
    let state = await startTeamTemplates(api, { apiKey: "key" }, recipe);
    expect(state).toMatchObject({ state: "building", account: "team-a" });
    expect(state.builds.map(({ name }) => name)).toEqual([
      teamTemplateName(recipe),
    ]);
    // Nothing more starts while the base builds.
    state = await advanceTeamTemplates(api, { apiKey: "key" }, recipe, state);
    expect(state.builds).toHaveLength(1);
    for (const profile of E2B_ORB_PROFILES) {
      for (const build of state.builds) statuses.set(build.buildId, "ready");
      state = await advanceTeamTemplates(api, { apiKey: "key" }, recipe, state);
      expect(state.builds.at(-1)?.profileId).toBe(profile.id);
      expect(state.state).toBe("building");
    }
    for (const build of state.builds) statuses.set(build.buildId, "ready");
    state = await advanceTeamTemplates(api, { apiKey: "key" }, recipe, state);
    state = await advanceTeamTemplates(api, { apiKey: "key" }, recipe, state);
    expect(state.state).toBe("ready");
    expect(api.buildBase).toHaveBeenCalledOnce();
    expect(api.buildProfile).toHaveBeenCalledTimes(E2B_ORB_PROFILES.length);
    expect(readyProfileTemplates(state)?.get("a1.medium")).toBe(
      teamTemplateName(recipe, E2B_ORB_PROFILES[2]),
    );
  });

  it("reuses ready templates, so re-saving or rotating a key in the same team is ready at once", async () => {
    const listed = [undefined, ...E2B_ORB_PROFILES].map((profile, index) => ({
      templateID: `t${index}`,
      buildID: `b${index}`,
      buildStatus: "ready",
      names: [`team-a/${teamTemplateName(recipe, profile)}`],
      aliases: [teamTemplateName(recipe, profile)],
    }));
    const { api } = fakeTeam(listed);
    const state = await startTeamTemplates(api, { apiKey: "rotated" }, recipe);
    expect(state).toMatchObject({ state: "ready", account: "team-a" });
    expect(api.buildBase).not.toHaveBeenCalled();
    expect(teamOf(listed)).toBe("team-a");
  });

  it("skips a larger size the team cannot build, with E2B's reason, and is ready with the rest", async () => {
    const team = fakeTeam();
    const { statuses } = team;
    const [tiny, small, medium] = E2B_ORB_PROFILES;
    const api: E2BTeamApi = {
      ...team.api,
      buildProfile: vi.fn(async (account, name, base, profile) => {
        // E2B refuses a template whose CPU and memory exceed the team's tier.
        if (profile.id === medium?.id)
          throw new E2BSizeRefused(
            "400: Template CPU count 4 exceeds the team's limit of 2",
          );
        return team.api.buildProfile(account, name, base, profile);
      }),
    };
    let state = await startTeamTemplates(api, { apiKey: "key" }, recipe);
    for (let step = 0; step < 10 && state.state === "building"; step += 1) {
      for (const build of state.builds)
        if (statuses.get(build.buildId) === "building")
          // The small build fails on E2B's side.
          statuses.set(
            build.buildId,
            build.profileId === small?.id ? "error" : "ready",
          );
      state = await advanceTeamTemplates(api, { apiKey: "key" }, recipe, state);
    }
    expect(state.state).toBe("ready");
    expect([...(readyProfileTemplates(state)?.keys() ?? [])]).toEqual([
      tiny?.id,
    ]);
    expect(Object.fromEntries(unavailableProfiles(state) ?? [])).toEqual({
      [small?.id as string]: "E2B could not build this size's template.",
      [medium?.id as string]:
        "E2B refused this size: 400: Template CPU count 4 exceeds the team's limit of 2",
    });
  });

  it("fails the key when the smallest size cannot be built", async () => {
    const { api, statuses } = fakeTeam();
    let state = await startTeamTemplates(api, { apiKey: "key" }, recipe);
    for (const build of state.builds) statuses.set(build.buildId, "ready");
    state = await advanceTeamTemplates(api, { apiKey: "key" }, recipe, state);
    for (const build of state.builds)
      if (build.profileId !== null) statuses.set(build.buildId, "error");
    state = await advanceTeamTemplates(api, { apiKey: "key" }, recipe, state);
    expect(state).toMatchObject({
      state: "failed",
      error: `E2B could not build ${teamTemplateName(recipe, E2B_ORB_PROFILES[0])}.`,
    });
  });

  it("fails the key when a build fails, without trying other templates", async () => {
    const { api, statuses } = fakeTeam();
    let state = await startTeamTemplates(api, { apiKey: "key" }, recipe);
    for (const build of state.builds) statuses.set(build.buildId, "error");
    state = await advanceTeamTemplates(api, { apiKey: "key" }, recipe, state);
    expect(state).toMatchObject({
      state: "failed",
      error: `E2B could not build ${teamTemplateName(recipe)}.`,
    });
    expect(api.buildProfile).not.toHaveBeenCalled();
  });
});

describe("liveE2BTeamApi", () => {
  // The SDK refuses a key it can't parse before sending anything (#2540's
  // preview: a malformed key answered 503 instead of "E2B rejected this API key.").
  it("rejects a malformed key as a rejected key", async () => {
    await expect(
      liveE2BTeamApi.listTemplates({ apiKey: "e2b_not_a_real_key" }),
    ).rejects.toBeInstanceOf(E2BKeyRejected);
  });
});
