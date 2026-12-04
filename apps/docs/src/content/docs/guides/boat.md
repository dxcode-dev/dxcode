---
title: Run coding agents on Boat
description: Connect Boat to dx so each coding-agent Thread runs in its own Boat sandbox, started from an Orb snapshot dx saves in your account.
ogImage: ../../../assets/screenshots/log/boat-connect-light.webp
---

To run coding agents on Boat with dx, connect a Boat API key from a paid
plan with zero data retention off. dx saves an Orb snapshot in your account,
which dx estimates at about ten minutes, and each new Thread runs in its own Boat
sandbox from it. Boat sizes run from 2 to 16 CPU, at the lowest hourly list
prices of the five Orb providers. Boat is in beta: turn on **Boat Orbs** in
**Personal Settings → Experimental Features** first.

![The Boat connect dialog: "Runs Orbs as Boat sandboxes in your own account, on a paid Boat plan. dx saves its Orb snapshot there first, which takes about ten minutes.", with a Boat API key field and a Connect button.](../../../assets/screenshots/log/boat-connect-light.webp)
![The Boat connect dialog: "Runs Orbs as Boat sandboxes in your own account, on a paid Boat plan. dx saves its Orb snapshot there first, which takes about ten minutes.", with a Boat API key field and a Connect button.](../../../assets/screenshots/log/boat-connect-dark.webp)

## What you need

- A paid Boat plan. The free trial can't save snapshots, which dx needs.
- Zero data retention turned off. With it on, Boat erases an Orb's disk
  whenever it stops.
- A Boat API key, from the Boat dashboard under **API keys** or from
  `boat api-key create dx --preset ci`.

## Connect Boat

Turn on **Boat Orbs** in **Personal Settings → Experimental Features**. Boat
then appears in **Orb Providers** and the Orb picker with a **Beta** label.
Open **Personal Settings → Orb Providers**,
choose **Connect** next to Boat, paste the key into **Boat API key**, and
choose **Connect**. On a
self-hosted deployment that runs Boat, or when your workspace does, the
button reads **Use own account**.

If the account falls short, the dialog says what to fix: a rejected key,
the free trial (end it in Boat's dashboard under Billing, Upgrade now), zero
data retention (turn it off under Account, Data & privacy), or a key Boat
refuses because it lacks `account.read` or the account is suspended. Then
save the connection again.

Workspace admins can connect an account for everyone in **_Workspace_
Settings → Orb Providers**.

## What dx builds in your account

The row shows "Building the Orb in your Boat account", then "Starting a
test Orb":

1. dx starts a build sandbox, `dx-orb-build-<version>`, with none of your
   account's secrets, runs the Orb setup, saves its disk as the snapshot
   `dx-orb-<version>`, and deletes the build sandbox.
2. It starts a test Orb, `dx-orb-probe`, from the snapshot, checks the
   Orb's supervisor, and deletes it.

Every size starts from that one snapshot. When a dx release changes the Orb
or the sizes, dx saves a new snapshot. Once its test Orb passes, dx tries to
delete `dx-orb-` snapshots from other versions that are at least a day old. A new key for the
same account reuses the snapshot. If setup fails or runs past 45 minutes,
the row shows **Setup failed** (or **Update failed** while the current
version keeps serving), and **Manage** offers **Retry**.

## Sizes and prices

| Size | CPU | Memory | Disk | Price shown in dx |
| --- | --- | --- | --- | --- |
| small | 2 | 4 GB | 12 GB | $0.018/hour |
| medium | 4 | 8 GB | 50 GB | $0.036/hour |
| large | 8 | 16 GB | 125 GB | $0.072/hour |
| xlarge | 16 | 32 GB | 251 GB | $0.20/hour |

Prices are Boat's public list prices, which dx shows on your own connection.
dx leaves out sizes your Boat plan doesn't include and checks again daily,
or now with **Check again**.

## Pauses

Boat has no pause: an Orb stops after five minutes without activity by
default, through Boat's auto-stop. A stop keeps the disk and ends every
process, and the next start runs on a new machine with your files. Restart
watchers, and declare dev servers
in `.dx/services.yaml` so a Portal request starts them again; see
[Terminal, Desktop, and Portal](/docs/get-started/workspace-tools/).

Boat deletes a stopped sandbox's disk after 14 days, and the Thread's Orb
can't start again. Archiving a Thread stops its sandbox. Deleting a Thread
deletes its sandbox while the connection is saved and its key works.

## Disconnect and clean up

Delete Threads you no longer need first, then choose **Manage** on the Boat
row and **Disconnect**. Threads that ran on it stop working from their next
operation. dx leaves the `dx-orb-` snapshots, the Threads' sandboxes (named
`dx` and the Thread's ID), and any leftover `dx-orb-build-` or `dx-orb-probe`
sandbox in your account for you to delete.

## Running dx yourself

A self-hosted deployment can offer Boat on its own account: add `boat` to
`integrations` and give the deploy a `BOAT_API_KEY`. Threads without their
own Boat connection then run on, and bill, that key. Each person still
turns on **Boat Orbs** to see and use it. See
[Deployment configuration](/docs/deployment/configuration/).

## Source

- Prices:
  [`runner-profile-card.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/shared/ui/runner-profile-card.tsx)
- Boat on a deployment's own account:
  [`orb-providers/boat.ts`](https://github.com/dxcode-dev/dxcode/blob/main/packages/domain/src/orb-providers/boat.ts),
  [`deployment-preparation.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/plugins/execution/deployment-preparation.ts)
- Connection field, account checks, messages, and preparation:
  [`boat/connector.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/boat/connector.ts)
- Sizes and pause behavior:
  [`orb-providers/boat.ts`](https://github.com/dxcode-dev/dxcode/blob/main/packages/domain/src/orb-providers/boat.ts)
- Stops, the 14-day disk limit, archiving, and deletion:
  [`boat/provider.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/boat/provider.ts)
- Settings page, Retry, Check again, and Disconnect:
  [`orb-providers-settings.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/settings/orb-providers/orb-providers-settings.tsx),
  [`orb-provider-routes.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/plugins/execution/orb-provider-routes.ts)
- Idle pause:
  [`activity.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/activity.ts)
