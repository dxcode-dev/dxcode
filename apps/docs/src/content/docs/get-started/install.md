---
title: Install and deploy
description: Self-host dx with one setup wizard, pnpm dx:deploy, which signs in to Cloudflare, asks for your settings, and deploys and checks the result.
ogImage: ../../../assets/screenshots/password-sign-in-light.webp
sidebar:
  order: 2
---

To self-host dx, run `pnpm dx:deploy` from a release checkout. The wizard
signs in to Cloudflare, asks for your domain, administrator, sign-in methods,
Orb providers, and integrations, then deploys and checks the result. It
prints the URL and administrator email when health checks pass, and you
sign in there.

![The dx sign-in page of a deployment with password sign-in and open sign-up: Sign in to dx, with Email and Password fields, a Sign in button, and a Sign up link.](../../../assets/screenshots/password-sign-in-light.webp)
![The dx sign-in page of a deployment with password sign-in and open sign-up: Sign in to dx, with Email and Password fields, a Sign in button, and a Sign up link.](../../../assets/screenshots/password-sign-in-dark.webp)

This deployment has open sign-up; with the default `invite` admission there
is no **Sign up** link.

The installer downloads the release's Linux x64 `dxd` asset and verifies its
SHA-256 checksum before changing anything. To use a local binary, run
`pnpm deploy:selfhost:dxd` and set `dxdBinary` in `deploy.selfhost.json` to
the path it prints.

## Run the setup wizard

From the repository root:

```sh
corepack enable          # runs the pnpm version package.json names
node deploy/selfhost/toolchain.mjs
pnpm install --frozen-lockfile
pnpm dx:deploy
```

The toolchain check names, in one line, any Node.js or pnpm version the
release doesn't support. Never regenerate `pnpm-lock.yaml` to get past a
failing frozen install; see
[Deploy from a fork](/docs/deployment/fork/#if-pnpm-install-fails).

A new install asks, in this order:

1. **Email.** Whether dx sends email from your domain, and whether it offers
   magic-link sign-in. One sender serves magic links, verified password
   sign-up, and notification emails such as mentions. Sending needs a custom
   domain and Cloudflare Email Sending on the sender domain. Magic link also
   needs a Cloudflare API token for its Turnstile widget; notification email
   alone works with browser authorization. Without a sender, mentions show
   in the app only.
2. **Cloudflare.** Authorize in a browser, or enter the account ID and API
   token when you chose magic link. Before the browser sign-in, the wizard asks
   whether to enable Portals, which need a Cloudflare zone of their own on a
   domain separate from the app's. Then it asks for the sender address, when
   sending email.
3. **Address.** A deployment name (`my-dx` by default), then a `workers.dev`
   address or a custom domain and its Cloudflare zone, then the Portal
   domain when Portals are on.
4. **Administrator** email.
5. **Sign-in.** Email and password, and Google (magic link was answered in
   step 1). For Google, create an OAuth client with the redirect URI the
   wizard prints, then enter its client ID and hidden secret.
6. **Admission.** Who can create an account: `open`, `waitlist`, or `invite`
   (the default). Public password sign-up needs email sending. Optionally
   limit accounts to listed email domains and link Terms of Service and
   Privacy Policy pages.
7. **Administrator password**, twice, when the deployment offers email and
   password: 8 to 128 characters, or empty to generate one.
8. **Orb providers on the deployment's own account:** E2B and Cloudflare
   Containers, each defaulting to no. E2B asks for an API key, and the deploy
   builds its `a1.tiny`, `a1.small`, and `a1.medium` templates. Containers
   needs the Workers Paid plan and Docker on this machine.
9. **Source integrations:** a GitHub App and Bitbucket OAuth. Public Git
   repositories work without them.
10. **Plugins:** Web search (with an optional deployment Exa key) and Speech
    for dictation (with an optional deployment Sarvam key).
11. **Models:** GitHub Copilot sign-in, Workers AI (on by default),
    Cloudflare Worker traces, and whether to limit the API-key model
    providers people can add.
12. **R2 API token**, when you deployed with browser login. Attachments
    upload straight to R2, so the wizard prints how to create one.
13. **Remaining settings:** the custom model endpoint allowlist, Boat on
    the deployment's account with its API key, and bug report readers and
    sharing.
14. **Review** the redacted configuration and approve the apply.

Without a deployment-offered Orb provider, people connect their own in
**Settings → Orb Providers**. Change settings later with
`pnpm dx:configure`.

For magic-link sign-in, prepare a Cloudflare API token before you start. It
needs account Edit access for Workers Scripts, D1, Workers R2 Storage,
Secrets Store, Turnstile, Email Sending, and Account API Tokens, plus zone
Read and Workers Routes Edit for the selected zone. Email Sending must be on
for the exact sender domain; Email Routing isn't needed. See
[sign-in](/docs/deployment/authentication/) and
[Cloudflare authentication](/docs/deployment/configuration/#cloudflare-authentication).
Prepare these too if you'll enable them:

- [GitHub App JSON](/docs/deployment/github-source/)
- [Bitbucket OAuth JSON](/docs/deployment/bitbucket-source/)
- [GitHub Copilot OAuth client ID](/docs/deployment/github-copilot/)

The installer checks Cloudflare capabilities before asking for provider
secrets, and a denied request names the missing permission.

## After the deploy

Once health and readiness checks pass, the command prints the URL, the login
email, and the sign-in methods. With password sign-in it also prints the
credential-file path and the reset command (`pnpm dx:deploy --
--reset-admin`), never the password. The ignored
`.dx/secrets/selfhost-admin.txt`, created with mode `0600`, holds the URL,
email, and password. Without password sign-in, sign in with a magic link or
Google as the administrator email.

Account creation is invite-only by default: only the administrator and
people with a workspace invite link can create accounts. See
[sign-in](/docs/deployment/authentication/) for the other policies.

## Use noninteractive mode

Automation uses the same runner and Alchemy plan and apply as the wizard.
Create `deploy.selfhost.json`, provide secrets as environment variables,
then run:

```sh
DX_DEPLOY_APPROVE=1 \
  node scripts/run-alchemy-deployment.mjs deploy selfhost
```

| Variable | When the first deploy needs it |
| --- | --- |
| `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` | Unless an Alchemy browser login profile named `dx-selfhost` exists |
| `DX_R2_ACCESS_KEY_ID` and `DX_R2_SECRET_ACCESS_KEY` | With the browser login profile instead of an API token |
| `DX_ADMIN_PASSWORD` | `signIn.providers` includes `email-password` |
| `DX_GOOGLE_CLIENT_SECRET` | `signIn.providers` includes `google` |
| `E2B_API_KEY` | `orbProviders` includes `e2b` (the default) |
| `DX_INTEGRATION_GITHUB_APP`, `DX_INTEGRATION_BITBUCKET_OAUTH`, `SARVAM_API_KEY`, `EXA_API_KEY`, `BOAT_API_KEY` | The matching name (`github`, `bitbucket`, `sarvam`, `exa`, `boat`) is in `integrations` |
| `DX_BUG_REPORT_DESTINATION_KEY` | `bugReportForwarding` is in `integrations` (which also needs `bugReportDestination` in the config) |
| `DX_BUG_REPORT_INTAKE_SECRET` | `bugReportIntake` is in `integrations` |

After verification, the runner writes the same mode-`0600` credential file.
Never commit `deploy.selfhost.json`, deployment state, generated
credentials, administrator passwords, API tokens, or provider keys.

Continue to [your first project and Thread](/docs/get-started/first-project/).
