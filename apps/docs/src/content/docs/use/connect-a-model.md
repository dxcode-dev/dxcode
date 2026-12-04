---
title: Connecting a model
description: Connect a model to dx with your Claude Pro/Max plan, GitHub Copilot, a provider's API key, or any OpenAI- or Anthropic-compatible endpoint.
ogImage: ../../../assets/screenshots/model-routing-light.webp
sidebar:
  order: 2
---

To connect a model, open **Personal Settings → Model Routing** and choose
**Add**. Pick **Claude Pro/Max** to run Claude Code on your Claude plan,
**GitHub Copilot** for your Copilot models, a provider such as
**Anthropic** with your API key, or **Custom URL** for any OpenAI- or
Anthropic-compatible endpoint. The page then draws each mode to the
connection that serves it.

![Personal Settings, Model Routing: no personal connections yet, and the Low, Medium, High, and Ultra modes and a list of raw models, each drawn to the deployment's Cloudflare Workers AI connection.](../../../assets/screenshots/model-routing-light.webp)
![Personal Settings, Model Routing: no personal connections yet, and the Low, Medium, High, and Ultra modes and a list of raw models, each drawn to the deployment's Cloudflare Workers AI connection.](../../../assets/screenshots/model-routing-dark.webp)

| Entry | What it gives you | Scope |
| --- | --- | --- |
| **Claude Pro/Max** | The Claude Code mode, on your Claude plan | Personal |
| **GitHub Copilot** | The models your Copilot subscription includes | Personal |
| A provider, such as **Anthropic** or **OpenAI** | That provider's models, on your API key | Personal |
| **Custom URL** | Models behind an OpenAI- or Anthropic-compatible endpoint, with your API key | Personal or workspace |

![The Add a Provider dialog: Claude Pro/Max at the top, then providers from Amazon Bedrock to Z.ai, including Anthropic, GitHub Copilot, OpenAI, and Custom URL.](../../../assets/screenshots/add-a-provider-light.webp)
![The Add a Provider dialog: Claude Pro/Max at the top, then providers from Amazon Bedrock to Z.ai, including Anthropic, GitHub Copilot, OpenAI, and Custom URL.](../../../assets/screenshots/add-a-provider-dark.webp)

## Claude Pro/Max

1. Choose **Add → Claude Pro/Max**. The dialog is titled **Connect Your
   Claude Subscription**.
2. On your own computer, with
   [Claude Code](https://code.claude.com/docs/en/setup) installed, run
   `claude setup-token`, sign in with your Claude Pro or Max account, and
   approve access.
3. Paste the token it prints. It starts with `sk-ant-oat` and is valid for
   one year.
4. Choose **Connect Subscription**. dx checks the token with Anthropic
   before saving it. If it's rejected, run `claude setup-token` again.
   **Replace Token** swaps it later.

When you start a Thread, pick the **Claude Code** row in the mode picker.
Models are Claude Opus 5.5 (the default), Sonnet 5.5, Haiku 5.5, Fable 5.2,
Fable 5.1, Opus 5, and Sonnet 5. Efforts are Low Effort, Medium Effort, High Effort
(the default), Extra High Effort, and Max Effort. dx installs the Claude
Code CLI in the Orb when it's missing or out of date. Your plan covers only
the Claude Code mode, not dx's own modes or raw models. You can add more
than one plan, named "Claude Pro/Max 2" and so on; with two or more enabled,
you pick a Thread's plan in the composer's plan picker, and the Thread runs
on that plan for its whole life. See
[Your Claude Pro or Max plan](/docs/guides/claude-pro-max-plan-in-the-cloud/).

The connection shows **Plan Usage**, your 5-hour, weekly, and per-model
limits as Claude Code last reported them; before Claude Code's first run on
the plan, no limits show. Under **Claude Usage**, **Subscription Only** (the
default) stops Claude Code at a limit, and **Allow Extra Usage** keeps it
working on paid extra usage. If extra usage is off in your Claude account,
this choice is disabled and Claude Code stops at plan limits. A Thread that
stops at a limit shows **Waiting for plan reset at** and answers by itself
once the limit resets. See
[Claude Code usage limits](/docs/guides/claude-code-usage-limits/).

## GitHub Copilot

1. Choose **Add → GitHub Copilot**, then **Connect**.
2. Open the GitHub URL dx shows, enter the code, and approve.
3. The dialog reads **GitHub Copilot connected.**

The sign-in asks GitHub only for `read:user`, separately from the GitHub
connection that clones repositories. dx serves the Copilot models your
account is entitled to, and **Check Access** refreshes that list. You can
connect one Copilot subscription. If the deployment hasn't set up Copilot
sign-in, connecting fails with "Personal model subscriptions are temporarily
unavailable."

## A provider's API key

1. Choose **Add**, then the provider. A sheet opens, such as **New Anthropic
   API Key**.
2. Paste your key; dx stores it encrypted. Fill in the provider's own
   fields, such as OpenAI's **Region**, or Cloudflare AI Gateway's
   **Cloudflare Account ID**, **Cloudflare Gateway ID**, and **API Token**.
3. Under **Models**, every model in the provider's catalog is on, plus
   **All other _provider_ models** for models added later. Clear a box to
   leave that model to your other connections. **Advanced** shows the same
   choice as mapping lines: `anthropic/*` serves every Anthropic model,
   `-anthropic/claude-opus-5` excludes one, and the last matching line wins.
4. Optionally set a **Display Name**, or **Headers** where the provider
   offers them (Google AI Studio, OpenRouter, Cloudflare AI Gateway), then
   choose **Create**.

The providers listed are the ones the deployment offers. A self-hosted
deployment can limit them with `modelDeploymentProviders`.

## Custom URL

Use **Custom URL** for a provider's API, a gateway, or your own server.

1. Choose **Add → Custom URL**.
2. Enter the **Base URL**, such as `https://api.example.com/v1`. It must be a
   public HTTPS address, and the dialog shows the full URL requests go to.
3. Choose the **API format**: OpenAI Chat Completions, OpenAI Responses, or
   Anthropic Messages.
4. Enter a **Name** and your **API key**.
5. Under **Models**, list one model per line, such as
   `anthropic/claude-fable-5-1`. To use another name at the endpoint, add an
   arrow: `openai/gpt-6-astra -> astra-litellm`.
6. Optionally add **Custom headers** under **Advanced**, then choose **Add**.

Each model must be one dx knows. A connection holds up to 100 models, a
scope up to 20 connections, and a deployment can limit which endpoints are
allowed. Workspace admins add Custom URL connections in **_Workspace_
Settings → Model Routing**, the only kind a workspace can add; every
member's Threads can use them after their own.

## Which connection serves a model

dx uses the first active connection that serves a model: your personal
connections, in the order you drag them into, then your workspace's, then
the deployment's own. **Deactivate** takes a connection out of that order
without deleting it. A mode or model no connection serves is marked **Not
served**.

**Personal Settings → Mode Dial** pins the model and reasoning effort behind
each dx mode (Low, Medium, High, Ultra), and **Personal Settings →
Composer** sets the mode new Threads start in.

## Source

- Add a Provider dialog, provider API key sheet, and Custom URL dialog:
  [`add-provider-dialog.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/settings/model-routing/add-provider-dialog.tsx),
  [`provider-key-sheet.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/settings/model-routing/provider-key-sheet.tsx),
  [`connection-dialog.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/settings/model-routing/connection-dialog.tsx)
- Model Routing page and its routing graph:
  [`model-routing-settings.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/settings/model-routing/model-routing-settings.tsx),
  [`model-routing-graph.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/settings/model-routing/model-routing-graph.tsx)
- Model mapping lines:
  [`provider-model-mapping.ts`](https://github.com/dxcode-dev/dxcode/blob/main/packages/domain/src/settings/provider-model-mapping.ts)
- Claude Pro/Max connect flow:
  [`claude-code-connect.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/settings/model-routing/claude-code-connect.tsx),
  [`claude-code-token.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/settings/model-routing/claude-code-token.ts)
- Claude Code models, efforts, and limits:
  [`claude-code.ts`](https://github.com/dxcode-dev/dxcode/blob/main/packages/domain/src/settings/claude-code.ts),
  [`claude-plan-usage.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/settings/model-routing/claude-plan-usage.tsx),
  [`plan.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/claude-code/plan.ts)
- Claude Code in the Orb:
  [`workspace-run.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/claude-code/workspace-run.ts)
- GitHub Copilot:
  [`github-copilot/provider.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/settings/model-subscriptions/github-copilot/provider.ts),
  [`model-subscriptions/routes.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/settings/model-subscriptions/routes.ts)
- Validation and limits:
  [`service.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/settings/model-routing/service.ts),
  [`model-routing.ts`](https://github.com/dxcode-dev/dxcode/blob/main/packages/domain/src/settings/model-routing.ts)
- Routing order:
  [`resolver.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/settings/model-routing/resolver.ts)
- Mode Dial and Composer settings:
  [`mode-dial/registration.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/settings/mode-dial/registration.ts),
  [`composer-settings.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/settings/composer/composer-settings.tsx)
