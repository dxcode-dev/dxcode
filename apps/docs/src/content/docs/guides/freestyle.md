---
title: Run coding agents in Freestyle VMs
description: Connect Freestyle to dx so each coding-agent Thread runs in its own Freestyle VM, booted from Orb snapshots dx builds, with pauses that keep processes.
ogImage: ../../../assets/screenshots/log/freestyle-connect-light.webp
---

To run coding agents in Freestyle VMs with dx, paste a Freestyle API key in
**Personal Settings → Orb Providers**. dx builds one Orb snapshot per size
in your account, which dx estimates at about ten minutes, and each new Thread boots its
own VM from one. A pause keeps the VM's memory, so dev servers keep running.
Freestyle is in beta: turn on **Freestyle Orbs** in **Personal Settings →
Experimental Features** first.

![The Freestyle connect dialog: "Runs Orbs as Freestyle VMs in your own account. dx builds its Orb snapshots there first, which takes about ten minutes.", with a Freestyle API key field and a Connect button.](../../../assets/screenshots/log/freestyle-connect-light.webp)
![The Freestyle connect dialog: "Runs Orbs as Freestyle VMs in your own account. dx builds its Orb snapshots there first, which takes about ten minutes.", with a Freestyle API key field and a Connect button.](../../../assets/screenshots/log/freestyle-connect-dark.webp)

## Connect Freestyle

1. Turn on **Freestyle Orbs** in **Personal Settings → Experimental
   Features**. Freestyle then appears in **Orb Providers** and the Orb picker
   with a **Beta** label.
2. Create an API key in the Freestyle dashboard (dash.freestyle.sh) under
   **API Keys**.
3. In dx, open **Personal Settings → Orb Providers** and choose **Connect**
   next to Freestyle (**Use own account** when your workspace already runs
   it).
4. Paste the key into **Freestyle API key** and choose **Connect**.

dx checks the key by asking Freestyle which account it belongs to, creating
a Freestyle identity if the account has none. A refused key shows "Freestyle
rejected this API key." Workspace admins can connect an account for everyone
in **_Workspace_ Settings → Orb Providers**.

## What dx builds in your account

A VM keeps the hardware of the snapshot it boots from, so dx builds one
snapshot per size, side by side. For each size it starts a VM named
`dx-orb-build-<version>-<size>` from Freestyle's Ubuntu base of that size
(`freestyle/ubuntu-sm`, `freestyle/ubuntu`, or `freestyle/ubuntu-lg`), runs
the Orb setup, snapshots memory and disk as `dx-orb-<version>-<size>`, and
deletes the build VM. The row shows the step, such as "Building the Orb
(fs.small, fs.medium, fs.large) in your Freestyle account (0 of 4)".

dx then boots a test VM, `dx-orb-probe`, from the smallest snapshot, checks
that it runs commands and the Orb's supervisor, and deletes it. The row then
shows **Your account** and your Freestyle account.

`<version>` changes when a dx release changes the Orb setup or the sizes.
New Threads keep the current version until the new snapshots are ready.
Once a new version passes its test, dx deletes `dx-orb-` snapshots from
other versions that are at least a day old. A new key for the same account
reuses the snapshots it has.

If a build fails, the row shows **Setup failed** (or **Update failed** while
an earlier version still serves), and **Manage** shows the error, such as
"The Orb setup failed in the `<size>` VM" with the setup log, and offers
**Retry**. When the error is "Freestyle rejected this API key." or "The
provider stopped responding while dx prepared this account. Retry to
continue.", delete any
`dx-orb-build-` or `dx-orb-probe` VMs left in your account.

## Sizes and plan limits

| Size | ID | CPU | Memory | Disk | Price shown in dx |
| --- | --- | --- | --- | --- | --- |
| small | `fs.small` | 2 | 4 GB | 16 GB | $0.13/hour |
| medium | `fs.medium` | 4 | 8 GB | 32 GB | $0.27/hour |
| large | `fs.large` | 8 | 16 GB | 64 GB | $0.53/hour |

Prices are Freestyle's public CPU, memory, and disk rates, which dx shows on
your own connection. As of 2026-10-23, Freestyle's Free plan allows up to 4
vCPUs, 8 GiB of memory, and 32 GB of disk per VM, so large needs the Hobby
or Pro plan.

When Freestyle refuses a larger size, dx skips it: the row shows a count
such as "2 of 3 sizes", the Orb picker leaves the size out, **Manage** gives Freestyle's reason, and dx checks
again daily, or now with **Check again**. If small is refused, the
connection fails.

## Pauses

By default an Orb pauses after five minutes without activity. A Freestyle
pause keeps the VM's memory, so a dev server, a test watcher, or a long
build is still running when the Thread resumes. Archiving pauses the VM the
same way. Deleting a Thread deletes its VM.

## Disconnect and clean up

Delete Threads you no longer need first: dx deletes a Thread's VM only while
the connection exists. Then choose **Manage** on the Freestyle row and
**Disconnect**. Threads that ran on it stop working from their next
operation. dx leaves the `dx-orb-` snapshots and each Thread's VM, named
`dx ` and the Thread's ID, in your account for you to delete.

Freestyle runs only on an account a person or a workspace connects. A
self-hosted deployment can't offer it on its own account.

## Source

- Prices:
  [`runner-profile-card.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/shared/ui/runner-profile-card.tsx)
- Connection field, key check, messages, snapshot builds, test VM, skipped
  sizes, and deleting older snapshots:
  [`freestyle/connector.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/freestyle/connector.ts)
- Sizes, base snapshots, plan limits, and what a pause keeps:
  [`orb-providers/freestyle.ts`](https://github.com/dxcode-dev/dxcode/blob/main/packages/domain/src/orb-providers/freestyle.ts)
- Snapshot version:
  [`vm-orb-recipe.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/guest/vm-orb-recipe.ts)
- Thread VMs, pause, archive, delete, and own-account only:
  [`freestyle/provider.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/freestyle/provider.ts),
  [`freestyle/api.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/freestyle/api.ts),
  [`thread-deletion/routes.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/thread-deletion/routes.ts)
- Settings page, row status, Retry, Check again, and Disconnect:
  [`orb-providers-settings.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/settings/orb-providers/orb-providers-settings.tsx),
  [`orb-providers-status.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/settings/orb-providers/orb-providers-status.ts),
  [`orb-provider-routes.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/plugins/execution/orb-provider-routes.ts)
- Orb picker:
  [`new-thread-configuration-strip.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/threads/new-thread-configuration-strip.tsx)
- Idle pause:
  [`activity.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/activity.ts)
