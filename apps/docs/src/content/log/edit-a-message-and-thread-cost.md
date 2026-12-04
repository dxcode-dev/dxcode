---
title: Edit an earlier message, and see what a Thread costs
date: 2026-11-13
summary: Change a message you sent earlier and the Thread picks up from there. Each Thread's menu now shows what it cost, by model, tool, and Orb time.
kind: news
ogImage: ../../assets/screenshots/log/thread-cost-light.webp
---

Two changes that work in every Thread.

## Edit an earlier message

Took the agent down the wrong path? Open the **⋯** menu on one of your earlier messages and choose **Edit**. When you send the new version, the conversation and the agent's memory go back to that point and continue from your edit. The files in the Orb and the Thread's artifacts stay as they are, so nothing the agent built is lost. With Claude Code, the session forks at the kept message and reuses its prompt cache.

![A sent message with its menu open: the time it was sent, Edit with the E shortcut, Copy Message, and Copy Link.](../../assets/screenshots/log/message-edit-light.webp)
![A sent message with its menu open: the time it was sent, Edit with the E shortcut, Copy Message, and Copy Link.](../../assets/screenshots/log/message-edit-dark.webp)

## See what a Thread costs

The Thread's **⋯** menu now shows what the Thread cost and who paid for it. Choose that row to open **Thread Usage**:

- the tokens it used, by Model Routing connection and by model;
- which tools the agent called most;
- its Orb time, memory, and disk;
- how full the current context window is.

![Thread Usage for README for northwind-shop: a cost of $0.01 covered by this dx deployment, 114,867 tokens over 5 requests on one model, the Cloudflare Workers AI connection, and the By Model table.](../../assets/screenshots/log/thread-cost-light.webp)
![Thread Usage for README for northwind-shop: a cost of $0.01 covered by this dx deployment, 114,867 tokens over 5 requests on one model, the Cloudflare Workers AI connection, and the By Model table.](../../assets/screenshots/log/thread-cost-dark.webp)

Model costs are estimates at list prices. Orb time is what your deployment charged, or the Orb provider's list price.
