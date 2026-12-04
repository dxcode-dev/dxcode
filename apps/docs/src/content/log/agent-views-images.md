---
title: The agent can look at images
date: 2026-11-01
summary: Agents can now open screenshots, images, and PDFs, from the Orb, a dx attachment, a web URL, or a GitHub comment, and answer questions about them.
kind: news
ogImage: ../../assets/screenshots/log/view-media-rows-light.webp
---

Point the agent at a picture and it can now see it. Its `view_media` tool opens:

- **Files in the Orb**, such as a screenshot it just took of the app it is building.
- **dx attachments and Thread storage**, such as an image you attached to your message.
- **Web URLs** on the public internet.
- **Images in GitHub comments**, private repositories included, when the agent names the issue or pull request that shows them and dx has your GitHub credentials: a GitHub connection or a `GITHUB_TOKEN` variable.

Without a question, the model sees the image itself, and the transcript shows **Viewed media**. Give it a question and it answers in text, quoting any visible text exactly, shown as **Analyzed media**.

![A Thread transcript where the agent viewed one screenshot it took in the Orb, then analyzed a second with a question, answering that the main heading is "Example Domains".](../../assets/screenshots/log/view-media-rows-light.webp)
![A Thread transcript where the agent viewed one screenshot it took in the Orb, then analyzed a second with a question, answering that the main heading is "Example Domains".](../../assets/screenshots/log/view-media-rows-dark.webp)

It reads PNG, JPEG, GIF, and WebP images up to 20 MB, and PDFs up to 10 MB. A larger image file in the Orb, up to 64 MB and 100 megapixels, is downsized there with ffmpeg first. dx refuses anything bigger, and the agent can save a smaller copy and view that.

It works in dx's own modes and in Claude Code Threads. The Thread's model must be able to read images, or PDFs for a PDF.
