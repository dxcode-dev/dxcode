---
title: Run multiple Claude Code agents in parallel
description: Run several Claude Code agents at once, each in its own cloud sandbox and repository copy, or have one agent split a task across child Threads.
ogImage: ../../../assets/screenshots/claude-code-mode-picker-light.webp
---

To run several Claude Code agents in parallel, start one dx Thread per task,
or ask one Claude Code agent to split the work into child Threads. Each
Thread runs its own Claude Code session in its own
[Orb](/docs/use/connect-an-orb-provider/), a cloud computer with its own
copy of the repository, so agents never share a terminal or working tree.

Connect your Claude plan and an Orb provider first, as
[Run Claude Code in the cloud](/docs/guides/run-claude-code-in-the-cloud/)
describes.

## Start several Threads yourself

Open a project, choose **New Thread**, pick the **Claude Code** row in the
mode picker, and send a task. Repeat for each task.

![The mode picker in the new-Thread composer: the dial set to Claude Code, and the Claude Code row with Claude Opus 5.5 and High Effort selected.](../../../assets/screenshots/claude-code-mode-picker-light.webp)
![The mode picker in the new-Thread composer: the dial set to Claude Code, and the Claude Code row with Claude Opus 5.5 and High Effort selected.](../../../assets/screenshots/claude-code-mode-picker-dark.webp)

Give each Thread a task it can finish alone, such as one bug or one test
suite, and have it push a branch or open a pull request. A change stays in
its Orb until it is pushed or copied.

## Let one agent split the work

Claude Code in dx gets dx's tools through an MCP server named `dx`, so it
can start child Threads and keep working while they run. Ask in plain words:

```text
Split this into three child Threads running Claude Code: one fixes the
failing tests in packages/api, one updates the API docs, and one adds the
missing migration. Each pushes a branch and opens a pull request. Then
review the three pull requests together.
```

| | How it works |
| --- | --- |
| Where a child runs | A new Thread with its own Orb and Claude Code session. In your sidebar, every child lists under the first Thread of the family, even one a child started. On a child, **More Actions → Open Source Thread** opens the Thread that started it. |
| Sharing | The same as its parent: private unless you shared the parent. |
| Mode | The parent's mode, model, and effort (with two or more Claude plans, the agent picks the plan), unless the agent names another Claude Code model or a dx mode (**Low**, **Medium**, **High**, **Ultra**) that your connected models serve. |
| Orb | The project's Orb, unless the agent picks a provider and size, such as a larger one for a heavy build. |
| Results | dx tells each child to send its result to the parent: what it did, links such as a pull request, and what is left. That message starts the parent's next turn or joins the running one. The parent can also wait for up to 20 Threads at once. |
| Questions | A blocked child asks the parent and ends its turn. The parent answers or asks you. |
| Failures | When a child's turn fails, dx tells the parent, at most once per child in each 30-minute window. |

### Moving work between Threads

A child starts from the repository, so the parent's unpushed changes aren't
there. The agent puts what a child needs in its prompt and pushes commits
the child should build on. A Thread can also copy one file, or every file
another Thread changed, from that Thread's Orb.

### Notifications

You get push notifications from the Thread you started, such as when it
finishes reviewing the children's results. A child's finished turn sends no
push. A failed one does when its parent is archived or gone. See
[Use Claude Code from your phone](/docs/guides/claude-code-on-your-phone/#get-notified-when-it-finishes).

## Plan limits

Every Claude Code Thread, parent or child, counts against your Claude plan,
so several at once use it up sooner. See
[Claude Code usage limits](/docs/guides/claude-code-usage-limits/).

## Source

- Starting, messaging, and waiting for child Threads, Orb choice, and
  modes:
  [`threads/agent-tools.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/threads/agent-tools.ts)
- Copying files between Threads:
  [`thread-storage/agent-tools.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/thread-storage/agent-tools.ts)
- What a child is told about its parent:
  [`dx-agent-prompt.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/agents/dx-agent-prompt.ts)
- dx tools in Claude Code:
  [`dx-agent.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/agents/dx-agent.ts),
  [`claude-code/dx-tools.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/claude-code/dx-tools.ts)
- One session per Thread:
  [`workspace-run.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/claude-code/workspace-run.ts)
- Notifications, and failed child turns told to the parent:
  [`turn-completed.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/notifications/turn-completed.ts)
