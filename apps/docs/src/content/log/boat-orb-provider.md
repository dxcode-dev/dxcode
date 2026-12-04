---
title: Boat is an Orb provider
date: 2026-10-31
summary: Connect your Boat account and run your Threads' Orbs as Boat sandboxes, in four sizes.
kind: news
featured: true
cover: ../../assets/log/navy-platform.webp
ogImage: ../../assets/screenshots/log/boat-connect-light.webp
link: /docs/use/connect-an-orb-provider/
---

**Update, 7 Nov 2026:** Boat is now in beta and off by default. Turn on **Boat Orbs** in **Personal Settings → Experimental Features** first; see [Beta Orb providers](/docs/log/beta-orb-providers/).

You can now run your Orbs on [Boat](https://boat.dev), in your own account.

![Personal Settings, Orb Providers: E2B, Cloudflare Containers, Freestyle, Docker Cloud Sandboxes, and Boat, with Boat's Connect button at the bottom.](../../assets/screenshots/log/orb-providers-list-light.webp)
![Personal Settings, Orb Providers: E2B, Cloudflare Containers, Freestyle, Docker Cloud Sandboxes, and Boat, with Boat's Connect button at the bottom.](../../assets/screenshots/log/orb-providers-list-dark.webp)

Open **Personal Settings → Orb Providers**, choose **Connect** next to Boat, and paste a **Boat API key**. Create one in the Boat dashboard under API keys, or run `boat api-key create dx --preset ci`. dx first saves its Orb snapshot in your Boat account, which takes about ten minutes. After that, your Threads can start their Orbs on Boat.

![The Boat dialog in Orb Providers: a Boat API key field, a note that dx saves its Orb snapshot in your account first, and a Connect button.](../../assets/screenshots/log/boat-connect-light.webp)
![The Boat dialog in Orb Providers: a Boat API key field, a note that dx saves its Orb snapshot in your account first, and a Connect button.](../../assets/screenshots/log/boat-connect-dark.webp)

Your Boat account needs two things:

- **A paid plan.** Boat's free trial cannot save snapshots, so dx refuses a trial account and tells you how to upgrade.
- **Zero data retention turned off.** With it on, Boat erases an Orb's disk whenever it stops, so dx refuses that account too.

| Size | CPU | Memory | Disk |
| --- | --- | --- | --- |
| bt.small | 2 | 4 GiB | 12 GB |
| bt.medium | 4 | 8 GiB | 50 GB |
| bt.large | 8 | 16 GiB | 125 GB |
| bt.xlarge | 16 | 32 GiB | 251 GB |

If your plan does not include a size, the Boat dialog says so. dx checks again daily, so new sizes appear after you upgrade.

For a walkthrough, see the [Boat guide](/docs/guides/boat/).
