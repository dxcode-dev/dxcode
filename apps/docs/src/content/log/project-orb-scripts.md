---
title: Project Orb scripts, including Desktop resume
date: 2026-10-31
summary: Set up every Orb in a project with pre-clone, pre-setup, and Desktop Resume scripts, without committing setup files.
kind: news
ogImage: ../../assets/screenshots/log/orb-scripts-light.webp
---

You can now prepare a project's Orbs from its settings instead of from files in the repository.

Open the project's settings, go to **Orb**, and find **Orb Scripts**. Each script saves on its own, and a script without a shebang runs in Bash.

![The Orb Scripts card: an empty Pre-clone Script and a Pre-setup Script that runs npm ci before .agents/setup.](../../assets/screenshots/log/orb-scripts-light.webp)
![The Orb Scripts card: an empty Pre-clone Script and a Pre-setup Script that runs npm ci before .agents/setup.](../../assets/screenshots/log/orb-scripts-dark.webp)

- **Pre-clone Script** runs in the workspace folder before dx clones the repository. If it fails, dx does not clone, so you can fix it and retry.
- **Pre-setup Script** runs from the repository root right before the repository's `.agents/setup`, even when the repository has none.
- **Desktop Resume Script** runs from the repository root each time the Desktop starts, in place of a blank Chromium window. Use it to open your app or a dashboard. If the repository has an executable `.agents/desktop/resume`, that file runs instead.

![A Desktop Resume Script that starts an example app and opens it in the Desktop's Chromium.](../../assets/screenshots/log/desktop-resume-script-light.webp)
![A Desktop Resume Script that starts an example app and opens it in the Desktop's Chromium.](../../assets/screenshots/log/desktop-resume-script-dark.webp)
