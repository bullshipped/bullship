---
title: API tokens
description: Tokens for scripts, CI and AI agents, with a role, an expiry and an activity trail.
---

Scripts, CI and AI agents use API tokens instead of a person's password. Create one in
**Settings › API tokens**, then send it as a bearer token to any `/api` route its role allows:

```sh
curl -H "Authorization: Bearer bsk_…" https://bullship.example.com/api/connections
```

The token is shown once, when you make it. Bullship stores only its SHA-256 hash, in `auth.db`.

## What a token can do

A token is a **viewer** or an **operator**, never an admin. Connections, alert destinations,
settings and people stay with people who are signed in, and a token can't make or revoke tokens.

- Everyone makes their own tokens, at most their own role.
- A token never acts above its owner's current role: demoting someone demotes their tokens, and
  removing them revokes their tokens.
- Admins see everyone's tokens and can make **service tokens**, which belong to the instance
  rather than to a person.
- An operator token deletes only with **Can delete** on, which is off for new tokens. Without
  it, removing jobs or schedulers and cleaning, draining or obliterating queues answer `403`
  (`{"error":"This token can’t delete. …"}`), and MCP doesn't offer `remove_jobs`. Tokens made
  before the option existed keep deleting, as they always could.
- Tokens expire after 30, 90 or 365 days, or never.

Every change a token makes is in **Settings › Activity**, as "Ada via token “ci”".

A token that is wrong, expired or revoked answers `401`; a token below the role a route needs
answers `403`:

```sh
curl -H "Authorization: Bearer bsk_nope" https://bullship.example.com/api/connections
# {"error":"This API token is wrong, expired or revoked"}
```

## A token from the environment

A script or an AI agent that sets Bullship up can have a token from the first start, before
anyone signs in. Set `BULLSHIP_API_TOKEN` to `bsk_` and 32 to 96 random letters or digits, and
`BULLSHIP_API_TOKEN_ROLE` to `viewer` (the default) or `operator`:

```sh
docker run -p 3200:3200 -v bullship-data:/data -e REDIS_URL=redis://your-redis:6379 \
  -e BULLSHIP_API_TOKEN=bsk_$(openssl rand -hex 24) -e BULLSHIP_API_TOKEN_ROLE=operator \
  ghcr.io/bullshipped/bullship
```

It is a service token that lives only in the environment: it isn't listed in **Settings › API
tokens**, it can't delete, and its changes show in **Settings › Activity** as
"Token “BULLSHIP_API_TOKEN”". To revoke it, change or remove it and restart Bullship.

## Examples

Read the queue list of the connection `production` as JSON, with a viewer token:

```sh
curl -H "Authorization: Bearer $BULLSHIP_TOKEN" \
  https://bullship.example.com/api/c/production/queues
```

Retry the failed jobs in the `email` queue from CI, with an operator token (up to 1,000 a call,
like the app's bulk actions):

```sh
curl -X POST -H "Authorization: Bearer $BULLSHIP_TOKEN" \
  "https://bullship.example.com/api/c/production/queues/email/bulk/retry?state=failed"
```

The answer says how many jobs `moved` and how many are `remaining`. To retry every failed job,
send `{"all": true}`: each call moves them 1,000 at a time for up to a second, and answers a
`before` to send back with `all` on the next call until `remaining` is 0. Jobs that fail after
the first call aren't retried.

Draining a queue or obliterating it needs an operator token with **Can delete** on, and the
queue's name in the body, so a mistyped URL can't delete the wrong queue:

```sh
curl -X POST -H "Authorization: Bearer $BULLSHIP_TOKEN" -H "Content-Type: application/json" \
  -d '{"confirm":"email"}' \
  https://bullship.example.com/api/c/production/queues/email/bulk/drain
```

Heavy reads such as job filters are capped per caller: past 8 waiting on a connection, a request
gets `429` with `Retry-After`. Wait that many seconds and try again.

The connection id is in the app's URLs (`#/c/<id>/…`) and in `GET /api/connections`.

The same tokens connect AI agents over [MCP](/docs/mcp/) and Prometheus to
[`/api/metrics`](/docs/prometheus/).

With `BULLSHIP_AUTH=false` or `viewer`, the API needs no token and none can be made.
