---
title: Terminal, Desktop, and Portal
description: Use the shared tmux Terminal, the Linux Desktop with Chromium, and Portal links in a dx Thread's Orb, set up a project's Orbs, and see when the Orb sleeps.
ogImage: ../../../assets/screenshots/terminal-pane-light.webp
---

Each dx Thread runs in its own Orb, a Linux sandbox, and its right pane
gives you three ways in besides Files and Changes. The **Terminal** is a
tmux session you share with the agent, the **Desktop** streams a Linux
desktop with Chromium, and **Portal** opens web apps running in the Orb at
their own URLs.

![A Thread's Terminal tab next to its transcript, showing ls -l and cat hello.txt run in the Orb's tmux session.](../../../assets/screenshots/terminal-pane-light.webp)
![A Thread's Terminal tab next to its transcript, showing ls -l and cat hello.txt run in the Orb's tmux session.](../../../assets/screenshots/terminal-pane-dark.webp)

## Terminal

Ask the agent to run something in your terminal, or to look at what you
ran, and it uses the same tmux session. Windows and panes work as in any
tmux. The scroll wheel scrolls tmux's history; hold Shift to select text in
the browser.

**New Terminal**, in the **Views** menu or a pane's + menu, opens another
tab (**Terminal 2**, **Terminal 3**, and so on) with its own tmux session in
the same Orb, up to eight per Thread. The agent knows each tab's session, so
you can point it at one by name. Tabs come back after a reload. Closing a
tab other than the first ends its shell; the first, shared with the agent,
keeps it. The session lives in the Orb, so closing the browser tab, a
network drop, or a dx update keeps your shell and its running commands.

## Desktop

The Desktop streams a Linux desktop from the Orb, with Chromium and a
terminal. Click into it to type and use the mouse. Text copied there reaches
your clipboard only right after your own key press or click, so nothing in
the Orb can replace your clipboard on its own.

- The agent can open pages in the same Chromium and drive it, so you can watch
  or take over.
- The row above the desktop lists **Terminal**, **Chromium**, and any other
  open window. A dot marks an open app, and a hollow dot a minimized one.
  Click an app to bring its window to the front, or to open it again after
  you closed it.
- It streams only through your signed-in dx session, and only to the
  Thread's owner and contributors; viewers see a note instead. One viewer
  controls input at a time; others see **Another viewer has control**. An
  archived Thread's Desktop doesn't start.
- It connects while the tab is shown. After you switch tabs or collapse the
  pane it stays connected for a minute, so coming straight back is instant.
- After five minutes without input it pauses so the Orb can sleep; choose
  **Resume** to continue. Chromium and its tabs keep running in the Orb.
- There is no GPU: WebGL works through software rendering, and full-screen
  animation is slower than on a local machine.

Here the agent started a web server in the Orb and opened `hello.txt` from it
in the Desktop's Chromium:

![A Thread's Desktop tab streaming the Orb's Chromium, open at 127.0.0.1:8000/hello.txt, next to the agent's reply about starting the server and opening the page.](../../../assets/screenshots/desktop-pane-light.webp)
![A Thread's Desktop tab streaming the Orb's Chromium, open at 127.0.0.1:8000/hello.txt, next to the agent's reply about starting the server and opening the page.](../../../assets/screenshots/desktop-pane-dark.webp)

## Portal

When the deployment has a [Portal domain](/docs/deployment/configuration/),
a web app the agent or you start in the Orb is reachable at
`https://t-<thread>-p<port>.<portal domain>/` behind dx sign-in. The
**Portal** tab lists the ports declared in `.dx/services.yaml` and the
ports someone opened through a Portal link, not every port listening in
the Orb, and opens them. Opening it wakes a sleeping Orb. A
Thread's owner can make up to three ports public at once, each for 1 hour,
1 day, or 7 days, and revoke them at any time; public visitors see a notice
first and get no access to the Thread. In a shared Thread, only
contributors can open Portals. Without a Portal domain the Portal tab is
hidden, and the agent shows running apps in the Desktop's Chromium instead.

Declare a dev server you keep using in `.dx/services.yaml` so a Portal
request starts it again after the Orb wakes. dx reads the file in the
project's repository and in each repository under `~/workspace/repos`
each time
the Portal tab refreshes, so a new service shows within seconds:

```yaml
services:
  web:
    command: pnpm dev --host 127.0.0.1 --port $PORT
    port: 5173
    cwd: apps/web # optional
ports: [8080] # optional: more Portals for servers dx does not start
```

A server you open through a Portal link without declaring it is listed
too, marked as not in `.dx/services.yaml`. dx remembers how it was started
and tries to run it again when its Portal opens and nothing is listening,
but declaring it is more reliable.

## Orb setup

A project can store scripts that prepare its Orbs, so each new Thread
starts with the tools and dependencies its repository needs. Find them in
the project's settings under **Orb → Orb Scripts**:

- **Setup Script** runs once from the repository root when dx prepares a
  fresh Orb, before the agent's first turn. Install toolchains and
  dependencies here. It gets none of the project's secrets or environment
  variables.
- **Resume Script** runs from the repository root each time the Orb starts
  or wakes. Keep it fast and safe to repeat: sign a CLI in, reconnect a
  tunnel, or check that a database is up.
- **Pre-clone Script** runs in `/home/user/workspace` before dx clones the
  repository. If it fails, dx doesn't clone.
- **Desktop Resume Script** runs from the repository root each time the
  Desktop starts, in place of a blank Chromium window. Open your app with
  `/opt/dx/desktop/chromium <url>`.

A script without a shebang runs in Bash, and each is limited to 32 KB.
Anyone who can open the project can read its scripts, so keep tokens in
the project's **Secrets & Env Vars**. Only the project's creator or a
workspace admin can change them.

When a project has no setup or resume script, the composer shows **Set up
Orbs**. **Set up with dx** puts a prompt in the composer that asks the agent
to write the scripts, run them in the Thread's Orb, and save them to the
project. Review the prompt and send it. Someone who can't change the
project's scripts sees who can instead.

Projects used to commit these scripts as `.agents/setup`, `.agents/resume`,
and `.agents/desktop/resume`. dx copies those files from the repository's
default branch into the project once and no longer reads them from the
repository, so you can delete them. If the project already had a pre-setup
script, the copied `.agents/setup` runs after it in the Setup Script.
`.dx/services.yaml` stays in the repository.

## When the Orb sleeps

By default an Orb pauses five minutes after the last activity, and wakes on
the next message, Terminal, Files, Desktop, or Portal request. Sleeping keeps memory
on E2B and Freestyle, so running processes continue where they stopped. On
Cloudflare Containers, Docker Cloud Sandboxes, and Boat the files stay and
processes start again.

| Activity | Keeps the Orb awake |
| --- | --- |
| The agent running a command | While it runs, then five minutes |
| Typing in the Terminal | Five minutes from the last key |
| A command running in the Terminal | Up to five minutes after the Terminal or agent was last used |
| The Desktop in use | Until five minutes without input, then five minutes |
| A Portal request | Five minutes from the request |
| A server listening, unused | No |

A forgotten dev server, build, or Desktop tab therefore keeps an Orb awake
for about ten minutes, not indefinitely.

## Requirements

The Terminal's tmux and the Desktop come from the dx Orb image. A self-hosted
deploy builds its E2B templates and Cloudflare Containers image itself, and
rebuilds them when the image changes. A Thread created on an older image
keeps its sandbox: its Terminal is a plain shell and its Desktop says it
isn't available.
