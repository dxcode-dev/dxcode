---
title: Sandboxes for AI coding agents compared
description: E2B, Cloudflare Containers, Freestyle, Docker Cloud Sandboxes and Boat compared as sandboxes for AI coding agents in dx, on sizes, prices, and pauses.
ogImage: ../../../assets/screenshots/log/orb-providers-list-light.webp
---

dx runs each coding agent in its own sandbox, called an Orb, on one of five
providers: E2B, Cloudflare Containers, Freestyle, Docker Cloud Sandboxes, or
Boat. Pick E2B or Freestyle to keep processes running across pauses, Docker
or Boat for builds that need up to 16 CPU, and Boat for the lowest listed
hourly price. You can connect several and choose per Thread. Freestyle,
Docker Cloud Sandboxes, and Boat are in beta: turn each on in **Personal
Settings → Experimental Features** first.

![Orb Providers settings listing E2B, Cloudflare Containers (provided by this deployment, with Use own account), Freestyle, Docker Cloud Sandboxes and Boat, each with its logo and a Connect button except Cloudflare's Use own account.](../../../assets/screenshots/log/orb-providers-list-light.webp)
![Orb Providers settings listing E2B, Cloudflare Containers (provided by this deployment, with Use own account), Freestyle, Docker Cloud Sandboxes and Boat, each with its logo and a Connect button except Cloudflare's Use own account.](../../../assets/screenshots/log/orb-providers-list-dark.webp)

## At a glance

| | [E2B](/docs/guides/e2b/) | [Cloudflare Containers](/docs/guides/cloudflare-containers/) | [Freestyle](/docs/guides/freestyle/) | [Docker Cloud Sandboxes](/docs/guides/docker-cloud-sandboxes/) | [Boat](/docs/guides/boat/) |
| --- | --- | --- | --- | --- | --- |
| Runs each Orb as | An E2B sandbox | A container owned by a Durable Object | A Freestyle VM | A microVM with its own kernel | A Boat sandbox |
| What you enter | API key | Account ID and API token | API key | Docker ID and personal access token | API key |
| Plan needed | Not checked; dx skips sizes your tier refuses | Workers Paid | Free for up to 4 CPU and 8 GB; Hobby or Pro for 8 CPU | Docker Agentic Platform | A paid plan (the free trial can't save the Orb snapshot), with zero data retention off |
| Setup | A few minutes | A few minutes | About ten minutes | A few minutes | About ten minutes |
| CPU | 1 to 4 | 0.5 to 4 | 2 to 8 | 2 to 16 | 2 to 16 |
| Memory | 2 to 8 GB | 4 to 12 GB | 4 to 16 GB | 4 to 32 GB | 4 to 32 GB |
| Disk | 20 GB | 8 to 20 GB | 16 to 64 GB | About 20 GB | 12 to 251 GB |
| Price shown in dx, per hour | $0.083 to $0.33 | Up to $0.074 to $0.40 | $0.13 to $0.53 | $0.14 to $1.12 | $0.018 to $0.20 |
| A pause keeps | Memory: processes keep running | Files; processes restart | Memory: processes keep running | Files; processes may restart | Files; processes restart |
| A deployment can offer it on its own account | Yes | Yes | No | No | Yes |

Prices are each provider's public list prices, which dx shows on each size
when it runs on your own or your workspace's account. Cloudflare bills CPU
only while it's in use, so its prices are maximums.

On E2B, Freestyle, and Boat, dx leaves out sizes your plan refuses and
checks again daily, so larger sizes appear after you upgrade. Each
provider's page lists its sizes one by one.

## How to choose

| If you need | Pick |
| --- | --- |
| Dev servers, watchers, or a debugger still running after an idle pause | E2B or Freestyle, whose pause keeps memory |
| Big builds, up to 16 CPU and 32 GB | Docker or Boat |
| The most disk, up to 251 GB | Boat |
| The lowest hourly list price at each size | Boat |
| Orbs beside your Workers, in your Cloudflare account | Cloudflare Containers |
| The quickest setup | E2B, Cloudflare, or Docker, ready a few minutes after you connect |
| Self-hosted dx with no connection per person | E2B, Cloudflare Containers, or Boat on the deployment's account |

An idle Orb pauses after five minutes by default. On Cloudflare and Boat the
files stay and processes start again; on Docker the files stay and processes
may start again. Boat deletes the disk of an Orb that has stayed stopped for
14 days.

Each Thread gets its own Orb and keeps the provider and size it started
with. To connect one, open **Personal Settings → Orb Providers** and choose
**Connect** (or **Use own account**) next to the provider; see
[Connecting an Orb provider](/docs/use/connect-an-orb-provider/).

## Source

- Prices on each size:
  [`runner-profile-card.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/shared/ui/runner-profile-card.tsx),
  [`orb-providers/index.ts`](https://github.com/dxcode-dev/dxcode/blob/main/packages/domain/src/orb-providers/index.ts)
- Boat sizes, pause, and connection:
  [`orb-providers/boat.ts`](https://github.com/dxcode-dev/dxcode/blob/main/packages/domain/src/orb-providers/boat.ts),
  [`boat/connector.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/boat/connector.ts),
  [`boat/provider.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/boat/provider.ts)
- Providers, isolation, and pause behavior:
  [`orb-providers/`](https://github.com/dxcode-dev/dxcode/tree/main/packages/domain/src/orb-providers)
- Sizes, including Docker's disk size (observed for small, assumed for larger):
  [`e2b-orb-profiles.json`](https://github.com/dxcode-dev/dxcode/blob/main/packages/domain/e2b-orb-profiles.json),
  [`cloudflare-orb-profiles.json`](https://github.com/dxcode-dev/dxcode/blob/main/packages/domain/cloudflare-orb-profiles.json),
  [`freestyle.ts`](https://github.com/dxcode-dev/dxcode/blob/main/packages/domain/src/orb-providers/freestyle.ts),
  [`docker.ts`](https://github.com/dxcode-dev/dxcode/blob/main/packages/domain/src/orb-providers/docker.ts)
- What you enter, plans, and setup per provider:
  [`e2b/connector.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/e2b/connector.ts),
  [`cloudflare/connector.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/cloudflare/connector.ts),
  [`freestyle/connector.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/freestyle/connector.ts),
  [`docker/connector.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/docker/connector.ts)
- Daily recheck of refused sizes:
  [`preparation.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/plugins/execution/preparation.ts)
- Providers a deployment can offer:
  [`descriptor.ts`](https://github.com/dxcode-dev/dxcode/blob/main/packages/domain/src/orb-providers/descriptor.ts)
- Idle pause:
  [`activity.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/activity.ts)
