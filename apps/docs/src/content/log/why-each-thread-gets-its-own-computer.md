---
title: Why each Thread gets its own computer
date: 2026-10-31
summary: A coding agent does its best work with a whole machine to itself, so every dx Thread runs in its own Orb.
kind: note
featured: true
cover: ../../assets/log/navy-clouds.webp
ogImage: ../../assets/screenshots/log/thread-orb-panes-light.webp
link: /docs/use/getting-started/
---

Every dx Thread runs in its own Orb: a Linux sandbox, with your project's repository cloned in when the Thread has one. Here is why.

## An agent needs room to work

The agent installs dependencies, runs the tests, starts a dev server, and leaves half-finished files behind. Two agents doing that on one machine trip over each other. No two Threads share an Orb, so each agent can make a mess without breaking anyone else's work.

The same holds for the Threads an agent starts. A child Thread gets its own agent and its own Orb, works on its part, and reports back, without waiting on another's checkout or port.

## You work in the same computer

Open a Thread and you see what the agent sees: **Files** and **Changes** for the code, a **Terminal** you share with the agent, a **Desktop** with Chromium, and, on deployments with Portals, a **Portal** for the web servers it runs. When the agent gets stuck, step in on the same files and hand it back.

![A Thread where the agent has written a small Express API, beside the Changes view showing the new src/middleware/rate-limit.js it created in the Orb.](../../assets/screenshots/log/thread-orb-panes-light.webp)
![A Thread where the agent has written a small Express API, beside the Changes view showing the new src/middleware/rate-limit.js it created in the Orb.](../../assets/screenshots/log/thread-orb-panes-dark.webp)

## It keeps going without you

The agent runs on the server, so closing the tab does not stop it. A quiet Orb sleeps after five idle minutes by default and wakes when there is work again, with its files where the agent left them.

An Orb runs on E2B or Cloudflare when your deployment provides them, or on a provider you connect: E2B, Cloudflare, Freestyle, Docker Cloud Sandboxes, or Boat. See [Connecting an Orb provider](/docs/use/connect-an-orb-provider/).
