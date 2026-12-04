---
title: Plugins
description: Add tools, event hooks, webhooks, commands, views, skills, and MCP servers to dx with plugins. Import one, ask the agent to build one, or commit one to a repository, and control what each may reach.
ogImage: ../../../assets/screenshots/log/plugin-card-light.webp
sidebar:
  order: 7
---

A plugin adds to what dx and its agent can do. Describe what you want in any
Thread and the agent builds it, or import skills and MCP servers from an
existing plugin. Nothing installs until you review its files and permissions
and choose **Install plugin**.

![The agent's install card for a plugin named Shop Status: what it does, what it can do (Calls status.example.com), its plugin.json, and Cancel and Install plugin.](../../../assets/screenshots/log/plugin-card-light.webp)
![The agent's install card for a plugin named Shop Status: what it does, what it can do (Calls status.example.com), its plugin.json, and Cancel and Install plugin.](../../../assets/screenshots/log/plugin-card-dark.webp)

## What a plugin can add

| Part | What it does |
| --- | --- |
| Tools | Functions the agent calls, such as "check this site's status" |
| Event hooks | Code that runs when something happens, such as checking or changing a tool call before it runs |
| Webhooks | A URL another service posts to, which can start a Thread |
| Commands and quick actions | Entries in the command palette and buttons in a Thread |
| Views | Screens dx draws from a JSON file: a page, a Thread panel, a card under a tool call, or a new Thread type |
| Agent modes | An agent with its own instructions and model that people start Threads in |
| Skills and MCP servers | Instructions the agent loads, and remote tools it connects to |

dx plugins use the open [Agent Plugins](https://agent-plugins.org) format.

## Add a plugin

- **Ask the agent.** For example: "Make a plugin that posts a note when CI
  fails on main." The agent writes the files and shows an install card with
  every file and permission. A new plugin, a workspace plugin, or an update
  that asks for a new permission waits for you to apply it.
- **Import one.** In **Personal Settings → Plugins**, choose **Add plugin** and
  give a GitHub URL, a ZIP file, or a catalog to pick from. Import adds an
  Agent Plugins or Claude Code plugin's skills and remote MCP servers, which
  work in dx and Claude Code Threads. Nothing in it runs during import.
- **Commit one to a repository.** A plugin in a project's `.agents/plugins/`
  or `.dx/plugins/` folder runs in that project's Threads, inside the Thread's
  Orb only. A workspace admin can turn this off, along with plugins an agent
  builds in a Thread, with **Plugins from a repository or built in a Thread**.

A plugin loads in new Threads. Changes to a personal plugin with the same
permissions apply at once.

## Permissions

A plugin's code runs only with what its `plugin.json` asks for, and you see
that list before you install it:

- **Network:** the hostnames it may reach.
- **Secrets:** the names of secrets it may read from **Secrets & Env Vars**.
  The values never show on the card.
- **Models and agents:** whether it may call your model connections, or start
  agents that run as Threads.
- **Threads and shell:** whether it may read or post in a Thread, or run
  commands in the Thread's Orb.
- **Events and UI:** the events it handles, and the prompts, notices, and
  quick actions it shows.

## See and change a plugin

**Personal Settings → Plugins** lists your plugins the way **Skills** lists
skills: choose one to see its files, open a file, and choose **Edit** to
change it. Saving makes the plugin's next version. A personal plugin that
asks for nothing new saves at once; one that asks for more, or a workspace
plugin, shows what changes first. Beside the files, **What it can do** lists
each thing it does in plain words, and **This month** shows what it cost.

Installing is the decision: a plugin you or your workspace installs gets what
it asks for. Where and for whom a plugin runs:

- A plugin from a repository, or one an agent builds in a Thread, runs only
  inside that Thread's Orb.
- In a shared Thread, anyone who can write in it uses its plugins as the
  owner does, your personal plugins and the Thread's draft plugins included:
  their tools and hooks act in every turn, whoever sent the message, and the
  audit records who did. People with View access can read the Thread but
  cannot send messages or use its plugins.
- A workspace admin can turn a workspace plugin off for everyone.

## Share and run

- **For your team:** workspace admins install a plugin for everyone in the
  workspace.
- **By link:** **Share link** gives a link anyone signed in to dx can open
  and install from. **Stop sharing** ends it, and copies stop getting updates.
- **Webhooks:** in **Personal Settings → Triggers**, create a trigger for a
  plugin that declares one, and paste its URL into the service that calls it.
- **Usage:** **Plugin usage** counts the calls your plugins made.

## Related

- [Plugins on the dx Log](/docs/log/plugins/)
- [Spaces](/docs/use/spaces/)
