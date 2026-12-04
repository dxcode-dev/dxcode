---
title: Feedback Widget
description: Add one script tag to your website, click any element, write what to change, and send it to a new dx Thread in your Project.
ogImage: ../../../assets/screenshots/log/feedback-widget-site-light.webp
sidebar:
  order: 5
---

The dx Feedback Widget turns comments on your website into a Thread. Add
the project's script tag to your site, open a page with `?dx`, click an
element, and write what should change. When you send, dx starts a Thread in
the project with each comment, its page, and the element, and the agent
works on a copy of the repository in an Orb.

![A demo coffee shop site with the widget open: a comment on the Start a subscription button, "Say what the subscription saves", with New Comment and Send, and the round widget button in the corner.](../../../assets/screenshots/log/feedback-widget-site-light.webp)
![A demo coffee shop site with the widget open: a comment on the Start a subscription button, "Say what the subscription saves", with New Comment and Send, and the round widget button in the corner.](../../../assets/screenshots/log/feedback-widget-site-dark.webp)

## Set it up

1. Open **Project Settings → Feedback Widget** and choose **Enable**.
2. Under **Allowed Origins**, add each site the widget may run on, such as
   production and staging, up to 20. dx keeps only the scheme, host, and
   port, and a bare host means `https://`. Origins must use HTTPS, except
   `http://localhost`, `http://127.0.0.1`, and `http://[::1]` on any port.
3. Copy the **Script Tag** into your site's HTML, such as the `<head>` of
   every page:

   ```html
   <script src="https://dxcode.dev/api/feedback-widget/fbw_….js" async></script>
   ```

The script points at the dx you set it up on, so a self-hosted dx, staging,
or a branch preview each gives its own tag. If the site sends a
Content-Security-Policy header, allow that dx origin in `script-src` and
`frame-src`. Setting up the widget, changing its origins, and turning it off
take the project's owner or a workspace admin.

## Send feedback

1. Open a page of the site with `?dx` at the end of its address and click
   the round button in the bottom-right corner.
2. Click an element to point at it, write what should change, and choose
   **Add** (or press Enter). **New Comment** adds another, on any page of
   the same site, up to 20 per send. Each comment can be edited or deleted.
3. Choose **Send**. The first time, choose **Continue with dx**, sign in in
   the window that opens, and choose **Allow** for the project.
4. Review the comments and choose **Start in Orb**, then **Open Thread**.

Each send starts a new Thread, titled `Website: <host>` and owned by you. Its first message
holds each comment with its page, the element's selector and tag, and its
text. The agent can't see live site data, so put what it needs in the
comment, and ship the change from the Thread like any other. Add
`data-bottom="72"` to the script tag to lift the button by that many pixels
(20 by default, up to 400).

## Show and hide the button

The button stays hidden until someone opens a page with `?dx`; the browser
then remembers it for that site.

- Press Cmd+. or Ctrl+. to hide or show it.
- Right-click or long-press the button and choose **Hide Review Button**.
- On a touch screen, tap three times quickly where the button was.

The script loads for every visitor but stays hidden, and only people who can
start Threads in the project can send. To keep it off your public site, add
it to staging only.

## Use it on dx itself

**Personal Settings → Experimental Features** shows **Show on dx** under
**Feedback Widget on dx**. Pick where feedback about dx goes:

- **A project on this dx** whose widget is on, with this dx's origin in its
  Allowed Origins.
- **Another dx host:** choose **Another dx host…**, paste the Script Tag from
  that project, and add this dx's origin to its Allowed Origins there. This
  dx must list that host in `DX_DEPLOYMENT_FEEDBACK_WIDGET_ORIGINS` (see
  [configuration](/docs/deployment/configuration/#feedback-widget-hosts)).

Reload dx, open any page with `?dx`, and comment on dx's own screens.

## Use it in a Thread's Portal

With the flag on, every page you open through one of your Threads' Portals
shows the widget, including in the Preview pane, with nothing to set up. Your
comments go to that same Thread as your message, and the agent changes the
code it is serving. Visitors of a public link never see the widget. Hide it
with Cmd+. or Ctrl+. as on a website.

## Access and turning it off

- The widget opens only on allowed origins, and only when every page around
  it is on one, so another site can't frame it. dx refuses comments from any
  other origin.
- Your sign-in lives in the widget's own storage on dx's origin, never on
  the website. **Sign out** in the widget ends it. So do **Sign out other
  sessions** in Settings → Security and changing your password: both sign
  you out of the widget on every website.
- **Allow** works only in the window the widget opened with **Continue with
  dx**. A sign-in link opened any other way, such as one someone sent you,
  can't be allowed. The window names the site that asked, such as
  `acme.com wants to start Threads as you`; check it before you choose
  **Allow**.
- **Turn Off** stops the script everywhere and signs everyone out. Allowed
  origins stay. Turning it on again gives a new script tag, so replace the
  old one on your sites.

## Source

- Settings, origins, and limits:
  [`feedback-widget.ts`](https://github.com/dxcode-dev/dxcode/blob/main/packages/domain/src/projects/feedback-widget.ts),
  [`feedback-widget-settings.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/projects/feedback-widget-settings.tsx),
  [`settings-routes.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/feedback-widget/settings-routes.ts),
  [`store.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/feedback-widget/store.ts)
- The widget, its panel, and sign-in:
  [`widget.js`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/feedback-widget/client/widget.js),
  [`panel.js`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/feedback-widget/client/panel.js),
  [`pages.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/feedback-widget/pages.ts),
  [`public-routes.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/feedback-widget/public-routes.ts),
  [`embed-routes.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/feedback-widget/embed-routes.ts)
- The Thread it starts:
  [`thread-prompt.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/feedback-widget/thread-prompt.ts)
- Show on dx:
  [`feedback-widget-on-dx-setting.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/settings/experimental-features/feedback-widget-on-dx-setting.tsx)
