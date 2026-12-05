---
title: Deployment configuration
description: Choose an origin, authenticate to Cloudflare, configure sign-in, and review deployment behavior.
---

## Origin

Use a `workers.dev` address for the shortest setup. Cloudflare must have a
Workers subdomain for the account. Use a custom domain when you control a zone
in the same account.

Authentication callbacks and workload identity use the application origin.
Changing it after deployment requires an upgrade.

## Cloudflare authentication

The wizard uses Alchemy browser authorization by default. Alchemy and Wrangler
have separate OAuth clients and token stores, so a Wrangler login is not used.
API tokens support headless machines.

Magic-link sign-in requires API-token mode: Alchemy OAuth cannot manage the
Turnstile widget that protects it. A sender used only for notification email
(`authEmailFrom` without magic link) works with Alchemy OAuth, because the
Email Sending binding is part of the Worker deployment. The deployment records
its choice as `cloudflareAuth`.

For API-token mode, use a narrowly scoped token for the target account and zone.
The complete permission set for a custom-domain deployment that offers magic
link is:

| Scope | Permission | Access |
| --- | --- | --- |
| Account | Workers Scripts | Edit |
| Account | D1 | Edit |
| Account | Workers R2 Storage | Edit |
| Account | Secrets Store | Edit |
| Account | Turnstile | Edit |
| Account | Email Sending | Edit |
| Account | Account API Tokens | Edit |
| Zone | Zone | Read |
| Zone | Workers Routes | Edit |

Scope the account permissions to the deployment account and the zone
permissions to the custom-domain zone. Durable Objects, Worker secrets, Workers
AI bindings, and Email Sending bindings are part of the Worker deployment and
do not require additional token permissions. A deployment without magic link
does not need Turnstile, and one without `authEmailFrom` does not need Email
Sending. A deployment without
a custom domain does not need Zone or Workers Routes. A deployment with
`portalDomain` also needs Zone Read, Workers Routes Edit, and DNS Edit on the
Portal zone.

Account API Tokens lets the deployment create one more token: object read
and write on its own storage bucket and nothing else. dx signs short-lived
storage URLs with it, so browsers upload message attachments straight to R2
and the agent's Orb downloads them from R2 without passing through the Worker.
Removing the deployment deletes that token. Alchemy OAuth cannot create
tokens, so with it the next deploy asks you once to create an R2 API token
(Object Read & Write) and shows the steps. On a new deployment that's the
first deploy, before dx's bucket exists, so give the token all buckets.
Afterwards you can rerun with `--rotate` and enter one scoped to dx's bucket
only. Attachments then upload
straight to R2 the same way. `DX_R2_ACCESS_KEY_ID` and
`DX_R2_SECRET_ACCESS_KEY` answer that prompt in automation, and
`pnpm dx:deploy -- --rotate` asks for a new token.

Do not use a global API key. Keep account IDs and tokens out of committed config.

## Sign-in

Sign-in methods (magic link, email and password, Google), who may create an
account, allowed email domains, and the sign-in email sender are covered in
[sign-in and authentication](/docs/deployment/authentication/).

## Orb providers

Each Thread's workspace (its Orb) runs on an Orb provider. A deployment needs
none of its own: people and workspaces connect their own provider accounts in
Settings → Orb Providers, and dx prepares each account before its sizes show
in the Orb picker. For E2B that means an API key, and dx builds its Orb
templates in that E2B team.

A deployment may also offer providers on its own account, which it then pays
for. `orbProviders` in `deploy.selfhost.json` records them, and `[]` offers
none. A file without it means `["e2b"]`.

- `e2b` needs an E2B API key. The deploy builds immutable templates for every
  profile. See [E2B profiles](/docs/deployment/e2b-profiles/).
- `cloudflare` (Cloudflare Containers) needs no key. Containers run and are
  billed in the deployment's Cloudflare account, which needs the Workers Paid
  plan. The deploying machine needs a running Docker daemon with Buildx to
  build the Orb image and push it to the account registry; the deploy checks
  both before it changes anything, and keeps the registry login out of your
  OS keychain. With API-token
  authentication, the token must also manage Durable Objects and Containers.
  Sizes are `cf.standard-1` through `cf.standard-4`.

