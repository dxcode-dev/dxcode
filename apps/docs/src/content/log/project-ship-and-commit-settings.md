---
title: Ship Behavior, Commit Author, and Change Owner for each project
date: 2026-11-05
summary: Project Settings → General now sets what the Ship button does, who authors commits, whether dx is credited as co-author, and can move a personal project into your workspace.
kind: news
ogImage: ../../assets/screenshots/log/project-ship-settings-light.webp
link: /docs/get-started/first-project/
---

Each project now decides how its work leaves the Orb. Open **Project Settings → General**:

![Project Settings, General: Ship Behavior set to Ship, Commit Author set to You, Add dx as co-author turned on, and Change Owner.](../../assets/screenshots/log/project-ship-settings-light.webp)
![Project Settings, General: Ship Behavior set to Ship, Commit Author set to You, Add dx as co-author turned on, and Change Owner.](../../assets/screenshots/log/project-ship-settings-dark.webp)

- **Ship Behavior.** Pick **Ship**, **Push to Branch**, or **Custom Ship** with your own prompt. The main button in each Thread's **Changes** pane follows it.
- **Commit Author.** Commits made in the project's Orbs are authored by you, or by `dxcodeagent <agent@dxcode.dev>`. In a workspace project, each member authors the commits made in their own Threads.
- **Add dx as co-author.** Credit dx on your commits, or leave it off. When dx is the author, it is not also the co-author.
- **Change Owner.** Move a personal project into your workspace. It is one way: a workspace project can't move back.
