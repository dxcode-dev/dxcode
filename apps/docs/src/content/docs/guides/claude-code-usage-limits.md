---
title: Claude Code usage limits in dx
description: See your Claude plan's 5-hour, weekly and per-model limits in dx, choose whether Claude Code may use paid extra usage, and what happens at a limit.
ogImage: ../../../assets/screenshots/claude-plan-usage-light.webp
---

Claude Code in dx counts against your Claude Pro or Max plan's limits.
**Personal Settings → Model Routing** shows each limit's use and reset time
under **Plan Usage**. By default Claude Code stops at a limit instead of
using paid extra usage, and the Thread answers by itself once the limit
resets.

![The Claude Pro/Max connection in Model Routing: Plan Usage with the 5-hour limit at 100%, the weekly limit at 61% and the Fable limit at 35%, extra usage on the Claude account shown as In use, the note "Claude Code is paused until 3:00 AM", and Subscription Only selected under Claude Usage.](../../../assets/screenshots/claude-plan-usage-light.webp)
![The Claude Pro/Max connection in Model Routing: Plan Usage with the 5-hour limit at 100%, the weekly limit at 61% and the Fable limit at 35%, the note "Claude Code is paused until 3:00 AM", and Subscription Only selected under Claude Usage.](../../../assets/screenshots/claude-plan-usage-dark.webp)

## Your limits

Each row shows the percent used and when the limit resets. The bar turns to
a warning color at 80% and red at 100%. dx lists only the limits Claude Code
reported for your plan:

| Row | What it limits |
| --- | --- |
| 5-hour limit | Every model, over 5 hours |
| Weekly limit | Every model, over a week |
| Opus limit | Opus models, over a week |
| Sonnet limit | Sonnet models, over a week |
| Fable limit | Fable models, over a week |

dx doesn't ask Anthropic for these. Claude Code reports them while it runs,
and **As of** shows when it last did. The refresh button loads the latest
report. Before Claude Code's first run the panel says "Limits show after
Claude Code's first run.", and dx doesn't hold Threads for unknown limits.
A limit that has already reset shows **Reset** and its time instead of a
percent. Replacing the token clears the stored limits.

## Choose subscription only or extra usage

Under **Claude Usage** you choose:

- **Subscription Only** (the default): "Stop Claude Code at a plan limit
  instead of using paid extra usage."
- **Allow Extra Usage**: "Keep Claude Code working on paid extra usage from
  your Claude account."

Extra usage is a setting of your Claude account. The panel shows its state
after "Extra usage on your Claude account:" as **In use**, **On**, **Used
up**, or **Off**. When it's off, dx disables the choice, says why, and adds "Claude Code
stops at plan limits."

With **Subscription Only**, dx doesn't start a turn while the plan is used
up for the Thread's model, and stops a running turn as soon as Claude Code
reports a call on extra usage. The response in flight may already be billed,
and a turn that has finished its answer isn't stopped. To be sure nothing is
billed, turn extra usage off in your Claude account.

## When a limit is reached

With **Subscription Only**, or when your account has no extra usage, the
panel says "Claude Code is paused until" and the reset time. A
per-model limit pauses only Threads on that model, as in "Claude Code on
Opus models is paused until".

In the Thread, a card above the composer reads **Waiting for plan reset at**
and the time, and names the limit:

![A Thread's limit card: Waiting for plan reset at 3:00 AM UTC, "You've hit your Claude 5-hour limit. This Thread answers by itself once it resets; new messages wait too. dx kept Claude Code off paid extra usage.", with Retry, Open Model Routing and Check usage.](../../../assets/screenshots/claude-plan-limit-card-light.webp)
![A Thread's limit card: Waiting for plan reset at 3:00 AM UTC, "You've hit your Claude 5-hour limit. This Thread answers by itself once it resets; new messages wait too. dx kept Claude Code off paid extra usage.", with Retry, Open Model Routing and Check usage.](../../../assets/screenshots/claude-plan-limit-card-dark.webp)

When dx kept Claude Code off extra usage, the card adds "dx kept Claude Code
off paid extra usage." About a minute after the reset, an active Thread runs
again on the same plan and model. That turn reads everything that arrived while it waited: your
messages, other Threads' messages, schedule wake-ups, and GitHub events. If
Anthropic names no reset time, dx treats the plan as used up for one hour.

| Action | What it does |
| --- | --- |
| **Retry** | Runs the turn now. Use it after choosing **Allow Extra Usage**. |
| **Open Model Routing** | Opens the settings with the extra usage choice. |
| **Check usage** | Opens your usage page on claude.ai. |

## Source

- Plan Usage panel, extra usage choice, and paused notes:
  [`claude-plan-usage.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/settings/model-routing/claude-plan-usage.tsx),
  [`model-routing.css`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/settings/model-routing/model-routing.css)
- Limit names, per-model limits, extra usage states, and the one-hour
  fallback:
  [`claude-code.ts`](https://github.com/dxcode-dev/dxcode/blob/main/packages/domain/src/settings/claude-code.ts)
- Waiting for the reset and running again:
  [`plan-wait.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/claude-code/plan-wait.ts),
  [`agent-panel.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/threads/agent-panel.tsx)
- Reading limits from Claude Code, the default choice, and
  clearing limits on a new token:
  [`plan.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/claude-code/plan.ts)
- Not starting and stopping Claude Code at a limit:
  [`provider.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/claude-code/provider.ts),
  [`invocation.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/settings/model-byok/invocation.ts)
- The limit card in the Thread:
  [`agent-panel.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/threads/agent-panel.tsx)