The wizard asks which providers to offer on first deploy; each defaults to
no. To add Containers
to an existing deployment, set `"orbProviders": ["e2b", "cloudflare"]` and rerun
`pnpm dx:deploy`.

## `deploy.selfhost.json`

The wizard writes this nonsecret JSON file:

```json
{
  "version": 1,
  "name": "my-dx",
  "cloudflareAccountId": "0123456789abcdef0123456789abcdef",
  "adminEmail": "me@example.com",
  "domain": "dx.example.com",
  "zone": "example.com",
  "portalDomain": "example-portals.dev",
  "authEmailFrom": "sign-in@mail.example.com",
  "signIn": {
    "providers": ["magic-link", "google"],
    "admission": "waitlist",
    "allowedEmailDomains": ["example.com"],
    "googleClientId": "1234567890-abc.apps.googleusercontent.com",
    "termsUrl": "https://example.com/terms",
    "privacyUrl": "https://example.com/privacy"
  },
  "workersAi": true,
  "workerTraces": false,
  "spaces": false,
  "pluginObjects": false,
  "githubCopilotClientId": "optional-oauth-app-client-id",
  "modelDeploymentProviders": "optional,comma-separated,ids",
  "modelEndpointAllowlist": "optional,comma-separated,origins",
  "notificationLimits": "{\"urgentPerHour\":5}",
  "pluginGuards": "{\"timers.perInstall\":1024}",
  "dxdBinary": ".dx/release/dxd-linux-x64",
  "integrations": ["github", "bitbucket", "sarvam", "boat"],
  "bugReportReaders": ["product@example.com"],
  "orbProviders": ["e2b"]
}
```

`version`, `cloudflareAccountId`, `domain`, `zone`, and every optional field may
be omitted. `modelDeploymentProviders` limits which providers people can add an
API key for in Settings → Model Routing → Add → API key. Omit it to offer every
catalog provider, list provider IDs such as `"anthropic,openai"` to offer only
those, or set `"none"` to offer none. `notificationLimits` is JSON with any of
`urgentPerHour`, `pluginAlertsPerHour`, `phoneTestsPerDay`, and
`phoneTestIntervalSeconds`: the deployment's limits on phone calls and plugin
alerts. A workspace's admins can set their own in Settings → Notifications;
omit it to keep dx's defaults (10, 30, 5, and 60). `pluginGuards` is JSON with any of `timers.perInstall`, `timers.perObject`, `timers.failedKept`, `timers.maxAheadDays`, `objects.instancesPerInstall`, and `timers.giveUpMinutes`: numbers that guard against a plugin's mistake, such as how many timers one install or one object instance may hold; a refusal names the one to raise. Omit it to keep dx's defaults (256, 64, 64, 30, 10,000, and 60). `domain` and `zone` must appear together. Without them, the deploy
uses the account's `workers.dev` subdomain. `dxdBinary` selects the checked local
fallback instead of downloading the release asset.

A deploy also downloads the release's runner assets (dxd for Apple silicon
Macs and Linux arm64, and the Mac Desktop's voxl and launcher), checks each
SHA-256 that `deploy/RELEASE.json` records, and serves them at `/runner/`, so
people can pair their own Mac or Linux machine as a runner (beta). A release
that publishes no runner assets deploys without them, and so does a deploy
with `dxdBinary` set.

The `boat` integration offers Boat Orbs on the deployment's own Boat account:
Threads without their own Boat connection run on, and bill, its key. Boat
is in beta, so each person turns on **Boat Orbs** in **Personal Settings →
Experimental Features** to see and use it.
`bugReportReaders` lists the verified emails that may read every in-app bug
report; `DX_BUG_REPORT_READERS` (comma-separated) overrides it for one deploy.
The deployment's administrators read every report too. Without either, nobody
but each report's sender can.

`deploymentAdminEmails` lists the emails of the deployment's administrators;
`DX_DEPLOYMENT_ADMIN_EMAILS` (comma-separated) overrides it for one deploy. A
signed-in person whose verified email is on it is a deployment administrator,
the only person allowed through `/v1/deployment-admin`. Without it, the
deployment has no administrators.

