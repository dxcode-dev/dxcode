---
title: Have Claude Code watch CI and pull request comments
description: Let Claude Code open a pull request, then wake on CI results and review comments to fix failing checks or answer reviews, without polling.
ogImage: ../../../assets/screenshots/thread-automations-light.webp
---

Claude Code in dx can wait for CI and pull request comments without polling.
After it opens or pushes to a pull request, it subscribes the Thread to
GitHub events. When the commit's checks finish, or someone comments or
reviews, dx sends the Thread a message and Claude Code picks the work back
up: it reads the failure, pushes a fix, or answers the review.

![The Thread header's event subscriptions open, listing "CI on orders-csv-export" and "PR #42 comments" for northwind/northwind-shop, each with an actions menu.](../../../assets/screenshots/thread-automations-light.webp)
![The Thread header's event subscriptions open, listing "CI on orders-csv-export" and "PR #42 comments" for northwind/northwind-shop, each with an actions menu.](../../../assets/screenshots/thread-automations-dark.webp)

## Before you start

- Claude Code set up in dx, as
  [Run Claude Code in the cloud](/docs/guides/run-claude-code-in-the-cloud/)
  describes.
- The dx GitHub App installed on the repository, whose webhooks bring the
  events.
- A `GITHUB_TOKEN` environment variable or your dx GitHub connection that
  reaches the repository. dx reads GitHub with it, as the Thread's `gh` does.

## What the agent does after a push

dx tells Claude Code to subscribe each time it opens or pushes to a pull
request, unless you say not to:

| Subscription | Wakes the Thread when | Ends when |
| --- | --- | --- |
| CI on the pushed commit | All of the commit's checks finish, with the result | It reports. A new push to the branch moves it to the new commit. |
| Pull request comments | Someone comments or reviews, or the pull request merges, closes, reopens while still watched, or enters or leaves a merge queue | The pull request merges or closes |

A task like this then needs no follow-up from you:

```text
Fix the flaky test in packages/api, open a pull request, and keep it
green. Answer review comments, and fix what they ask for.
```

The agent opens the pull request and ends its turn. When CI fails, it wakes,
reads the logs with `gh`, pushes a fix, and waits again.

## Ask for other subscriptions

You can ask the agent to watch other things:

- **Specific CI:** a commit's whole check rollup, one workflow file such as
  `ci.yml`, one named check, or one status context.
- **An issue:** each new comment wakes the Thread, and so does the issue
  closing, which ends the subscription.
- **Every new issue or pull request**, optionally only those opened with a
  label (adding the label later doesn't count). Each can wake this Thread or, when you ask, start a
  [child Thread](/docs/guides/run-claude-code-agents-in-parallel/) with your
  instructions.

```text
Start a new Thread for every new issue opened with the label bug in
acme/api. Each one should reproduce the bug and open a pull request with
a fix.
```

CI and comment subscriptions end after 30 days unless the agent sets
another expiry. Subscriptions to new issues and pull requests last until
deleted, unless the agent sets an expiry. The agent can list, pause, resume,
change, and delete them. You can see the Thread's subscriptions in its
header, where each one's menu has **Disable** (or **Enable** when paused)
and **Delete**.

## What reaches the agent

Each message carries the event and its link; a CI result lists the checks.
dx marks GitHub's text as untrusted data that grants no new authorization.
An event that reaches an archived Thread ends that subscription. Each
wake-up starts a turn on your Claude plan, or joins the running one, so a
busy pull request uses more of your limits.
See [Claude Code usage limits](/docs/guides/claude-code-usage-limits/).

## Source

- The subscription tools and their options:
  [`automations/agent-tools.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/automations/agent-tools.ts)
- Matching webhooks to subscriptions, and archived Threads:
  [`automations/source-events.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/automations/source-events.ts),
  [`source-control/github/issue-tools.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/source-control/github/issue-tools.ts)
- Waking the Thread, and the wake-up message:
  [`automations/wake.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/automations/wake.ts),
  [`github-delivery.ts`](https://github.com/dxcode-dev/dxcode/blob/main/packages/api/src/threads/github-delivery.ts)
- Expiry, pausing, and moving a CI follow-up to a new commit:
  [`automations/subscriptions.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/automations/subscriptions.ts)
- Subscriptions in the Thread header:
  [`thread-automations-button.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/threads/automations/thread-automations-button.tsx),
  [`subscription-row.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/threads/automations/subscription-row.tsx)
- What the agent is told to do after a push:
  [`dx-agent-prompt.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/agents/dx-agent-prompt.ts)
- dx tools in Claude Code:
  [`dx-agent.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/agents/dx-agent.ts),
  [`claude-code/dx-tools.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/claude-code/dx-tools.ts)
