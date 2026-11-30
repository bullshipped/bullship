---
title: What Bullship needs from Redis
description: The commands Bullship uses, a least-privilege ACL user, what it writes, and Redis Cluster.
---

Bullship works with Redis and Redis-compatible servers such as Valkey, the same ones BullMQ runs
on.

## Commands

Reads use `SCAN`, `EVALSHA`, `XREAD` and the usual key commands. Writes go through BullMQ's own
scripts. Two commands are optional:

- `INFO` shows memory and version on the Connections page and powers the Redis memory alert.
- `CLIENT LIST` counts workers.

With an ACL user that lacks them, Bullship works and shows workers as unknown. A user that can do
everything else:

```txt
ACL SETUSER bullship on >password ~bull:* ~bullship:* &* +@all -@dangerous +info +client|list
```

Change `~bull:*` if your queues use another prefix.

## What it writes

Besides the jobs and queues you act on, Bullship keeps two small hashes per queue in your Redis,
shared by everyone on that connection:

- `bullship:errors:<prefix>:<queue>`: error types marked resolved or muted on the Errors tab.
- `bullship:settings:<prefix>:<queue>`: who set a global limit from Bullship, and when.

Everything else it keeps, including metrics history, is in its own [data directory](/docs/data-and-backups/), or PostgreSQL with `DATABASE_URL`.

## Commands per minute

Bullship sends Redis a steady trickle of commands even when nobody has it open. They feed
[metrics history](/docs/metrics-history/), the History tab and the Metrics page. Every 15 seconds
Bullship asks which queues have new BullMQ events, with one `XREAD` per 100 queues, and reads only
those. It also reads each queue in full every 5 minutes, to catch changes that add no event, such
as a drain by another tool. It finds new queues with `SCAN` once a minute.

Alerts send nothing while no rule exists, and neither does `/api/metrics` until something scrapes
it. In the benchmark, 300 queues with no new jobs and nobody looking cost about 620 commands a
minute, and 4 queues about 30:

| What, nobody looking | 301 queues | 4 queues |
| --- | ---: | ---: |
| History: each queue read in full every 5 minutes | 583 | 8 |
| Finding queues (`SCAN`, once a minute) | 24 | 17 |
| History: which queues have new events (`XREAD`, every 15 s) | 12 | 4 |
| Alerts with no rules, `/api/metrics` with no scraper | 0 | 0 |

That is about 10 commands a second at 300 queues, a tiny load for Redis. They are all reads: they
add nothing to Redis's memory, its AOF or its replicas. On Redis billed by memory or by the hour,
which covers self-hosted Redis, Redis Cloud and ElastiCache nodes, they cost nothing extra.

They only add to the bill on a Redis that charges per command, such as Upstash pay-as-you-go.
There, 620 commands a minute comes to about 27 million a month. To send none, turn history off
with `BULLSHIP_HISTORY_DAYS=0`; the History tab and the Metrics page go with it.

## Redis Cluster

Redis Cluster isn't supported yet. Bullship talks to the one node in the URL, so it would miss
queues stored on other nodes. The Connections page and the Add connection test say so when `INFO`
reports `redis_mode:cluster` (`server_mode:cluster` on Valkey).
