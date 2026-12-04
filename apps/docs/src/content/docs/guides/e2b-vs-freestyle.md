---
title: E2B vs Freestyle for AI coding agents
description: E2B vs Freestyle for dx coding agents, compared on what you connect, what dx builds, sizes, prices, and what pauses and archiving keep.
ogImage: ../../../assets/screenshots/log/orb-providers-list-light.webp
---

Pick E2B for the smallest Orb (1 CPU) and quicker setup, by dx's estimate. Pick Freestyle for
a lower hourly price at 2 and 4 CPU, 8 CPU and up to 64 GB of disk, and
archived Threads that keep their running processes. Both keep memory on an
idle pause, so dev servers survive, and both run each dx
[Thread](/docs/use/getting-started/#start-a-thread) in its own Orb in your
account.

![Orb Providers settings listing E2B, Cloudflare Containers, Freestyle, Docker Cloud Sandboxes and Boat, with E2B and Freestyle not connected and a Connect button, and Cloudflare's Use own account.](../../../assets/screenshots/log/orb-providers-list-light.webp)
![Orb Providers settings listing E2B, Cloudflare Containers, Freestyle, Docker Cloud Sandboxes and Boat, with E2B and Freestyle not connected and a Connect button, and Cloudflare's Use own account.](../../../assets/screenshots/log/orb-providers-list-dark.webp)

## At a glance

| | E2B | Freestyle |
| --- | --- | --- |
| Runs each Orb as | A sandbox in your E2B team | A VM in your Freestyle account |
| What you enter | **E2B API key** | **Freestyle API key** |
| Plan | Not checked; dx skips sizes your tier refuses | Free for up to 4 CPU and 8 GB; Hobby or Pro for 8 CPU |
| What dx builds | A base template, then one template per size, one at a time | One snapshot per size, side by side, then a test Orb |
| Setup time (dx's estimate) | A few minutes | About ten minutes |
| An idle pause keeps | Memory: processes keep running | Memory: processes keep running |
| Archiving keeps | Files, not memory | Memory: processes keep running |
| Old Orb versions | Stay until you delete them | Deleted after a new setup, once at least a day old |
| A deployment can offer it on its own account | Yes | No |

## Sizes and prices

| Provider | Size | CPU | Memory | Disk | Price shown in dx |
| --- | --- | --- | --- | --- | --- |
| E2B | a1.tiny | 1 | 2 GB | 20 GB | $0.083/hour |
| E2B | a1.small | 2 | 4 GB | 20 GB | $0.17/hour |
| E2B | a1.medium | 4 | 8 GB | 20 GB | $0.33/hour |
| Freestyle | small | 2 | 4 GB | 16 GB | $0.13/hour |
| Freestyle | medium | 4 | 8 GB | 32 GB | $0.27/hour |
| Freestyle | large | 8 | 16 GB | 64 GB | $0.53/hour |

Prices are each provider's public list prices, which dx shows on your own
connection. At 2 and 4 CPU the two match on CPU and memory, and Freestyle
has more disk at 4 CPU. On both, dx skips sizes your plan refuses (unless
it's the smallest) and checks again daily; when sizes were refused,
**Manage** offers **Check again**.

## Connecting

Freestyle is in beta: turn on **Freestyle Orbs** in **Personal Settings →
Experimental Features** before you connect it. E2B needs no switch.

Open **Personal Settings → Orb Providers**, choose **Connect** next to the
provider, paste the key, and choose **Connect**. E2B checks the key by
listing your team's templates; Freestyle reads, or creates, an identity in
your account. A refused key shows "E2B rejected this API key." or
"Freestyle rejected this API key." Workspace admins can connect for everyone
in **_Workspace_ Settings → Orb Providers**.

An Orb's size is fixed when its image is built, so on both providers dx
builds one image per size before the first Thread starts. The row shows
progress, such as "Building the Orb template (a1.tiny) in your E2B team (1
of 4)". A new key for the same account reuses what's built. **Disconnect**
deletes nothing on either provider, so remove the `dx-orb-` templates or
snapshots yourself when no Thread needs them.

## Which to pick

| If you want | Pick |
| --- | --- |
| The smallest Orb, 1 CPU and 2 GB | E2B |
| Larger builds: 8 CPU, 16 GB, 64 GB of disk | Freestyle, on Hobby or Pro |
| Ready sooner after connecting | E2B |
| A lower hourly price at 2 and 4 CPU | Freestyle |
| Archived Threads that keep running processes | Freestyle |
| Old Orb versions cleaned up for you | Freestyle |
| Self-hosted dx on the deployment's account | E2B |

You choose the provider and size per Thread in the Orb picker, and each
Thread keeps them. See the [E2B](/docs/guides/e2b/) and
[Freestyle](/docs/guides/freestyle/) guides, or
[all five providers compared](/docs/guides/sandboxes-for-ai-coding-agents/).

## Source

- Prices:
  [`runner-profile-card.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/shared/ui/runner-profile-card.tsx)
- Isolation, pause behavior, and deployment accounts:
  [`orb-providers/e2b.ts`](https://github.com/dxcode-dev/dxcode/blob/main/packages/domain/src/orb-providers/e2b.ts),
  [`orb-providers/freestyle.ts`](https://github.com/dxcode-dev/dxcode/blob/main/packages/domain/src/orb-providers/freestyle.ts)
- Sizes and the Freestyle plan limit:
  [`e2b-orb-profiles.json`](https://github.com/dxcode-dev/dxcode/blob/main/packages/domain/e2b-orb-profiles.json),
  [`orb-providers/freestyle.ts`](https://github.com/dxcode-dev/dxcode/blob/main/packages/domain/src/orb-providers/freestyle.ts)
- Fields, checks, messages, builds, and cleanup:
  [`e2b/connector.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/e2b/connector.ts),
  [`e2b/team-templates.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/e2b/team-templates.ts),
  [`freestyle/connector.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/freestyle/connector.ts)
- Pause and archive:
  [`e2b/provider.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/e2b/provider.ts),
  [`e2b/resolver.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/e2b/resolver.ts),
  [`freestyle/provider.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/freestyle/provider.ts)
- Settings page, progress, updates, and Disconnect:
  [`orb-providers-settings.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/settings/orb-providers/orb-providers-settings.tsx),
  [`orb-providers-status.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/settings/orb-providers/orb-providers-status.ts)
- Daily recheck of refused sizes:
  [`preparation.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/plugins/execution/preparation.ts)
- Idle pause:
  [`activity.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/activity.ts)