`authEmailFrom` must be an address inside `zone`. In `signIn`, `providers`
lists each method once; `admission` defaults to `invite`; `googleClientId` is
required with, and only with, `google`; `termsUrl` and `privacyUrl` must be
https URLs.

A file without `signIn` keeps its earlier behavior. With `authEmailFrom`, it
means magic link with `waitlist` admission. Without it, it means email and
password with `invite` admission. In such a file, `allowSignup: true`
without `authEmailFrom` fails validation, because public password sign-up now
verifies each address by email; see [upgrade and
recovery](/docs/operations/upgrade-recovery/#sign-in-configuration).

`workerTraces` turns on Cloudflare Workers traces for the dx Worker. Logs are
always on. Traces record request URLs and Durable Object names, so they default
to off. They also carry dx's spans, which hold route templates, IDs, and
counts, and the agent's model, token usage, and tool names, but not prompts,
answers, or tool arguments and results. The wizard asks on first deploy, and
asks once when upgrading a deployment whose file has no `workerTraces` key.
The answer is saved in this file, so later reruns do not ask again. Edit the
value and rerun `pnpm dx:deploy` to change it.

`spaces: false` turns Spaces off. Spaces are on when the key is absent or
`true`, which is the default. With Spaces off:

- The app shows no Spaces section, no New Space or Discover Spaces button, and
  no Space coordinator row in Settings → Models.
- Core answers every `/v1/spaces` route and the Space model setting with
  `404 SPACES_UNAVAILABLE`.
- A Space's own Thread answers `404 THREAD_NOT_FOUND` on every Thread route,
  including its messages, comments, and agent. Its schedules are skipped, its
  GitHub events are not delivered, and no status lines or reports go to it.
- Threads a Space started list in the sidebar like any other Thread, and their
  prompts no longer ask them to report to the Space.

Turning Spaces off deletes nothing. Set `spaces` back to `true` (or remove the
key) and redeploy, and every Space returns with its posts, comments, members,
and threads. The wizard asks about Spaces on first deploy, and `pnpm
dx:configure` asks once on an existing deployment. Staging and previews take
the `DX_DEPLOYMENT_SPACES` variable (`true` or `false`) instead.

`pluginObjects: false` turns plugin objects off: an installed app's own SQL
storage per named instance, with its timers. They are on when the key is absent
or `true`, which is the default. It is the way back without a release: with
plugin objects off, an app that declares objects can't be installed or updated
to such a version, its functions' calls to its objects answer `unavailable`,
and its objects' timers wait. Nothing is deleted. Set it back to `true` (or
remove the key) and redeploy, and every instance resumes with its data, and
timers that came due while off fire. `DX_PLUGIN_OBJECTS=off` in the deploy's
environment does the same for one deploy (staging and production take it as
a repository variable); any other value of `DX_PLUGIN_OBJECTS` fails the
deploy, so a typo never leaves objects on.

`portalDomain` turns on Portals: a web app running in a Thread's workspace is
served at `https://t-<thread>-p<port>.<portalDomain>/` behind dx sign-in. It
names the apex of a separate, active Cloudflare zone in the same account, on a
registrable domain other than the app's: with the app at `dx.example.com`,
`example-portals.dev` works but `example.com` and `portals.example.com` do
not, and no `workers.dev` name does. A same-site Portal could set cookies the
app reads. The wizard asks whether to enable Portals and offers the account's
eligible zones; `pnpm dx:deploy -- --portals` changes the choice later. The
deploy adds a Worker route and a proxied wildcard DNS record on that zone,
after checking that the credential holds Zone Read, DNS Edit, and Workers
Routes Edit on it. Remove the key and rerun `pnpm dx:deploy` to turn Portals
off.

Wizard and noninteractive runs produce the same fail-closed plan. Same-version
reruns reuse unchanged resources and do not require the administrator password.
Secrets are supplied through hidden prompts or these environment variables.
Each one is needed on the first deploy that uses it; Alchemy retains it
afterwards.

