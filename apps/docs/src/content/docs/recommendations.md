---
title: Recommendations
description: Changes worth making to your queues and Redis, each with the numbers behind it, worked out from what Bullship already reads.
---

Bullship looks at the history, settings, failed jobs and schedulers it already reads, and suggests
changes: raise a worker's concurrency, add a limiter, fail fast on an error retries never fix, keep
fewer finished jobs, give long jobs a longer lock. Each recommendation shows the numbers behind it,
links to the History tab or the jobs that show them, says what to change and where, and what to
expect.

Bullship applies none of them. Settings stored in Redis link to the queue's **Settings** tab;
settings in your code come with a snippet naming the option.

## Where they show

- The **Recommendations** page lists every queue's, with a count in the sidebar.
- Each affected queue's page shows its own as a one-line strip above the tabs; **Show** opens them.
  Findings about the whole connection, such as its eviction policy, stay on the Recommendations page.
- AI agents get the same findings from the [MCP tool](/docs/mcp/) `list_recommendations`.

## What Bullship can't see

Bullship sees Redis. It can't see your worker hosts' CPU, your database's connections or a
provider's quota, so each recommendation says what it is based on and names those risks. Worker
concurrency isn't stored in Redis either: Bullship infers it from the most jobs your workers have
held at once, and says so.

A rule says nothing when its evidence doesn't hold up. A wrong recommendation is worse than none.

## The checks

| Check | Recommends | When | Stays silent when |
| --- | --- | --- | --- |
| Worker concurrency | Raising `concurrency` in your worker, at most doubling it | Over the last 30 minutes, jobs waited (p95 at least 30 s, median at least 5 s, jobs waiting in at least 60% of minutes) while every worker ran as many jobs as it ever had, in at least 80% of those minutes | Workers dropped below their most while jobs waited (something else holds them back); a worker connected less than 15 minutes ago; the queue is paused; a global limit is what holds it |
| Global limits | Raising the global concurrency or rate limit in the Settings tab | Jobs waited as above while the queue ran at its global concurrency, or finished jobs at its global rate limit, in at least 80% of those minutes | The limit isn't reached. It also says a limit is often there on purpose |
| Rate-limit and timeout errors | A limiter, fewer jobs at once, or a longer timeout | At least 30% of the last 24 hours' failed jobs, and at least 20, are a service refusing (429, too many requests or connections, quota) or a timeout | Fewer failures, or a smaller share |
| Errors retries never fix | Throwing `UnrecoverableError` for that error | At least 20 retried jobs failed, each with the same error on every attempt, and none of the newest completed jobs recovered from it on a retry | A retry fixed it even once; completed jobs are removed at once, so Bullship can't tell; the error is a rate limit or timeout |
| Memory held by finished jobs | Setting or lowering `removeOnComplete` or `removeOnFail` | A queue's kept completed or failed jobs, measured with `MEMORY USAGE` on jobs spread through the set, hold at least 20% of Redis memory, and keeping a day of completed jobs (a week of failed ones), counted from the jobs Redis keeps, would free most of it | Redis holds under 32 MB, or the queue keeps under 10,000 such jobs |
| Stalled jobs | A longer `lockDuration`, or a sandboxed processor | At least 5 stalls in the last 30 minutes, spread over at least 3 five-minute slots, on jobs that run long (p95 at least 10 s, or longest at least 30 s), or that hold a slot for minutes while few finish, as jobs that lose their lock do | Stalls come in one burst, or come before the connected workers' last restart; jobs are short |
| Schedulers on the same minute | Spreading their run times over the hour | At least 4 schedulers on a queue fire in the same minute, and the jobs they add wait at least 3 times longer than usual (and at least 10 s) in most of those minutes | Jobs don't wait more then. Needs 3 hours of history |
| Redis eviction policy | `maxmemory-policy noeviction` | The policy is anything else and Redis has a `maxmemory` | No `maxmemory`: Redis never evicts |

The concurrency, global limit, stall and scheduler checks use [metrics history](/docs/metrics-history/),
and wait until it covers enough minutes. With `BULLSHIP_HISTORY_DAYS=0` they are off and the page
says so.

## Dismiss and snooze

Operators and admins can dismiss a recommendation, or snooze it for 1, 7 or 30 days, for everyone
on that connection. A dismissed one stays dismissed until someone restores it. Each dismiss, snooze
and restore goes in the [activity log](/docs/auth-and-roles/#activity) with who did it. Viewers, and
everyone in [read-only mode](/docs/read-only-mode/), only read. Bullship keeps these choices in
`recommendations.db` in its data directory, or in PostgreSQL with `DATABASE_URL`, not in your Redis.

## What it costs Redis

Nothing while nobody looks. When someone opens a page that shows recommendations, or an agent calls
`list_recommendations`, the checks run once for the connection and everyone shares the result for
5 minutes, on every instance when several share PostgreSQL. Most checks start from metrics history and Redis `INFO`. Only the queues those point to
are read from Redis, with bounded scripts, and at most a few queues per check: 20 for limits, 10 for
errors, 10 for stalls, 5 for memory and 5 for schedulers.

Errors and recommendations are quoted by their fingerprint, which hides
[redacted](/docs/redaction/) values, emails and ids, so no job's details end up in a title.

To turn recommendations off:

```sh
BULLSHIP_RECOMMENDATIONS=false
```
