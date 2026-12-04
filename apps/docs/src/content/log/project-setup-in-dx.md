---
title: Orb setup scripts live in your project
date: 2026-11-20
summary: A project's setup and resume scripts are now saved in dx, the agent can write and save them for you, and dx no longer reads .agents setup files from the repository.
kind: news
link: /docs/get-started/workspace-tools/#orb-setup
---

A project's Orb setup now lives in dx instead of in the repository.

Open the project's settings, go to **Orb**, and find **Orb Scripts**. It now holds four scripts:

- **Setup Script** runs once from the repository root when dx prepares a fresh Orb. Install toolchains and dependencies here.
- **Resume Script** runs from the repository root each time the Orb starts or wakes. Keep it fast and safe to repeat.
- **Pre-clone Script** runs before dx clones the repository.
- **Desktop Resume Script** runs each time the Desktop starts.

Only the project's creator or a workspace admin can change them. Everyone else who can open the project reads them.

When a project has no setup or resume script, the composer shows **Set up Orbs**. Choose **Set up with dx** and send the prompt it writes. The agent writes the scripts, runs them in its Orb, and saves them to the project, with no pull request to merge.

**What changes for existing projects.** dx copies `.agents/setup`, `.agents/resume`, and `.agents/desktop/resume` from the repository's default branch into the project once, then stops reading them from the repository. You can delete them. A project's old Pre-setup Script becomes the start of its Setup Script, followed by the copied `.agents/setup`. `.dx/services.yaml` stays in the repository and works as before.

The **Repository Files** card in Project Settings is gone.
