---
title: Boat, Freestyle, and Docker Cloud Sandboxes Orbs are in beta
date: 2026-11-07
summary: Boat, Freestyle, and Docker Cloud Sandboxes Orbs are now off by default, each behind its own switch in Experimental Features.
kind: news
link: /docs/use/connect-an-orb-provider/#beta-providers
---

Boat, Freestyle, and Docker Cloud Sandboxes Orbs are now in beta and off by default. E2B and Cloudflare Containers stay on for everyone.

These providers don't yet offer every workspace feature. Boat and Freestyle Orbs have no Desktop yet, for example. They stay in beta until they do.

To use one, turn on its switch in **Personal Settings → Experimental Features**:

| Provider | Switch |
| --- | --- |
| Boat | **Boat Orbs** |
| Freestyle | **Freestyle Orbs** |
| Docker Cloud Sandboxes | **Docker Cloud Sandboxes Orbs** |

With the switch on, the provider appears in **Personal Settings → Orb Providers** and the Orb picker with a **Beta** label.

- **Existing Threads keep working.** A Thread already running on one of these providers carries on, switch or not.
- **While the switch is off,** the provider is hidden from **Orb Providers**, the Orb picker, and **Orb Size** in **Project Defaults**. dx won't connect a key for it, and a new Thread can't start on it.
- **Keys you connected stay saved.** Turn the switch on to see or remove one.

See [Connecting an Orb provider](/docs/use/connect-an-orb-provider/#beta-providers).

**Update, 12 Nov 2026:** Boat and Freestyle Orbs now have the Desktop. All three providers run the same dx toolbelt as E2B and Cloudflare Containers, with the same Terminal and Desktop, and stay in beta behind their switches for now.
