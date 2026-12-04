---
title: Plugins, new tools and hooks for your agent
date: 2026-11-13
summary: Add tools, event hooks, webhooks, commands, skills, and MCP servers to dx with plugins. Import one from GitHub, a ZIP, or a catalog, or ask the agent to build it.
kind: news
ogImage: ../../assets/screenshots/log/plugin-card-light.webp
---

**Plugins** extend what dx and its agent can do. A plugin can add a tool the agent calls, a hook that checks or changes a tool call before it runs, a webhook that starts a Thread when another service posts to it, a command, skills, and MCP servers.

- **Import skills and MCP servers.** In **Personal Settings → Plugins**, choose **Import** and give a GitHub URL, a ZIP file, or a catalog to install from. dx reads Agent Plugins and Claude Code plugins, and nothing in them runs while they import.

![The Import Plugin dialog: GitHub or ZIP and Catalog tabs, a GitHub URL field, and Upload a ZIP file.](../../assets/screenshots/log/plugin-import-light.webp)
![The Import Plugin dialog: GitHub or ZIP and Catalog tabs, a GitHub URL field, and Upload a ZIP file.](../../assets/screenshots/log/plugin-import-dark.webp)
- **Ask the agent to build one with code.** Describe the tool or hook you want, and the agent writes the plugin. A card in the Thread shows every file and permission, and nothing installs until you apply it.

![The agent's install card for a plugin named Shop Status: what it does, the permission its code asks for (network: status.example.com), its plugin.json, and Cancel and Install plugin.](../../assets/screenshots/log/plugin-card-light.webp)
![The agent's install card for a plugin named Shop Status: what it does, the permission its code asks for (network: status.example.com), its plugin.json, and Cancel and Install plugin.](../../assets/screenshots/log/plugin-card-dark.webp)
- **It asks for what it uses.** A plugin reaches only the hosts, secrets, and features its permissions list. Plugins from a repository or an unreviewed share run isolated from your Orb; your own plugins, and those a workspace admin installs, can also run in your Orb or a container.
- **Start work from other services.** In **Personal Settings → Triggers**, create a webhook for a plugin, optionally signed with one of your secrets, and paste its URL into the service that should call it.
- **Share it with your team.** Workspace admins can install a plugin for everyone in the workspace. **Plugin usage** counts the calls your plugins made.
