---
title: Connecting an Orb provider
description: Run your dx Threads' Orbs in your own E2B, Cloudflare, Freestyle, Docker, or Boat account, and see which connection a Thread uses.
ogImage: ../../../assets/screenshots/log/orb-providers-list-light.webp
sidebar:
  order: 3
---

To connect an Orb provider, open **Personal Settings → Orb Providers**,
choose **Connect** next to E2B, Cloudflare Containers, Freestyle, Docker
Cloud Sandboxes, or Boat, and enter its key or token. dx prepares your
account in a few minutes, or about ten for Freestyle and Boat. Your Threads'
Orbs, the Linux sandboxes they run in, then run on your plan and bill.
Freestyle, Docker Cloud Sandboxes, and Boat are in beta: turn each on in
**Personal Settings → Experimental Features** first; see
[Beta providers](#beta-providers).

![Personal Settings, Orb Providers: E2B, Freestyle, Docker Cloud Sandboxes and Boat marked Not connected with a Connect button, and Cloudflare Containers marked Provided by this deployment with Use own account.](../../../assets/screenshots/log/orb-providers-list-light.webp)
![Personal Settings, Orb Providers: E2B, Freestyle, Docker Cloud Sandboxes and Boat marked Not connected with a Connect button, and Cloudflare Containers marked Provided by this deployment with Use own account.](../../../assets/screenshots/log/orb-providers-list-dark.webp)

## Supported providers

| Provider | What you enter | Setup time | Sizes | A pause keeps |
| --- | --- | --- | --- | --- |
| [E2B](/docs/guides/e2b/) | An E2B API key | A few minutes | 1 to 4 CPU, 2 to 8 GB | Running processes |
| [Cloudflare Containers](/docs/guides/cloudflare-containers/) | A Cloudflare account ID and API token, on the Workers Paid plan | A few minutes | 0.5 to 4 CPU, 4 to 12 GB | Files; processes restart |
| [Freestyle](/docs/guides/freestyle/) | A Freestyle API key | About ten minutes | 2 to 8 CPU, 4 to 16 GB | Running processes |
| [Docker Cloud Sandboxes](/docs/guides/docker-cloud-sandboxes/) | A Docker ID and personal access token, on the Docker Agentic Platform plan | A few minutes | 2 to 16 CPU, 4 to 32 GB | Files; processes restart |
| [Boat](/docs/guides/boat/) | A Boat API key, on a paid Boat plan without zero data retention | About ten minutes | 2 to 16 CPU, 4 to 32 GB | Files; processes restart |

Each provider's dialog says what the key or token needs and where to create
it. [Sandboxes compared](/docs/guides/sandboxes-for-ai-coding-agents/) adds
prices.

## Beta providers

Freestyle, Docker Cloud Sandboxes, and Boat are in beta and off by default.
Their Orbs run the same dx toolbelt as E2B and Cloudflare Containers, so they
have the same Terminal and Desktop. E2B and Cloudflare Containers are on for
everyone.

| Provider | Switch in **Personal Settings → Experimental Features** |
| --- | --- |
| Freestyle | **Freestyle Orbs** |
| Docker Cloud Sandboxes | **Docker Cloud Sandboxes Orbs** |
| Boat | **Boat Orbs** |

While a provider's switch is off, it isn't listed in **Orb Providers**, the
Orb picker, or **Orb Size** in **Project Defaults**; dx refuses to connect a
key for it; and a new Thread can't start on it. Threads already running on it
keep working. A key you already connected stays saved: turn the switch on
to see or remove it. With the switch on, the provider shows a **Beta** label
in **Orb Providers** and in the Orb picker.

## Connect a provider

1. For Freestyle, Docker Cloud Sandboxes, or Boat, turn on its switch in
   **Personal Settings → Experimental Features** first.
2. Open **Personal Settings → Orb Providers**. A provider you can connect
   has **Connect**, which becomes **Manage** once connected. A provider the
   deployment or your workspace already runs shows **Use own account**: use
   it to run your Orbs on your own account instead.
3. Fill in every field and choose **Connect**. dx checks the credentials
   with the provider first.
4. dx prepares your account: it builds Orb templates or snapshots, copies
   the Orb image, or starts a test Orb, depending on the provider. The row
   shows each step, and **Manage** shows the current one.

When it's done, the row shows the account and the sizes appear in the Orb
picker. If a step fails, the row shows **Setup failed** (or **Update
failed** for an update to a ready connection), and **Manage** offers
**Retry**. A larger size your plan refuses is left out with the provider's
reason. Opening the page a day after preparation checks again, so the size
appears after you upgrade; **Check again** checks now.

Preparation leaves resources in your account: E2B templates; a copy of the
Orb image, a Worker, and a container application on Cloudflare; Freestyle
and Boat snapshots. A dx release that changes the Orb prepares the account
again. On E2B, Threads that already started keep the templates they started
with; on Cloudflare, dx updates the same Orb Worker.

## Personal, workspace, and deployment connections

| Connection | Where | The row shows |
| --- | --- | --- |
| Personal | **Personal Settings → Orb Providers**, by anyone signed in | **Your account** |
| Workspace | **_Workspace_ Settings → Orb Providers**, by workspace admins, for everyone | **Workspace account** |
| Deployment | The deployment's own account; nothing to connect | **Provided by this deployment** |

For each provider, dx uses your personal connection first, then the
workspace's, then the deployment's. Your personal connection always applies
on your private projects. On workspace projects it applies only when an
admin turns on **Members' Own Accounts** in **_Workspace_ Settings → Orb
Providers**; until then your row notes
**Personal projects only**.

## Choose an Orb for a Thread

When you start a Thread, the Orb picker lists each provider's sizes as CPU
and memory, with a tooltip on what a pause keeps. A provider still preparing
or failed can't be picked, and sizes your account can't run are hidden. The
project's Orb size setting picks the starting size, or your own default
without a project. A Thread keeps the provider, account, and size it started
with, and dx says before creating the Thread if its Orb can't start.

By default an Orb pauses after five minutes without activity and resumes
when the Thread needs it. On E2B and Freestyle a pause keeps memory, so
processes continue. On Cloudflare Containers, Docker, and Boat the files
stay and processes start again. Boat deletes the disk of an Orb stopped for
14 days.

## Update or disconnect

Choose **Manage** on a connected provider. Enter new credentials and choose
**Save** to replace them; for the same account, new Threads keep the current
version until the new one is ready, so rotating a token stops nothing.
**Disconnect** removes the connection, and Threads on it stop working from
their next operation. dx doesn't delete what it created in your account;
remove those resources in the provider's console.

## Source

- Providers, sizes, and pause behavior:
  [`orb-providers/`](https://github.com/dxcode-dev/dxcode/tree/main/packages/domain/src/orb-providers),
  [`e2b-orb-profiles.json`](https://github.com/dxcode-dev/dxcode/blob/main/packages/domain/e2b-orb-profiles.json),
  [`cloudflare-orb-profiles.json`](https://github.com/dxcode-dev/dxcode/blob/main/packages/domain/cloudflare-orb-profiles.json)
- Pause on each provider:
  [`e2b/provider.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/e2b/provider.ts),
  [`cloudflare/provider.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/cloudflare/provider.ts),
  [`freestyle/provider.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/freestyle/provider.ts),
  [`docker/provider.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/docker/provider.ts),
  [`boat/provider.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/boat/provider.ts)
- Connection fields and preparation per provider:
  [`e2b/connector.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/e2b/connector.ts),
  [`cloudflare/connector.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/cloudflare/connector.ts),
  [`freestyle/connector.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/freestyle/connector.ts),
  [`docker/connector.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/docker/connector.ts),
  [`boat/connector.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/boat/connector.ts)
- Settings page:
  [`orb-providers-settings.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/settings/orb-providers/orb-providers-settings.tsx),
  [`orb-providers-status.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/settings/orb-providers/orb-providers-status.ts)
- Connect, preparation, and disconnect:
  [`orb-provider-routes.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/plugins/execution/orb-provider-routes.ts),
  [`preparation.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/plugins/execution/preparation.ts),
  [`connector.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/plugins/execution/connector.ts)
- Precedence and pinning:
  [`plugins/execution/orb-providers.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/plugins/execution/orb-providers.ts)
- Orb picker and starting size:
  [`new-thread-configuration-strip.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/threads/new-thread-configuration-strip.tsx),
  [`composer-start.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/shared/composer-start.ts)
- Idle pause:
  [`activity.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/activity.ts)
