---
title: Run AI coding agents on Cloudflare Containers
description: Connect your Cloudflare account to dx so each coding-agent Thread runs in its own Cloudflare container, with an Orb Worker dx sets up for you.
ogImage: ../../../assets/screenshots/composer-orb-picker-light.webp
---

To run AI coding agents on Cloudflare Containers with dx, connect a
Cloudflare account on the Workers Paid plan with its account ID and an API
token. dx sets up an Orb Worker there in a few minutes, and each Thread then
runs in its own container, from 0.5 to 4 CPU.

![The new-Thread composer with the Orb picker open: Cloudflare and its sizes, standard-1 at 0.5 CPU and 4 GB up to standard-4 at 4 CPU and 12 GB, with standard-2 selected.](../../../assets/screenshots/composer-orb-picker-light.webp)
![The new-Thread composer with the Orb picker open: Cloudflare and its sizes, standard-1 at 0.5 CPU and 4 GB up to standard-4 at 4 CPU and 12 GB, with standard-2 selected.](../../../assets/screenshots/composer-orb-picker-dark.webp)

## What you need

- A Cloudflare account on the Workers Paid plan, which Containers needs.
- A workers.dev subdomain, chosen under **Workers & Pages → Overview**.
- An API token for the account with **Workers Scripts Edit**,
  **Containers Edit**, and **Account Settings Read**.

## Connect Cloudflare

1. Open **Personal Settings → Orb Providers** and choose **Connect** next to
   Cloudflare Containers. The button reads **Use own account** when your
   deployment or workspace already runs Cloudflare Containers.
2. Enter your **Cloudflare account ID**, the 32 lowercase hexadecimal
   characters on your account's Workers & Pages overview.
3. Enter the **API token** and choose **Connect**.

dx checks the fields, the token, the plan, and the subdomain first. If one
falls short, the dialog says so: "Enter your 32-character Cloudflare account
ID and an API token.", the missing permissions, the Workers Paid plan, or
"Choose a workers.dev subdomain for this account first (Workers & Pages →
Overview)."

Workspace admins can connect an account for everyone in **_Workspace_
Settings → Orb Providers**.

## What dx sets up in your account

Setup takes a few minutes, and the row shows each step. dx copies the Orb
image into your account, waits for Cloudflare to prepare it, deploys an Orb
Worker named `dx-orb-` and a random suffix, creates its container
application, and publishes the Worker on your workers.dev subdomain. It then
starts a test Orb, runs a command in it, and removes it.

If a step fails, the row shows **Setup failed** (or **Update failed** for a
release update), and **Manage** offers **Retry**. A dx release that changes the Orb updates the same Worker.

## Sizes and prices

| Size | CPU | Memory | Disk | Price shown in dx |
| --- | --- | --- | --- | --- |
| standard-1 | 0.5 | 4 GB | 8 GB | Up to $0.074/hour |
| standard-2 | 1 | 6 GB | 12 GB | Up to $0.13/hour |
| standard-3 | 2 | 8 GB | 16 GB | Up to $0.22/hour |
| standard-4 | 4 | 12 GB | 20 GB | Up to $0.40/hour |

These are Cloudflare's standard instance types and list prices. Cloudflare
bills CPU only while it's in use, so dx shows each price as a maximum on
your own connection. dx doesn't offer `lite`, which can't hold the Orb
image, or `basic`, which the container runtime doesn't accept by name.

## Pauses

An Orb pauses after five minutes without activity by default. On Cloudflare
a pause snapshots the files and stops the container. On resume the files
are back and processes start again from the image's entrypoint, so restart
watchers, and declare dev servers in `.dx/services.yaml` so a Portal request
starts them; see
[Terminal, Desktop, and Portal](/docs/get-started/workspace-tools/).
Archiving a Thread pauses it the same way.

## Disconnect and clean up

Choose **Manage** on the row, then **Disconnect**. Threads that ran on the
connection stop working from their next operation. dx removes nothing from
your account: delete the `dx-orb-` Worker, its container application, and
the `dx-orb` image when no Thread needs them. Connecting again later creates
a new Worker.

## Running dx yourself

A self-hosted deployment can run Orbs as Cloudflare Containers in its own
account: add `cloudflare` to `orbProviders` in `deploy.selfhost.json` and
rerun `pnpm dx:deploy`. The deploying machine needs Docker with Buildx.
People can then start Threads without connecting an account. See
[Deployment configuration](/docs/deployment/configuration/).

## Source

- Fields, checks, messages, and setup steps:
  [`cloudflare/connector.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/cloudflare/connector.ts)
- Sizes and prices:
  [`cloudflare-orb-profiles.json`](https://github.com/dxcode-dev/dxcode/blob/main/packages/domain/cloudflare-orb-profiles.json),
  [`orb-providers/cloudflare.ts`](https://github.com/dxcode-dev/dxcode/blob/main/packages/domain/src/orb-providers/cloudflare.ts),
  [`runner-profile-card.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/shared/ui/runner-profile-card.tsx)
- Pause, archive, and resume:
  [`cloudflare/provider.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/cloudflare/provider.ts)
- Settings page, Setup failed, Retry, and Disconnect:
  [`orb-providers-settings.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/settings/orb-providers/orb-providers-settings.tsx),
  [`orb-providers-status.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/settings/orb-providers/orb-providers-status.ts),
  [`orb-provider-routes.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/plugins/execution/orb-provider-routes.ts)
- Setting the account up again:
  [`connector.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/plugins/execution/connector.ts)
- Idle pause:
  [`activity.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/activity.ts)
