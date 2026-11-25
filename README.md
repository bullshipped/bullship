# Bullship

A dashboard for [BullMQ](https://bullmq.io) whose memory stays flat no matter how many queues
you have, how large your job payloads are, or how many people have it open.

The home screen is a table of queues with the unhealthy ones first: waiting, active, completed,
failed and worker counts and a 30-minute sparkline, with every column sortable, and an inspector
with top errors, Retry failed and Pause/Resume. Each queue has a page of all its jobs, with tabs
per state and a table sorted by any column.

The Completed column counts jobs completed in the last 24 hours, from BullMQ's worker metrics.
Redis keeps only the newest completed jobs (`removeOnComplete`), so the number of completed jobs
it holds is usually a fixed cap; that number appears as "Completed, kept" in the inspector and on
the Completed tab.
Every view lives in the URL, `⌘K` searches queues and jumps to jobs, and `j`/`k` move through
rows. The job page shows each attempt as a pill with its own stack trace, then logs, then data
and options side by side.

## Run it

Needs Node 22.18+ and a Redis your BullMQ apps use.

```sh
pnpm install
pnpm build                      # builds the UI into dist/
REDIS_URL=redis://localhost:6379 pnpm start   # http://localhost:3200
```

Several Redis connections:

```sh
BULLSHIP_REDIS_URL_PROD=rediss://… BULLSHIP_REDIS_URL_PROD_PREFIX=bull \
BULLSHIP_REDIS_URL_STAGING=redis://… pnpm start
```

Development: `pnpm dev` (API with reload on :3200, Vite on :5173). `pnpm workload` runs a demo
workload with a failing queue and a queue without workers; `pnpm test` runs the integration
tests against `REDIS_URL`.

Throughput sparklines and health use BullMQ's worker metrics; enable them on your workers with
`metrics: { maxDataPoints: MetricsTime.ONE_WEEK }`. Without metrics, health falls back to the
failed count.

## Compared with Durabull

Durabull has had repeated production memory problems: queue connections retrying forever and
reaching about 1.9 GB ([#49](https://github.com/durabullhq/durabull/issues/49)), memory growing to
its 2 GB limit every few days from failed Redis connects
([#180](https://github.com/durabullhq/durabull/pull/180)), and cached queues that break after an
outage ([#182](https://github.com/durabullhq/durabull/pull/182)). Those fixes treat symptoms. The
causes are in how it reads Redis, and they are still there:

| Durabull (v1.49.0) | Bullship |
| --- | --- |
| A BullMQ `Queue`, with its own Redis connection, for every queue ever viewed, kept until the process exits | One Redis connection per configured Redis, shared by every request |
| Job search loads every job in the state, payloads included, into memory | Search runs in Redis in chunks of 500, 5,000 per request, and returns matches with a cursor |
| Job lists send each job's full `data` to the browser | Lists send the payload's size; the payload is only read on the job page, capped at 256 KB per field |
| Queue list and workers page each run their own `CLIENT LIST` per queue | One `CLIENT LIST` per connection, shared for 5 seconds |
| Offline command queue grows while Redis is down | Offline queue off; commands fail fast while a down host backs off up to 60 s |

`bench/compare.ts` runs both servers one after the other against the same Redis and the same
traffic. It seeds 301 queues, one holding 20,000 failed jobs with 10 KB payloads (268 MB in
Redis):

```sh
DURABULL_DIR=/path/to/durabull node bench/compare.ts 300 20000 10
```

| Measure | Durabull | Bullship |
| --- | ---: | ---: |
| Idle RSS after start (MB) | 404 | 118 |
| Queue list: peak RSS (MB) | 995 | 149 |
| Queue list: median page time (ms) | 154 | 5 |
| Redis connections held | 302 | 1 |
| Failed jobs page: response size (KB) | 1032 | 27 |
| Failed jobs page: median time (ms) | 16 | 4 |
| Failed jobs page: peak RSS (MB) | 958 | 153 |
| Full search: time (ms) | 1046 | 97 |
| Full search: peak RSS (MB) | 1422 | 156 |
| 5 concurrent searches: peak RSS (MB) | 1588 | 175 |
| RSS after load, 5 s idle (MB) | 440 | 175 |

Measured on Linux x64, 4 vCPU, Node 26, Bun 1.4.4, Redis 8.0. Durabull's idle number includes
its embedded PGlite database and background monitors. The difference that matters is growth
under load: Durabull's memory grows with Redis size and with concurrent users; Bullship's does
not. In a 40-round soak of the same traffic plus two unreachable Redis hosts polled every round,
Bullship's heap stayed between 41 and 74 MB with no upward trend, RSS leveled off near 205 MB,
and it never held more than one Redis connection.

Job sorting runs inside Redis and returns one page of ids, for tabs of up to 10,000 jobs; larger
tabs are shown in queue order and say so. Filters scan in chunks of 500 and continue with
"Load more", so neither ever loads a whole queue into the server.

## Layout

- `src/server`: the API. `queues.ts` reads BullMQ's keys directly; `scripts.ts` has the Lua
  that measures, truncates, filters and groups inside Redis; `redis-pool.ts` owns connections;
  `cache.ts` is the size-capped cache every in-memory result goes through. Writes use BullMQ's
  own `Queue` on the shared client and drop it afterwards.
- `src/shared/types.ts`: response types shared with the UI.
- `web/src`: the React UI, in the Geist look (light and dark; light follows the system until
  the user picks a theme in the sidebar). Colors and fonts live in `looks/geist.css`; sizes and
  spacing in `tokens.css`; components in `styles.css` use only those variables. To try another
  look, add `looks/<name>.css` defining the same variables and change the import in `main.tsx`.
  The home screen, queue page and job page follow the chosen designs; schedulers and workers
  are plain.
- `bench`: seeding, the demo workload, and the Durabull comparison.
