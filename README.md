# Bullship

A dashboard for [BullMQ](https://bullmq.io) whose memory stays flat no matter how many queues
you have, how large your job payloads are, or how many people have it open.

The home screen opens with a bar listing the queues that need attention (failing, stalled or
degraded) and why, then the fleet's stat strip and throughput chart, then a table of every queue,
worst first, with waiting, active, completed, failed and worker counts and a 30-minute sparkline.
Every column sorts. Each queue's page starts with a health verdict (the same word the home table
shows), its own stats and chart, then all its jobs, with tabs per state and a table sorted by any
column.

The Completed column counts the completed jobs Redis still keeps. BullMQ deletes older ones past
`removeOnComplete`, so this is usually a fixed cap, not a total.
Every view lives in the URL, `⌘K` searches queues and jumps to jobs, and `j`/`k` move through
rows. The job page shows when the job was added, started and finished, each attempt and backoff on
one time bar (earlier attempts' times come from the queue's event stream), each attempt's stack
trace, logs split by attempt, and the job's data, which you can edit or duplicate into a new job.
The History tab shows each queue's throughput, wait time and run time (p50 and p95) and the age of
its oldest waiting job over the last hour, 24 hours, 7 days or 30 days, compared with the period
before. The Metrics page compares every queue over the same ranges, the one whose run time grew most first.
Bullship reads every queue once every 15 seconds and keeps the readings in its own data
directory, not in your Redis. A round costs Redis about 2 ms for 40 queues.
The Schedulers page lists every job scheduler on the connection, filterable by queue.
The Flows page lists parent jobs and their children across queues, says when a parent is stuck behind
a child that is out of attempts, and draws each flow as a waterfall.

## Run it

Bullship needs one thing: the URL of the Redis your BullMQ apps use. Everything it writes
(accounts, and the connections you add in the app) goes in one data directory, as an SQLite
file built into Node and a few small files, so there is no database to run.

The first time you open Bullship it asks you to create the admin account. After that, admins
add people in Settings › Users.

With Docker, from a clone of this repository:

```sh
docker compose up -d                                       # http://localhost:3200
```

That starts Bullship and an empty Redis for it to watch. To point it at your Redis, put the
connection in a `.env` file next to `compose.yaml` and run `docker compose up -d` again, which
restarts Bullship with the new settings:

```sh
echo 'BULLSHIP_REDIS_URL_PRODUCTION=redis://host.docker.internal:6379' >> .env
docker compose up -d
```

Add one `BULLSHIP_REDIS_URL_<NAME>` line per Redis; each becomes a connection named after
`<NAME>` in the sidebar. Inside the container `localhost` is the container itself;
`host.docker.internal` reaches a Redis on the Docker host (on Linux too), and any other host
name or address works as usual. `.env` is ignored by git, so passwords in the URLs stay local.

To build and run the image without Compose:

```sh
docker build -t bullship .
docker run -p 3200:3200 -v bullship-data:/data -e REDIS_URL=redis://your-redis:6379 bullship
```

Keep the `-v`: accounts, saved connections, alerts and the activity log live in `/data`. To use
a host directory instead (`-v ./data:/data`), make it writable by the container's user first:
`mkdir data && sudo chown 1000 data`.

The image is Node plus one bundled server file and the UI, with no `node_modules`; it runs as a
non-root user and has a health check on `/api/health`.

With Node 24+ and pnpm (`npm install -g pnpm`), without Docker:

```sh
pnpm install && pnpm build
REDIS_URL=redis://localhost:6379 pnpm start               # http://localhost:3200
```

`pnpm build` leaves a self-contained server in `apps/server/dist`: copy that directory anywhere
with Node and run `node --max-semi-space-size=1 server.js` (the flag keeps peak memory down).
It is also the `bullship` npm package, so once published, `npx bullship` runs it with nothing
else installed.

### Settings

All settings are environment variables:

