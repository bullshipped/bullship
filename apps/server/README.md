# Bullship

A dashboard for [BullMQ](https://bullmq.io) whose memory stays flat no matter how many queues
you have, how large your job payloads are, or how many people have it open.

It shows every queue's health, jobs, errors grouped by type, workers, schedulers, flows and
metrics history, with sign-in, roles, alerts, a Prometheus endpoint and an MCP server. This
package is the whole app in one bundled server file plus its UI, with no dependencies.

## Run it

Bullship needs Node 24 or newer and the URL of the Redis your BullMQ apps use:

```sh
REDIS_URL=redis://localhost:6379 npx bullship          # http://localhost:3200
```

Or install it once and run the `bullship` command:

```sh
npm install -g bullship
REDIS_URL=redis://localhost:6379 bullship
```

The first time you open Bullship it asks you to create the admin account. Until that account
exists, anyone who can open the page can create it, so do it right after the first start.
Accounts, saved connections, alerts and history are kept in `~/.bullship`; there is no database
to run.

## Main settings

| Variable | Default | |
| --- | --- | --- |
| `REDIS_URL` | | One connection, named "Default" |
| `BULLSHIP_PREFIX` | `bull` | BullMQ key prefix for `REDIS_URL` |
| `BULLSHIP_REDIS_URL_<NAME>` | | A connection named `<NAME>`; repeat for several Redis |
| `BULLSHIP_DATA_DIR` | `~/.bullship` | Where accounts, connections, alerts and history are saved |
| `BULLSHIP_SECRET_KEY` | | Encrypts the saved connection URLs |
| `BULLSHIP_AUTH` | `true` | `false` turns sign-in off (everyone is an admin); `viewer` makes everyone a read-only viewer |
| `BULLSHIP_URL` | from each request | The address people open, such as `https://bullship.example.com` |
| `PORT` | `3200` | |

Every other setting, the Docker image, upgrades, backups, running behind a reverse proxy,
Prometheus, API tokens and MCP are described in the
[full README](https://github.com/bullshipped/bullship#readme).

## Links

- Source and issues: https://github.com/bullshipped/bullship
- Changelog: https://github.com/bullshipped/bullship/blob/main/CHANGELOG.md
- Security reports: https://github.com/bullshipped/bullship/blob/main/SECURITY.md

Apache-2.0.
