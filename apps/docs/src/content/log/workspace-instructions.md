---
title: Instructions for every agent in a workspace
date: 2026-11-04
summary: Workspace admins can write one AGENTS.md that every member's agent follows, ahead of each person's own instructions.
kind: news
ogImage: ../../assets/screenshots/log/workspace-instructions-light.webp
link: /docs/guides/run-claude-code-in-the-cloud/
---

Workspace admins can now write, once, the rules every member's agent follows: how to run the tests, which branch to target, what never to touch. They live in **Workspace Settings → Instructions**, the workspace's AGENTS.md.

![Workspace Settings, Instructions: a Workspace AGENTS.md with four team rules, such as running npm test before committing and opening pull requests against main.](../../assets/screenshots/log/workspace-instructions-light.webp)
![Workspace Settings, Instructions: a Workspace AGENTS.md with four team rules, such as running npm test before committing and opening pull requests against main.](../../assets/screenshots/log/workspace-instructions-dark.webp)

- **Every member's agent gets them.** They reach the top-level agent in each member's Threads, starting with its next message.
- **They come first.** A member's own **Personal Settings → Instructions** follow them, and each project's AGENTS.md still applies.
- **Claude Code reads them too.** In a Claude Code Thread they go into `~/.claude/CLAUDE.md`, ahead of the member's own.

Members see the workspace's instructions, and only admins can change them.
