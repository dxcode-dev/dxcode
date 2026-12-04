---
title: Use your Claude Pro or Max plan for cloud agents
description: Connect a Claude Pro or Max plan to dx with claude setup-token and run Claude Code in cloud sandboxes on it. See what it covers and how dx guards the token.
ogImage: ../../../assets/screenshots/claude-connect-light.webp
---

You can run cloud coding agents on the Claude Pro or Max plan you already
pay for. Run `claude setup-token` on your computer, paste the token in dx
under **Personal Settings → Model Routing → Add → Claude Pro/Max**, and pick
**Claude Code** when you start a Thread. dx stores the token encrypted and
hands it only to Claude Code in your Orb.

![The Connect Your Claude Subscription dialog: run claude setup-token in a terminal, sign in with your Claude Pro or Max account, and paste the sk-ant-oat token it prints.](../../../assets/screenshots/claude-connect-light.webp)
![The Connect Your Claude Subscription dialog: run claude setup-token in a terminal, sign in with your Claude Pro or Max account, and paste the sk-ant-oat token it prints.](../../../assets/screenshots/claude-connect-dark.webp)

## What the plan covers

The plan runs dx's **Claude Code** mode, on these models:

| Model | Note |
| --- | --- |
| Claude Opus 5.5 | The default |
| Claude Sonnet 5.5 | |
| Claude Haiku 5.5 | |
| Claude Fable 5.2 | |
| Claude Fable 5.1 | |
| Claude Opus 5 | |
| Claude Sonnet 5 | |

Efforts are **Low Effort**, **Medium Effort**, **High Effort** (the
default), **Extra High Effort**, and **Max Effort**.

The plan doesn't cover dx's own modes (Low, Medium, High, Ultra) or raw
models, which run on your other Model Routing connections. Claude Code
models run only through a Claude Pro/Max connection, never through an API
key or a Custom URL.

## Connect the plan

1. Install [Claude Code](https://code.claude.com/docs/en/setup) on your
   computer and run `claude setup-token`.
2. Sign in with your Claude Pro or Max account in the browser window that
   opens, and approve access.
3. Copy the token it prints. It starts with `sk-ant-oat` and is valid for
   one year.
4. In dx, open **Personal Settings → Model Routing**, choose
   **Add → Claude Pro/Max**, paste the token, and choose **Connect
   Subscription**.

dx checks the token with Anthropic before saving it; if it's rejected, run
`claude setup-token` again. To swap tokens, choose **Replace Token**.

You can add more than one plan, named "Claude Pro/Max 2" and so on. With two
or more enabled plans the composer shows a plan picker, and a Thread stays
on the plan it started on.

## How dx protects the token

- dx stores the token encrypted. Settings shows only that a token is stored.
- dx refuses a plan token in any other connection, such as an Anthropic API
  key or a custom endpoint.
- In the Orb, the token reaches Claude Code on a file descriptor, after the
  command starts, so neither its environment nor a shell profile sees it.
- Before Claude Code starts, dx unsets `ANTHROPIC_*` and `CLAUDE_CODE_USE_*`
  variables and extra CA certificates. Command-line settings, which outrank
  a repository's `.claude` settings, pin Anthropic's API URL and blank the
  proxy variables. A repository's `.claude` settings or a workspace
  variable can't point Claude Code at another API URL or proxy, and a
  repository's `apiKeyHelper` can't replace your token.
- When Claude Code prints a secret environment variable that dx hides, dx
  redacts it from the transcript. Settings warns when a secret is too short
  to hide.

Commands in the Orb run as you, including a repository's setup and anything
a person you share the Thread with does there. Connect your plan only for
repositories you trust, and share a Claude Code Thread only with people you
would give your plan to.

Claude Code in dx counts against your plan's limits, the same as on your
computer; see [Claude Code usage limits](/docs/guides/claude-code-usage-limits/).

## Source

- Models and efforts:
  [`claude-code.ts`](https://github.com/dxcode-dev/dxcode/blob/main/packages/domain/src/settings/claude-code.ts),
  [`claude-code-mode-options.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/threads/claude-code-mode-options.ts)
- What the plan covers, and Claude Code models only through the plan:
  [`claude-code-connect.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/settings/model-routing/claude-code-connect.tsx),
  [`service.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/settings/model-routing/service.ts)
- Several plans and the plan picker:
  [`model-routing-settings.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/settings/model-routing/model-routing-settings.tsx),
  [`claude-code-mode.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/threads/claude-code-mode.tsx),
  [`claude-plan-pick.ts`](https://github.com/dxcode-dev/dxcode/blob/main/packages/domain/src/settings/claude-plan-pick.ts)
- Token check with Anthropic:
  [`claude-code-token.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/settings/model-routing/claude-code-token.ts)
- Encrypted storage:
  [`model-credential-encryption.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/settings/model-routing/model-credential-encryption.ts),
  [`service.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/settings/model-routing/service.ts)
- Token on a file descriptor, cleared variables, and pinned settings:
  [`workspace-run.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/claude-code/workspace-run.ts)
- Redaction and the short-secret warning:
  [`environment-variable-controls.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/settings/environment-variables/environment-variable-controls.tsx),
  [`stream.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/claude-code/stream.ts),
  [`environment-variables/sandbox.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/settings/environment-variables/sandbox.ts)
- Limits:
  [`claude-plan-usage.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/settings/model-routing/claude-plan-usage.tsx),
  [`plan.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/claude-code/plan.ts)
