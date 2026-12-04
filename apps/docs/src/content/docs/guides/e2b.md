---
title: Run coding agents in E2B sandboxes
description: Connect your E2B team to dx so each coding-agent Thread runs in its own E2B sandbox, with templates dx builds and pauses that keep processes running.
ogImage: ../../../assets/screenshots/e2b-sizes-light.webp
---

To run coding agents in E2B sandboxes with dx, paste an E2B API key in
**Personal Settings → Orb Providers**. dx builds its Orb templates in your
E2B team, and each new Thread runs in its own sandbox there. E2B bills your
team directly, and a paused sandbox keeps its memory, so dev servers survive
a pause.

![The E2B Orb sizes on your own connection: a1.tiny with 1 CPU and 2GB memory at $0.083/hour, a1.small with 2 CPU and 4GB at $0.17/hour, and a1.medium with 4 CPU and 8GB at $0.33/hour, each billed by E2B to your account and paused when inactive.](../../../assets/screenshots/e2b-sizes-light.webp)
![The E2B Orb sizes on your own connection: a1.tiny with 1 CPU and 2GB memory at $0.083/hour, a1.small with 2 CPU and 4GB at $0.17/hour, and a1.medium with 4 CPU and 8GB at $0.33/hour, each billed by E2B to your account and paused when inactive.](../../../assets/screenshots/e2b-sizes-dark.webp)

## Connect E2B

1. Create an API key in the E2B dashboard under **API Keys**.
2. In dx, open **Personal Settings → Orb Providers** and choose **Connect**
   next to E2B. The button reads **Use own account** when your deployment or
   workspace already runs E2B.
3. Paste the key into **E2B API key** and choose **Connect**.

dx checks the key by listing your team's templates, and shows "E2B rejected
this API key." if E2B refuses it. Workspace admins can connect a team for
everyone in **_Workspace_ Settings → Orb Providers**.

## What dx builds in your team

dx builds a base template, `dx-orb-<version>-base`, then one per size, such
as `dx-orb-<version>-a1-tiny`, one at a time. That takes a few minutes. The
row shows each step, such as "Building the Orb template (a1.tiny) in your
E2B team (1 of 4)", then **Your account** and your team. `<version>` changes
when a dx release changes the Orb; running Threads keep their templates, and
a new key for the same team reuses them.

If E2B refuses a larger size, or its build fails, dx skips it (the row shows
a count such as "2 of 3 sizes"), checks again
daily, and **Manage** offers **Check again** after a plan upgrade. If the
base or a1.tiny can't be built, the connection fails and **Manage** offers
**Retry**.

## Sizes and prices

| Size | CPU | Memory | Disk | Price shown in dx |
| --- | --- | --- | --- | --- |
| a1.tiny | 1 | 2 GB | 20 GB | $0.083/hour |
| a1.small | 2 | 4 GB | 20 GB | $0.17/hour |
| a1.medium | 4 | 8 GB | 20 GB | $0.33/hour |

Prices are E2B's public list prices, which dx shows on your own connection.
Pick the size in the Orb picker when you start a Thread.

## Pauses

An Orb pauses after five minutes without activity by default. On E2B the
pause keeps memory, so a dev server or a long build is still running when
the Thread resumes. Archiving a Thread pauses its sandbox without memory.

## Disconnect and clean up

Choose **Manage** on the E2B row, then **Disconnect**. Threads that ran on
the connection stop working from their next operation. dx deletes nothing in
your team: remove the `dx-orb-` templates in the E2B dashboard when no
Thread needs them.

## Running dx yourself

A self-hosted deployment can offer E2B on its own account: list `e2b` in
`orbProviders` and give the deploy an E2B API key. People can then start
Threads without connecting a team. See
[Deployment configuration](/docs/deployment/configuration/).

## Source

- Connection field, key check, and errors:
  [`e2b/connector.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/e2b/connector.ts)
- Template names, build order, reuse, and skipped sizes:
  [`team-templates.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/e2b/team-templates.ts)
- Daily size check:
  [`preparation.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/plugins/execution/preparation.ts)
- Sizes and prices:
  [`e2b-orb-profiles.json`](https://github.com/dxcode-dev/dxcode/blob/main/packages/domain/e2b-orb-profiles.json),
  [`orb-providers/e2b.ts`](https://github.com/dxcode-dev/dxcode/blob/main/packages/domain/src/orb-providers/e2b.ts),
  [`runner-profile-card.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/shared/ui/runner-profile-card.tsx)
- Pause behavior:
  [`e2b/provider.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/e2b/provider.ts)
- Settings page, Use own account, Retry, and Disconnect:
  [`orb-providers-settings.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/settings/orb-providers/orb-providers-settings.tsx),
  [`orb-provider-routes.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/plugins/execution/orb-provider-routes.ts)
- Idle pause:
  [`activity.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/activity.ts)
