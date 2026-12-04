---
title: Connect MCP servers from a catalog, with OAuth sign-in
date: 2026-10-28
summary: Integrations & MCP lists more than 70 MCP server templates, and servers can sign you in with OAuth or send custom headers.
kind: news
ogImage: ../../assets/screenshots/log/mcp-catalog-light.webp
---

You can now connect most popular tools' MCP servers in a click.

## The catalog

**Settings → Integrations & MCP** lists more than 70 server templates, including Linear, GitHub, Notion, Sentry, Stripe, Supabase, Figma, and Cloudflare. Search the list, then choose **Connect** on a template. In workspace settings, choose **Enable** to offer a template to the whole workspace. **Add MCP Server** still connects any server by URL.

![The MCP section of Integrations & MCP: suggested server templates such as Linear, GitHub, PostHog, Vercel, Figma, and Atlassian, each with a Connect button.](../../assets/screenshots/log/mcp-catalog-light.webp)
![The MCP section of Integrations & MCP: suggested server templates such as Linear, GitHub, PostHog, Vercel, Figma, and Atlassian, each with a Connect button.](../../assets/screenshots/log/mcp-catalog-dark.webp)

## Sign in with OAuth

Most templates use OAuth. Choose **Connect** on the template, then **Connect** in the dialog, and dx takes you to the provider to sign in. To sign in again later, use **Sign in** in the server's settings. Sign-ins are always your own: on a workspace server, each member signs in with their own account, and a Thread uses the sign-in of the person who started it.

![The dialog for the Linear template, filled in with its server URL, name, and ID, and OAuth as its authentication.](../../assets/screenshots/log/mcp-connect-oauth-light.webp)
![The dialog for the Linear template, filled in with its server URL, name, and ID, and OAuth as its authentication.](../../assets/screenshots/log/mcp-connect-oauth-dark.webp)

## Headers and other authentication

A server you add by URL starts at Automatic Detection, which you can change to OAuth, Bearer Token, or No Authentication. You can also send custom **Headers** and mark a value as secret, so dx encrypts it and never shows it again.

![Add MCP Server for a server by URL, with Automatic Detection authentication and one header whose value is marked Secret.](../../assets/screenshots/log/mcp-add-server-light.webp)
![Add MCP Server for a server by URL, with Automatic Detection authentication and one header whose value is marked Secret.](../../assets/screenshots/log/mcp-add-server-dark.webp)