| Variable | Needed when |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | API-token mode, including any deployment with `authEmailFrom` |
| `DX_ADMIN_PASSWORD` | `signIn.providers` includes `email-password` |
| `DX_GOOGLE_CLIENT_SECRET` | `signIn.providers` includes `google` |
| `E2B_API_KEY` | `orbProviders` includes `e2b` |
| `DX_INTEGRATION_GITHUB_APP` | `integrations` includes `github` |
| `DX_INTEGRATION_BITBUCKET_OAUTH` | `integrations` includes `bitbucket` |
| `SARVAM_API_KEY` | `integrations` includes `sarvam` |
| `EXA_API_KEY` | `integrations` includes `exa` |
| `BOAT_API_KEY` | `integrations` includes `boat` |

With password sign-in, the first wizard run asks for a hidden administrator
password and confirmation. An empty first response generates one. A
successful deploy stores the URL, email, and password in ignored
`.dx/secrets/selfhost-admin.txt` with mode `0600`. Use
`pnpm dx:deploy -- --reset-admin` to replace the password explicitly.

The GitHub App and Bitbucket consumer values are strict JSON secrets supplied
through hidden prompts or environment variables. See [GitHub source
access](/docs/deployment/github-source/) and [Bitbucket source
access](/docs/deployment/bitbucket-source/) for their exact schemas. The Copilot
value is the client ID of an operator-owned GitHub OAuth App; see [GitHub
Copilot](/docs/deployment/github-copilot/).

## Change settings with `pnpm dx:configure`

`pnpm dx:configure` walks every setting the release knows about, group by
group: sign-in, features (Spaces), model routing, Orb providers, source
control, plugins, bug reports, observability, and network. Each prompt shows the current value from
`deploy.selfhost.json` as its default, and Enter keeps it. The command also
reads the live Worker's bindings, so it can tell you whether a secret is set.
It never prints a secret: it shows `set` or `not set`, and you keep the secret
or type a new one at a hidden prompt. After the review, it deploys.

By default it asks only about settings this deployment has never been asked,
plus required secrets that aren't set. `-- --all` asks every setting. The
config records what was asked in `configuredSettings`, and a plain
`pnpm dx:deploy` names any newer settings. Sign-in, the sender, Portals, and
the dx Mail are changed with their own `pnpm dx:deploy` flags
(`--sign-in`, `--email`, `--portals`, `--mail`), and the command names the
flag for each.

To configure without prompts:

```sh
DX_DEPLOY_APPROVE=1 BOAT_API_KEY=… pnpm dx:configure -- --non-interactive --file settings.json
```

`settings.json` maps setting IDs to values, such as
`{"spaces": false, "boat": true, "bugReportReaders": ["product@example.com"]}`. Each value
must have its setting's type: `true` or `false`, a string, or an array of
strings. Secrets come only from their environment variables. The command
writes `deploy.selfhost.json` only after a successful deploy, so the file
always describes what is live.

With the `github` integration, the command checks the App's subscribed events
and repository permissions against what dx needs, then names exactly what to
change on the App's **Permissions & events** page. When you supply the App's
JSON, it signs in as the App and never prints the key; if GitHub refuses the
key, it says so and reads the App's public page instead. Otherwise it asks for
the App's slug (the name in `github.com/apps/<slug>`) and reads the public
page, which needs no key; a private App is checked with its JSON.
## Bug report forwarding

Every in-app bug report is kept by the deployment it was sent from. Your
deployment shares nothing with any other unless you turn on sharing with
`pnpm dx:configure` (the **Bug reports** group), or in `deploy.selfhost.json`:

```json
{
  "integrations": ["bugReportForwarding"],
  "bugReportDestination": "https://reports.example.com"
}
```

The first deploy with it also needs `DX_BUG_REPORT_DESTINATION_KEY`, the
intake key that deployment issued yours; the deployment holds it after that.
Report Bug then names the central deployment before sending, and Core sends it
a copy of each report it keeps. The copy has no reporter ID and no email
addresses or user IDs, and secrets are redacted. If the central deployment is
unreachable, Core retries for 24 hours; the report stays kept on your
deployment either way. To stop sharing, turn `bugReportForwarding` off and
deploy again.

To receive reports from other deployments, turn on `bugReportIntake` and give
its first deploy the secret `DX_BUG_REPORT_INTAKE_SECRET`. Received reports
appear in All Bug Reports for your `bugReportReaders`, labelled with the
sender's name. Each sender gets its own key, derived from your secret and that
name (lowercase letters, digits, and hyphens):

