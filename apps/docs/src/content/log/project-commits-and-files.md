---
title: See a project's commits and files on its page
date: 2026-11-03
summary: A project's page now shows the latest commits to its default branch and a folder-by-folder browser of its files, with no Orb to start.
kind: news
ogImage: ../../assets/screenshots/log/project-page-light.webp
link: /docs/use/getting-started/#create-a-project
---

A project's page now shows its repository, not only its Threads.

![The page of a demo northwind-shop project: the five latest commits to main by its demo authors, Recent Threads, and the Files browser at the repository root.](../../assets/screenshots/log/project-page-light.webp)
![The page of a demo northwind-shop project: the five latest commits to main by its demo authors, Recent Threads, and the Files browser at the repository root.](../../assets/screenshots/log/project-page-dark.webp)

- **Commits to the default branch.** The five latest, each with its message, author, short SHA, and age. A commit opens on its host, and **View All** opens the full list there.
- **Files.** Browse the default branch one folder at a time. For a GitHub repository, once you've connected GitHub, each entry also shows its last commit and age. Folders open in dx; a file opens on its host.

It works for GitHub and Bitbucket repositories you connected, and for public Git repositories added by URL. dx reads them directly, so no Orb starts. When dx can't reach a repository, the page says why, such as a connection that no longer reaches it, and what to do next.
