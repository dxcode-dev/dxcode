---
title: Open more Terminals in a Thread
date: 2026-11-02
summary: A Thread can run up to eight Terminals, each its own shell in the same Orb, side by side with the one you share with the agent.
kind: news
ogImage: ../../assets/screenshots/log/terminal-tabs-light.webp
link: /docs/get-started/workspace-tools/
---

A Thread can now run up to eight Terminals: a dev server in one, tests in another, a log tail in a third.

Once a Terminal is open, choose **New Terminal** in the **Views** menu or in the menu of a pane's + button. Each opens a tab, **Terminal 2**, **Terminal 3**, and so on, with its own tmux session in the same Orb. On a phone, **New Terminal** follows the open Terminals in the row of views.

![A pane with Terminal, Terminal 2, and Terminal 3 tabs, Terminal 2 showing a git diff, and the pane's + menu open on New Terminal.](../../assets/screenshots/log/terminal-tabs-light.webp)
![A pane with Terminal, Terminal 2, and Terminal 3 tabs, Terminal 2 showing a git diff, and the pane's + menu open on New Terminal.](../../assets/screenshots/log/terminal-tabs-dark.webp)

- **The first Terminal is the one you share with the agent.** Ask it to run something in your terminal and it uses that one.
- **The agent knows the others too.** Point it at Terminal 2 and it finds that session.
- **Tabs come back after a reload.** Closing a tab other than the first ends its shell; closing the first keeps its shell.
