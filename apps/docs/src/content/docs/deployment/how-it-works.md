---
title: How a self-hosted deploy works
description: What pnpm dx:deploy does, how to sign in to Cloudflare, and what pnpm dx:configure asks.
---

A self-hosted dx runs in your own Cloudflare account. One command,
`pnpm dx:deploy`, sets it up the first time and updates it later. This page
explains what that command does, which way to sign in to Cloudflare, and what
`pnpm dx:configure` asks you.

## What `pnpm dx:deploy` does

1. **Checks your tools.** It stops at once, in one line, if your Node.js or
   pnpm version isn't one the release supports.
2. **Asks about email and Portals first**, because they decide how it signs
   in to Cloudflare (see below).
3. **Signs in to Cloudflare** and checks that it can create what dx needs,
   before it asks for any other secret. A missing permission is named, not
   reported as a bare 403.
4. **Asks its other questions**: the address, the first administrator,
   sign-in methods, Orb providers, and optional integrations. See
   [Install and deploy](/docs/get-started/install/) for the full list.
5. **Shows a review** of everything it will deploy, with every secret
   redacted, and waits for you to approve it.
6. **Deploys** with Alchemy, which plans the change and then applies it.
7. **Checks the deployment** for health and readiness, then prints its URL and
   how to sign in.

The first deploy creates, in your Cloudflare account:

- the dx Worker, which serves the app and the API, with its Durable Objects;
- a D1 database and an R2 bucket for files and attachments;
- on an account with a workers.dev subdomain, a small Worker that forwards
  each Thread's workspace (its Orb) to dx, so a waking Orb reconnects fast;
- the deployment's own keys, such as the sign-in secret and the encryption key
  for stored settings;
- when you turn them on, a Turnstile widget for magic link, and a Portal
  Worker with its DNS record for Portals.

It leaves two files you need to keep: `deploy.selfhost.json`, which holds
only settings and no secrets, and, with password sign-in,
`.dx/secrets/selfhost-admin.txt` with the administrator's sign-in. Keep both
out of Git.

The deployment's state lives in Cloudflare, encrypted, not on your machine. So
you can run the next deploy from another checkout that has the same
`deploy.selfhost.json`, and a failed run can be rerun safely. Never delete that state to fix a failed run: see
[Upgrade and recovery](/docs/operations/upgrade-recovery/).

Secrets such as API keys are held in that state from the first deploy that
supplies them. Later deploys keep them, so you enter a key once and again only
to change it (`pnpm dx:deploy -- --rotate`).

To update dx, check out the new release and run `pnpm dx:deploy` again. It
reuses `deploy.selfhost.json` and the secrets it holds, and names any new
settings for `pnpm dx:configure` to ask about.

## API token or Alchemy OAuth

dx deploys with [Alchemy](https://alchemy.run), which signs in to Cloudflare
in one of two ways.

**Alchemy OAuth** is the default. The command opens Cloudflare in your browser,
you approve access, and that's all. There is no token to create, scope, or
store. Use it when you deploy by hand from your own computer.

**A Cloudflare API token** is a key you create in the Cloudflare dashboard with
exactly the permissions dx needs. Set it as `CLOUDFLARE_API_TOKEN` before you
run the command, or paste it when the command asks. You need one when:

- **You offer magic-link sign-in.** Its sign-in page is protected by a
  Turnstile widget, which OAuth can't create.
- **Nobody is at a browser**, such as a server, a script, or GitHub Actions.
  [Deploy from a fork](/docs/deployment/fork/) always uses a token.

Two other things work either way, with one extra step on OAuth:

- **Attachments** upload straight from the browser to R2. With a token, the
  deploy creates the small R2 key this needs. OAuth can't create keys, so the
  next deploy asks you once to create an R2 API token, and shows you how. On
  a new deployment that's the first deploy.
- **Portals** need zone and DNS access that an earlier OAuth sign-in may not
  have granted. The command tells you and offers to sign in again.

One thing only a token gives you: **Worker logs in bug reports.** With a
token, the deploy also creates a read-only key for the account's Worker
logs, so an in-app bug report can include them. With OAuth, bug
reports show Worker logs as unavailable.

A deployment remembers which way it was set up (`cloudflareAuth` in
`deploy.selfhost.json`), and later deploys sign in the same way. Turning on
magic link switches it to a token. Setting `CLOUDFLARE_API_TOKEN` on an OAuth
deployment changes only how that run signs in: it still asks for the R2 token
and still has no Worker logs. The token's exact permissions are listed in
[Deployment configuration](/docs/deployment/configuration/#cloudflare-authentication).
Never use your global API key.

## What `pnpm dx:configure` asks, and why

New releases add settings. `pnpm dx:configure` asks about them, so a feature
doesn't ship switched off just because nobody was asked. Each prompt's
default is the current value in `deploy.selfhost.json`, so Enter keeps it. It
also reads the live Worker to tell you whether each secret is set, never its
value, and points out any live value that differs from the file. When you're
done, it shows the same review as a deploy, and deploys once you approve.

By default it asks only about settings this deployment has never been asked
about, and about required secrets that aren't set. `-- --all` asks about every
setting. A plain `pnpm dx:deploy` names any settings you haven't been asked
about yet.

The settings come in groups:

| Group | What it asks | Why |
| --- | --- | --- |
| Sign-in | The administrator email, and the Google client secret when Google sign-in is on | Who can sign in, and how. Sign-in methods, the sender, and Portals have their own `pnpm dx:deploy` flags (`--sign-in`, `--email`, `--portals`), which the command names. |
| Model routing | Workers AI, GitHub Copilot, which API-key providers people can add, and custom model endpoints | Which models people can use, and through whom. |
| Orb providers | Whether to offer E2B, Cloudflare Containers, or Boat on your own account, and their keys | Threads without their own Orb provider run on, and bill, yours. |
| Source control | The GitHub App and Bitbucket OAuth | Private repositories and pull requests. |
| Plugins | Web search and speech, and optional deployment keys for them | Agent web search, and composer dictation. |
| Bug reports | Who reads every in-app bug report | So reports reach someone. |
| Observability | Cloudflare Worker traces | Traces record request URLs, so they're off unless you turn them on. |
| Network | Portals | Shown with the flag that changes them. |

With the GitHub App on, the command also checks the App's events and
permissions on GitHub. It prints exactly which ones are missing and where to
click to fix them.

To set values without prompts, for example from a script, see
[Change settings with `pnpm dx:configure`](/docs/deployment/configuration/#change-settings-with-pnpm-dxconfigure).
