---
title: Add provider API keys in Model Routing
date: 2026-10-31
summary: Model Routing's Add a Provider dialog takes API keys for Anthropic, OpenAI, Google AI Studio, OpenRouter, and 15 more providers.
kind: news
ogImage: ../../assets/screenshots/log/add-a-provider-light.webp
link: /docs/use/connect-a-model/
---

You can now add a model provider's API key straight from settings.

Open **Personal Settings → Model Routing** and choose **Add**. The **Add a Provider** dialog lists Claude Pro/Max at the top, then every provider in one grid: GitHub Copilot, a Custom URL, and 19 API-key providers, including Anthropic, OpenAI, Google AI Studio, xAI, Amazon Bedrock, Groq, OpenRouter, DeepSeek, and Mistral.

![The Add a Provider dialog: Claude Pro/Max on top, then a grid of providers from Amazon Bedrock and Anthropic to xAI and Z.ai, with GitHub Copilot and Custom URL among them.](../../assets/screenshots/log/add-a-provider-light.webp)
![The Add a Provider dialog: Claude Pro/Max on top, then a grid of providers from Amazon Bedrock and Anthropic to xAI and Z.ai, with GitHub Copilot and Custom URL among them.](../../assets/screenshots/log/add-a-provider-dark.webp)

Pick a provider and a sheet opens for its key, which dx encrypts at rest. Under **Models**, check the models you want, or leave the defaults to serve every model the provider supports. Turn on **Advanced** to write a model mapping instead.

![The New Anthropic API Key sheet: an API key field, and a Models list with all 17 Claude models checked and an Advanced switch.](../../assets/screenshots/log/provider-key-sheet-light.webp)
![The New Anthropic API Key sheet: an API key field, and a Models list with all 17 Claude models checked and an Advanced switch.](../../assets/screenshots/log/provider-key-sheet-dark.webp)

A deployment offers all 19 API-key providers unless its operator limits them. Workspace Model Routing takes Custom URL providers only.
