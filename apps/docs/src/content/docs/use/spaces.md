---
title: Spaces
description: A Space is a shared chat for one goal in one project. Its agent splits the work into Threads, each on its own Orb, and posts progress where your team comments and steers.
ogImage: ../../../assets/screenshots/log/space-chat-light.webp
sidebar:
  order: 6
---

A Space is a shared chat for one goal in one project. You tell its agent what
you want; it splits the work into pieces, starts a Thread for each one on its
own Orb, and posts in the chat as those Threads move. Your team reads,
comments, and steers in the same place, and you open any Thread beside the
chat when you want the detail.

![A Space named Checkout launch: the chat shows a request to split the checkout into three threads, the agent's reply, live cards for Cart summary, Payment form, and Order confirmation, and Space Details with the goal, the northwind-shop project, a chart of open threads, and the Threads list.](../../../assets/screenshots/log/space-chat-light.webp)
![A Space named Checkout launch: the chat shows a request to split the checkout into three threads, the agent's reply, live cards for Cart summary, Payment form, and Order confirmation, and Space Details with the goal, the northwind-shop project, a chart of open threads, and the Threads list.](../../../assets/screenshots/log/space-chat-dark.webp)

## Create a Space

1. In the sidebar, choose **New Space** (the **+** next to **Spaces**).
2. Give it a **Name**, and optionally a **Goal**: what the work is for. dx
   keeps the Space's Threads pointed at it. dx also suggests Spaces from your
   recent Threads; choose one to fill the form.
3. Pick the **Project** its Threads run in.
4. Choose **Shared with**: **Only You**, or your workspace, where everyone
   can see it and chat.
5. Check the **Agent**: the model the Space's agent runs on. It runs Claude
   Code on your Claude Pro or Max plan when the plan serves that model, or
   uses Model Routing. The Space keeps this choice. To change the model new
   Spaces use, pick another in **Personal Settings → Mode Dial**.
6. Choose **Create Space**. The agent posts a welcome and asks where to
   start.

![The New Space form: Name, an optional Goal, Project northwind-shop, Shared with Only You, the Agent model, and Create Space.](../../../assets/screenshots/log/create-space-light.webp)
![The New Space form: Name, an optional Goal, Project northwind-shop, Shared with Only You, the Agent model, and Create Space.](../../../assets/screenshots/log/create-space-dark.webp)

## Work in a Space

- **Ask in the chat.** The agent works in the background and answers by
  posting. While it works on your message, the message shows a 👀 reaction.
- **Follow the Threads.** Each Thread the agent starts shows as a live card
  with what it's doing now. Open one and it appears as a tab next to the
  Space chat. When a Thread needs a person, the agent asks that person.
- **Comment and react.** Reply under any post, `@`-mention a teammate, or
  write `@dx` to bring the agent into the conversation with the whole
  comment thread. Posts take reactions, and the agent can edit its posts,
  keeping earlier versions.
- **Catch up.** Come back after a while and a catch-up card sums up what
  changed.

## Space Details

The panel beside the chat shows the goal, the project, and the agent's
model, a 30-day chart of shipped, archived, and open Threads, and three
tabs: **Threads**, **Comments**, and **Artifacts** from across the Space's
Threads. Hide it to give the chat more room; on a phone it opens as a sheet
you drag closed.

## Find and leave Spaces

Spaces you're in are listed under **Spaces** in the sidebar. **Discover
Spaces** (the compass next to it) lists Spaces shared with the workspace that
you haven't joined. The owner can edit a Space's name, goal, color, and sharing,
and archive it; an archived Space shows **Unarchive to Continue**.

## Source

- The Space page, chat, and panel:
  [`spaces/`](https://github.com/dxcode-dev/dxcode/tree/main/apps/web/src/features/spaces)
- Creating, editing, and discovering Spaces:
  [`create-space-dialog.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/spaces/create-space-dialog.tsx),
  [`edit-space-dialog.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/spaces/edit-space-dialog.tsx),
  [`discover-spaces-dialog.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/spaces/discover-spaces-dialog.tsx)
- The Space agent's prompt and tools:
  [`spaces/agent/`](https://github.com/dxcode-dev/dxcode/tree/main/apps/core/src/spaces/agent)
