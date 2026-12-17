---
title: Environment variables
description: Every Bullship setting, its default and what it does.
---

Every setting is an environment variable. Bullship reads them at start; change one and restart.
A value it can't use, such as `BULLSHIP_HISTORY_DAYS=120`, stops it with one line saying why:

```txt
Bullship could not start: reading the settings failed: BULLSHIP_HISTORY_DAYS must be a whole number from 0 to 90
```

## Connections

| Variable | Default | What it does |
| --- | --- | --- |
| `REDIS_URL` | | One connection, named "Default". Ignored when any `BULLSHIP_REDIS_URL_<NAME>` is set |
| `BULLSHIP_PREFIX` | `bull` | BullMQ key prefix for `REDIS_URL` |
| `BULLSHIP_GROUP_SEP`, `BULLSHIP_GROUP_DEPTH` | `.`, `1` | Queue grouping for `REDIS_URL` (see below) |
| `BULLSHIP_REDIS_URL_<NAME>` | | A connection named after `<NAME>`; repeat for each Redis |
| `BULLSHIP_REDIS_URL_<NAME>_PREFIX` | `bull` | BullMQ key prefix for that connection |
| `BULLSHIP_REDIS_URL_<NAME>_GROUP_SEP` | `.` | How the Queues page groups that connection's queues: `.` `:` `-` `_` `/`, or `off` |
| `BULLSHIP_REDIS_URL_<NAME>_GROUP_DEPTH` | `1` | Group by the first 1 or 2 parts of the queue name |
| `BULLSHIP_CONNECTIONS_EDITABLE` | `true` | `false` stops the app from adding or removing connections |
| `BULLSHIP_SECRET_KEY` | | Encrypts saved connection URLs and alert destinations. Use a long random key (`openssl rand -base64 32`); its salt is kept in `secret-salt` in the data directory |
| `BULLSHIP_BLOCK_PRIVATE_ADDRESSES` | `false` | `true` stops connections and alert destinations added in the app from reaching loopback, private, link-local (cloud metadata) and other non-public addresses |

See [Connections](/docs/connections/) for examples.

## Sign-in and access

