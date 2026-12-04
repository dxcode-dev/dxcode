---
title: Schedule Claude Code to run daily
description: Ask Claude Code in dx to run a task every day, every weekday, or once at a set time. The Thread wakes on schedule and carries out the saved prompt in its own Orb.
ogImage: ../../../assets/screenshots/thread-schedule-light.webp
---

To run Claude Code on a schedule in dx, ask for it in the Thread, for
example "every day at 9 AM, run the tests on main and open a pull request
for outdated dependencies". The agent saves a schedule with your prompt.
At each time, dx wakes the Thread and the agent carries out the prompt in
the Thread's Orb, whether or not you have dx open.

![The Thread header's automations open on a schedule named "Daily dependency check": Daily, 9:00 AM, next run in 1d 0h, with its prompt, a pause toggle and a delete button.](../../../assets/screenshots/thread-schedule-light.webp)
![The Thread header's automations open on a schedule named "Daily dependency check": Daily, 9:00 AM, next run in 1d 0h, with its prompt, a pause toggle and a delete button.](../../../assets/screenshots/thread-schedule-dark.webp)

## Before you start

- Claude Code set up in dx, as
  [Run Claude Code in the cloud](/docs/guides/run-claude-code-in-the-cloud/)
  describes. The dx agent can set schedules too.
- A task that stands on its own. Each run starts from the saved prompt, so
  write it the way you'd brief someone new.

## Ask for a schedule

Say when and what, in plain words:

```text
Every weekday at 9:00, run the test suite on main. Update outdated
dependencies whose tests still pass, and open a pull request.
```

The agent turns that into a schedule with a title, the prompt, and a
cadence. Some cadences you can ask for:

| You say | It runs |
| --- | --- |
| "every day at 9" | Daily at 9:00 |
| "every weekday at 9" | Monday to Friday at 9:00 |
| "every Monday at 8:30" | Weekly |
| "tomorrow at 14:00, once" | One time, then stops |

Times use your browser's time zone unless you name another. A schedule runs
at most once every 5 minutes, on the minute.

## What happens at each run

dx wakes the Thread with a message that points the agent to the saved
prompt, and the agent carries it out with the Thread's history, files and
Orb. If you'd rather each run start clean, ask for a fresh run each time:
dx then starts a new child Thread with the prompt and no history, and you
can choose its agent mode.

A Thread has one schedule; asking for another replaces it. The agent can
also set, change, pause or remove the schedule of another of your Threads
when you ask. A run that comes due while the Thread is archived is skipped.
Each run is a turn on your Claude plan, so a frequent schedule uses more
of your limits; see
[Claude Code usage limits](/docs/guides/claude-code-usage-limits/).

## Pause, change or delete it

Open the automations in the Thread header. The schedule shows its cadence,
when it runs next, and its prompt, which you can expand or copy. Turn the
toggle off to pause it and on to resume; resuming starts from now and
doesn't replay runs it missed. The trash button deletes it. To change the
time or the prompt, ask the agent in the Thread.

To wait for CI or review comments instead of checking on a timer, use a
GitHub subscription; see
[Have Claude Code watch CI and pull request comments](/docs/guides/claude-code-watch-ci-and-pr-comments/).

## Source

- The schedule tools and their options:
  [`automations/agent-tools.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/automations/agent-tools.ts)
- Cadences, time zones and the 5-minute spacing:
  [`automations/recurrence.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/automations/recurrence.ts),
  [`automations/schedules.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/automations/schedules.ts)
- Firing, fresh runs and archived Threads:
  [`automations/sweep.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/automations/sweep.ts)
- The schedule in the Thread header:
  [`schedule-card.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/threads/automations/schedule-card.tsx)
- dx tools in Claude Code:
  [`claude-code/dx-tools.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/claude-code/dx-tools.ts)
