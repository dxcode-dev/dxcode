---
title: First project and thread
description: Sign in to your self-hosted dx, create a project from a new or existing repository, start a Thread, and ship its changes.
ogImage: ../../../assets/screenshots/new-project-dialog-light.webp
sidebar:
  order: 3
---

After you deploy, open the URL `pnpm dx:deploy` printed and sign in as the
administrator. Then choose **New Project**, start from scratch or from an
existing repository, open the project, and choose **New Thread** with a
small task you can check. The agent works in its own Orb, and you ship its
changes from **Changes**.

![The New Project dialog: choose where the code comes from, Start From Scratch for a blank repository managed by dx, or Use an Existing Repository to connect code from GitHub or another remote.](../../../assets/screenshots/new-project-dialog-light.webp)
![The New Project dialog: choose where the code comes from, Start From Scratch for a blank repository managed by dx, or Use an Existing Repository to connect code from GitHub or another remote.](../../../assets/screenshots/new-project-dialog-dark.webp)

## Sign in

The sign-in page shows the methods the deployment offers. With password
sign-in, the password is in the file the deploy printed, normally
`.dx/secrets/selfhost-admin.txt`. With a magic link, dx emails a one-time
link to the administrator email; with Google, use that address's Google
account.

Who else can create an account follows the admission policy: people with a
workspace invite link (`invite`, the default), people you approve from the
waitlist (`waitlist`), or anyone (`open`). See
[sign-in](/docs/deployment/authentication/).

## Create a project

1. Choose **New Project**.
2. Choose **Start From Scratch** for an empty repository, or **Use an
   Existing Repository** to search the repositories your GitHub or Bitbucket
   connection can reach, or paste the HTTPS URL of any Git repository. Then
   choose **Continue**.
3. Name the project and choose its owner: your workspace or **Private**.
4. Optionally choose **Add Description** or **Add Additional Repositories**,
   then **Create Project**.

Public repositories need no GitHub, Bitbucket, or other integration. A
connected repository is reached through your own connection, for workspace
and private projects alike, so you need access to it before you can select
it. Threads clone it with the credentials of the person who creates the
Thread.

Each Orb clones the project's repository into `~/workspace/repo` and its
additional repositories into `~/workspace/repos/<name>`. GitHub and
Bitbucket ones clone with your connection when you have one; other public
URLs clone anonymously. A repository you can't reach is skipped without
stopping the Orb. Change the list under **Additional Repositories** in the
project's **General** settings; the next message in a Thread clones new
entries and leaves existing clones alone. The Orb size is also a project
setting.

## Start a Thread

Open the project, choose **New Thread**, and describe a small, verifiable
task. dx creates an isolated Orb and starts its resident `dxd` process. The
Thread keeps the conversation, files, changes, and terminal of that Orb.

Commits by the agent or in the Terminal use `dxcodeagent <agent@dxcode.dev>`
by default, with a `dx-Thread-Id` trailer linking the Thread.

| Setting | Where | Effect |
| --- | --- | --- |
| **Commit Author**: **You** | **Settings → Project Defaults** | New projects commit as you, keep the trailer, and add `Co-authored-by: dxcodeagent <agent@dxcode.dev>` |
| **Add dx as co-author** | **Settings → Project Defaults** | Turn it off to drop that co-author line |
| **Commit Author** and **Add dx as co-author** | A project's settings | The same for one project; workspace projects offer **Each member** instead of **You**. Running Orbs pick up the change on their next commit. |

Claude Code runs never add a Claude co-author or a "Generated with Claude
Code" line.

## Ship the changes

The main action in a Thread's **Changes** pane follows the project's **Ship
Behavior**:

- **Ship** asks the agent to commit, rebase onto the branch the Thread
  started from, run the tests, and push to that branch.
- **Push to Branch** asks it to commit and push a feature branch, and report
  the open pull request's URL, or else the URL `git push` printed.
- **Custom Ship** sends a prompt you write, exactly as written, up to 10,000
  characters. Switching to another behavior keeps the prompt.

The button asks you to confirm the target, then sends the prompt as your
message. A changed setting applies to the project's open Threads too.

If the picker marks a mode or model **Not served**, connect a model or ask
an administrator to add one. See
[Connecting a model](/docs/use/connect-a-model/).
