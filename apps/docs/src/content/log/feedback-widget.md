---
title: Send website feedback straight to a Thread
date: 2026-11-06
summary: An experimental Feedback Widget lets you click any element on your site, say what to change, and start a Thread in your Project.
kind: news
ogImage: ../../assets/screenshots/log/feedback-widget-site-light.webp
link: /docs/use/feedback-widget/
---

You can now click any element on your own website, write what should change, and send it to a new Thread in your Project.

![A demo coffee shop site with the Feedback Widget open: a numbered pin on the Start a subscription button and a comment asking to say what the subscription saves, with New Comment and Send buttons.](../../assets/screenshots/log/feedback-widget-site-light.webp)
![A demo coffee shop site with the Feedback Widget open: a numbered pin on the Start a subscription button and a comment asking to say what the subscription saves, with New Comment and Send buttons.](../../assets/screenshots/log/feedback-widget-site-dark.webp)

Turn on **Feedback Widget** in **Personal Settings → Experimental Features**. Then open **Project Settings → Feedback Widget**, choose **Enable**, add your site's origin, and paste the script tag into the site.

![Project Settings for the Feedback Widget: the script tag to copy, and two allowed origins, each with an Open with ?dx link.](../../assets/screenshots/log/feedback-widget-settings-light.webp)
![Project Settings for the Feedback Widget: the script tag to copy, and two allowed origins, each with an Open with ?dx link.](../../assets/screenshots/log/feedback-widget-settings-dark.webp)

Open the site with `?dx`, click the widget's button, click an element, and write what should change. Add as many comments as you like, across pages. Choose **Send**, connect your dx account once, and choose **Start in Orb**. dx starts a Thread titled `Website: <host>` in the Project with every comment, its page, and the element it points at.

- **Works on any dx host.** The script tag points at the dx you set it up on, so a self-hosted dx, staging, or a preview each gets its own.
- **Only on sites you allow.** The widget opens only on allowed origins, and the website never sees your dx sign-in.
- **Turn Off** stops the script everywhere and signs everyone out of it.

**Update, 13 Nov 2026:** the Feedback Widget is no longer experimental. Skip the Experimental Features switch: open **Project Settings → Feedback Widget** and choose **Enable**.
