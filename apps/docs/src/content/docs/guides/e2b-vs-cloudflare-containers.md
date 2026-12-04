---
title: E2B vs Cloudflare Containers for AI coding agents
description: E2B vs Cloudflare Containers for dx coding agents, compared on what you connect, what dx sets up, sizes, prices, and what a pause keeps.
ogImage: ../../../assets/screenshots/log/orb-size-prices-light.webp
---

Pick E2B when your agents leave dev servers or watchers running, because an
E2B pause keeps memory. Pick Cloudflare Containers when you already run
Workers on the Workers Paid plan, or want more memory per CPU. Both run each
dx [Thread](/docs/use/getting-started/#start-a-thread) in its own Orb in your
account, and you can connect both.

![The Orb Size setting with Cloudflare Containers sizes standard-1 to standard-4, provided by the deployment, and E2B sizes a1.tiny at $0.083/hour, a1.small at $0.17/hour and a1.medium at $0.33/hour, billed by E2B.](../../../assets/screenshots/log/orb-size-prices-light.webp)
![The Orb Size setting with Cloudflare Containers sizes standard-1 to standard-4, provided by the deployment, and E2B sizes a1.tiny at $0.083/hour, a1.small at $0.17/hour and a1.medium at $0.33/hour, billed by E2B.](../../../assets/screenshots/log/orb-size-prices-dark.webp)

## At a glance

| | E2B | Cloudflare Containers |
| --- | --- | --- |
| Runs each Orb as | A sandbox in your E2B team | A container owned by a Durable Object in your account |
| What you enter | **E2B API key** | **Cloudflare account ID** and **API token** |
| Account needs | Nothing dx checks; dx skips sizes your tier refuses | Workers Paid and a workers.dev subdomain |
| What dx sets up | Orb templates | A copy of the Orb image, an Orb Worker, and a container application |
| An idle pause keeps | Memory: processes keep running | Files; processes start again |
| Archiving keeps | Files, not memory | Files |
| A deployment can offer it on its own account | Yes | Yes |

## Sizes and prices

| Provider | Size | CPU | Memory | Disk | Price shown in dx |
| --- | --- | --- | --- | --- | --- |
| E2B | a1.tiny | 1 | 2 GB | 20 GB | $0.083/hour |
| E2B | a1.small | 2 | 4 GB | 20 GB | $0.17/hour |
| E2B | a1.medium | 4 | 8 GB | 20 GB | $0.33/hour |
| Cloudflare | standard-1 | 0.5 | 4 GB | 8 GB | Up to $0.074/hour |
| Cloudflare | standard-2 | 1 | 6 GB | 12 GB | Up to $0.13/hour |
| Cloudflare | standard-3 | 2 | 8 GB | 16 GB | Up to $0.22/hour |
| Cloudflare | standard-4 | 4 | 12 GB | 20 GB | Up to $0.40/hour |

Prices are each provider's public list prices, which dx shows on your own
connection. Cloudflare bills CPU only while it's in use, so its prices are
maximums. Setup takes a few minutes on either.

## Connecting

Open **Personal Settings → Orb Providers** and choose **Connect** next to
the provider (**Use own account** when your deployment or workspace already
runs it). Workspace admins can connect for everyone in **_Workspace_
Settings → Orb Providers**.

- **E2B** checks the key by listing your team's templates, and says "E2B
  rejected this API key." when it can't.
- **Cloudflare** checks the token, that the account can run Containers, and
  the workers.dev subdomain. The token needs Workers Scripts Edit,
  Containers Edit, and Account Settings Read.

## What dx leaves in your account

| | E2B | Cloudflare Containers |
| --- | --- | --- |
| Resources | `dx-orb-<version>-base` and one `dx-orb-<version>-` template per size | The `dx-orb` image, the `dx-orb-` Worker, and its container application |
| When a dx release changes the Orb | New templates beside the old ones | The same Worker is updated |
| After **Disconnect** | Everything stays | Everything stays |

On E2B, new Threads keep using the current templates until the new ones are
ready, and started Threads keep theirs. dx also checks daily for E2B sizes
your tier refused. On both providers, remove the resources yourself when no
Thread needs them.

## Pauses and archiving

By default an Orb pauses after five minutes without activity. E2B keeps the
sandbox's memory, so a dev server is still running on resume; archiving
pauses without memory. Cloudflare snapshots the files and stops the
container, and processes start again from the image's entrypoint on resume.
Declare dev servers in `.dx/services.yaml` so a Portal request starts them
again; see [Terminal, Desktop, and Portal](/docs/get-started/workspace-tools/).

## Which to pick

| If you want | Pick |
| --- | --- |
| Dev servers and watchers that survive an idle pause | E2B |
| Orbs beside your Workers, in your Cloudflare account | Cloudflare Containers |
| More memory per CPU (12 GB at 4 CPU) | Cloudflare Containers |
| 20 GB of disk on every size | E2B |
| Self-hosted dx on the deployment's account | Either; Cloudflare also needs Docker with Buildx on the deploying machine |

You choose the provider and size per Thread in the Orb picker, and each
Thread keeps them. See [E2B](/docs/guides/e2b/),
[Cloudflare Containers](/docs/guides/cloudflare-containers/), and
[all five providers compared](/docs/guides/sandboxes-for-ai-coding-agents/).

## Source

- Isolation, pause behavior, and deployment accounts:
  [`orb-providers/e2b.ts`](https://github.com/dxcode-dev/dxcode/blob/main/packages/domain/src/orb-providers/e2b.ts),
  [`orb-providers/cloudflare.ts`](https://github.com/dxcode-dev/dxcode/blob/main/packages/domain/src/orb-providers/cloudflare.ts)
- Sizes:
  [`e2b-orb-profiles.json`](https://github.com/dxcode-dev/dxcode/blob/main/packages/domain/e2b-orb-profiles.json),
  [`cloudflare-orb-profiles.json`](https://github.com/dxcode-dev/dxcode/blob/main/packages/domain/cloudflare-orb-profiles.json)
- Fields, checks, messages, and setup:
  [`e2b/connector.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/e2b/connector.ts),
  [`e2b/team-templates.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/e2b/team-templates.ts),
  [`cloudflare/connector.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/cloudflare/connector.ts)
- Pause and archive:
  [`e2b/provider.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/e2b/provider.ts),
  [`e2b/resolver.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/e2b/resolver.ts),
  [`cloudflare/provider.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/cloudflare/provider.ts)
- Prices:
  [`runner-profile-card.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/shared/ui/runner-profile-card.tsx)
- Settings page, updates, and Disconnect:
  [`orb-providers-settings.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/settings/orb-providers/orb-providers-settings.tsx),
  [`orb-provider-routes.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/plugins/execution/orb-provider-routes.ts)
- Daily recheck of refused sizes:
  [`preparation.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/plugins/execution/preparation.ts)
- Idle pause:
  [`activity.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/activity.ts)