| Variable | Default | |
| --- | --- | --- |
| `REDIS_URL` | | One connection, named "Default" |
| `BULLSHIP_PREFIX` | `bull` | BullMQ key prefix for `REDIS_URL` |
| `BULLSHIP_REDIS_URL_<NAME>` | | A connection named `<NAME>`; repeat for several Redis |
| `BULLSHIP_REDIS_URL_<NAME>_PREFIX` | `bull` | BullMQ key prefix for that connection |
| `BULLSHIP_REDIS_URL_<NAME>_GROUP_SEP` | `.` | How the Queues page groups that connection's queues: `.` `:` `-` `_` `/`, or `off` (`BULLSHIP_GROUP_SEP` for `REDIS_URL`) |
| `BULLSHIP_REDIS_URL_<NAME>_GROUP_DEPTH` | `1` | Group by the first 1 or 2 parts of the name (`BULLSHIP_GROUP_DEPTH` for `REDIS_URL`) |
| `BULLSHIP_DATA_DIR` | `~/.bullship` (`/data` in the image) | Where accounts, connections added in the app, alerts, metrics history and the activity log are saved |
| `BULLSHIP_SECRET_KEY` | | Encrypts the saved connection URLs |
| `BULLSHIP_CONNECTIONS_EDITABLE` | `true` | `false` stops the app from adding or removing connections |
| `BULLSHIP_AUTH` | `true` | `false` turns sign-in off: everyone who can open Bullship is an admin. `viewer` turns it off with everyone a viewer, for a public read-only Bullship such as a demo |
| `BULLSHIP_AUTH_SECRET` | generated | Signs sessions; when unset, a random one is saved as `auth-secret` in the data directory |
| `BULLSHIP_URL` | from each request | The address people open, such as `https://bullship.example.com`; an `https` URL makes session cookies `Secure`. Links in alerts and password reset emails use it |
| `BULLSHIP_TRUSTED_PROXIES` | | Addresses or CIDRs of your reverse proxies, comma-separated; sign-in rate limits then count the client address they forward (see [Behind a reverse proxy](#behind-a-reverse-proxy)) |
| `BULLSHIP_ALLOWED_HOSTS` | | Host names people open Bullship at besides `BULLSHIP_URL`'s, comma-separated, such as `bullship.corp.example`; `*` allows any (see [Security](#security)) |
| `BULLSHIP_BLOCK_PRIVATE_ADDRESSES` | `false` | `true` stops connections and alert destinations added in the app from reaching loopback, private, link-local (cloud metadata) and other non-public addresses, for a Bullship whose admins shouldn't see into its network |
| `BULLSHIP_SMTP_URL` | | An SMTP server, `smtp://user:pass@host:587` or `smtps://user:pass@host:465`: email alert destinations, and with `BULLSHIP_URL` password reset by email |
| `BULLSHIP_SMTP_FROM` | `Bullship <bullship@<smtp host>>` | The From address of Bullship's email |
| `BULLSHIP_HISTORY_DAYS` | `30` | Days of metrics history to keep, 1 to 90 (90 adds a 90-day range); `0` turns it off |
| `BULLSHIP_HISTORY_INTERVAL` | `15` | Seconds between history readings of each busy queue, 15 to 60. Longer sends Redis fewer commands, for Redis billed per command such as Upstash pay-as-you-go; wait and run times then come from fewer sampled jobs |
| `BULLSHIP_LOG` | | `requests` prints one line per request |
| `BULLSHIP_METRICS_TOKEN` | | The bearer token Prometheus sends to `/api/metrics` (see [Prometheus](#prometheus)) |
| `BULLSHIP_API_TOKEN` | | An API token from the environment, `bsk_` and 32 to 96 letters or digits, for the API and MCP before anyone signs in (see [API tokens and MCP](#api-tokens-and-mcp)) |
| `BULLSHIP_API_TOKEN_ROLE` | `viewer` | `viewer` or `operator`: the role of `BULLSHIP_API_TOKEN` |
| `PORT` | `3200` | |
| `HOST` | `0.0.0.0` | |

When any `BULLSHIP_REDIS_URL_<NAME>` is set, `REDIS_URL` is ignored. For example:

```sh
BULLSHIP_REDIS_URL_PROD=rediss://… BULLSHIP_REDIS_URL_PROD_PREFIX=bull \
BULLSHIP_REDIS_URL_STAGING=redis://… pnpm start
```

### Upgrading

- Compose: `git pull && docker compose up -d`. Compose rebuilds the image on every `up`.
- Docker: `git pull && docker build -t bullship . && docker rm -f bullship && docker run …` with
  the same `-v bullship-data:/data` as before.
- Node: `git pull && pnpm install && pnpm build`, then restart.

Bullship upgrades its SQLite files when it starts, and there is no downgrade: back up first (below)
if you may want to go back. [CHANGELOG.md](CHANGELOG.md) says what each version changed.

### Backups

Everything Bullship keeps is in the data directory: `auth.db` (accounts and sessions), `alerts.db`
(alert rules, destinations, history), `audit.db` (activity), `history.db` (metrics history),
`connections.json`, `redaction.json` and `auth-secret`.
Your queues stay in Redis. The `.db` files run in SQLite's WAL mode, so copy them with SQLite's
backup command while Bullship runs, or stop Bullship and copy the directory:

```sh
for f in auth alerts audit history; do sqlite3 /data/$f.db ".backup /backup/$f.db"; done
cp /data/connections.json /data/auth-secret /backup/
cp /data/redaction.json /backup/  # once an admin has saved Settings › Redaction
```

Keep `BULLSHIP_SECRET_KEY` with the backup but not inside it: without it, encrypted connection
URLs and destinations can't be read. When a file is damaged, Bullship stops at start and names
the file; restore it, or move it aside to start without what it held.

### Behind a reverse proxy

Set `BULLSHIP_URL` to the address people open, and tell Bullship which proxies to believe for
the client's address, so sign-in rate limits count each person and not the proxy:

```sh
BULLSHIP_URL=https://bullship.example.com BULLSHIP_TRUSTED_PROXIES=127.0.0.1,10.0.0.0/8
```

The proxy must pass `Host` and append to `X-Forwarded-For`. Requests from a trusted proxy may name
any host; without `BULLSHIP_TRUSTED_PROXIES`, the host the proxy passes must be `BULLSHIP_URL`'s
or one in `BULLSHIP_ALLOWED_HOSTS` (see [Security](#security)). Bullship polls over plain HTTP, so
no WebSocket settings are needed. With Caddy, `reverse_proxy localhost:3200` does all of this;
with nginx:

```nginx
location / {
  proxy_pass http://127.0.0.1:3200;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_set_header X-Forwarded-Proto $scheme;
}
```

### Prometheus

`/api/metrics` returns every queue on every connection in one scrape, in Prometheus's text format.
BullMQ's own `exportPrometheusMetrics()` covers one queue at a time. Bullship uses the same metric
names and adds a `connection` label, so dashboards built on BullMQ's export keep working:

| Metric | |
| --- | --- |
| `bullmq_job_count{connection,queue,state}` | Jobs per state: waiting, active, delayed, prioritized, waiting-children, paused, completed, failed |
| `bullmq_job_completed_total`, `bullmq_job_failed_total` | BullMQ's running totals; only for queues whose workers have `metrics` on |
| `bullship_queue_oldest_waiting_seconds` | Age of the oldest job in the wait list, 0 when it is empty |
| `bullship_queue_workers` | Connected workers (absent when Redis refuses `CLIENT LIST`) |
| `bullship_queue_paused` | 1 when the queue is paused |
| `bullship_connection_up`, `bullship_connection_queues`, `bullship_connection_scrape_seconds` | Per connection. A Redis that is down or takes over 5 s reads as `up 0`, and the rest of the scrape still answers |

Set `BULLSHIP_METRICS_TOKEN` to a long random string (`openssl rand -hex 24`) and give it to
Prometheus. A signed-in session or any API token (`Bearer bsk_…`, a viewer is enough) can read
it too; anything else gets 401. With
`BULLSHIP_AUTH=false` the endpoint is open, like every other route, until you set a token.

```yaml
scrape_configs:
  - job_name: bullship
    metrics_path: /api/metrics
    authorization: { credentials_file: /etc/prometheus/bullship-token }
    static_configs: [{ targets: ['bullship:3200'] }]
```

A scrape reads what the queue list reads, plus three O(1) reads per queue. Results are shared for
5 s, so several scrapers, or Prometheus replicas, cost the same as one. Queue names are
rediscovered once a minute, so a new queue appears within 60 s.

Measured with Prometheus 3.16 scraping every 5 s, against Redis 8.0 holding 341 queues (300 seeded
with 2,000 jobs each plus the live `pnpm workload`, about 963,000 keys and 2.2 GB):

| Measure | |
| --- | ---: |
| Response | 3,787 samples, 282 KB |
| Scrape time (Prometheus `scrape_duration_seconds`) | 15 ms |
| Redis time per scrape | 19 ms over 5,449 O(1) commands |
| 50 concurrent scrapes | same as one: 5,450 commands, 20 ms of Redis time |
| Once a minute, rediscovering queues | +0.67 s of Redis time over 966 `SCAN`s, 0.9 s scrape |
| Slowest Redis command while scraping | under 5 ms (empty slowlog at 5 ms) |
| Another client's worst `PING`, 2 minutes of scraping | 30 ms, against 16 ms with the workload alone; median and p99 unchanged |
| Bullship heap / RSS after 50 concurrent scrapes (MB) | 27 / 155 |

### What Bullship needs from Redis

Reads use `SCAN`, `EVALSHA`, `XREAD` and the usual key commands; writes go through BullMQ's own
scripts. History, alerts and `/api/metrics` read only the queues with new BullMQ events since their
last reading (one `XREAD` asks about 100 queues), plus each queue in full every 5 minutes, so a
quiet fleet costs few commands on a Redis billed per command.
`INFO` (memory and version on the Connections page, the Redis memory alert) and `CLIENT LIST`
(worker counts) are optional: with an ACL user that lacks them, Bullship works and shows workers
as unknown. For example: `ACL SETUSER bullship on >password ~bull:* ~bullship:* &* +@all -@dangerous +info +client|list`.

Redis Cluster isn't supported yet. Bullship talks to the one node in the URL, so it would miss the
queues stored on other nodes; the Connections page and the Add connection test say so when `INFO`
reports `redis_mode:cluster` (`server_mode:cluster` on Valkey).

### Security

Everyone signs in, with an email and password. The first account made on a new instance is the
admin; nobody can sign themselves up after that, and admins add people in Settings › Users,
setting a first password that they pass on themselves (Bullship emails nobody unless
`BULLSHIP_SMTP_URL` is set). With `BULLSHIP_SMTP_URL` and `BULLSHIP_URL` set, the sign-in page
offers "Forgot your password?": the link it emails works once, for 30 minutes, and using it signs
the person out everywhere. Anyone can change their own password from the menu under their name, which signs them
out on other devices; an admin can reset someone's password in Settings › Users, which signs
that person out everywhere. Each person
has one of three roles, the same on every connection:

| Role | Can |
| --- | --- |
| Viewer | See queues, jobs, logs and settings |
| Operator | Also retry, promote and remove jobs, pause and resume queues, and run bulk actions |
| Admin | Also add and remove connections, change settings, and manage users |

The server checks the role on every request: reads need a viewer, any other request to a queue
needs an operator, and connections, settings and users need an admin. Actions a role cannot
take stay visible in the app, disabled, with the role they need. Bullship always keeps one admin:
the last one cannot be demoted or removed. Sign-in is rate limited per client address (a
made-up `X-Forwarded-For` is ignored unless it comes from a proxy in
`BULLSHIP_TRUSTED_PROXIES`), and sessions are cookies that last 7 days. Requests are capped at
1 MB (16 MB for editing a job's data) before anything reads them. Writes must come from
Bullship's own page: the server refuses ones a browser sends from another site and form or text
bodies, and pages carry a Content-Security-Policy that also forbids framing them. Bullship
answers only at host names it is meant to be reached at, so another site can't point its own
name at Bullship's address and use it as its own (DNS rebinding): `BULLSHIP_URL`'s host, those in
`BULLSHIP_ALLOWED_HOSTS`, IP addresses, names without a dot (`localhost`, a Docker service name),
and names under `.localhost`, `.local`, `.internal` and `.home.arpa`. Any other name gets 421 and a
line in the log saying what to set. Job writes act only on jobs, never on the queue's own keys,
and job filters read a bounded number of jobs and bytes, one heavy read at a time per connection. Every change
someone makes (job and queue actions, limits, alert rules, connections, people) is recorded with
who made it in Settings › Activity, for admins, for 90 days. Accounts and sessions are in `auth.db` in the data directory (SQLite through
Node's built-in `node:sqlite`, with Better Auth), and passwords are stored as scrypt hashes.

Until the admin account exists, anyone who opens Bullship can create it, so create it right
after the first start, before exposing Bullship beyond your network. Keep the data directory on
a volume: a container that loses it loses its accounts, and the next visitor could create the
admin account again (Bullship warns at start when `/data` isn't a volume). If Bullship sits behind a
proxy that already signs people in, set `BULLSHIP_AUTH=false` to turn sign-in off; everyone is
then an admin, so keep it on a private network.

To show Bullship to anyone, such as a public demo, set `BULLSHIP_AUTH=viewer`: nobody signs in,
and everyone is a viewer. Visitors see every queue, job and error, but every write answers 403,
connections can't be added, changed or tested (as with `BULLSHIP_CONNECTIONS_EDITABLE=false`),
and there are no API tokens. Payloads are shown apart from [redacted](#redaction) fields, so use it only on data you'd publish.

### Redaction

Settings › Redaction lists job fields nobody sees in Bullship, admins included. Common secret
names (`password`, `token`, `apiKey`, `authorization`, `cookie`, `ssn` and others) are hidden out
of the box; an admin can turn them off and add their own. A name without dots, such as `iban`,
hides that key at any depth, ignoring case and punctuation (`api_key` hides `apiKey` too). A
dotted path hides one place: `data.customer.ssn`, `returnvalue.receipt`, or `data.cards.*.number`,
where `*` is any one key or list item.

The server replaces hidden values with "••• hidden" before anything leaves it: job data, return
values and progress, and in logs, errors and stack traces the value after a hidden name (such as
`password=…` or `Authorization: Bearer …`), and the password in URLs (`postgres://app:…@db`). A
payload too big to show whole is cut off at the first hidden name, and anything nested more than
64 levels deep is hidden. The app, the API and MCP all get the same hidden
copy. "Data contains" search runs on the payload with hidden values emptied, so guessing a secret
finds nothing. Jobs whose data has hidden fields can't be edited or duplicated in Bullship. Error
group fingerprints hide the same values. Queue names and job names are not redacted, nor are
secrets in free text without a name before them. The list is saved in `redaction.json` in the
data directory.

### API tokens and MCP

Scripts, CI and AI agents use API tokens instead of a person's password. Make one in Settings ›
API tokens and send it as `Authorization: Bearer bsk_…` to any `/api` route the token's role
allows. A token is a viewer or an operator, never an admin: connections, alert destinations,
settings and people stay with people signed in, and a token can't make or revoke tokens.
Everyone makes their own tokens, at most their own role; a token never acts above its owner's
current role, so demoting someone demotes their tokens, and removing them revokes their tokens.
Admins see everyone's tokens and can make service tokens, which belong to the instance. An
operator token deletes only with **Can delete** on: without it, removing jobs or schedulers and
cleaning, draining or obliterating queues answer `403`, over the API and MCP. Tokens made before the
option existed keep deleting, as they always could. Tokens
expire after 30, 90 or 365 days, or never; Bullship stores only a SHA-256 hash of each, in
`auth.db`, and every change a token makes is in Settings › Activity as "Ada via token “ci”".

To have a token before anyone signs in, such as for a script or an agent that sets Bullship up,
set `BULLSHIP_API_TOKEN` to `bsk_` and 32 to 96 random letters or digits
(`bsk_$(openssl rand -hex 24)`), and `BULLSHIP_API_TOKEN_ROLE` to `viewer` (the default) or
`operator`. It is a service token that lives only in the environment: it isn't listed in
Settings and can't delete. Change it or remove it and restart to revoke it.

The same tokens connect MCP clients (Claude, Cursor, Codex) to `/api/mcp`, over Streamable HTTP:

```sh
claude mcp add --transport http bullship https://bullship.example.com/api/mcp \
  --header "Authorization: Bearer bsk_…"
```

Viewer tokens get read tools: `list_connections`, `list_queues`, `get_queue`, `list_jobs`
(filtered by name, error or text in the job data), `get_job`, `get_job_logs`, `list_errors`
(failed jobs grouped by error), `get_run_times` (run times per job type), `list_workers` and
`list_alerts`. Operator tokens also get `retry_job`, `retry_failed_jobs` (optionally only the
jobs with one error), `promote_job`, `change_job` (priority or delay), `pause_queue`,
`resume_queue`, and with Can delete on, `remove_jobs`. `remove_jobs` is the only delete: it
removes failed jobs with one exact name or error, and only when a second call confirms the
count the first one gave. Nothing over MCP removes queues or jobs in other states. Each tool
calls the same routes the app does, with the same role checks, limits and bounded Redis scripts, and at most 4 tool calls per caller run at once. With
`BULLSHIP_AUTH=false` the API and MCP need no token, like the app.

Connections can also be added through the API by an admin (`POST /api/connections`, and
`DELETE /api/connections/<id>` for saved ones); they are checked against Redis and saved to
`connections.json` in the data directory. The data directory is readable only by Bullship's user
(0700; `connections.json` and `auth-secret` are 0600), and the API never returns a URL, only
`host:port`.
Set `BULLSHIP_SECRET_KEY` to encrypt the saved URLs (AES-256-GCM, key derived with scrypt); keep
the key outside the data directory, for example in a secret manager. Adding a connection makes
the server connect to the host the admin names; to rule that out, set
`BULLSHIP_CONNECTIONS_EDITABLE=false` and configure connections with environment variables only.

Development: `pnpm dev` (API with reload on :3200, Vite on :5173; it answers at any host name,
so it works behind a portal or tunnel). `pnpm workload` runs a demo
workload with a failing queue and a queue without workers; `pnpm test` runs the integration
tests against `REDIS_URL`. In development, the first visit to http://localhost:5173 asks for the
admin account too; accounts are kept in `~/.bullship` unless `BULLSHIP_DATA_DIR` says otherwise.

Throughput sparklines and health use BullMQ's worker metrics; enable them on your workers with
`metrics: { maxDataPoints: MetricsTime.ONE_WEEK }`. Without metrics, health falls back to the
failed count.

## How it stays small

Bullship's memory doesn't grow with the size of your Redis or with the number of people using it,
because of how it reads Redis:

- One Redis connection per configured Redis, shared by every request.
- Search and filters run in Redis over at most 5,000 jobs per request and return one page.
- Job lists send each payload's size, not the payload. The payload is only read on the job page,
  capped at 256 KB per field.
- One `CLIENT LIST` per connection, shared for 5 seconds.
- The offline command queue is off: commands fail fast while a down host backs off up to 60 s.

`pnpm bench` measures Bullship as it ships (the bundled `apps/server/dist/server.js`). It seeds
301 queues, one holding 20,000 failed jobs with 10 KB payloads. The other 300 look like a working
fleet: 24 hours of BullMQ worker metrics, some queues failing hard and some a little, waiting jobs
on a third of them, and connected workers on most of those, so a few read as stalled (264 MB in
Redis). Bullship runs three times; each cell is the median run, with the range of the three in
brackets for timings:

```sh
pnpm build
pnpm bench 300 20000 10
```

| Measure | Sign-in off | Signed in |
| --- | ---: | ---: |
| Start until the queue list shows every queue (ms) | 321 (259–334) | 363 (327–387) |
| Idle RSS after start (MB) | 94 | 95 |
| Redis commands per minute, nobody looking | being remeasured¹ | being remeasured¹ |
| Queue list: peak RSS (MB) | 95 | 97 |
| Redis connections held | 1 | 1 |
| Queue list: refresh polled every 2.5 s, median (ms) | 5 (5–6) | 8 (8–9) |
| Queue list: polled response size (KB) | 43 | 43 |
| Redis commands per minute, polled | 4557 | 4557 |
| Queue list: cold refresh, median (ms) | 11 (11–12) | 14 (12–17) |
| Queue list: Redis CPU per cold refresh, mean (ms) | 2.4 (2.3–6.3) | 2.2 (1.8–4.6) |
| Queue list: Redis commands per cold refresh | 5 | 5 |
| Failed jobs page: response size (KB) | 27 | 27 |
| Failed jobs page: median time (ms) | 4 (4–5) | 4 (3–6) |
| Failed jobs page: peak RSS (MB) | 96 | 104 |
| Full search: time (ms) | 28 (24–45) | 25 (22–40) |
| Full search: peak RSS (MB) | 96 | 104 |
| 5 concurrent searches: peak RSS (MB) | 96 | 104 |
| RSS after load, 5 s idle (MB) | 96 | 104 |

¹ The earlier figure counted 60 s and missed the full reread of every queue that runs once every
5 minutes (all the bench's queue names fell in the same few seconds of that cycle), so it was far
too low. It will be restored once the measurement covers whole cycles.

Measured on 28 Nov 2026 on Linux x64, 4 vCPU, Node 26.13, Valkey 8.1, once with sign-in off and
once signed in as an admin. Start time runs from launching the process until the queue list
shows every queue; with sign-in on, creating the admin account is left out.

The queue-list rows time what the UI polls at once on its home view: the queue list, the attention
bar, the sidebar's list and the sidebar's attention list (four requests, each with a session check
when signed in). "Polled" is a minute of refreshes 2.5 s apart; "cold" is three refreshes, each
after 6 s without one, so nothing that warms up while a page polls helps it. Redis CPU is the time
Redis's main thread spent during a cold refresh, socket reads and writes included; its mean, so
work done only every few refreshes counts. Rediscovering queues, a SCAN of every key, runs beside
a request once Bullship's 10-second list of names expires, so no refresh waits for it.

The Redis command rows count what a Redis billed per command, such as Upstash pay-as-you-go,
bills: every command and every one a Lua script runs, but not `PING` or `INFO`. Before Bullship
skipped quiet queues, its counts were 17,376 a minute and 3,919 per cold refresh. The
seeded queues get no new jobs, so the queue list and the background readers only ask Redis whether
any queue changed: one `XREAD` per 100 queues. With live workers on a quarter of 20 queues, nobody
looking costs about 6.5 commands a second (about $33 a month on Upstash pay-as-you-go), and with a
quarter of 300 queues busy, about 75. With 4 queues (the big one and 3 others,
`pnpm bench 3 20000 10`) and with 301:

| Measure, 4 → 301 queues | Bullship |
| --- | ---: |
| Start until the queue list shows every queue (ms) | 365 → 363 |
| Queue list: peak RSS (MB) | 86 → 97 |
| Redis connections held | 1 → 1 |
| Queue list: refresh polled every 2.5 s, median (ms) | 6 → 8 |
| Queue list: cold refresh, median (ms) | 9 → 14 |
| Queue list: Redis CPU per cold refresh, mean (ms) | 1.4 → 2.2 |
| Redis commands per minute, polled | 243 → 4557 |
| Redis commands per minute, nobody looking | being remeasured¹ |

Memory stays flat under load. In a 40-round soak of the same traffic plus two unreachable Redis
hosts polled every round, Bullship's heap stayed between 26 and 84 MB with no upward trend, RSS
leveled off at 208 MB, and it never held more than one Redis connection. Signing in costs about
8 MB and 100 ms at start (Better Auth is only loaded when sign-in is on).

The queue list sorts by health, so it reads every queue's counts and 30-minute metrics, not only
the page's. It reads them with one Lua script per 50 queues, pipelined so other clients get Redis
between scripts, each blocking Redis for under 4 ms. That is the same Redis time as one command per
count, in far fewer replies. While a page polls the list, Bullship rereads it in the background
just before the next poll is due, at most once per poll, so a polled refresh is served from memory
and stays nearly flat as queues are added: about 20 ms at 3,000 queues, where it was 580 ms. A cold
refresh reads Redis itself.

Job sorting runs inside Redis and returns one page of ids, for tabs of up to 10,000 jobs; larger
tabs are shown in queue order and say so. Job filters (name, time, priority, attempts, duration,
error, payload text) match inside Redis over the tab's newest 5,000 jobs and say how many they
read, so neither ever loads a whole queue into the server. The "N new jobs" count is a bounded
Redis script too: it reads at most 1,000 of each state's newest jobs and stops at the first old one.
The Errors tab groups the newest 10,000 failed jobs by error type inside Redis, so emails, ids and
long numbers don't split a group, and it returns only the groups, never the jobs. Bullship stores two
small hashes per queue in your Redis, shared by everyone using that connection:
`bullship:errors:<prefix>:<queue>` for resolved and muted error types, and
`bullship:settings:<prefix>:<queue>` for who set a global limit from Bullship and when.

## Layout

A pnpm workspace:

- `apps/server` (the `bullship` package): the Hono API. `queues.ts` reads BullMQ's keys
  directly; `scripts.ts` has the Lua that measures, truncates, filters and groups inside Redis;
  `redis-pool.ts` owns connections; `cache.ts` is the size-capped cache every in-memory result
  goes through. Writes use BullMQ's own `Queue` on the shared client and drop it afterwards;
  BullMQ is loaded on the first write. `pnpm build` bundles the server with Rolldown into
  `dist/`, copies the UI into `dist/public` and writes brotli and gzip copies of it.
- `apps/web`: the React UI, built with Vite, in the Geist look (light and dark; light follows
  the system until the user picks a theme in the sidebar). Colors and fonts live in
  `looks/geist.css`; sizes and spacing in `tokens.css`; components in `styles.css` use only
  those variables. To try another look, add `looks/<name>.css` defining the same variables and
  change the import in `main.tsx`. The home screen, queue page (with its Jobs, Errors, Workers,
  Schedulers and Settings tabs) and job page follow the chosen designs.
- `packages/shared`: response types and constants shared by the API and the UI.
- `bench`: seeding, the demo workload, and the memory benchmark.
