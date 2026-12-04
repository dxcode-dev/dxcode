---
title: Use Claude Code from your phone
description: Start Claude Code tasks from your phone, follow each step, and get a push when it finishes. It runs in a cloud sandbox, so it works while your phone is locked.
ogImage: ../../../assets/screenshots/mobile-working-light.webp
---

You can use Claude Code from your phone with dx. Claude Code runs on your
Claude plan in an [Orb](/docs/use/connect-an-orb-provider/), a cloud
computer with your repository, and your phone shows the Thread. Install dx
from the browser to your Home Screen, start a task, lock the phone, and get
a push notification when the agent finishes.

![dx on a phone: the Thread "Fix checkout timeout" with the Agent, Artifacts, Changes and Portal views in a row, the agent explaining the bug, three edited files, and a test run in progress.](../../../assets/screenshots/mobile-working-light.webp)
![dx on a phone: the Thread "Fix checkout timeout" with the Agent, Artifacts, Changes and Portal views in a row, the agent explaining the bug, three edited files, and a test run in progress.](../../../assets/screenshots/mobile-working-dark.webp)

## Before you start

Connect your Claude plan and an Orb provider once, as
[Run Claude Code in the cloud](/docs/guides/run-claude-code-in-the-cloud/)
describes. The plan token comes from `claude setup-token`, so do that step
on a computer with Claude Code. Everything after it works from your phone.

## Install dx on your phone

Open dx in your phone's browser. Until dx runs as an installed app, a phone
or tablet shows the banner **Use dx as an app on this device**. Choose
**Install**:

| Where | Steps |
| --- | --- |
| Android | Chrome opens its own install prompt. In other browsers, open the browser menu, tap **Install app** or **Add to Home screen**, then **Install**. |
| iPhone and iPad | In Safari, tap **Share** (on iOS 26, tap **⋯** first), then **Add to Home Screen**. Turn on **Open as Web App** and tap **Add**. |
| Inside another app | An in-app browser, such as Instagram's or LinkedIn's, can't install dx. Tap **Open in browser** in its menu, then **Install** on the banner. |

Closing the banner hides it until you next open dx.

## Start a Claude Code task

Open a project, choose **New Thread**, pick the **Claude Code** row in the
mode picker, choose a model and an effort, and send the task.

To talk instead of type, use **Dictation** in **Personal Settings →
Plugins**. It's on by default and transcribes with Sarvam, using the
deployment's key or a **Sarvam API key** you add. Without a key, its row
shows **Needs an API key**. Tap the microphone, speak, and tap it again to
put the text in the composer. Tapping send while recording transcribes and
sends in one step.

## Follow it on a small screen

On a screen narrower than 1024 pixels, a Thread shows one view at a time
under a row you scroll sideways: **Agent**, **Artifacts**, **Changes**,
**Portal**, **Files**, **Terminal**, **Desktop**, then files you opened.
Portal appears when your deployment has a Portal domain. When a Terminal is
open, **New Terminal** follows it and opens another. See
[Terminal, Desktop, and Portal](/docs/get-started/workspace-tools/).

## Get notified when it finishes

1. Open **Personal Settings → Notifications** on your phone. On iPhone and
   iPad, open dx from the Home Screen first; push works only there.
2. Under **This device**, turn on **Push notifications on this browser** and
   allow notifications.
3. Choose **Send** next to **Send a test notification**.

If the switch stays off and reads "This deployment has no push keys.", your
deployment can't send push. Each kind of push has its own switch, all on by
default:

| Switch | A push arrives when |
| --- | --- |
| **Mention push** | Someone @-mentions you in a shared Thread. |
| **Agent update push** | The agent finishes a turn in one of your Threads. |
| **Snoozed Thread push** | A Thread you snoozed wakes up. |
| **Agent notification push** | An agent notifies you about something you asked it to watch. |

An agent update shows the Thread's title and the agent's last words, "The
agent finished its turn and is waiting for you." when it said nothing, or
"The turn failed:" and the reason ("The agent stopped before finishing its
turn." when there is none). No push arrives while you have the Thread
open on any device, for a turn you stopped, or for a child Thread's finished
turn. To hear about one event, ask in the task, such as "notify me when the
tests pass." The agent sends it with its `notify_user` tool. Tap a
notification to open its Thread.

## Keep it working with your phone locked

Claude Code runs in the Orb, so locking the phone or closing dx doesn't stop
it. The Orb stays awake while Claude Code works. By default it pauses after
five minutes without activity and resumes when the Thread needs it, such as
on your next message.

## Source

- Install banner and steps:
  [`install-app-banner.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/install-app/install-app-banner.tsx),
  [`install-platform.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/install-app/install-platform.ts)
- Dictation:
  [`plugins/registry.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/plugins/registry.ts),
  [`use-dictation.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/threads/dictation/use-dictation.tsx),
  [`plugins-settings.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/settings/plugins/plugins-settings.tsx)
- Phone layout:
  [`thread-stacked-layout.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/threads/panes/thread-stacked-layout.tsx),
  [`thread-page-layout.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/threads/panes/thread-page-layout.tsx)
- Push settings and delivery:
  [`notification-settings.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/settings/notifications/notification-settings.tsx),
  [`topics.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/notifications/topics.ts),
  [`turn-completed.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/notifications/turn-completed.ts),
  [`channels/push.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/notifications/channels/push.ts),
  [`sw.js`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/public/sw.js)
- Idle pause:
  [`activity.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/execution/activity.ts)
