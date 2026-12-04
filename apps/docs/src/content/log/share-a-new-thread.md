---
title: Share a Thread with your team as you start it
date: 2026-11-05
summary: A new Thread can be visible to the whole workspace from the start, and typing @ in its first prompt tags a teammate.
kind: news
ogImage: ../../assets/screenshots/log/new-thread-visibility-light.webp
link: /docs/get-started/workspace-members/
---

You can now share a Thread with your workspace as you start it, instead of opening Share afterwards.

- **Visibility before you send.** In a workspace, the new-Thread composer's options menu has **Visibility → Workspace**, "Visible to all members of the workspace". Teammates can open the Thread from its first message.

![The new-Thread composer with its options menu open: Visibility, with Private and Workspace, Visible to all members of the workspace.](../../assets/screenshots/log/new-thread-visibility-light.webp)
![The new-Thread composer with its options menu open: Visibility, with Private and Workspace, Visible to all members of the workspace.](../../assets/screenshots/log/new-thread-visibility-dark.webp)

- **@ a teammate.** Type `@` in the first prompt to pick a workspace member. Tagging someone makes the Thread visible to the workspace and notifies them.

![The new-Thread composer with @Ra typed and the workspace member Ravi Patel offered below it.](../../assets/screenshots/log/new-thread-mention-light.webp)
![The new-Thread composer with @Ra typed and the workspace member Ravi Patel offered below it.](../../assets/screenshots/log/new-thread-mention-dark.webp)

- **From the API too.** `POST /v1/threads` accepts `visibility`.
