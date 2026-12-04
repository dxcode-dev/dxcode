---
title: Getting started
description: Get started with dx. Sign in, connect a model and an Orb provider, create a project, and start your first Thread with a coding agent.
ogImage: ../../../assets/screenshots/thread-page-light.webp
sidebar:
  order: 1
---

To get started with dx, sign in, connect a model in **Personal Settings →
Model Routing** and an Orb provider in **Personal Settings → Orb
Providers**, unless your deployment provides them, then create a project and
start a Thread. Each Thread is a conversation with a coding agent, running
in its own Orb: a Linux sandbox with your repository.

![A Thread page: the prompt "Create hello.txt with one line and show it", the agent's reply with the file's contents, and the Changes view listing hello.txt with its one added line.](../../../assets/screenshots/thread-page-light.webp)
![A Thread page: the prompt "Create hello.txt with one line and show it", the agent's reply with the file's contents, and the Changes view listing hello.txt with its one added line.](../../../assets/screenshots/thread-page-dark.webp)

## Sign in

Open dx and sign in with the methods your deployment offers: an email link,
a password, or **Continue with Google**. Whether a new account can join
depends on the deployment:

| Deployment | What happens |
| --- | --- |
| You have an invite link from a workspace admin | The page reads **Join _workspace_ on dx**, and signing in accepts the invite. |
| Waitlist | An unknown email joins the waitlist and sees **You're on the waitlist** until an admin approves it. |
| Invite-only | An unknown email gets "No dx account uses this email. Ask a workspace admin for an invite link." |

## Connect a model and an Orb provider

Open the account menu in the sidebar and choose **Personal Settings** for
your own connections. Workspace admins manage shared ones in **_Workspace_
Settings**.

- **Model.** In **Model Routing**, choose **Add** and pick **Claude Pro/Max**
  to run Claude Code on your Claude plan, **GitHub Copilot**, a provider such
  as **Anthropic** or **OpenAI** with your API key, or **Custom URL** for any
  OpenAI- or Anthropic-compatible endpoint. See
  [Connecting a model](/docs/use/connect-a-model/).
- **Orb provider.** In **Orb Providers**, choose **Connect** next to E2B,
  Cloudflare Containers, Freestyle, Docker Cloud Sandboxes, or Boat and enter
  its key or token. dx then prepares your account, which takes a few minutes
  for most providers and about ten for Freestyle and Boat; the row shows each
  step. A provider marked **Provided by this deployment** already works, and
  its button reads **Use own account**. Freestyle, Docker Cloud Sandboxes,
  and Boat are in beta: turn each on in **Experimental Features** first. See
  [Connecting an Orb provider](/docs/use/connect-an-orb-provider/).

## Create a project

A project is the repository your Threads work in.

1. Go to **Projects** and choose **New Project**.
2. Choose **Start From Scratch** for a blank repository dx manages, or **Use
   an Existing Repository** to search the repositories your GitHub or
   Bitbucket connection reaches, or paste a Git URL. Pick it and choose
   **Continue**.
3. Enter a **Project Name** and choose the **Owner**: your workspace or
   **Private**. Optionally add a **Description** or **Additional
   Repositories**.
4. Choose **Create Project**.

Public repositories need no GitHub or Bitbucket connection.

## Start a Thread

Open the project and choose **New Thread**. Below the prompt box, pick:

- **Mode or model.** The **dx Modes** tab has Low, Medium, High, and Ultra,
  and a **Claude Code** row that runs Claude Code on your Claude Pro/Max
  plan with its own model and effort. The **Raw Models** tab lists every
  model your connections serve, except Claude Code's.
- **Orb.** A provider and a size, shown as CPU and memory. With no provider
  available, the picker shows **Connect an Orb provider**, which opens
  Settings.

![The new-Thread composer with the mode picker open: a dial set to medium, a Claude Code row with Connect Claude Pro/Max, and the ultra, high, medium, and low modes, with medium checked.](../../../assets/screenshots/composer-mode-picker-light.webp)
![The new-Thread composer with the mode picker open: a dial set to medium, a Claude Code row with Connect Claude Pro/Max, and the ultra, high, medium, and low modes, with medium checked.](../../../assets/screenshots/composer-mode-picker-dark.webp)

![The new-Thread composer with the Orb picker open: the Cloudflare provider and its sizes, standard-1 at 0.5 CPU and 4 GB up to standard-4 at 4 CPU and 12 GB, with standard-2 selected.](../../../assets/screenshots/composer-orb-picker-light.webp)
![The new-Thread composer with the Orb picker open: the Cloudflare provider and its sizes, standard-1 at 0.5 CPU and 4 GB up to standard-4 at 4 CPU and 12 GB, with standard-2 selected.](../../../assets/screenshots/composer-orb-picker-dark.webp)

Write a small task you can check, such as "Add a test for the date parser
and run it", and send it. dx starts the Orb, clones the repository into
`~/workspace/repo`, and the agent starts work. The mode and Orb are fixed
when the Thread starts.

## Work alongside the agent

When the Orb is ready, the Thread's side pane has these views:

| View | What it shows |
| --- | --- |
| Files | The Orb's files, which you can create, upload, rename, move, and delete |
| Changes | What changed in the repository |
| Artifacts | Documents the agent and people edit together, such as plans and reports; available before the Orb is ready |
| Portal | Web servers listening in the Orb, at their own URLs, when the deployment has a Portal domain |
| Terminal | A tmux session you share with the agent |
| Desktop | A Linux desktop with Chromium the agent can drive |

See [Terminal, Desktop, and Portal](/docs/get-started/workspace-tools/). By
default an Orb pauses after five minutes without activity and resumes when
the Thread needs it, such as on your next message. What a pause keeps
depends on the provider.

## Explore

- **[Run Claude Code in the cloud](/docs/guides/run-claude-code-in-the-cloud/)**:
  Claude Code on your Claude plan, in a Thread.
- **[Sandboxes compared](/docs/guides/sandboxes-for-ai-coding-agents/)**:
  the five Orb providers side by side.
- **[dx Log](/docs/log/)**: what shipped recently.

## Source

- Sign-in and admission:
  [`sign-in-page.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/authentication/sign-in-page.tsx),
  [`admission.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/auth/admission.ts)
- Settings menu:
  [`sidebar-account-menu.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/navigation/sidebar-account-menu.tsx)
- Projects:
  [`new-project-dialog.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/projects/new-project-dialog.tsx)
- Mode and Orb pickers:
  [`new-thread-configuration-strip.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/threads/new-thread-configuration-strip.tsx),
  [`new-thread-modal-utils.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/threads/new-thread-modal-utils.ts)
- Thread views:
  [`thread-workspace.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/threads/thread-workspace.tsx),
  [`pane-views.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/threads/panes/pane-views.ts)
- Mode and Orb fixed at start:
  [`create-thread.ts`](https://github.com/dxcode-dev/dxcode/blob/main/packages/api/src/threads/create-thread.ts),
  [`plugins/execution/orb-providers.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/plugins/execution/orb-providers.ts)
- Idle pause and resume:
  [`activation.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/activation.ts),
  [`activity.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/activity.ts)
