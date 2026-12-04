import { env } from "cloudflare:test";
import { parseClaudePlanLimit } from "@dx/domain";
import { FlueError, type SandboxFactory } from "@flue/runtime";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeAgentRuntimeComposition } from "../../src/runtime/agent-composition.js";
import {
  base,
  call,
  claudeConnection,
  expectNoAnthropicCalls,
  hour,
  MODEL,
  mockAnthropic,
  NEW_TOKEN,
  now,
  type Plan,
  post,
  seedThread,
  signup,
  TOKEN,
  title,
} from "./claude-code-plan-fixture.js";

/**
 * A Claude Pro/Max plan's limits and extra usage choice, through the
 * settings API and the credential coordinator that Claude Code runs use.
 * Only Claude Code runs report the limits; Core calls Anthropic only for
 * the model list check when a plan is saved.
 */

beforeEach(mockAnthropic);
afterEach(expectNoAnthropicCalls);

describe("Claude Pro/Max plan usage", () => {
  it("records plan limits, keeps Claude Code off extra usage by default, and lets the owner allow it", async () => {
    const { cookie, userId } = await signup("claude-plan@example.com", 171);
    const threadId = "claude-plan-thread";
    await seedThread(userId, threadId);
    const connected = await call(`${base}/connections`, cookie, "POST", {
      name: "Claude Pro/Max",
      kind: "provider",
      providerId: "claude-code",
      apiKey: TOKEN,
    });
    expect(connected.status).toBe(200);

    // A new plan has no readings and stays on the subscription.
    const fresh = await claudeConnection(cookie);
    expect(fresh.claudePlan).toEqual({ allowExtraUsage: false });

    // A Claude Code Thread's title comes from Claude Code itself, never from
    // the Messages API on the plan's token.
    expect(await title(threadId, userId)).toEqual({
      status: 409,
      body: { code: "CLAUDE_CODE_TITLE_DEFERRED" },
    });

    // A Claude Code run gets the token with the plan's choice.
    const submissionId = "claude-plan-submission";
    expect(
      (
        await post(threadId, "/resolve", {
          threadId,
          submissionId,
          recovery: false,
        })
      ).status,
    ).toBe(200);
    const route = { threadId, submissionId, canonical: MODEL };
    expect(await post(threadId, "/claude-code-credential", route)).toEqual({
      status: 200,
      body: { token: TOKEN, plan: { allowExtraUsage: false } },
    });

    // The run (or its title answer) reports the plan's limits.
    const fiveHourReset = now() + 2 * hour;
    const weekReset = now() + 4 * 24 * hour;
    expect(
      (
        await post(threadId, "/claude-code-usage", {
          ...route,
          reading: {
            status: "allowed",
            limit: { id: "five_hour", resetsAt: fiveHourReset },
            windows: [
              { id: "five_hour", utilization: 0.42, resetsAt: fiveHourReset },
              { id: "seven_day", utilization: 0.18, resetsAt: weekReset },
            ],
            extraUsage: { status: "allowed", inUse: false },
          },
          observedAt: now(),
        })
      ).status,
    ).toBe(200);
    const observed = (await claudeConnection(cookie)).claudePlan;
    expect(observed).toMatchObject({
      allowExtraUsage: false,
      usage: {
        status: "allowed",
        limit: { id: "five_hour", resetsAt: fiveHourReset },
        windows: [
          { id: "five_hour", utilization: 0.42, resetsAt: fiveHourReset },
          { id: "seven_day", utilization: 0.18, resetsAt: weekReset },
        ],
        extraUsage: { status: "allowed", inUse: false },
      },
    });
    expect(observed?.usage?.observedAt).toBeGreaterThanOrEqual(now() - 60);
    expect(
      (await post(threadId, "/claude-code-credential", route)).body,
    ).toEqual({
      token: TOKEN,
      plan: { allowExtraUsage: false, limitWindow: "five_hour" },
    });

    // The run reports that the 5-hour window is used up and extra usage
    // is paying: dx keeps the plan blocked until the window resets.
    const overage = {
      status: "rejected",
      limit: { id: "five_hour", resetsAt: fiveHourReset },
      windows: [{ id: "five_hour", utilization: 1, resetsAt: fiveHourReset }],
      extraUsage: { status: "allowed", inUse: true },
    };
    expect(
      await post(threadId, "/claude-code-usage", {
        ...route,
        reading: overage,
        observedAt: now(),
      }),
    ).toEqual({
      status: 200,
      body: {
        plan: {
          allowExtraUsage: false,
          blockedUntil: fiveHourReset,
          limitWindow: "five_hour",
        },
      },
    });
    // The weekly window the run did not report keeps its last value.
    expect((await claudeConnection(cookie)).claudePlan?.usage).toMatchObject({
      status: "rejected",
      windows: [
        { id: "five_hour", utilization: 1 },
        { id: "seven_day", utilization: 0.18 },
      ],
      extraUsage: { inUse: true },
    });
    expect(
      (await post(threadId, "/claude-code-credential", route)).body,
    ).toMatchObject({ plan: { blockedUntil: fiveHourReset } });
    // A malformed reading is refused and changes nothing.
    expect(
      (
        await post(threadId, "/claude-code-usage", {
          ...route,
          reading: { status: "unlimited" },
          observedAt: now(),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await post(threadId, "/claude-code-usage", {
          ...route,
          reading: overage,
        })
      ).status,
    ).toBe(400);

    // Another run's older reading, sent again on its next step, does not
    // replace the newer one: the plan stays blocked.
    expect(
      await post(threadId, "/claude-code-usage", {
        ...route,
        reading: {
          status: "allowed",
          limit: { id: "five_hour", resetsAt: fiveHourReset },
          windows: [
            { id: "five_hour", utilization: 0.6, resetsAt: fiveHourReset },
          ],
          extraUsage: { status: "allowed", inUse: false },
        },
        observedAt: now() - 20 * 60,
      }),
    ).toMatchObject({
      status: 200,
      body: { plan: { blockedUntil: fiveHourReset } },
    });
    expect((await claudeConnection(cookie)).claudePlan?.usage).toMatchObject({
      status: "rejected",
      windows: [{ id: "five_hour", utilization: 1 }, { id: "seven_day" }],
    });

    // The owner allows extra usage: runs start again.
    const allowed = await call(
      `${base}/connections/${fresh.id}/claude-plan`,
      cookie,
      "POST",
      { allowExtraUsage: true },
    );
    expect(allowed.status).toBe(200);
    expect(
      ((await allowed.json()) as { data: { claudePlan: Plan } }).data.claudePlan
        .allowExtraUsage,
    ).toBe(true);
    expect(await post(threadId, "/claude-code-credential", route)).toEqual({
      status: 200,
      body: {
        token: TOKEN,
        plan: { allowExtraUsage: true, limitWindow: "five_hour" },
      },
    });

    // A replaced token may be another account: its readings are dropped,
    // the extra usage choice stays.
    const replaced = await call(
      `${base}/connections/${fresh.id}`,
      cookie,
      "PATCH",
      { apiKey: NEW_TOKEN },
    );
    expect(replaced.status).toBe(200);
    expect((await claudeConnection(cookie)).claudePlan).toEqual({
      allowExtraUsage: true,
    });

    // Only a Claude Pro/Max connection has extra usage.
    const custom = await call(`${base}/connections`, cookie, "POST", {
      name: "Custom",
      kind: "custom",
      providerId: "dx-custom",
      baseUrl: "https://models.example.com/v1",
      format: "openai-completions",
      models: [{ canonical: "openai/gpt-6-astra" }],
      apiKey: "sk-custom",
    });
    expect(custom.status).toBe(200);
    const customId = ((await custom.json()) as { data: { id: string } }).data
      .id;
    const refused = await call(
      `${base}/connections/${customId}/claude-plan`,
      cookie,
      "POST",
      { allowExtraUsage: true },
    );
    expect(refused.status).toBe(400);

    // Deleting the connection deletes its plan state.
    expect(
      (await call(`${base}/connections/${fresh.id}`, cookie, "DELETE")).status,
    ).toBe(200);
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS count FROM claude_code_plan WHERE connection_id = ?",
      )
        .bind(fresh.id)
        .first<{ count: number }>(),
    ).toEqual({ count: 0 });
  });

  it("holds only the model a per-model weekly limit covers", async () => {
    const { cookie, userId } = await signup(
      "claude-plan-fable@example.com",
      172,
    );
    const connected = await call(`${base}/connections`, cookie, "POST", {
      name: "Claude Pro/Max",
      kind: "provider",
      providerId: "claude-code",
      apiKey: TOKEN,
    });
    expect(connected.status).toBe(200);
    const fable = "claude-plan-fable-thread";
    const opus = "claude-plan-opus-thread";
    const FABLE = "claude-code/claude-fable-5-1";
    await seedThread(userId, fable, FABLE);
    await seedThread(userId, opus);
    const routeOf = async (threadId: string, canonical: string) => {
      const submissionId = `${threadId}-submission`;
      expect(
        (
          await post(threadId, "/resolve", {
            threadId,
            submissionId,
            recovery: false,
          })
        ).status,
      ).toBe(200);
      return { threadId, submissionId, canonical };
    };
    const fableRoute = await routeOf(fable, FABLE);
    const opusRoute = await routeOf(opus, MODEL);

    // The weekly Fable allowance ran out and extra usage pays for Fable;
    // the plan's account-wide windows still have room.
    const fableReset = now() + 3 * 24 * hour;
    const reading = {
      status: "rejected",
      limit: { id: "seven_day_overage_included", resetsAt: fableReset },
      windows: [
        { id: "five_hour", utilization: 0.3, resetsAt: now() + hour },
        { id: "seven_day", utilization: 0.5, resetsAt: fableReset },
        {
          id: "seven_day_overage_included",
          utilization: 1,
          resetsAt: fableReset,
        },
      ],
      extraUsage: { status: "allowed", inUse: true },
    };
    expect(
      await post(fable, "/claude-code-usage", {
        ...fableRoute,
        reading,
        observedAt: now(),
      }),
    ).toEqual({
      status: 200,
      body: {
        plan: {
          allowExtraUsage: false,
          blockedUntil: fableReset,
          limitWindow: "seven_day_overage_included",
        },
      },
    });
    // Fable Threads wait for the reset; Opus Threads run.
    expect(
      (await post(fable, "/claude-code-credential", fableRoute)).body,
    ).toMatchObject({ plan: { blockedUntil: fableReset } });
    expect(await post(opus, "/claude-code-credential", opusRoute)).toEqual({
      status: 200,
      body: { token: TOKEN, plan: { allowExtraUsage: false } },
    });
  });

  it("refuses a new Claude Code submission at /resolve while the plan is blocked, before the Orb wakes", async () => {
    const { cookie, userId } = await signup(
      "claude-plan-resolve@example.com",
      173,
    );
    expect(
      (
        await call(`${base}/connections`, cookie, "POST", {
          name: "Claude Pro/Max",
          kind: "provider",
          providerId: "claude-code",
          apiKey: TOKEN,
        })
      ).status,
    ).toBe(200);
    const threadId = "claude-plan-resolve-thread";
    await seedThread(userId, threadId);
    const running = {
      threadId,
      submissionId: "claude-plan-resolve-running",
      recovery: false,
    };
    expect((await post(threadId, "/resolve", running)).status).toBe(200);
    // The run reports the 5-hour window used up on extra usage.
    const reset = now() + 2 * hour;
    expect(
      (
        await post(threadId, "/claude-code-usage", {
          threadId,
          submissionId: running.submissionId,
          canonical: MODEL,
          reading: {
            status: "rejected",
            limit: { id: "five_hour", resetsAt: reset },
            windows: [{ id: "five_hour", utilization: 1, resetsAt: reset }],
            extraUsage: { status: "allowed", inUse: true },
          },
          observedAt: now(),
        })
      ).body,
    ).toMatchObject({ plan: { blockedUntil: reset } });

    // The running submission keeps its route; a new one is refused with the
    // text the limit card shows.
    expect((await post(threadId, "/resolve", running)).status).toBe(200);
    const refused = await post(threadId, "/resolve", {
      threadId,
      submissionId: "claude-plan-resolve-next",
      recovery: false,
    });
    expect(refused.status).toBe(400);
    const limit = {
      window: "five_hour",
      resetsAt: reset,
      cause: "not-started",
    };
    expect(
      parseClaudePlanLimit((refused.body as { message: string }).message),
    ).toEqual(limit);

    // The agent's prompt data resolution fails with that text, before any
    // workspace is created.
    const createSandbox = () => {
      throw new Error("The workspace must not wake.");
    };
    const runtime = makeAgentRuntimeComposition(
      {
        DB: env.DB,
        DX_RUNTIME_MODE: "local",
        DX_LOCAL_CLAUDE_CODE: "1",
        BYOK_CREDENTIAL_COORDINATOR: env.BYOK_CREDENTIAL_COORDINATOR,
      },
      { createSandbox } as unknown as SandboxFactory,
    );
    const failure = await runtime.model
      .resolvePromptData({
        instanceId: threadId,
        agentName: "dx",
        scope: { kind: "prompt", submissionId: "claude-plan-resolve-third" },
        signal: new AbortController().signal,
        recovery: false,
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    // Flue settles any other error as a generic internal error.
    expect(failure).toBeInstanceOf(FlueError);
    expect(parseClaudePlanLimit((failure as Error).message)).toEqual(limit);
  });

  it("puts each new Thread on the first plan in order that is not used up, and keeps it there", async () => {
    const { cookie, userId } = await signup(
      "claude-plan-fallback@example.com",
      175,
    );
    const connect = async (name: string, apiKey: string) => {
      const response = await call(`${base}/connections`, cookie, "POST", {
        name,
        kind: "provider",
        providerId: "claude-code",
        apiKey,
      });
      expect(response.status).toBe(200);
      return ((await response.json()) as { data: { id: string } }).data.id;
    };
    const first = await connect("Claude Pro/Max", TOKEN);
    const second = await connect("Claude Pro/Max 2", NEW_TOKEN);
    const reorder = async (orderedIds: string[]) =>
      expect(
        (
          await call(`${base}/connections/reorder`, cookie, "POST", {
            orderedIds,
          })
        ).status,
      ).toBe(200);
    let submissions = 0;
    const submit = async (threadId: string) => {
      submissions += 1;
      const route = {
        threadId,
        submissionId: `${threadId}-${submissions}`,
        canonical: MODEL,
      };
      const resolved = await post(threadId, "/resolve", {
        threadId,
        submissionId: route.submissionId,
        recovery: false,
      });
      return { resolved, route };
    };
    const tokenOf = async (threadId: string) => {
      const { resolved, route } = await submit(threadId);
      expect(resolved.status).toBe(200);
      const credential = await post(threadId, "/claude-code-credential", route);
      return { route, token: (credential.body as { token: string }).token };
    };
    const limitOf = async (threadId: string) => {
      const { resolved } = await submit(threadId);
      expect(resolved.status).toBe(400);
      return parseClaudePlanLimit(
        (resolved.body as { message: string }).message,
      )?.resetsAt;
    };
    const useUp = async (
      route: { threadId: string; submissionId: string; canonical: string },
      resetsAt: number,
    ) =>
      expect(
        (
          await post(route.threadId, "/claude-code-usage", {
            ...route,
            reading: {
              status: "rejected",
              limit: { id: "five_hour", resetsAt },
              windows: [{ id: "five_hour", utilization: 1, resetsAt }],
              extraUsage: { status: "allowed", inUse: true },
            },
            observedAt: now(),
          })
        ).status,
      ).toBe(200);
    // A later reading with the window reset: the plan is open again.
    const reopen = async (route: {
      threadId: string;
      submissionId: string;
      canonical: string;
    }) =>
      expect(
        (
          await post(route.threadId, "/claude-code-usage", {
            ...route,
            reading: {
              status: "allowed",
              windows: [
                { id: "five_hour", utilization: 0.1, resetsAt: now() + hour },
              ],
              extraUsage: { status: "allowed", inUse: false },
            },
            observedAt: now(),
          })
        ).status,
      ).toBe(200);
    const boundTo = async (threadId: string) =>
      (
        await env.DB.prepare(
          "SELECT claude_connection_id FROM threads WHERE id = ?",
        )
          .bind(threadId)
          .first<{ claude_connection_id: string | null }>()
      )?.claude_connection_id;
    const [one, two, three, four] = [1, 2, 3, 4].map(
      (index) => `claude-plan-fallback-thread-${index}`,
    );
    for (const threadId of [one, two, three, four])
      await seedThread(userId, threadId);

    // A Thread starts on the first plan in order, and stays on it when the
    // order changes; a new Thread takes the new first plan.
    const onFirst = await tokenOf(one);
    expect(onFirst.token).toBe(TOKEN);
    expect(await boundTo(one)).toBe(first);
    await reorder([second, first]);
    expect((await tokenOf(one)).token).toBe(TOKEN);
    const onSecond = await tokenOf(two);
    expect(onSecond.token).toBe(NEW_TOKEN);
    expect(await boundTo(two)).toBe(second);

    // The first plan is used up. Its Thread waits for that plan's reset
    // instead of moving; a new Thread skips it for the second plan.
    await reorder([first, second]);
    const firstReset = now() + 2 * hour;
    await useUp(onFirst.route, firstReset);
    expect(await limitOf(one)).toBe(firstReset);
    expect(await boundTo(one)).toBe(first);
    expect((await tokenOf(three)).token).toBe(NEW_TOKEN);
    expect(await boundTo(three)).toBe(second);

    // Both used up: a new Thread is refused with the limit of the plan that
    // resets first, not the first in order, and stays on no plan.
    const secondReset = now() + hour;
    await useUp(onSecond.route, secondReset);
    expect(await limitOf(four)).toBe(secondReset);
    expect(await boundTo(four)).toBeNull();

    // Disabling the second plan holds its Threads: Thread two is refused
    // with the plan's name instead of moving to the first plan, which is
    // open again, and keeps its binding.
    await reopen(onFirst.route);
    expect(
      (
        await call(`${base}/connections/${second}/enabled`, cookie, "POST", {
          enabled: false,
        })
      ).status,
    ).toBe(200);
    const disabled = await submit(two);
    expect(disabled.resolved.status).toBe(400);
    expect(disabled.resolved.body).toEqual({
      code: "CLAUDE_PLAN_UNAVAILABLE",
      class: "account",
      message: expect.stringContaining('"Claude Pro/Max 2", which is disabled'),
    });
    expect(await boundTo(two)).toBe(second);
    // The agent's prompt data resolution fails with the same text, as a
    // FlueError so the settlement keeps it, stamped as an account failure
    // for the Thread's error card.
    const runtime = makeAgentRuntimeComposition(
      {
        DB: env.DB,
        DX_RUNTIME_MODE: "local",
        DX_LOCAL_CLAUDE_CODE: "1",
        BYOK_CREDENTIAL_COORDINATOR: env.BYOK_CREDENTIAL_COORDINATOR,
      },
      {
        createSandbox: () => {
          throw new Error("The workspace must not wake.");
        },
      } as unknown as SandboxFactory,
    );
    const failure = await runtime.model
      .resolvePromptData({
        instanceId: two,
        agentName: "dx",
        scope: { kind: "prompt", submissionId: `${two}-disabled-agent` },
        signal: new AbortController().signal,
        recovery: false,
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(failure).toBeInstanceOf(FlueError);
    expect((failure as Error).message).toContain(
      '"Claude Pro/Max 2", which is disabled',
    );
    expect((failure as Error).message).toContain(
      "(dx_failure:account:CLAUDE_PLAN_UNAVAILABLE)",
    );
    // A new Thread skips the disabled plan for the first.
    const five = "claude-plan-fallback-thread-5";
    await seedThread(userId, five);
    expect((await tokenOf(five)).token).toBe(TOKEN);
    // Enabled again, Thread two is back on its own plan.
    expect(
      (
        await call(`${base}/connections/${second}/enabled`, cookie, "POST", {
          enabled: true,
        })
      ).status,
    ).toBe(200);
    await reopen(onSecond.route);
    expect((await tokenOf(two)).token).toBe(NEW_TOKEN);

    // Deleting the second plan holds its Threads too: Thread two has no
    // plan to run on and takes no other, while the first plan is open.
    expect(
      (await call(`${base}/connections/${second}`, cookie, "DELETE")).status,
    ).toBe(200);
    expect(await boundTo(two)).toBeNull();
    // Its plan state goes with it; the first plan's stays.
    expect(
      (
        await env.DB.prepare(
          "SELECT connection_id FROM claude_code_plan WHERE connection_id IN (?, ?)",
        )
          .bind(first, second)
          .all<{ connection_id: string }>()
      ).results,
    ).toEqual([{ connection_id: first }]);
    const removed = await submit(two);
    expect(removed.resolved.status).toBe(400);
    expect(removed.resolved.body).toEqual({
      code: "CLAUDE_PLAN_UNAVAILABLE",
      class: "account",
      message: expect.stringContaining("was removed"),
    });
    expect(await boundTo(two)).toBeNull();
    // The title completion, which runs without the Thread's route, holds too.
    expect((await title(two, userId)).status).toBe(400);
    expect(await boundTo(two)).toBeNull();
    // A Thread that never had a plan still takes the open one.
    const six = "claude-plan-fallback-thread-6";
    await seedThread(userId, six);
    expect((await tokenOf(six)).token).toBe(TOKEN);
    // It signs up, connects two plans, and resolves many turns across six
    // Threads: under 1 s alone, past 5 s when a full verify loads every core.
  }, 20_000);

  it("gives no extra usage choice to an account that has none", async () => {
    const { cookie, userId } = await signup(
      "claude-plan-no-extra@example.com",
      174,
    );
    expect(
      (
        await call(`${base}/connections`, cookie, "POST", {
          name: "Claude Pro/Max",
          kind: "provider",
          providerId: "claude-code",
          apiKey: TOKEN,
        })
      ).status,
    ).toBe(200);
    const { id } = await claudeConnection(cookie);
    // The owner chose extra usage, but the account's organization turned it
    // off, as Anthropic answered for a real Team plan.
    expect(
      (
        await call(`${base}/connections/${id}/claude-plan`, cookie, "POST", {
          allowExtraUsage: true,
        })
      ).status,
    ).toBe(200);
    const threadId = "claude-plan-no-extra-thread";
    await seedThread(userId, threadId);
    const submissionId = `${threadId}-1`;
    expect(
      (
        await post(threadId, "/resolve", {
          threadId,
          submissionId,
          recovery: false,
        })
      ).status,
    ).toBe(200);
    const reset = now() + 3 * hour;
    expect(
      (
        await post(threadId, "/claude-code-usage", {
          threadId,
          submissionId,
          canonical: MODEL,
          reading: {
            status: "rejected",
            limit: { id: "five_hour", resetsAt: reset },
            windows: [{ id: "five_hour", utilization: 1, resetsAt: reset }],
            extraUsage: {
              status: "rejected",
              inUse: false,
              disabledReason: "org_level_disabled",
            },
          },
          observedAt: now(),
        })
      ).status,
    ).toBe(200);
    expect((await claudeConnection(cookie)).claudePlan).toMatchObject({
      allowExtraUsage: true,
      usage: { extraUsage: { disabledReason: "org_level_disabled" } },
    });

    // dx holds new work without telling the owner to allow extra usage.
    const refused = await post(threadId, "/resolve", {
      threadId,
      submissionId: `${threadId}-2`,
      recovery: false,
    });
    expect(refused.status).toBe(400);
    expect(
      parseClaudePlanLimit((refused.body as { message: string }).message),
    ).toEqual({
      window: "five_hour",
      resetsAt: reset,
      cause: "exhausted",
    });
  });
});