| Variable | Default | What it does |
| --- | --- | --- |
| `BULLSHIP_AUTH` | `true` | `false` turns sign-in off and makes everyone an admin. `viewer` turns it off with everyone a [viewer](/docs/read-only-mode/) |
| `BULLSHIP_AUTH_SECRET` | generated | Signs sessions. When unset, a random one is saved as `auth-secret` in the data directory |
| `BULLSHIP_URL` | from each request | The address people open, such as `https://bullship.example.com`. An `https` URL makes session cookies `Secure` and turns on HSTS. Links in alerts and password reset emails use it |
| `BULLSHIP_ALLOWED_HOSTS` | | Host names people open Bullship at besides `BULLSHIP_URL`'s, comma-separated; `*` allows any (see [Security](/docs/security/#host-names)) |
| `BULLSHIP_GOOGLE_CLIENT_ID`, `BULLSHIP_GOOGLE_CLIENT_SECRET` | | A Google OAuth client, for [sign-in with Google](/docs/auth-and-roles/#google). Needs `BULLSHIP_URL` |
| `BULLSHIP_GITHUB_CLIENT_ID`, `BULLSHIP_GITHUB_CLIENT_SECRET` | | A GitHub OAuth app, for [sign-in with GitHub](/docs/auth-and-roles/#github). Needs `BULLSHIP_URL` |
| `BULLSHIP_GOOGLE_DOMAINS` | | Google Workspace domains, comma-separated, whose people may [join with Google](/docs/auth-and-roles/#who-can-sign-in-with-them) on their own, as viewers |
| `BULLSHIP_GITHUB_ORG` | | A GitHub organization whose active members may [join with GitHub](/docs/auth-and-roles/#who-can-sign-in-with-them) on their own, as viewers |
| `BULLSHIP_TRUSTED_PROXIES` | | Addresses or CIDRs of your reverse proxies, comma-separated, so sign-in rate limits count the client address they forward |
| `BULLSHIP_METRICS_TOKEN` | | The bearer token Prometheus sends to [`/api/metrics`](/docs/prometheus/) |
| `BULLSHIP_API_TOKEN` | | An [API token](/docs/api-tokens/#a-token-from-the-environment) from the environment, `bsk_` and 32 to 96 letters or digits, for the API and MCP before anyone signs in |
| `BULLSHIP_API_TOKEN_ROLE` | `viewer` | `viewer` or `operator`: the role of `BULLSHIP_API_TOKEN` |

## Email

| Variable | Default | What it does |
| --- | --- | --- |
| `BULLSHIP_SMTP_URL` | | An SMTP server, `smtp://user:pass@host:587` or `smtps://user:pass@host:465`. Turns on email alert destinations and, with `BULLSHIP_URL`, password reset by email |
| `BULLSHIP_SMTP_FROM` | `Bullship <bullship@<smtp host>>` | The From address of Bullship's email |

## Storage and the server

| Variable | Default | What it does |
| --- | --- | --- |
| `BULLSHIP_DATA_DIR` | `~/.bullship`, `/data` in the image | Where accounts, saved connections, alerts, metrics history and the activity log are kept (see [Data and backups](/docs/data-and-backups/)) |
| `DATABASE_URL` | | A PostgreSQL database (`postgres://user:pass@host:5432/db`) to keep all of that in instead, in a `bullship` schema, so Bullship runs without a disk and on several instances. Traces stay in the data directory (see [Data and backups](/docs/data-and-backups/#in-postgresql)) |
| `BULLSHIP_ADMIN_EMAIL`, `BULLSHIP_ADMIN_PASSWORD`, `BULLSHIP_ADMIN_NAME` | | The first admin, made at start when there is no account yet, so an empty Bullship can't be claimed by its first visitor. The password needs at least 12 characters |
| `BULLSHIP_HISTORY_DAYS` | `30` | Days of [metrics history](/docs/metrics-history/) to keep, 1 to 90 (90 adds a 90-day range); `0` turns it off, and with it the commands Bullship sends Redis while nobody looks (see [commands per minute](/docs/redis/#commands-per-minute)) |
| `BULLSHIP_HISTORY_INTERVAL` | `15` | Seconds between [metrics history](/docs/metrics-history/) readings of each busy queue, 15 to 60. Longer sends Redis fewer commands, for Redis billed per command such as Upstash pay-as-you-go; wait and run times then come from fewer sampled jobs |
| `BULLSHIP_TRACES_TOKEN` | | Turns on [traces](/docs/traces/): the bearer token apps send spans to `/otlp/v1/traces` with, 32 to 128 letters, digits, `-` or `_` |
| `BULLSHIP_TRACES_DAYS` | `7` | Days of [traces](/docs/traces/) to keep, 1 to 30 |
| `BULLSHIP_TRACES_MAX_MB` | `256` | How large `traces.db` may grow, 16 to 10240 MB; the oldest traces go first |
| `BULLSHIP_TRACES_IN_MEMORY` | | `true` keeps [traces](/docs/traces/#in-memory) in memory instead of `traces.db`, for platforms where file access is slow. They start empty at every restart, and take about 1.25 times `BULLSHIP_TRACES_MAX_MB` of memory |
| `BULLSHIP_LOG` | | `requests` prints one line per request; `load` prints the minute's [load line](/docs/install/#when-it-is-busy) every minute; both: `requests,load` |
| `PORT` | `3200` | The port to listen on |
| `HOST` | `0.0.0.0` | The address to listen on |

## Queue grouping

The Queues page groups queues by the start of their names, so `billing.invoices` and
`billing.refunds` sit under `billing`. `_GROUP_SEP` sets the separator and `_GROUP_DEPTH` how many
parts make the group: with `:` and depth 2, `acme:billing:invoices` groups under `acme:billing`.
`off` lists every queue on its own. Admins can also change grouping per connection in
**Settings › Queue grouping**.