```sh
SENDER=acme
echo "dxbr_$SENDER.$(printf "dx-bug-report-sender:$SENDER" \
  | openssl dgst -sha256 -hmac "$DX_BUG_REPORT_INTAKE_SECRET" -binary \
  | openssl base64 -A | tr '+/' '-_' | tr -d '=')"
```

Rotating the secret revokes every key. Each sender may send 60 reports an hour.

## Feedback Widget hosts

The [Feedback Widget](/docs/use/feedback-widget/) can run on dx
itself, sending feedback about dx to a project on any dx host. The app's
Content-Security-Policy allows its own widgets. To allow widgets from other dx
hosts, such as the dx where your team keeps its own project, set
`DX_DEPLOYMENT_FEEDBACK_WIDGET_ORIGINS` to their https origins, comma-separated,
when you deploy:

```sh
DX_DEPLOYMENT_FEEDBACK_WIDGET_ORIGINS=https://dx.example.com
```

Each origin is added to the app's `script-src` and `frame-src`. Up to 10 are
allowed.

## dx Mail domain

The dx Mail gives each person an address, `username@<mail domain>`, that
they and their agents share (beta; each person turns it on in Settings →
Experimental Features).

On a self-host, `pnpm dx:deploy` asks whether to enable it when it creates a
deployment, and `pnpm dx:deploy -- --mail` turns it on, moves it to another
domain, or turns it off later. It lists the account's active zones, notes
which already handle mail, shows what you take on, finds the zone's ID itself,
and checks your Cloudflare credential before deploying. The choice is saved as
`mailDomain` in `deploy.selfhost.json`, so later deploys keep it. With
Alchemy's browser login, the wizard asks you to sign in again with mail access
(Zone Read, DNS, Zone Settings, Email Routing Rules, and Email Sending). A
deployment first deployed with `DX_DEPLOYMENT_MAIL_DOMAIN` saves that domain
on its next `pnpm dx:deploy`.

A hosted deployment sets the domain when it deploys; the zone ID is
optional, since the deploy finds it from the domain:

```sh
DX_DEPLOYMENT_MAIL_DOMAIN=mail-example.dev
# DX_DEPLOYMENT_MAIL_ZONE_ID=<that zone's ID>  (optional)
```

The mail domain must be an active zone's own domain in the same account:
Cloudflare's catch-all, which gives dx every address on it, works only on a
zone's own domain, not on a subdomain such as `mail.example.com`. The
credential needs Zone Read, DNS Edit, Zone Settings Edit, Email Routing Rules
Edit, and Email Sending Edit on that zone. The deploy turns on Email Routing
with a catch-all to dx, onboards the domain to Email Sending, and publishes
its DMARC record.

A deploy without the mail domain never removes a stage's mail setup by
accident: it stops and asks you to turn mail off on purpose, with
`pnpm dx:deploy -- --mail` (or `DX_DEPLOYMENT_MAIL_OFF=1` for a hosted
deployment).

Any zone apex works, including your app's own domain or one it lives under,
and the deploy summary lists what you take on:

- **Only dx receives mail there.** Every address on the domain goes to dx, so
  any other mailbox or forwarding on it stops working, and people can pick
  usernames such as `sales` or `support`.
- **Its reputation is shared.** People send email from their Mail as that
  domain, so spam complaints or abuse lower its standing with mail providers
  for every message sent from it, the app's own sign-in email included when
  the app lives on or under it.
- **DMARC becomes strict.** dx publishes `p=reject` for the domain and its
  subdomains, replacing any record there, so other services that send as it
  without their own aligned DKIM signature are rejected.
- **Turning mail off later** removes Email Routing and Email Sending from the
  zone. It keeps the DMARC record, as does destroying the deployment: delete
  it yourself before another service sends as the domain.

A domain used for nothing else, such as a second inexpensive domain kept for
mail, avoids all of these.

## Cost review and cancellation

Review every resource before apply. Costs depend on provider plans and usage.

Cancel before apply to leave resources unchanged. After a failed apply, re-run
the same version. Use destroy only to remove the deployment.
