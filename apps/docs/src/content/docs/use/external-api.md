---
title: External API
description: Let a script or service list, read, and create a dx workspace's Projects and Threads over HTTP with an External API App's client ID and secret.
ogImage: ../../../assets/screenshots/external-api-create-light.webp
sidebar:
  order: 4
---

The dx External API lets a script or service list, read, and create a
workspace's Projects and Threads without a person signing in. A workspace
admin creates an External API App in **_Workspace_ Settings → External API
Apps**, picks its scopes, and copies its client ID and secret. Requests then
authenticate with HTTP Basic.

![The Create Application dialog: the name northwind-deploy-bot, Access with Read projects, Read threads and Create threads checked and Create projects unchecked, and 60 requests per minute.](../../../assets/screenshots/external-api-create-light.webp)
![The Create Application dialog: the name northwind-deploy-bot, Access with Read projects, Read threads and Create threads checked and Create projects unchecked, and 60 requests per minute.](../../../assets/screenshots/external-api-create-dark.webp)

## Create an application

1. Open **_Workspace_ Settings → External API Apps** and choose **Create
   Application**. Only workspace admins see this section.
2. Enter a **Name**, choose its **Access**, and set **Requests per minute**
   (10 to 1,000; 60 by default).
3. Copy the client ID and secret. dx shows the secret once.

The app acts as the admin who created it: its Threads belong to that person
and use their model and Orb connections. If that person leaves the
workspace, the app stops working.

Its menu has **Edit**, **Rotate Secret**, **Disable** or **Enable**, **View
Audit**, and **Revoke**. A rotation can keep the old secret working for 5
minutes, 1 hour, or 24 hours, so you can swap it without downtime, or stop
it at once. Because the app acts as its creator, only the creator can
rotate its secret, add scopes, or enable it again. Other admins can rename
it, remove scopes, change its limit, disable it, or revoke it.

## Authenticate

Send the client ID and secret as HTTP Basic credentials on every request:

```sh
curl -u "$DX_CLIENT_ID:$DX_CLIENT_SECRET" https://dxcode.dev/v1/projects
```

Use your own deployment's address if you run dx yourself. A wrong, revoked,
or expired pair, a disabled app, or an app whose creator left the workspace
gets `401`.

## Scopes and endpoints

| Access | Scope | Endpoints |
| --- | --- | --- |
| Read projects | `projects:read` | `GET /v1/projects`, `GET /v1/projects/{projectId}` |
| Create projects | `projects:write` | `POST /v1/projects` |
| Read threads | `threads:read` | `GET /v1/threads`, `GET /v1/threads/{threadId}` |
| Create threads | `threads:write` | `POST /v1/threads` |

Any other path, or a scope the app lacks, gets `403`. List endpoints page
with `cursor` and `limit`. Responses are JSON: `{"status": "success", "data":
…}`, or `{"status": "error", "data": {"code", "message", "requestId"}}`.

A new Thread takes `projectId`, an optional `title`, and an `initialMessage`
with a `body`. Send a `threadId` with the initial message: `thr_` followed by
a new lowercase version 4 UUID you choose, so a retry can't start the Thread
twice:

```sh
curl -u "$DX_CLIENT_ID:$DX_CLIENT_SECRET" \
  -H 'content-type: application/json' \
  -d '{"projectId": "prj_…", "threadId": "thr_<new UUID>",
       "initialMessage": {"body": "Fix the failing test.", "attachments": []}}' \
  https://dxcode.dev/v1/threads
```

## Rate limit and audit

Each app has its own per-minute limit. Past it, requests get `429` with
`code` `RATE_LIMITED` and a `Retry-After` header in seconds. Each request the
app authenticates, allowed or refused by scope or rate limit, appears in
**View Audit**. Wrong secrets count against a separate limit of 10 a minute,
so they never use up the app's own limit.

## Source

- Applications, scopes, limits, and rotation:
  [`external-api-application.ts`](https://github.com/dxcode-dev/dxcode/blob/main/packages/domain/src/settings/external-api-application.ts),
  [`external-api-applications-settings.tsx`](https://github.com/dxcode-dev/dxcode/blob/main/apps/web/src/features/settings/applications/external-api-applications-settings.tsx)
- Authentication, acting as the creator, rate limit, and audit:
  [`authenticate-application.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/auth/authenticate-application.ts),
  [`authenticate.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/auth/authenticate.ts),
  [`authorize-api-token-scope.ts`](https://github.com/dxcode-dev/dxcode/blob/main/apps/core/src/auth/authorize-api-token-scope.ts)
- Request bodies:
  [`create-thread.ts`](https://github.com/dxcode-dev/dxcode/blob/main/packages/api/src/threads/create-thread.ts),
  [`create-project.ts`](https://github.com/dxcode-dev/dxcode/blob/main/packages/api/src/projects/create-project.ts)
