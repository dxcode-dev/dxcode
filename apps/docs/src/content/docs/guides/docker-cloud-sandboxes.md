---
title: Run coding agents in Docker Cloud Sandboxes
description: Connect Docker to dx so each coding-agent Thread runs in its own Docker Cloud Sandbox, a microVM booting the dx Orb image after dx tests it.
ogImage: ../../../assets/screenshots/log/docker-connect-light.webp
---

To run coding agents in Docker Cloud Sandboxes with dx, connect a Docker ID
and a personal access token on the Docker Agentic Platform plan. dx tests a
sandbox in your account for a few minutes, then each new Thread runs in its
own sandbox, a microVM with its own kernel, from 2 to 16 CPU. Nothing is
built in your account. Docker Cloud Sandboxes is in beta: turn on **Docker
Cloud Sandboxes Orbs** in **Personal Settings → Experimental Features** first.

![The Docker Cloud Sandboxes connect dialog: it needs the Docker Agentic Platform plan and starts a test Orb first, with Docker ID and Personal access token fields and a Connect button.](../../../assets/screenshots/log/docker-connect-light.webp)
![The Docker Cloud Sandboxes connect dialog: it needs the Docker Agentic Platform plan and starts a test Orb first, with Docker ID and Personal access token fields and a Connect button.](../../../assets/screenshots/log/docker-connect-dark.webp)

## What you need

- A Docker account with the Docker Agentic Platform plan.
- A personal access token with **Allow Cloud Sandboxes access**, created in
  Docker Home under Account settings → Personal access tokens.

## Connect Docker

1. Turn on **Docker Cloud Sandboxes Orbs** in **Personal Settings →
   Experimental Features**. Docker Cloud Sandboxes then appears in **Orb
   Providers** and the Orb picker with a **Beta** label.
2. Open **Personal Settings → Orb Providers** and choose **Connect** next to
   Docker Cloud Sandboxes.
3. Enter your **Docker ID**, the username you sign in to Docker with.
4. Paste the token into **Personal access token** and choose **Connect**.

dx exchanges them at Docker Hub for an access token, then lists your
sandboxes to check the account can use Cloud Sandboxes:

| Message | Fix |
| --- | --- |
| Docker rejected this Docker ID and access token. | Check the Docker ID, or create a new token. |
| This account cannot use Cloud Sandboxes. Create the token with Allow Cloud Sandboxes access, and activate the Docker Agentic Platform plan. | Create a token with that access, and activate the plan. |

Workspace admins can connect an account for everyone in **_Workspace_
Settings → Orb Providers**.

## The test Orb

dx boots its public Orb image, `dxcodedev/dx-orb` from Docker Hub, pinned
by digest. Before any Thread runs, it starts a test Orb, named
`dx-orb-probe-…`, at the smallest size, and the row shows each step, such as
"Pausing the test Orb (3 of 5)":

1. Starting it. The first boot pulls the image, so dx waits up to ten
   minutes.
2. Checking that the Orb supervisor runs as `user`, that Docker lets dx move
   the sandbox's deadline, and that Docker stops the sandbox when asked.
3. Pausing it.
4. Resuming it and checking the supervisor came back.

dx then deletes the test Orb, and the row shows **Your account** and your
Docker account's identifier. Threads boot the exact image the test booted.

If the test fails, the row shows **Setup failed**, and **Manage** shows the
reason, such as "The test Orb did not start in ten minutes.", and offers
**Retry**. Delete any `dx-orb-probe-` sandbox left in your account; each has
a 30-minute deadline that tells Docker to delete it.

A dx release that changes the image or the sizes, or a new token for the
same account, runs the test again. The row shows **Updating…**, and new
Threads keep the last tested image until the new one passes. If it fails,
the row shows **Update failed** and nothing changes for new Threads.

## Sizes and prices

| Size | CPU | Memory | Disk | Price shown in dx |
| --- | --- | --- | --- | --- |
| small | 2 | 4 GB | About 20 GB | $0.14/hour |
| medium | 4 | 8 GB | About 20 GB | $0.28/hour |
| large | 8 | 16 GB | About 20 GB | $0.56/hour |
| xl | 16 | 32 GB | About 20 GB | $1.12/hour |

Prices are Docker's public list prices, which dx shows on your own
connection. Docker doesn't publish a disk size: 20 GB is what a small
sandbox had when dx measured it on 2026-10-27, and dx assumes the larger
sizes match. Docker's `micro` size, 1 CPU and 2 GB, is too small for the
Orb.

## Pauses

By default an Orb pauses after five minutes without activity. dx gives each
sandbox a deadline of that length, which Docker enforces by stopping it, and
moves the deadline forward while the Orb is in use. A stop always keeps the
files; when it doesn't keep memory, processes start again from the image's
entrypoint. Restart watchers, and declare dev servers in `.dx/services.yaml`
so a Portal request starts them again; see
[Terminal, Desktop, and Portal](/docs/get-started/workspace-tools/).

## Archive, delete, and disconnect

Archiving a Thread stops its sandbox. Deleting a Thread deletes it, but only
while the connection exists. **Manage → Disconnect** leaves each Thread's
sandbox, named `dx-` and the Thread's ID, in your account, and Threads that
ran on it stop working from their next operation. Delete those sandboxes in
Docker when no Thread needs them.

Docker runs only on accounts people or workspaces connect. A self-hosted
deployment can't offer it on its own account.

## Source

- Prices:
  [`runner-profile-card.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/shared/ui/runner-profile-card.tsx)
- Fields, checks, messages, and the test Orb:
  [`docker/connector.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/docker/connector.ts)
- Token exchange, account ID, and sandbox calls:
  [`docker/api.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/docker/api.ts)
- Thread sandboxes, pause, archive, delete, and the account rule:
  [`docker/provider.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/docker/provider.ts)
- Sizes and pause behavior:
  [`orb-providers/docker.ts`](https://github.com/dxcode-dev/dxcode/blob/main/packages/domain/src/orb-providers/docker.ts)
- The Orb image:
  [`public-image.json`](https://github.com/dxcode-dev/dxcode/blob/main/deploy/orb/public-image.json)
- Settings page, Retry, and Disconnect:
  [`orb-providers-settings.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/settings/orb-providers/orb-providers-settings.tsx),
  [`orb-providers-status.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/settings/orb-providers/orb-providers-status.ts),
  [`orb-provider-routes.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/plugins/execution/orb-provider-routes.ts)
- Preparing again and the version new Threads keep:
  [`preparation.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/plugins/execution/preparation.ts)
- Releases skipped after a disconnect:
  [`plugins/execution/provider.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/plugins/execution/provider.ts)
- Thread deletion:
  [`thread-deletion/routes.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/thread-deletion/routes.ts)
- Idle pause:
  [`activity.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/activity.ts)
