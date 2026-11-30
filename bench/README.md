# Benchmarks

How Bullship stays small, and the measurements behind the figures in the
[README](../README.md#small-on-purpose). Everything here can be rerun with the scripts in this
directory: `compare.ts` (`pnpm bench`), `seed.ts` (`pnpm seed`) and `workload.ts`
(`pnpm workload`, the demo workload). `mcp-eval/` scores AI agents on on-call tasks through
Bullship's MCP server.

The README's figures and the first table below come from one `pnpm bench 300 20000 10` run against
0.4.0 (80183c7) on 30 Nov 2026 (Linux x64, 4 vCPU, Node 26.13, Valkey 8.1).

## Why memory stays flat

Bullship's memory doesn't grow with the size of your Redis or with the number of people using it,
because of how it reads Redis:

- One Redis connection per configured Redis, shared by every request.
- Search and filters run in Redis, 5,000 jobs (or 16 MB of payloads) per script and one script
  at a time per connection, until they have read the whole tab; the server keeps only one page of
  matches. (In 0.1.2 they read only the tab's newest 5,000 jobs.)
- Job lists send each payload's size, not the payload. The payload is only read on the job page,
  capped at 256 KB per field.
- One `CLIENT LIST` per connection, shared for 5 seconds.
- The offline command queue is off: commands fail fast while a down host backs off up to 60 s.

## The dashboard benchmark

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
| Start until the queue list shows every queue (ms) | 240 (214–254) | 306 (284–322) |
| Idle RSS after start (MB) | 92 | 95 |
| Redis commands per minute, nobody looking | 619 | 619 |
| Dashboard CPU, nobody looking (ms a minute) | 45 | 54 |
| Queue list: peak RSS (MB) | 91 | 100 |
| Redis connections held | 1 | 1 |
| Queue list: refresh polled every 2.5 s, median (ms) | 4 (4–5) | 8 (7–8) |
| Queue list: polled response size (KB) | 39 | 39 |
| Redis commands per minute, polled | 4634 | 5108 |
| Dashboard CPU, polled (ms a minute) | 257 | 347 |
| Queue list: cold refresh, median (ms) | 9 (9–11) | 11 |
| Queue list: Redis CPU per cold refresh, mean (ms) | 3.7 (1.9–4.0) | 1.8 (1.6–4.0) |
| Queue list: Redis commands per cold refresh | 10 | 5 |
| Failed jobs page: response size (KB) | 27 | 27 |
| Failed jobs page: median time (ms) | 3 (3–4) | 3 (3–5) |
| Failed jobs page: peak RSS (MB) | 103 | 108 |
| Failed jobs page from job 15,001: median time (ms) | 3 | 3 (2–3) |
| Small queue, its 20 failed jobs: median time (ms) | 2 | 1 (1–2) |
| Name search, every job: time (ms) | 77 (67–106) | 74 (68–95) |
| Name search, every job: peak RSS (MB) | 104 | 108 |
| Name search, every job, 5 at once: peak RSS (MB) | 104 | 108 |
| Payload text search, every job: time (ms) | 260 (252–299) | 277 (248–339) |
| Payload text search, every job: peak RSS (MB) | 104 | 108 |
| Payload text search, every job, 5 at once: peak RSS (MB) | 104 | 108 |
| RSS after load, 5 s idle (MB) | 104 | 108 |
| Redis connections held after load | 1 | 1 |

"Nobody looking" counts 5 minutes after the server's first readings and reports them per
minute, because each queue is reread in full once every 5 minutes, at a turn of its own spread
over the cycle: a shorter window catches some queues' turns and misses others'. An earlier 60 s
window gave 46, far too low.

Those commands are almost all metrics history; a dashboard that keeps no history or alerts can send
none. Counted with `MONITOR` over the same 5 minutes on 301 queues (30 Nov 2026, Redis 8.0):

- 583 a minute come from history reading each queue in full every 5 minutes, for writes that add
  no BullMQ event.
- 24 come from finding queues with `SCAN` once a minute.
- 12 come from history asking which queues have new events, one `XREAD` per 100 queues every 15 s.
- Alerts with no rules and `/api/metrics` with no scraper send none.

With 4 queues the figures are 8, 17 and 4. All of them are reads: about 10 a second, which matters
only on a Redis that bills per command, such as Upstash pay-as-you-go. `BULLSHIP_HISTORY_DAYS=0`
turns history off and brings the row to 0.

Measured on 0.4.0 (80183c7) on 30 Nov 2026 on Linux x64, 4 vCPU, Node 26.13, Valkey 8.1, once with
sign-in off and once signed in as an admin. Start time runs from launching the process until the queue list
shows every queue; with sign-in on, creating the admin account is left out.

The queue-list rows time what the UI polls at once on its home view: the queue list, the attention
bar, the sidebar's list and the sidebar's attention list (four requests, each with a session check
when signed in). A fleet that fits on one page sends one list of every queue instead, and the
attention bar and, up to 20 queues, the sidebar are worked out from it in the browser. "Polled" is
a minute of refreshes 2.5 s apart; "cold" is three refreshes, each after 6 s without one, so
nothing that warms up while a page polls helps it. Redis CPU is the time Redis's main thread spent
during a cold refresh, socket reads and writes included; its mean, so work done only every few
refreshes counts. Rediscovering queues, a SCAN of every key, runs beside
a request once Bullship's list of names is 10 seconds old (more on a Redis with millions of keys;
see below), so no refresh waits for it.

The Redis command rows count what a Redis billed per command, such as Upstash pay-as-you-go,
bills: every command and every one a Lua script runs, but not `PING` or `INFO`. Before Bullship
skipped quiet queues, its counts were 17,376 a minute and 3,919 per cold refresh. The
seeded queues get no new jobs, so the queue list and the background readers only ask Redis whether
any queue changed: one `XREAD` per 100 queues. With live workers on a quarter of 20 queues, nobody
looking costs about 6.5 commands a second (about $33 a month on Upstash pay-as-you-go), and with a
quarter of 300 queues busy, about 75. With 4 queues (the big one and 3 others,
`pnpm bench 3 20000 10`) and with 301, signed in, measured on 0.1.2 on 29 Nov 2026:

| Measure, 4 → 301 queues | Bullship |
| --- | ---: |
| Start until the queue list shows every queue (ms) | 333 → 357 |
| Queue list: peak RSS (MB) | 86 → 100 |
| Redis connections held | 1 → 1 |
| Queue list: refresh polled every 2.5 s, median (ms) | 4 → 8 |
| Queue list: cold refresh, median (ms) | 6 → 12 |
| Queue list: Redis CPU per cold refresh, mean (ms) | 1.1 → 2.2 |
| Redis commands per minute, polled | 243 → 5052 |
| Redis commands per minute, nobody looking | 29 → 619 |

## Under load

Memory stays flat under load. In a 40-round soak of the same traffic plus two unreachable Redis
hosts polled every round, Bullship's heap stayed between 26 and 84 MB with no upward trend, RSS
leveled off at 208 MB, and it never held more than one Redis connection. Signing in costs about
8 MB and 100 ms at start (Better Auth is only loaded when sign-in is on).

## How the queue list and job tabs read Redis

The queue list sorts by health, so it reads every queue's counts and 30-minute metrics, not only
the page's. It reads them with one Lua script per 50 queues, pipelined so other clients get Redis
between scripts, each blocking Redis for under 4 ms. That is the same Redis time as one command per
count, in far fewer replies. While a page polls the list, Bullship rereads it in the background
just before the next poll is due, at most once per poll, so a polled refresh is served from memory
and stays nearly flat as queues are added: about 20 ms at 3,000 queues, where it was 580 ms. A cold
refresh reads Redis itself.

Job sorting runs inside Redis and returns one page of ids, for tabs of up to 10,000 jobs; larger
tabs are shown in queue order and say so. Job filters (name, time, priority, attempts, duration,
error, payload text) match inside Redis over every job in the tab, 5,000 jobs (or 16 MB of
payloads) per script, and keep only one page of matches, so neither ever loads a whole queue into
the server. The "N new jobs" count is a bounded
Redis script too: it reads at most 1,000 of each state's newest jobs and stops at the first old one.
The Errors tab groups the newest 10,000 failed jobs by error type inside Redis, so emails, ids and
long numbers don't split a group, and it returns only the groups, never the jobs. Bullship stores two
small hashes per queue in your Redis, shared by everyone using that connection:
`bullship:errors:<prefix>:<queue>` for resolved and muted error types, and
`bullship:settings:<prefix>:<queue>` for who set a global limit from Bullship and when.

## Traces

With `BULLSHIP_TRACES_TOKEN` set, `pnpm workload` traces every queue, worker and flow
(`traced.ts`): an `api` service adds jobs inside a request span, and a `worker` service runs them
with `bullmq-otel`, each run making a query and its queue's main call, which fails with the job's
error. `invoices.send` is the fullest: three calls, one of them a 30-second `UPDATE` that fails one
job in five. Spans go to `BULLSHIP_OTLP_URL` (default `http://127.0.0.1:$PORT/otlp`, port 3200
without `PORT`).

Measured on 29 Nov 2026 (Linux x64, Node 26, Redis 8), sending 200 JSON requests of 512 BullMQ
spans each to the built server:

| Measure | |
| --- | ---: |
| Spans kept | 102,400 in 2.0 s, about 52,000 a second |
| Redis commands while receiving | none beyond the usual background reads |
| Heap / RSS after | 22 MB / 126 MB |
| `traces.db` in use with `BULLSHIP_TRACES_MAX_MB=16` | 15.5 MB; the oldest traces were dropped |

## Prometheus scrapes

`/api/metrics` returns every queue on every connection in one scrape; see
[Prometheus](https://bullship.app/docs/prometheus/). Measured with Prometheus 3.16 scraping every 5 s, against Redis 8.0 holding 341 queues (300 seeded
with 2,000 jobs each plus the live `pnpm workload`, about 963,000 keys and 2.2 GB):

| Measure | |
| --- | ---: |
| Response | 3,787 samples, 282 KB |
| Scrape time (Prometheus `scrape_duration_seconds`) | 15 ms |
| Redis time per scrape | 19 ms over 5,449 O(1) commands |
| 50 concurrent scrapes | same as one: 5,450 commands, 20 ms of Redis time |
| Each rediscovery of queues | +0.67 s of Redis time over 966 `SCAN`s (then once a minute, making that scrape 0.9 s; now every few minutes at this size, and no scrape waits) |
| Slowest Redis command while scraping | under 5 ms (empty slowlog at 5 ms) |
| Another client's worst `PING`, 2 minutes of scraping | 30 ms, against 16 ms with the workload alone; median and p99 unchanged |
| Bullship heap / RSS after 50 concurrent scrapes (MB) | 27 / 155 |
