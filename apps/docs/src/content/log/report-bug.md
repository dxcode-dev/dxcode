---
title: Report a bug from any Thread
date: 2026-10-31
summary: Report Bug sends a description, screenshots, and redacted diagnostics from the Thread where the problem happened.
kind: news
ogImage: ../../assets/screenshots/log/report-bug-dialog-light.webp
---

When something goes wrong in a Thread, you can now report it without leaving the page.

Choose **More Actions → Report Bug**. Describe the problem, what you expected, and how to reproduce it. Attach up to five images, or paste or drop them in. Then pick the diagnostics to include:

- **Thread and App Diagnostics**, on by default: the transcript, app errors and failed requests, Worker logs, and the Orb's and agent's state, including setup scripts.
- **Diff Diagnostics**, while **Changes** is open.
- **Dictation Diagnostics**, the audio and transcript of your latest dictation in the Thread.

![The Report Bug dialog with a description of a Files view problem, Thread and App Diagnostics checked, Diff and Dictation Diagnostics unavailable, and a Send Bug Report button.](../../assets/screenshots/log/report-bug-dialog-light.webp)
![The Report Bug dialog with a description of a Files view problem, Thread and App Diagnostics checked, Diff and Dictation Diagnostics unavailable, and a Send Bug Report button.](../../assets/screenshots/log/report-bug-dialog-dark.webp)

dx redacts secrets from your message and the text diagnostics. Choose **Send Bug Report**, or press Mod+Enter.

Reports stay in your dx deployment, and dx never files them on GitHub. A deployment set up to share reports with a central dx deployment sends them there too, and the dialog names where they go. Open **Your Reports** to see the reports you sent. Only the deployment's report readers, and their agents, can read every report.

A problem outside any Thread? **Report Bug** is also at the bottom of the Settings sidebar. A report from there carries App Diagnostics at most, and no Thread's details.
