---
title: Freestyle and Docker Cloud Sandboxes are Orb providers
date: 2026-10-28
summary: Run your Orbs as Freestyle VMs or Docker Cloud Sandboxes in your own account.
kind: news
ogImage: ../../assets/screenshots/log/freestyle-connect-light.webp
link: /docs/use/connect-an-orb-provider/
---

**Update, 7 Nov 2026:** Freestyle and Docker Cloud Sandboxes are now in beta and off by default. Turn on **Freestyle Orbs** or **Docker Cloud Sandboxes Orbs** in **Personal Settings → Experimental Features** first; see [Beta Orb providers](/docs/log/beta-orb-providers/).

You can now run your Orbs as Freestyle VMs or Docker Cloud Sandboxes, in your own account. Both join E2B and Cloudflare in **Personal Settings → Orb Providers**.

## Freestyle

Choose **Connect** and paste a **Freestyle API key** from the Freestyle dashboard. dx builds its Orb snapshots in your account first, which takes about ten minutes. Freestyle offers three sizes, from fs.small (2 CPU, 4 GiB) to fs.large (8 CPU, 16 GiB); fs.large needs Freestyle's Hobby or Pro plan. See the [Freestyle guide](/docs/guides/freestyle/).

![The Freestyle dialog in Orb Providers, with a Freestyle API key field and a Connect button.](../../assets/screenshots/log/freestyle-connect-light.webp)
![The Freestyle dialog in Orb Providers, with a Freestyle API key field and a Connect button.](../../assets/screenshots/log/freestyle-connect-dark.webp)

## Docker Cloud Sandboxes

Enter your **Docker ID** and a **Personal access token** created with Allow Cloud Sandboxes access. Your Docker account needs the Docker Agentic Platform plan. dx starts and checks a test Orb in your account first, which takes a few minutes. Docker Cloud Sandboxes offers four sizes, from dk.small (2 CPU, 4 GiB) to dk.xl (16 CPU, 32 GiB). See the [Docker Cloud Sandboxes guide](/docs/guides/docker-cloud-sandboxes/).

![The Docker Cloud Sandboxes dialog, with Docker ID and Personal access token fields and a Connect button.](../../assets/screenshots/log/docker-connect-light.webp)
![The Docker Cloud Sandboxes dialog, with Docker ID and Personal access token fields and a Connect button.](../../assets/screenshots/log/docker-connect-dark.webp)

Docker Cloud Sandboxes boots from dx's public Orb image, so only deployments that publish one on Docker Hub offer it.
