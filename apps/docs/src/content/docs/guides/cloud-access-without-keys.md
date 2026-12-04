---
title: Give Claude Code AWS or Google Cloud access without keys
description: Let a coding agent in dx read cloud logs or call cloud APIs with short-lived OIDC credentials. No access key is stored in dx; a cloud admin trusts dx once, and you choose which Threads get in.
ogImage: ../../../assets/screenshots/oidc-claims-light.webp
---

To let Claude Code or the dx agent use AWS, Google Cloud, Azure, or another
service from a dx Thread, connect it through OIDC workload identity instead of
saving an access key. Each Thread asks dx for a short-lived token that names its
workspace, Project, user, and Thread. Your cloud trusts dx's token issuer and
swaps the token for temporary credentials limited to one role. Ask the agent to
"connect this Thread to our AWS logs" and it walks you through the rest.

![The agent's answer in a Thread after the workload identity claims check: a table of the token's claims (issuer, audience, workspace, Project, Thread, user, token use, runtime assurance), then AWS sub patterns for a workspace and for one user in it.](../../../assets/screenshots/oidc-claims-light.webp)
![The agent's answer in a Thread after the workload identity claims check: a table of the token's claims (issuer, audience, workspace, Project, Thread, user, token use, runtime assurance), then AWS sub patterns for a workspace and for one user in it.](../../../assets/screenshots/oidc-claims-dark.webp)

## How it works

```text
agent in the Orb ── dxd id-token ──▶ dx signs a token (60 s to 1 h)
        │
        └── token ──▶ cloud STS checks dx's public keys, the issuer,
                      the audience, and your claim conditions
                      ──▶ temporary credentials for one role
```

- **No stored key.** Nothing long-lived sits in dx, the Orb, or the
  repository. Credentials from the exchange last up to an hour.
- **dx fills in the claims.** At every mint, dx checks that the Thread is
  active and its user is still in the workspace. Someone you remove gets no
  new tokens.
- **Your cloud logs which Thread acted.** On AWS, each session is named after
  the Thread, so CloudTrail shows it.

## Before you start

- A dx Project that belongs to a workspace, if you want to scope access by
  workspace. Personal Projects work too, scoped by user and Project.
- Someone with admin rights in the cloud account to run the one-time setup.
  AWS CloudShell or Google Cloud Shell in the browser is enough.

## Connect a Thread

1. **Ask the agent.** For example: "Connect this Project to read CloudWatch
   logs in our staging AWS account." Both Claude Code and the dx agent have a
   built-in skill for this.
2. **Agree on the scope.** The agent asks four things and proposes an answer
   for each: which cloud, account, and resources; the narrowest access that
   does the job; which dx Threads may use it; and who runs the setup.
3. **Run the setup.** The agent fills in the exact commands from this Thread's
   own token. Your cloud admin runs them once.
4. **Verify.** The agent proves from the Thread that the exchange works, that
   an allowed call succeeds, and that a call outside the grant is denied.
5. **Save the connection.** Add the role or provider IDs it names, such as
   `OIDC_AWS_ROLE_ARN`, `OIDC_AWS_AUDIENCE`, and `OIDC_AWS_REGION`, in
   **Settings → Secrets & Env Vars** at workspace or Project scope. They are
   identifiers, not secrets. Later Threads find them and connect without
   asking again.

After that the agent uses the cloud's normal CLI or SDK. On AWS, a profile's
`credential_process` mints a fresh token on each call and writes nothing to
disk.

## Choose which Threads get in

The claim conditions in your cloud decide who gets credentials. Any Thread can
request any audience, so the audience only names the receiving service.

| Scope | Who gets credentials |
| --- | --- |
| Workspace | Every Thread in one dx workspace |
| Workspace and user | One person's Threads in that workspace |
| Project | Threads in one dx Project |
| Thread | A single Thread |

Pick the narrowest role that does the job, such as read-only logs. Code running
in a trusted Thread can use that access, and the Orb can reach the internet, so
anything the role can read can leave it.

## Supported providers

| Provider | How it trusts dx |
| --- | --- |
| AWS | An IAM OIDC identity provider and a role for `sts:AssumeRoleWithWebIdentity`, scoped by a `sub` pattern |
| Google Cloud | A Workload Identity Federation pool and OIDC provider, with grants to a `principalSet`; no service account key |
| Azure | A federated credential on an app registration or managed identity. Entra matches `sub` exactly and dx's `sub` is per Thread, so each credential admits one Thread |
| Anything else | Any service that verifies OIDC tokens against dx's public keys, such as HashiCorp Vault or your own API |

If a connection someone else built rejects a Thread, ask the agent to diagnose
it. It compares the Thread's claims with the cloud's configuration and names
the setting that turned the token away, often a condition written for another
workspace or Project.
