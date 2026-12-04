---
title: Investigate a bug report in one click
date: 2026-11-05
summary: Choose Investigate on a bug report and dx starts a Thread that works on it. Each report gets one such Thread, and the report links to it.
kind: news
ogImage: ../../assets/screenshots/log/bug-report-investigate-light.webp
---

You can now start a Thread on a bug report with one click. Open a report from **Your Reports**, linked in the **Report Bug** dialog, and choose **Investigate**. dx starts a Thread that reads the report and looks into it.

![A bug report opened from Your Reports: when it was sent, the Thread it came from, its diagnostics, the description, and an Investigate button.](../../assets/screenshots/log/bug-report-investigate-light.webp)
![A bug report opened from Your Reports: when it was sent, the Thread it came from, its diagnostics, the description, and an Investigate button.](../../assets/screenshots/log/bug-report-investigate-dark.webp)

- **One Thread per report.** Once it starts, the report shows **Open Investigation**, or, to someone who can't open that Thread, that another person is investigating it.
- **Sending starts nothing.** Reports wait until someone chooses to investigate.
- **For report readers.** People a deployment names as report readers get **All Bug Reports** in the account menu, with every report newest first, and can investigate any of them.
- **Agents can do it too.** `create_thread` accepts a `bug_report` to start the investigating Thread.

![The same report after Investigate: A Thread is investigating this report, with an Open Investigation button.](../../assets/screenshots/log/bug-report-open-investigation-light.webp)
![The same report after Investigate: A Thread is investigating this report, with an Open Investigation button.](../../assets/screenshots/log/bug-report-open-investigation-dark.webp)
