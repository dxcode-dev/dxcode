---
title: Check your repository's Orb setup files
date: 2026-11-01
summary: Project Settings shows which Orb setup files your repository has, and a Thread can add the missing ones.
kind: news
ogImage: ../../assets/screenshots/log/repository-files-light.webp
link: /docs/get-started/workspace-tools/
---

You can now see at a glance which Orb setup files your repository commits, and have a Thread add the missing ones.

**Project Settings → Orb** has a **Repository Files** card. It checks the repository's default branch for:

- **`.agents/setup`**, which runs once when dx prepares a fresh Orb.
- **`.agents/resume`**, which runs each time the Orb starts or wakes.
- **`.agents/desktop/resume`**, which runs each time the Desktop starts.
- **`.dx/services.yaml`**, which declares dev servers so opening a Portal starts the one it needs.

![The Repository Files card for expressjs/express: all four files read Missing, and a Set up with dx button.](../../assets/screenshots/log/repository-files-light.webp)
![The Repository Files card for expressjs/express: all four files read Missing, and a Set up with dx button.](../../assets/screenshots/log/repository-files-dark.webp)

Each file reads **Found**, with a link to it, or **Missing**. When something is missing, **Set up with dx** opens a new Thread in the project with a prompt already written: add the files this repository needs, check that they run, and open a pull request. You review the prompt and send it.

The card works for repositories connected through GitHub or Bitbucket, and for public GitHub repositories.
