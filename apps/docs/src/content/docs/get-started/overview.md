---
title: Before you deploy
description: The Cloudflare account, tools, and provider accounts you need to self-host dx, and what can cost money once it runs.
ogImage: ../../../assets/screenshots/workspace-light.webp
sidebar:
  order: 1
---

To self-host dx you need a Cloudflare account that can create Workers, D1
databases, R2 buckets, and Durable Objects, plus Git, Node.js 22.19 or newer,
and pnpm 12.14. dx's web app and state run in that account. Each Thread's
Orb runs on a provider people connect in Settings, or on one the deployment
offers itself.

![A dx Thread: the sidebar of Threads, the agent explaining a checkout timeout fix in the transcript, and the Changes view with the diff of payment.ts.](../../../assets/screenshots/workspace-light.webp)
![A dx Thread: the sidebar of Threads, the agent explaining a checkout timeout fix in the transcript, and the Changes view with the diff of payment.ts.](../../../assets/screenshots/workspace-dark.webp)

## Prerequisites

| Need | When |
| --- | --- |
| A Cloudflare account for Workers, D1, R2, and Durable Objects | Always. Workers AI is optional. |
| An R2 API token (access key ID and secret) | When you deploy with Cloudflare browser login instead of an API token. The wizard prints how to create it. |
| Git, Node.js 22.19 or newer, pnpm 12.14, and a clean Git working tree | Always |
| An E2B account and API key | To offer E2B Orbs on the deployment's own account |
| The Workers Paid plan, and Docker with Buildx on the deploying machine | To offer Cloudflare Containers Orbs on the deployment's own account |
| A Boat API key, on a paid Boat plan | To offer Boat Orbs on the deployment's own account |
| Rust, zig (`pip install ziglang`), and `cargo install --locked cargo-zigbuild` | Only to build `dxd` locally instead of using the release asset |

Without a deployment-offered provider, each person or workspace connects
their own account in **Settings → Orb Providers**.

Install the repository dependencies from a clean checkout:

```sh
pnpm install --frozen-lockfile
```

## Know what can cost money

Cloudflare, your Orb providers, and your model providers bill your accounts
under their current plans; Cloudflare Containers run in your Cloudflare
account. A deployment can cost money while no browser is open, because
stored data and running or paused Orbs follow each provider's billing rules.
Before you deploy, check:

1. Cloudflare Workers, D1, R2, Durable Objects, and Workers AI pricing.
2. Each Orb provider's concurrency, CPU, memory, storage, and runtime limits.
3. The pricing and spending limits of each model provider you enable.

Stopping a local command doesn't cancel provider resources. Use the
[destroy workflow](/docs/operations/upgrade-recovery/#destroy-a-deployment)
when you no longer want the deployment.
