---
title: Huddle, a live call inside a Thread or Space
date: 2026-11-14
summary: Start an audio and video call from a shared Thread or Space header. Share your screen, copy a one-click join link, and keep the call in a small window while you work.
kind: news
ogImage: ../../assets/screenshots/log/huddle-light.webp
---

**Huddle** puts a live call where the work is. Open a shared Thread or Space and choose **Start a huddle** in its header. Your team sees who is in it and joins with one click.

![A huddle in the Checkout redesign Thread with one person in it, "You're the only one here. People in this thread see that a huddle is on and can join.", and microphone, camera, screen share, minimize, pop out, copy link, and Leave controls.](../../assets/screenshots/log/huddle-light.webp)
![A huddle in the Checkout redesign Thread with one person in it, "You're the only one here. People in this thread see that a huddle is on and can join.", and microphone, camera, screen share, minimize, pop out, copy link, and Leave controls.](../../assets/screenshots/log/huddle-dark.webp)

- **Talk, show, share.** Turn your microphone and camera on or off, or share your screen. **Join without camera** works too.
- **Bring people in.** **Copy huddle link** gives a short link. Anyone who can open the Thread or Space lands on the Join dialog and is in after one click.
- **Keep working.** **Minimize** shrinks the call to a small window while you read the Thread, and **Pop out** keeps it on top of other tabs and apps.
- **Private stays private.** Private Threads have no huddle, and a private Space shows the button turned off.

Calls run on Cloudflare RealtimeKit and cost money, so each dx deployment chooses whether to offer them. Huddle isn't on for dxcode.dev yet. If you run dx yourself, add `huddle` to your deployment's `integrations`; it needs RealtimeKit on your Cloudflare account.
