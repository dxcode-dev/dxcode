---
title: Workspace members
description: Invite people to your dx workspace with a link, share projects, secrets and model connections, and work together in shared Threads.
ogImage: ../../../assets/screenshots/multiplayer-thread-light.webp
sidebar:
  order: 4
---

A workspace is your team in dx. Admins invite people with a link from
**_Workspace_ Settings → Members**, and members share the workspace's
projects, secrets, model connections, MCP servers, plugins, skills, and Mode
Dial. Each person keeps their own settings, private projects, and Threads,
and can share a Thread so the team chats and works in it together.

![A shared Thread: Maya Chen and Leo Park chat with @-mentions about a cramped totals row, then Maya tags @dx, and the agent replies that it stacked the rows below 360px and the tests pass.](../../../assets/screenshots/multiplayer-thread-light.webp)
![A shared Thread: Maya Chen and Leo Park chat with @-mentions about a cramped totals row, then Maya tags @dx, and the agent replies that it stacked the rows below 360px and the tests pass.](../../../assets/screenshots/multiplayer-thread-dark.webp)

A person belongs to at most one workspace.

## Invite people

Admins open **_Workspace_ Settings → Members** and choose **Create Link**
under **Invite Links**. A link has a title, an optional expiry, and an
optional use limit (1, 5, 10, or 25 people). Anyone with it can join until
it expires, its uses run out, or an admin revokes it. The list shows how many
joined through each link, and admins can copy an active link again.

The person opens the link, signs in or creates an account, and chooses
**Join workspace**. A valid invite link lets them create an account even on
an invite-only or waitlist deployment, or one with an email-domain list.
Someone in another workspace must leave it first.

## Roles

| Role | Can |
| --- | --- |
| **Owner** | Everything an admin can. The owner can't be demoted or removed. To leave, they first choose **Transfer Ownership** in another member's menu, which makes them an admin, then **Leave workspace**; or they delete the workspace. |
| **Admin** | Change workspace settings, members, and invite links. In **Members**, **Promote to Workspace Admin**, **Revoke Workspace Admin**, or **Remove from Workspace**. |
| **Member** | Use everything the workspace provides. Members can open **Workspace**, **Members**, **Integrations & MCP**, **Plugins**, **Skills**, **Instructions**, and **Composer** read-only; other workspace settings are hidden. |

## Projects, secrets, and models

Every member can start Threads in the workspace's projects. A Thread clones
the repository with the source connection of the person who starts it, so
connect GitHub or Bitbucket under **Personal Settings → Integrations & MCP**
first. On GitHub, you reach every repository the dx app is installed on where
you are a collaborator, even when a teammate installed the app on their own
account: for example, a collaborator on `ravi/infinity` can start Threads in a
project bound to it, but not reach Ravi's other repositories. Until you can reach the repository, the project picker shows
**Connect GitHub** or **Connect Bitbucket**, or **No GitHub access** (or **No
Bitbucket access**) when your connection can't reach it, and the project
can't be selected. Projects with a public Git URL
work for everyone. Only a project's creator and admins change its settings
and project secrets.

Workspace secrets and variables apply to every member's Threads. When names
collide, a personal value wins over a project value, which wins over a
workspace value.

Admins add **Custom URL** connections under **_Workspace_ Settings → Model
Routing**; dx tries your personal connections first, then the workspace's.
GitHub Copilot stays personal. Admins also set the workspace **Mode Dial**.
Your personal Mode Dial wins for any mode you tune; modes you haven't tuned
show **Workspace** and follow the workspace setting. Whether members' own Orb provider accounts run
workspace projects is the **Members' Own Accounts** setting in **_Workspace_
Settings → Orb Providers**.

## Share a Thread

Threads start private. Open the sharing control in the Thread header (it
reads **Private**), or **Share…** in the Thread menu, and set your workspace
to:

- **View**: members read the Thread, its Changes, and its files, but can't
  send messages or open the Terminal.
- **Contribute**: multiplayer. Members send messages, and the agent runs
  commands and tools as you, with your keys, model routing, environment
  variables, and credits, until multiplayer ends. dx asks you to confirm
  first; **Don't ask me again** skips that.

Multiplayer lasts 7 days. The avatars in the header let you see who's there,
**Keep On For** 1 hour, 3 hours, 3 days, 7 days, or **Permanent**, or
**Disable Multiplayer**. A permanent Multiplayer never ends on its own: it
stays on until you disable it or stop sharing. When a timed Multiplayer ends,
members can still view the Thread. **No access** makes it private again.

A shared Thread always runs on your account: when a member opens its Files,
Changes, or Terminal, or sends a message, its Orb wakes and uses your
resources. Members never see your personal agent instructions, skill
instructions, or MCP server addresses.

A shared Thread appears in a member's sidebar, under its project, once they
follow it, which opening it or being tagged in it does. The bookmark next to
the title or on the sidebar row unfollows it; you can still open it from its
link. Every message shows its
sender, and the agent sees the sender too.

## Chat in a shared Thread

Type `@` to tag a workspace member by username, or `@dx` for the agent.
Tagging a member switches the Thread to chat mode: everyone sees your message
at once, and the agent doesn't answer it or use your credits. The composer
turns purple and shows **You're in chat mode. Tag @dx to get back to
hacking.**

Chat mode stays on, for everyone, until someone tags `@dx`. That message goes
to the agent, which reads the chat since its last turn with each sender, so
it can act on what the team discussed. Chat sent while the agent works shows
at once, but the agent reads it with the next message to it. Chat messages
can't include attachments.

Click a tagged name or avatar to see their name, username, and email. People
with **View** read the chat but can't send. In a private Thread, `@` shows a
note that you need to share the Thread first, with a link to sharing.

## Mentions and notifications

When someone tags you, dx notifies you. The **@** button next to search in
the sidebar lists your mentions, newest first, with a dot while any are
unread. Clicking one opens the Thread at that message and marks it read; the
**⋮** menu has **Mark All as Read**.

With an email sender on your deployment, dx also emails each mention. Its
**Unsubscribe from mention emails** link turns those off without signing in;
**Personal Settings → Notifications** turns them off or on. Mentions always
appear under **@**.

## Leaving a workspace

Choose **Leave workspace** under **_Workspace_ Settings → Workspace**.
Threads you started in workspace projects stay with the workspace and come
back if you rejoin. Threads you shared stop being visible to the workspace,
threads others shared with you disappear, and any of those that are running
stop. Your personal projects, Threads, settings, and source connections stay
with you.
