# Benchmarks

How Bullship stays small, and the measurements behind the figures in the
[README](../README.md#small-on-purpose). Everything here can be rerun with the scripts in this
directory: `compare.ts` (`pnpm bench`), `seed.ts` (`pnpm seed`) and `workload.ts`
(`pnpm workload`, the demo workload). `mcp-eval/` scores AI agents on on-call tasks through
Bullship's MCP server.

The README's figures come from `pnpm bench 300 20000 10` run against the published 0.1.2 package on
29 Nov 2026 (Linux x64, 4 vCPU, Node 26.13, Valkey 8.1); they agree with the tables below within
their ranges.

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

With `BULLSHIP_TRACES_TOKEN` set, `pnpm workload` also runs a traced `invoices.send` queue
(`traced.ts`): an `api` service adds jobs inside a request span and a `worker` service runs them
with `bullmq-otel`, and one job in five fails on a 30-second `UPDATE`. Spans go to
`BULLSHIP_OTLP_URL` (default `http://localhost:3200/otlp`).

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
| Once a minute, rediscovering queues | +0.67 s of Redis time over 966 `SCAN`s, 0.9 s scrape |
| Slowest Redis command while scraping | under 5 ms (empty slowlog at 5 ms) |
| Another client's worst `PING`, 2 minutes of scraping | 30 ms, against 16 ms with the workload alone; median and p99 unchanged |
| Bullship heap / RSS after 50 concurrent scrapes (MB) | 27 / 155 |
