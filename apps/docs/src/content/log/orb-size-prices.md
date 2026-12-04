---
title: See what an Orb size costs per hour
date: 2026-11-01
summary: Project Settings shows each Orb size's hourly list price, and who bills it, when it runs on your own or your workspace's provider account.
kind: news
ogImage: ../../assets/screenshots/log/orb-size-prices-light.webp
---

You can now see what each Orb size costs before you pick it.

In **Project Settings → Orb**, each size card on your own or your workspace's connection shows the provider's hourly list price, such as `$0.083/hour`, and who bills it: **Billed by E2B to your account, paused when inactive**, for example. Cloudflare bills CPU only while it is in use, so its prices read **Up to**.

![The Orb Size card: Cloudflare Containers sizes marked Provided by this deployment, and E2B sizes from your own account at $0.083, $0.17, and $0.33 per hour, each billed by E2B to your account.](../../assets/screenshots/log/orb-size-prices-light.webp)
![The Orb Size card: Cloudflare Containers sizes marked Provided by this deployment, and E2B sizes from your own account at $0.083, $0.17, and $0.33 per hour, each billed by E2B to your account.](../../assets/screenshots/log/orb-size-prices-dark.webp)

Prices come from each provider's published pricing page. Sizes a dx deployment offers on its own account show the deployment's own label instead, since the deployment sets those prices.
