---
title: Run Claude Code in the cloud
description: Run Claude Code on your Claude Pro or Max plan in a cloud sandbox with your repository, and keep it working after you close your laptop.
ogImage: ../../../assets/screenshots/claude-code-mode-picker-light.webp
---

To run Claude Code in the cloud with dx, connect your Claude Pro or Max plan
and an Orb provider, then start a Thread in the **Claude Code** mode. Each
Thread gets its own Orb, a cloud Linux computer with your repository, where
the Claude Code CLI runs on your plan. It keeps working after you close your
laptop.

![The mode picker in the new-Thread composer: the dial set to Claude Code, and the Claude Code row with Claude Opus 5.5 and High Effort selected.](../../../assets/screenshots/claude-code-mode-picker-light.webp)
![The mode picker in the new-Thread composer: the dial set to Claude Code, and the Claude Code row with Claude Opus 5.5 and High Effort selected.](../../../assets/screenshots/claude-code-mode-picker-dark.webp)

## What you need

- A Claude Pro or Max plan.
- [Claude Code](https://code.claude.com/docs/en/setup) on your own computer,
  once, to create a token.
- An Orb provider account (E2B, Cloudflare, Freestyle, Docker, or Boat), or
  one your deployment provides.

## Set it up

1. **Connect your plan.** Open **Personal Settings → Model Routing** and
   choose **Add → Claude Pro/Max**. On your computer, run
   `claude setup-token`, sign in, and paste the token it prints. dx checks
   the token with Anthropic before saving it.
2. **Connect an Orb provider** in **Personal Settings → Orb Providers**. See
   [Connecting an Orb provider](/docs/use/connect-an-orb-provider/).
3. **Start a Thread.** Open a project, choose **New Thread**, and pick the
   **Claude Code** row in the mode picker. Choose a model (Claude Opus 5.5
   is the default) and an effort, then send your task.

## How Claude Code runs in the Orb

| | What happens |
| --- | --- |
| Working directory | The project is cloned into `~/workspace/repo`. Claude Code reads its `CLAUDE.md`, or `AGENTS.md` when there is no `CLAUDE.md`. |
| Your instructions | `~/.claude/CLAUDE.md` holds the workspace's instructions, then yours, from **Instructions** in Workspace and Personal Settings. |
| Install | dx installs the CLI when the Orb lacks it or has a version older than 2.1.310. It installs a pinned release and checks its SHA-256. |
| Sessions | Your first message starts a Claude Code session. Later messages resume it. |
| Permissions | The Orb is a sandbox, so Claude Code runs with permission checks bypassed and never stops to ask. |
| Idle | The Orb stays awake while Claude Code runs. By default it pauses after five minutes without activity and resumes on your next message. |

## What you can do from dx

Every tool call shows in the transcript. Beside it you get Files, Changes,
Artifacts, a Terminal you share with the agent, a Linux Desktop with
Chromium, and Portal links to web servers in the Orb.

Claude Code also gets dx's tools through an MCP server named `dx`. With them
it can start child Threads, read other Threads, set a schedule, and subscribe
to GitHub events. Claude Code keeps its own web search and page reading.

## Plan limits

Claude Code in dx counts against your plan's limits, which **Model Routing**
shows. By default it stops at a limit. See
[Claude Code usage limits](/docs/guides/claude-code-usage-limits/).

## Source

- Connecting the plan:
  [`claude-code-connect.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/settings/model-routing/claude-code-connect.tsx),
  [`claude-code-token.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/settings/model-routing/claude-code-token.ts)
- Models and efforts:
  [`claude-code.ts`](https://github.com/dxcode-dev/dxcode/blob/main/packages/domain/src/settings/claude-code.ts)
- Running Claude Code in the Orb, session resume, instructions, and
  permissions:
  [`workspace-run.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/claude-code/workspace-run.ts)
- dx tools through the `dx` MCP server:
  [`dx-agent.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/agents/dx-agent.ts),
  [`dx-tools.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/claude-code/dx-tools.ts)
- Instructions setting:
  [`advanced/registration.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/settings/advanced/registration.ts)
- Thread panes:
  [`pane-views.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/threads/panes/pane-views.ts)
- Plan limits:
  [`claude-plan-usage.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/settings/model-routing/claude-plan-usage.tsx),
  [`plan.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/claude-code/plan.ts)
- Idle pause:
  [`activity.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/activity.ts)
