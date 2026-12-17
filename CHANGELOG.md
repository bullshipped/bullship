# Changelog

Bullship's releases, newest first. Upgrading is described in the docs under
[Upgrading](https://bullship.app/docs/upgrading/).

## 0.4.10 (2026-12-17)

### Traces
- `BULLSHIP_TRACES_IN_MEMORY=true` keeps traces in memory instead of `traces.db`, for platforms
  where each file access is slow, such as sandboxed container runtimes
  ([#14](https://github.com/bullshipped/bullship/issues/14)). There, storing spans and deleting old
  traces to stay under `BULLSHIP_TRACES_MAX_MB` took SQLite about 2,000 small reads and writes per
  1,000 spans and could keep a core busy; in memory it takes none. Traces then start empty at every
  restart and use about 1.25 times `BULLSHIP_TRACES_MAX_MB` of memory. Off by default. Thanks to
  @simon-pandektes for the measurements and the patch.

## 0.4.9 (2026-12-17)

### Traces
- Once `traces.db` reaches `BULLSHIP_TRACES_MAX_MB`, pruning no longer holds the server for
  seconds ([#14](https://github.com/bullshipped/bullship/issues/14)). It used to delete a tenth of
  the file and give the space back to the disk in one go, after the upload that filled it; on a
  slow disk that took 4 to 12 s, during which no page or sign-in was answered. It now deletes in
  small steps and lets requests run every 20 ms, and keeps up to a tenth of the file free for new
  spans instead of shrinking it only to grow it again. The load line shows it as "traces pruned".

## 0.4.8 (2026-12-17)

### Sign-in
- With `DATABASE_URL`, sign-in and session checks keep working while the server is busy. Opening a
  PostgreSQL connection could outlast its 5 s timeout on a busy event loop while the database sat
  idle, so pages answered 503 and the log filled with "Connection terminated due to connection
  timeout" ([#14](https://github.com/bullshipped/bullship/issues/14)). Bullship now keeps 4
  connections open between requests, and a session verified in the last 5 minutes still lets its
  requests in when the database doesn't answer. Signing out or any other change to an account
  ends that at once.

### Server
- When the event loop runs a second or more late (p99 over a minute), Bullship prints one line a
  minute: how late, CPU, memory, the size of `traces.db`, and the work that took the most time
  (requests by route, storing trace uploads with their span counts, metrics-history rounds).
  `BULLSHIP_LOG=load` prints it every minute; see Install › When it is busy.

### Docs
- Install says that `traces.db` on a disk the platform keeps in memory, such as `/tmp` on
  Scaleway's Sandbox v2, counts toward the container's memory.

## 0.4.7 (2026-12-07)

### Jobs
- Retry failed can retry every failed job in a queue, not just the first 1,000: when a queue has
  more, the confirm dialog offers "Retry all". It moves them 1,000 at a time with a 10 ms pause
  between (each step takes Redis about 3 ms), shows how many have moved, can be stopped, and ends
  with the count moved and any left. Jobs that fail after it starts aren't retried. It needs the
  same operator role as Retry, and the activity log records it.
- `POST …/bulk/retry` answers `moved` and `remaining`. With `{ "all": true }` it keeps going for
  up to a second and answers `before`; send it back with the next call until `remaining` is 0.
  The MCP tool `retry_failed_jobs` still moves at most 1,000 a call, and now says how many are
  left.

### Queues
- The queue list has a Throughput column: jobs finished, completed and failed, per minute over the
  last 5 full minutes. It comes from the BullMQ metrics the list already reads, so it costs no
  extra Redis reads, and it is empty for a queue whose workers don't record metrics. It sorts like
  the other columns, and a group's row sums it.
- Drag a column header to move the column, or press Alt+Shift with an arrow key; Queue stays first.
- The queue list keeps its column order, its sort and which groups are collapsed in the browser,
  so they survive a reload. A link that names a sort still opens with that sort.

### Site
- The README has a Traces section, with a failed job's trace, and the repository has an issue
  template for bug reports.

## 0.4.6 (2026-12-03)

### Upgrading
- Metrics history gets a nullable `days` column in its `rolled` table, and a day row per queue
  and day next to the hour rows (about 4% more space). At start, Bullship fills in the days it
  already keeps, 7 days a reading, so 90 days take about 3 minutes; until then those days read
  as hours.

### Metrics
- The Metrics page's 24 h range loads about 5 times faster with hundreds of queues, and its
  server reads a sixth of the rows: whole hours come from the hourly rollup, the chart's minutes
  are added up in the database, and the page's trends are one query instead of one per queue.
- The 7, 30 and 90 day ranges read a row per queue and day: with 340 queues the 90-day range
  sends 19 MB from PostgreSQL instead of 290 MB, and loads in 2 s instead of 30 s over a
  100 Mbit/s link.
- The page's figures are read once a minute and shared: polling, sorting, searching and paging
  in that minute answer in a fraction of a second. They show the same numbers, since history
  changes once a minute.

## 0.4.5 (2026-12-02)

### Queues
- Paused queues stand out: a violet pause sign instead of the gray ring idle queues have, in
  the queue list, the queue page, the sidebar, ⌘K and next to queue names on Schedulers, Flows
  and Alerts. Status pills start with their state's shape (dot, pause sign or ring), so they read
  without color too. The sidebar's Queues link counts paused queues, and a closed group says how
  many of its queues are paused.
- ⌘K colors queues by the same status as the queue list, so an idle queue is gray there too.
- Active jobs are blue wherever failed ones are red: the queue list's Active column, a group's
  Active sum, the Active tab's count and an active job's State.

## 0.4.4 (2026-12-01)

### Upgrading
- At start, Bullship adds a nullable `email` column to the sign-in `account` table, in SQLite or
  PostgreSQL. It stays empty for Google and GitHub accounts until their next Connect or sign-in.
- Errors whose message starts with a line break, such as Prisma's, leave the "(no reason)" group
  for one named after their first line with text. If "(no reason)" was resolved or muted, those
  errors show up again under the new name and need resolving or muting again.
- Dismissing a queue from the Needs attention badge writes a hash to Redis,
  `bullship:attention:<prefix>`, next to the `bullship:errors:…` hashes the Errors tab keeps.
  Viewers and read-only mode can't dismiss.

### Sign-in
- Connecting and disconnecting Google or GitHub, and changing or setting your password, moved
  from the menu under your name to Settings › Your account; the menu keeps Sign out. Each
  provider set up on the server has a row there that says whether it is connected and, for
  accounts connected or signed in with from now on, which Google or GitHub address it is.

### Queues
- An error whose message starts with a line break, as Prisma's do, is named by its first line
  with text, such as "Invalid `prisma.verdictParsed.create()` invocation:", where the Errors tab
  said "(no reason)" and put every such error in one group. A group that was resolved or muted as
  "(no reason)" shows up again under its new name. Schedulers' run history names these failures
  the same way.
- An open error in the Errors tab no longer draws its chart and facts under the stack trace when
  the window is narrow or the job id is long: the stack trace goes below the chart when there is
  no room beside it, a long job id gives up its middle as a long queue name does, and on a phone
  the buttons go under the error's name.
- An error's attempts read "1 of 1" for a job added without `attempts`, where they read "1 of 0".
- A queue can be dismissed from the Needs attention badge, for everyone on the connection, by an
  operator or admin. It stays dismissed while it has the same problem or a milder one, and comes
  back when it gets worse, has a different problem, or recovers and then has another. The open list
  shows dismissed queues, who dismissed them and when, with Restore; Activity records both. The
  table's status and its Needs attention filter still show dismissed queues.

## 0.4.3 (2026-12-01)

### Queues
- The failed jobs Bullship keeps for error grouping (so a poll reads only new failures) are capped
  at 8 MB per queue and 24 MB in all. In 0.4.2 they were capped at 50,000 jobs, so several open
  Errors tabs on queues with 10,000+ failed jobs pushed each other out and every poll read all
  their jobs again: with the home page and three Errors tabs open, 300 ms of Redis time every
  15 s, where it is now about 5 ms.
- Finding queues costs far less Redis time on a Redis with many keys. It scans every key, so it
  used to be most of what Bullship asked of Redis: with 3 million keys and one page open, 8.6 s of
  Redis time and 18,000 `SCAN`s a minute, where it is now 0.18 s and 300. Bullship waits 200 times
  as long as the last search took before searching again (and still at least 10 seconds while a
  page is open, a minute otherwise), so on that Redis a new queue takes up to about 8 minutes to
  appear in the list. A queue opened by its link shows up at once, and Prometheus scrapes and
  history no longer wait for a search. An alert rule on all queues or a pattern still sees a new
  queue within a minute on any Redis, and within its next check (30 s) on a Redis where searching
  is quick; before, that took up to 90 s.

### Flows
- Refreshing the queue list, which viewers can do, no longer stacks up reads of flows. Each refresh
  started a new read of every queue's flows while the one before went on to its 100,000-job budget,
  so refreshing again and again ran several at once. A newer read now stops the one it replaces.

## 0.4.2 (2026-11-30)

### Upgrading
Behavior that scripts, dashboards and alerts may notice:
- `GET /api/c/:conn/queues/:queue/jobs/:id/trace` answers with `dropped`, the number of
  spans the job's traces refused once they held 2,000, instead of the `truncated` boolean.
- `bullship_queue_oldest_waiting_seconds` in Prometheus, the "Oldest waiting job" alert and
  History count a job's age from when it became ready, so time it spent delayed no longer counts,
  and they count prioritized jobs. A queue whose jobs all have a priority now has an age, and may
  fire an alert that never fired before.
- A "Failed jobs" rule on a queue with `removeOnFail` counts the jobs BullMQ removed too, so it may
  fire where it never did. A rule on a queue that doesn't exist reports an error instead of 0.
- While Redis hangs or a command times out, the API answers 503 instead of 500.
- At start, alert destinations named after their whole host or their email address are renamed,
  and stored alert history is rewritten in place to use the new names and to remove addresses
  from its send errors. Later starts find nothing more to change.
- Deleting a parent job, from its page, in bulk or through the API, keeps its child jobs. Before,
  BullMQ deleted them with it.
- A write (retry, remove, promote, pause, add a job and the rest) to a queue that has no `meta` key
  in Redis answers 404 and creates nothing. Bullship lists only queues with a `meta` key, so this
  changes nothing for the queues it shows.

### Security
- Viewers and operators, including their API tokens and visitors with `BULLSHIP_AUTH=viewer`,
  see only an alert destination's name and kind. Admins see only the URL's host, or the email
  address. Before, everyone who could open Bullship saw the first segment of a destination URL's
  path, which some services use for the secret itself, and the first characters of a PagerDuty
  key. Versions 0.1.0 to 0.4.1 are affected. Admins who saved a webhook URL with a secret in its
  path, such as a token or a private topic, should rotate that secret after upgrading and update
  the destination.
- A webhook added without a name is named after its site, such as `example.com`, rather than
  its whole host name, which some services make secret too, and an email destination added
  without a name is named `Email` rather than its address; existing ones named so are renamed at
  start. Errors from failed alert sends, which a rule's history shows to viewers, leave out the
  destination's address and its host's subdomains, and history recorded by earlier versions is
  cleaned the same way at start.

### Jobs
- Bullship's writes leave a queue's BullMQ settings alone. Every write, even one that failed with
  "not found", wrote BullMQ's defaults over the app's: `opts.maxLenEvents` became 10,000, so the
  app's next event trimmed a longer event stream to about 10,000 entries, and the Settings tab
  showed Bullship's BullMQ version as the app's. A write to a queue that doesn't exist is now a 404
  and no longer creates it. Versions 0.1.0 to 0.4.1 are affected; an app that keeps a longer event
  history restores its setting when it next starts its Queue.
- Retrying, removing, promoting, editing or duplicating a job no longer copies the queue's whole
  wait list inside Redis to find the job's state. At 200,000 waiting jobs each action blocked Redis
  for 40 to 80 ms, and removing 1,000 jobs at once for about 30 seconds; now each job takes under a
  millisecond.
- The Jobs table no longer keeps showing jobs that left it. Its rows still stay put while you
  look, but a job that ran, finished or was deleted is dimmed and says where it is now ("Now
  completed", "Gone") until you clear it, bring in new jobs, or Auto-update does; a job deleted
  while active stops counting "running". The tab counts, the pager and the bulk actions count the
  jobs there are now, as the header does, instead of those there were when the view opened.
  Versions 0.1.0 to 0.4.1 are affected.
- A queue obliterated while its page is open shows "No queue named …" instead of its last jobs,
  counts and actions. A Jobs or Queues page past the end, such as a link kept after jobs finished,
  opens the last page instead of "No BullMQ queues found under this prefix" or "5,001–5,000 of 61
  jobs".
- A job whose hash BullMQ can't read, such as one another tool wrote with options that aren't
  JSON, is refused with a 422 that says why, instead of a 500.
- A job's page shows the times of earlier attempts that BullMQ retried without a backoff. BullMQ
  records those retries as the job going back to waiting, which Bullship took for a stall, so
  every job without a `backoff` option showed only its latest attempt.
- Earlier attempts are found by reading the queue's event stream backwards from the job's latest
  attempt, at most 20,000 entries, and stopping once each attempt has its times. Before, the read
  started where the job was added, so with a long stream (a large `streams.events.maxLen` on a
  busy queue) it ran out before reaching the later attempts.
- When the oldest attempts have no times, the page says why under the timeline instead of only in
  a tooltip: BullMQ trimmed their events (with the time of the oldest event the stream keeps and
  its `streams.events.maxLen`), or they are further back than Bullship reads for one job.
- Editing a job's data, duplicating a job, and its Data, Return value and Options tabs keep every
  number as stored. Before, integers past 2^53, such as 64-bit ids written by producers in other
  languages, lost their last digits and `1.10` became `1.1`: saving an edit to one field wrote the
  rounded numbers of every field back to Redis, Duplicate queued a copy with them, and Add job
  rounded the numbers typed into its data. A browser older than Safari 18.4 or Firefox 135 shows
  such data as stored text and can't save it.
- Duplicate leaves out the job's deduplication option, so it always adds a copy. Before, while the
  original still held its deduplication id it added nothing and opened the original as if it were
  the copy, and with `replace` on it deleted the original delayed job instead.
- Deleting a parent job, from its page or in bulk, keeps its child jobs, in whatever queue: those
  that haven't run still run. Before, BullMQ deleted them all with it and the dialog didn't say
  so. The dialog now says how many children the job has and that they stay, and for a child, that
  its parent stops waiting for it.
- A job whose data or return value is a list shows a row per item. Before, it said "No data" or "No
  return value".
- A job's log lines are cut to 4 KB inside Redis, a few MB of lines per script. Before, a page of
  log lines came into Bullship whole: 100 lines of 1 MB took 220 MB of its memory for one request,
  enough for a few viewers to run it out of memory, and blocked Redis for 55 ms.
- Job names are cut to 1,000 bytes in job lists and on the job page, and progress to 256 KB on the
  job page, which says how much it shows. Before, a 5 MB name was sent on every list refresh.
- A job whose hash is gone, or has no name or timestamp, gets a row in the jobs list ("Job data
  missing" when the hash is gone) instead of being left out while still counted in the total.
- Jobs written by BullMQ before version 5, which store `attemptsMade` instead of `atm`, show their
  attempts, and a failed job always shows its error. Before, such a failed job read "Failed after 0
  of N attempts" and its error was shown nowhere.
- An active job whose lock expired because its worker died reads "Stalled", in the jobs list and on
  its page, which says no worker holds it and when BullMQ will move it back. Before, it read
  "Running" forever, with a note that its worker was renewing the job's lock.

### Flows
- An opened flow lists each parent's jobs in the order they started, earliest first, with jobs
  that have not started after them by when they were added, then by name. A sub-flow sits where
  its first job started, and large fan-outs order their per-name rows the same way. Before, the
  jobs came in the order Redis kept them: those still waiting or running first, in no set order,
  then the finished ones in the order they finished. While a flow runs, a job moves only when it
  starts. The order comes from times Bullship already reads, so a flow costs no extra Redis reads.
- The Flows page costs Redis far less. It read every queue's flows on every poll, about 5.5 ms of
  Redis per queue for each viewer. It now reads a queue again only when its jobs changed, and only
  the jobs that finished since; people viewing the same page share one reading for 5 seconds. An
  opened parent with 200,000 children reads at most 2,000 of them, failed ones first, instead of
  every one on each poll.
- The Flows page lists every unfinished flow, including a parent still waiting, running,
  prioritized or delayed after its children finished. A parent whose failure BullMQ deferred
  counts as failed, as its job page now says. A failed child inside a fan-out group blocks its
  parent, large flows list every queue they use, and the percent done rounds down, so a flow with
  one job left never reads 100%.

### Queues
- A queue page no longer blocks Redis for seconds. Its Errors count grouped the newest 10,000
  failed jobs in one Lua script every 15 s, on every tab, which kept Redis from answering anyone,
  workers included, for 0.5 to 5 s on a queue with long error messages. Bullship now reads failed
  jobs' reasons 500 at a time (about 10 ms each) and groups them itself, and keeps what it read,
  so a poll reads only the jobs that failed since. On 100,000 failed jobs the longest Redis block
  went from 5.1 s to 11 ms, and a poll with no new failures costs about 2 ms. The home page's
  Needs attention rows and the error filter (a group's Show jobs) do the same, and the groups and
  their fingerprints are unchanged.
- A long queue name fits on one line in the ⌘K search, the sidebar, the queue list, the Needs
  attention list and the breadcrumb. It gives up its middle rather than its end, so queues that
  share a long prefix such as `prod.eu-west-1.billing-service.invoices.` still look different, and
  in the search what you typed stays in view, in bold. Hovering shows the whole name, and screen
  readers read it whole. In the search, a long name no longer pushes the queue's health onto two
  lines.
- On a queue's page a long name without a `.` or `-` to break at wraps onto more lines, where on a
  phone it used to run off the screen; the Pause, Retry and Add job buttons move below it when there
  isn't room beside it. Dialogs that ask you to type the queue name, such as Obliterate, wrap it
  inside the dialog instead of past its edge.
- A queue name with invisible characters shows them, so it can't pass for another queue: a
  right-to-left override, which made `RTL\u202Eevil` read as `RTLlive`, a zero-width space or other
  control and format characters show as escapes such as `\u202E`, and spaces at either end or in a
  run show as `␣`. This holds wherever a queue is named: its page, the breadcrumb, the sidebar, the
  queue list, the ⌘K search, Metrics, Schedulers, Flows, Alerts, Activity and the dialogs. Drain
  and Obliterate accept the name as shown when you type it to confirm.
- On a queue's Workers tab, "Processed, last hour" counts every run in the hour, not only those of
  the workers in the table. Before, runs by unnamed workers that can't be told apart, by workers
  that have left, and by a worker whose name has a space (Redis refuses it as a connection name, so
  that worker is never listed) were left out, while the card blamed Redis for keeping too little.
  Below the table, Bullship says whose runs those are, and why a worker with a space in its name
  isn't listed. The MCP `list_workers` tool returns the same total.
- With more than 50 queues, one click on a column header sorts the queue list. Before, the arrow
  moved but the rows stayed in the old order while the pointer was on the table, so it took
  several clicks, or a click elsewhere, to see a sort.
- The queue list no longer breaks with "Something went wrong on this page" while the number of
  queues crosses 50 (20 for the sidebar). An answer from before the change and one from after
  used to switch the page between its two ways of listing queues without end.
- On a phone, a queue's section tabs (Jobs to Settings) scroll sideways on their own, keep the open
  tab in view, and fade at the right edge while more tabs are hidden. Before, they were wider than
  the screen and the whole page scrolled sideways.
- "Oldest waiting job" on the queue page, in alerts, in Prometheus
  (`bullship_queue_oldest_waiting_seconds`) and in History counts prioritized jobs, and is no
  longer reset by a `lifo` job or raised by time a job spent delayed. Before, a queue whose jobs
  all had a priority showed "none waiting" and its alert never fired, one `lifo` job reset the age
  to 0, and a job delayed for 10 minutes fired the alert the moment it became ready.
- "The backlog grows by about N a minute" counts the jobs added in the last 5 minutes. A backlog
  nothing is added to says when the last job arrived instead of growing, and a fast one is no
  longer shown as at most 50 a minute.

### Deleting from a queue
- Drain moved from a queue's Settings › Actions to its Danger zone, beside Clean and Obliterate.
  Each row says what it removes and what it keeps, with the counts.
- Drain now asks you to type the queue name, as Obliterate does. Its dialog lists how many waiting,
  prioritized and delayed jobs it deletes and what it keeps, and warns that a parent job in another
  queue waiting on them starts without them. Before, it took one click, and Enter confirmed it.
  Each scheduler's next run is left out of the count, since drain keeps it.
- The Waiting tab no longer has a Drain button; it links to the Danger zone. That button always
  failed with "Give the queue name as confirm to drain it". Delete on a filtered Waiting view still
  asks for the queue name; Failed and Completed offer "Delete N…" with a plain confirm.
- A confirm that deletes without asking for the queue name starts on Cancel or on its own fields,
  so Enter alone never deletes.
- A viewer, or a visitor with `BULLSHIP_AUTH=viewer`, sees in the Danger zone why its buttons are
  off, not only in a tooltip.

### Schedulers
- A scheduler that ran its `limit`, passed its end date, or lost its next job shows as ended,
  with no next run. BullMQ keeps such a scheduler with the time of its last job, so it read "due
  now" with one more run forever and led the Next run card and Ending soon.
- Upcoming runs match what BullMQ adds: a limited scheduler no longer counts one run too many
  while its job is overdue, an every-N scheduler whose job is overdue no longer skips the slot
  after it, and an every-N scheduler counts the run it adds just before its end date.
- Schedules faster than a minute read "every 5 s · 17,280 runs" rather than "every 1 min · 5,000
  runs", and "jobs a day" counts every run instead of stopping at 5,000 per scheduler.
- A queue lists up to 500 schedulers, those that run soonest, instead of 100, and the Schedulers
  card counts all of them and says when not all are listed. Before, the rest were left out without
  a word.
- People looking at the same queue's schedulers share one reading for 9 seconds, and a cron's
  runs are counted per day and hour instead of one by one, so the Schedulers tab and page no longer
  hold up Bullship's other requests while they work out the next 24 hours.

### Metrics
- The Finished column sorts by the jobs it shows, completed and failed. It used to sort by
  completed jobs only, so a queue with many failures could sit below one that finished fewer jobs.
- Until queues have enough jobs to compare run times, the default order puts the busiest first
  instead of A to Z, so sorting by Queue now changes what you see.

### Alerts
- When Redis goes down, "Waiting jobs", "Failed jobs", "Oldest waiting job" and scheduler rules
  show that they can't be read and stay as they were. They used to read 0, so every firing rule
  sent "resolved" at the start of an outage and fired again once Redis was back.
- "Redis unreachable" fires within seconds when Redis hangs (a long script, a fork stall, a
  network that drops packets) instead of refusing connections. It was checked after the
  connection's other rules, each of which waited 30 seconds for Redis, so it read Redis only once
  it was back and never fired.
- A destination that doesn't answer no longer holds up the checks. Notices went out one at a time
  during the check, each waiting up to 10 seconds, so a hanging webhook with 12 queues firing
  delayed every rule on the connection, "Redis unreachable" included, by 2 minutes. This and the
  two above affect versions 0.1.0 to 0.4.1.
- "Failed jobs" counts the jobs that failed even when `removeOnFail` removed them. It counted only
  the failed jobs BullMQ kept, so with `removeOnFail: true` it always read 0, and with
  `removeOnFail: 5` it never read more than 5 and never fired, however many jobs failed. When the
  failed set may be missing some, it also counts the queue's `failed` events (at most 5,000 stream
  entries per check) and BullMQ's failed metrics, and takes the highest. The rule editor's preview
  no longer rebuilds the last 24 hours from such a failed set. Versions 0.1.0 to 0.4.1 are affected.
- A rule on one queue that doesn't exist, from a typo or because it was obliterated, says "There is
  no queue named … on this connection" instead of reading 0. A "no workers" rule on such a name
  fired, and the others never could.
- While Redis hangs, requests get a quick 503 "Redis is not answering" once it has left a PING
  unanswered for 5 seconds; they waited 30 seconds and got a 500. Requests already waiting get a
  503 after 30 seconds instead of a 500.

### Metrics history
- A restart, or another instance taking over history with PostgreSQL, no longer counts the last
  seconds of jobs twice: a queue's first reading starts where the last recorded one ended.
- A queue whose `metrics:completed` counter stopped, because its workers no longer record
  metrics, is counted from its jobs instead of reading 0 finished. The queue list and page treat
  such metrics as off once a job finishes more than two minutes after the counter last moved.
- Without BullMQ metrics, jobs from a worker whose clock is behind Bullship's are counted. Before,
  a worker 5 seconds behind lost about a third of its jobs from History.
- The History tab compares p95 with the range before only when both have 20 jobs, as the Metrics
  page does, and Wait p95 says every job was retried, instead of "no jobs started", when jobs
  finished but none on its first attempt.

### Activity
- An admin's change to a person (role, remove, ban, unban, password reset) names them by email,
  not by account id, which said nothing once they were removed.
- Asking to change your email to one another account has is recorded only when the email did
  change. Before, Activity recorded it though nothing changed, so anyone could make the log say
  they took someone's email.

### MCP
- `get_job` takes `trace: true` to return the job's trace as well. Agents get the same spans as
  the Trace tab: the request that added the job, each attempt and the calls inside it, one line
  each with its start, duration and error. Up to 100 spans are listed. Attributes and events,
  redacted like the Trace tab, are shown for the call `traceCall` names and up to four other
  calls that failed, with each value cut at 1,000 characters. With traces off, `trace` says so
  instead of being left out.

### Traces
- A job that makes more than 2,000 traced calls shows its trace. A trace still keeps 2,000
  spans, but past that it keeps jobs' own spans, up to 4,000 in all. Exporters send the job's
  attempt last, after the calls made inside it, so it used to be refused, the trace was thrown
  away 2 hours later, and the Trace tab said "No spans have arrived for this job". The Trace tab
  and `get_job` now say how many spans were not kept.
- A job without a trace of its own, such as one a job scheduler added, shows only the spans of
  its own attempts. Spans don't say which Redis they came from, and a scheduler's job ids are the
  same in every environment that runs it, so with two connections sending traces a job showed the
  other environment's spans too, and could name its failed call as the culprit. An attempt is now
  told by when it started, to the millisecond; when attempts on two connections started at the
  same moment, the Trace tab leaves them out and says why.
- The trace receiver reads only what it keeps: 64 attributes a span, 16 events of each kind,
  16 attributes an event and 128 items a list, and refuses with 413 a request of more than
  2,000,000 protobuf fields or 500,000 JSON objects. A 14 KB gzipped request of millions of empty
  attributes, sent with `BULLSHIP_TRACES_TOKEN`, held Bullship for over a second and took about
  650 MB; six at once held it for 10 seconds. Now such a request is refused in about 100 ms.

### Site
- The landing page's benchmark compares Bullship with six other BullMQ dashboards, one tab each,
  and its header links to Features, Agents, Docs and the changelog. The README and
  `bench/README.md` show the same benchmark.
- The Redis docs say what each command Bullship sends at idle is for and when it costs anything.

## 0.4.1 (2026-11-30)

### Sign-in
- Settings › Activity records people joining, connecting or disconnecting Google or GitHub, as
  0.4.0 said it did. In 0.4.0 those entries were never written.

### Passwords
- Someone who joined with Google or GitHub can set a password, from the menu under their name or
  in Settings › Your account, to sign in with it too. It needs no current password, so it works only
  within 10 minutes of signing in. Change password used to fail for them with "Credential account
  not found".
- Changing or setting your own password is recorded in Settings › Activity, never with the
  password itself. Your API tokens keep working after a change, and the dialog says so.

### Queues
- The attention bar is now a badge beside the Queues title, and it shows only while a queue needs
  attention: with every queue fine the page no longer says "No queues need attention". Being in
  the title's row, the badge comes and goes without moving anything below it. Its list still
  opens underneath on a click, and stays shut when the badge comes back by itself.

## 0.4.0 (2026-11-30)

### PostgreSQL
- With `DATABASE_URL` set, a session check on a connection the database already ended answers
  `503`, like every other request, instead of `500 Failed to get session`; and a connection the
  database ends while a request holds it no longer ends the process. Both were in 0.3.0 to 0.3.2.
  (Added after the release: the tagged changelog missed them.)

### Upgrading
- The Docker image tag `:0.3` stays on 0.3.2. Change it to `:0.4`, in `docker run` or in
  `compose.yaml`, to get this release and its patches.

### Sidebar
- The sidebar collapses to a narrow rail of icons, from the button at the start of every page's
  top bar or the `[` key, and opens again the same way. Each queue keeps its health dot, Alerts
  keeps its red count, and hovering an icon shows its name, counts and health. The browser
  remembers the choice and opens collapsed with no jump. Phones keep the full sidebar.
- The connection name lines up with the page's top bar, and the connection and account menus open
  above the page's tables instead of underneath them.

### Settings
- The `⋯` menu beside Reset password, and the one on API tokens and alert destinations, opens in
  full on top of the page. On the last row it used to be cut off by the table's edge, so its
  Remove item couldn't be seen. Near the bottom of the window it opens upwards.
- Members and API tokens fit narrower windows: they drop Added and Last used first, then put a
  row's role and buttons on a second line, instead of cutting off the buttons at the row's end. On
  a phone the list of settings sits above the section.

### Menus
- Every `⋯` menu, on Schedulers, a queue's Errors and Schedulers tabs, a job, Flows, Alerts and
  Connections, now opens the same way as those in Settings: in full on top of the page and inside
  the window. A scheduler's menu on the last row used to be cut off by the table, and an error
  type's long menu ran past the bottom of the window; it now opens above its button. Each menu
  stays with its button as the page scrolls, puts the keyboard on its first item, and closes on
  Escape.

### Sign-in
- People can sign in with Google or GitHub, through an OAuth app your team makes for its own
  Bullship: set `BULLSHIP_GOOGLE_CLIENT_ID` and `_SECRET`, or `BULLSHIP_GITHUB_CLIENT_ID` and
  `_SECRET`, with `BULLSHIP_URL`. The sign-in page shows a button only for each one set up.
- Nobody gets an account just by having a Google or GitHub account. People connect Google or
  GitHub to their existing account from the menu under their name, signed in; an identity never
  joins an account because the emails match. To let new people join on their own, as viewers, set
  `BULLSHIP_GOOGLE_DOMAINS` (Google Workspace domains, checked by Google's signed `hd` claim) or
  `BULLSHIP_GITHUB_ORG` (active members only, checked at every sign-in).
- Google and GitHub never create the first account: the admin still comes from the welcome
  screen or `BULLSHIP_ADMIN_EMAIL`. Bullship keeps none of the providers' tokens, and joining,
  connecting and disconnecting are recorded in Settings › Activity.

## 0.3.2 (2026-11-29)

### Site
- The landing page has a **Traces** section: a failed job's Trace tab, drawn from a real trace on
  the demo, from the request that added it to the call that timed out.
- Links to bullship.app and its docs preview with the Bullship logo and headline, instead of a
  screenshot (on the landing page) or nothing (in the docs). Nothing in the app changes from 0.3.1.

## 0.3.1 (2026-11-29)

### Docs
- Install and Upgrading use the image tag `:0.3`, and the landing page says v0.3: 0.3.0's docs
  still said `:0.2`, which stays on 0.2.1. Nothing else changes from 0.3.0.

## 0.3.0 (2026-11-29)

### Upgrading
- The Docker image tag `:0.2` stays on 0.2.1. Change it to `:0.3`, in `docker run` or in
  `compose.yaml`, to get this release and its patches.

### Storage
- With `DATABASE_URL` set, Bullship keeps accounts, sessions, API tokens, alert rules and
  destinations, metrics history, the activity log, saved connections and redaction settings in
  PostgreSQL, in a `bullship` schema, instead of its data directory. It then runs where a container
  has no lasting disk, such as Scaleway Serverless Containers or Cloud Run, and on several
  instances at once: one of them, holding a lease in the database, reads Redis for history and
  alerts, and another takes over when it stops. Traces stay in the data directory. Without
  `DATABASE_URL` nothing changes: Bullship keeps its SQLite files, and existing data isn't moved.
- Several instances on one database share the sign-in rate limit, and a change to connections or
  redaction in the app reaches the others within 2 seconds.
- `BULLSHIP_ADMIN_EMAIL` and `BULLSHIP_ADMIN_PASSWORD` make the first admin at start, so nobody can
  claim a new Bullship by opening it first. Two people creating the first account at the same
  moment, even on two instances, no longer can both become admin.
- `DATABASE_URL` must be a `postgres://` URL, and its password never appears in errors or logs.

### Jobs
- An active job's running time counts up once a second, as a stopwatch (`running 0:42`,
  `running 12:06`, `running 1:02:09`), in the jobs list, on the job page and on the Workers tab.
  The jobs list used to work it out only when a poll redrew the table, so it jumped by about 3 s
  at uneven moments, and its text changed width as it went from `946 ms` to `5.47 s` to `5.4 s`.
  Past a minute it moved in 6 s steps (`1.1 min`), and the Workers tab showed `1 min` for a minute.
- Retry all failed and Promote all delayed change at most 1,000 jobs a call, as the docs and the
  MCP tool `retry_failed_jobs` said. They used to keep going until every failed or delayed job had
  moved, however many there were. The confirm dialog says when a queue has more than 1,000, and
  running it again moves the next 1,000.

### Redaction
- A secret in a URL's query string is hidden in errors, logs and error groups, such as the token
  in `GET https://api.example.com/v1?token=…`. The text after `https:` used to be read as one
  value, so the key names in the query were never checked.

### Look and feel
- Menus and popovers grow out of the button that opened them (150 ms). Opened from the keyboard,
  they appear at once, as ⌘K does. Confirm dialogs and every dialog's backdrop fade in like the
  form dialogs (160 ms). The bulk selection bar and the undo toast rise in from the bottom edge
  (200 ms), and the toast fades out when it times out. Pressed buttons shrink slightly. Closing
  anything is instant, and nothing waits for an animation.
- With reduced motion turned on in the system, these fade without moving. The job page, Workers,
  Alerts and Flows no longer pulse or stripe, and switches, chevrons and the progress bar jump to
  their new state. The dialog no longer slides.
- In the sidebar footer, the theme button has the same tooltip as Settings, and both now open
  above the button instead of below the window's edge. Once one is showing, the other shows at once.

## 0.2.1 (2026-11-29)

### Redis
- Each queue's full reread every 5 minutes now comes at its own turn spread over the 5 minutes.
  Queues named in sequence, such as `emails-0001` to `emails-0300`, used to be reread all at once.

### Queue list
- With every queue on one page, the home page polls one list: the attention bar and, up to 20
  queues, the sidebar are worked out from it instead of asking the server again.

### Traces
- Traces are kept only when they include a job's span. Workers' stalled checks also make BullMQ
  spans, about twice a minute per worker, which no job page could show and which filled
  `traces.db` for nothing.
- The demo workload traces every queue, worker and flow when `BULLSHIP_TRACES_TOKEN` is set.

## 0.2.0 (2026-11-29)

### Upgrading
- The Docker image tag `:0.1` stays on 0.1.2. Change it to `:0.2`, in `docker run` or in
  `compose.yaml`, to get this release and its patches.

### Jobs
- A job filter (name, error, data and the rest) searches every job in the tab, not only the newest
  5,000. It reads 5,000 jobs (or 16 MB of payloads) per Redis script, one script at a time per
  connection, so Redis answers everyone else between batches. While it reads, the filter row says
  how far it has got and how many jobs match so far; a page that polls doesn't read the tab again.
  Bulk actions on a filtered view and MCP's `list_jobs` search the whole tab too.

### Traces
- The job page has a **Trace** tab: the request that added the job, each attempt, and every call
  the worker made, on one time axis, from the OpenTelemetry spans BullMQ already emits with
  `bullmq-otel`. A failed job's **Error** tab names the call that failed, such as a database query
  that timed out, and `get_job` over MCP returns it as `traceCall`.
- Bullship receives spans over OTLP/HTTP (protobuf or JSON, optionally gzipped) at
  `/otlp/v1/traces` once `BULLSHIP_TRACES_TOKEN` is set, and keeps only traces that include a
  BullMQ span, in `traces.db` in the data directory: 7 days and 256 MB by default
  (`BULLSHIP_TRACES_DAYS`, `BULLSHIP_TRACES_MAX_MB`). Nothing is written to Redis.
- Redaction applies to span names, attributes, events and messages before they are stored, and
  again when they are read. Requests, spans per trace and attribute sizes are capped.

### MCP
- `list_jobs` finds jobs by text in their data, such as an email address or order id, without
  searching redacted fields. Agents found one job in 8 calls instead of about 90.
- New tools: `get_run_times` (median, p95 and longest run time per job type), `change_job`
  (priority or delay), and `remove_jobs`, which deletes failed jobs with one exact name or error
  only when a second call confirms the count the first one gave. It is the only delete over MCP.
- The server's instructions name each connection, so an agent's first call has it right.
- `bench/mcp-eval` runs agents on on-call tasks against a seeded fleet and scores them.

### API tokens
- An operator token deletes only with **Can delete** on, off for new tokens. Without it, removing
  jobs or schedulers and cleaning, draining or obliterating queues answer `403`, over the API and
  MCP, and MCP doesn't offer `remove_jobs`. Tokens made earlier keep deleting, as they could.
- `BULLSHIP_API_TOKEN` and `BULLSHIP_API_TOKEN_ROLE` set an API token in the environment, a viewer
  or an operator that can't delete, so a script or an AI agent can use the API and MCP from the
  first start, before anyone signs in.
- Without a token, `/api` answers `401` with `WWW-Authenticate: Bearer` and says how to send one.
  `/.well-known/*`, `/llms.txt` and `/llms-full.txt` answer a JSON `404` instead of the app's page.

### Settings
- `BULLSHIP_HISTORY_INTERVAL` sets how often history reads each queue, from 15 s (the default) to
  60 s. Longer sends Redis fewer commands, for Redis billed per command such as Upstash
  pay-as-you-go; wait and run times then come from fewer sampled jobs.

## 0.1.2 (2026-11-28)

### Security
- With `BULLSHIP_AUTH=viewer`, `/api/health` answers visitors with only `{"ok":true}`, as it does
  for anyone not signed in elsewhere. 0.1.1 showed a public read-only Bullship's process memory,
  Redis clients and caches to everyone.

### Package
- The npm package describes itself for search, with keywords, bullship.app as its homepage, and
  `mcpName` naming its MCP Registry entry, `io.github.bullshipped/bullship`.

## 0.1.1 (2026-11-28)

Security fixes, far fewer Redis commands, and steadier pages.

### Upgrading
- With `BULLSHIP_SECRET_KEY` set, back up the new `secret-salt` file with the data directory:
  saved connection URLs and alert destinations can't be read without it.
- Draining a queue through the API now needs the queue's name: send `{"confirm": "<queue>"}`, as
  obliterate does. The app sends it for you.

### Security
- Files in the data directory are written owner-only (0600), and existing ones are set so at start;
  Bullship warns when others can open the directory.
- `BULLSHIP_SECRET_KEY` is stretched with a random salt per install and a higher scrypt cost;
  saved URLs and destinations are encrypted again at start.
- The activity log records each person's account id and email with their name, and people's own
  name and email changes; admins can no longer impersonate users, and an error's "resolved by"
  comes from the server.
- One person may have 8 heavy reads waiting per connection; past that they get 429 with
  Retry-After, so their flood doesn't make everyone else's views wait.
- `/api/health` returns only `{"ok":true}` without sign-in.
- The Docker image declares `VOLUME /data`, and CI pins its actions by commit.

### Fewer Redis commands
- Bullship sends far fewer commands to Redis when nobody has it open, which matters on Redis
  billed per command, such as Upstash pay-as-you-go. History, alerts and the Prometheus endpoint
  ask Redis with one `XREAD` per 100 queues which queues have new BullMQ events, and read only
  those; a quiet queue keeps its last reading and is read in full every 5 minutes anyway. The
  history script reads less per queue too.
- The queue list rereads only the queues that changed, and the job list's default sort and its
  "N new jobs" count read finish times from Redis's sorted sets instead of from every job.
- Connection health (`PING` and `INFO`) is checked when the Connections page asks, at most every
  10 s, instead of every 10 s around the clock.

### Interface
- Pages draw once, complete: each holds its first draw until its data is in, for up to 300 ms,
  and the attention bar, job tables, error list, alert editor and tab counts keep their place
  instead of shifting as data arrives.
- The UI preloads its fonts, keeps a scrollbar gutter and uses tabular digits, so text doesn't
  reflow or change width as numbers tick.
- Keyboard focus is one outline ring on every control, and the alert rule and connection drawers
  keep Tab inside them like dialogs do.

### Fixes
- Settings › Members shows when each person last used Bullship. It used to show when their
  session was last refreshed, which Better Auth does about once a day, so it read like "12 h ago"
  for someone using Bullship right then.

## 0.1.0 (2026-11-28)

The first version: queues, jobs, errors, workers, schedulers, flows, alerts, sign-in with roles.

### Security
- Bullship answers only at the host names it is meant to be reached at, so another site can no
  longer point its own name at Bullship's address and read or write through a visitor's browser
  (DNS rebinding), including claiming the admin account of a new instance. `BULLSHIP_URL`'s host,
  IP addresses, `localhost`, names without a dot and `.local`/`.internal` names work as before;
  add any other name to the new `BULLSHIP_ALLOWED_HOSTS`, or set `BULLSHIP_URL`. Alert links no
  longer follow a made-up Host header when sign-in is off.
- Job filters run only on the Jobs tab's bounded path: `?state=…&name=…&data=…` answers 400 (use
  `?tab=…`), so no request can make Redis read every payload of a state.
- The stalled-jobs alert metric reads event streams 8 queues at a time, one heavy read at a time
  per connection, instead of all at once; a connection has at most 100 alert rules.
- Redaction now covers error fingerprints (the Errors tab, `/errors`, MCP `list_errors` and
  retry by error), passwords in URLs in errors and logs, payloads too big to show whole (cut off
  at the first hidden name) and values nested more than 64 levels deep.
- Job writes (retry, promote, remove, duplicate, edit, change delay or priority, bulk) act only
  on ids found in one of the queue's states, so an id such as `meta` can't change the queue itself.
- `BULLSHIP_BLOCK_PRIVATE_ADDRESSES=true` stops connections and alert destinations added in the app
  from reaching loopback, private, link-local and other non-public addresses, checked at connect
  time.
- Requests over 1 MB are refused before they are read (16 MB for editing a job's data). One
  anonymous 150 MB request could previously exhaust a small container's memory.
- The sign-in rate limit counts each client's address. A made-up `X-Forwarded-For` no longer
  dodges it, and one client can no longer lock everyone else out. Behind a proxy, set
  `BULLSHIP_TRUSTED_PROXIES`.
- Writes must come from Bullship's own page: requests a browser sends from another site, and form
  or text bodies, are refused. This mattered most with `BULLSHIP_AUTH=false`.
- Pages carry a Content-Security-Policy, `X-Frame-Options: DENY`, `nosniff` and
  `Referrer-Policy: no-referrer`, and HSTS when `BULLSHIP_URL` is https.

### Redaction
- Settings › Redaction hides job fields from everyone, admins included: common secret names
  (`password`, `token`, `apiKey`, `authorization`, `ssn` and more) out of the box, plus names
  and paths an admin adds, such as `iban`, `data.customer.ssn` or `data.cards.*.number`. Hidden
  values read "••• hidden" in job data, return values, logs, errors and stack traces, in the app,
  the API and MCP alike.
- "Data contains" search skips hidden fields, so guessing a secret finds nothing. Jobs with hidden
  data can't be edited or duplicated in Bullship, because saving would write the dots into Redis.

### API tokens and MCP
- API tokens, in Settings › API tokens: `Authorization: Bearer bsk_…` on any `/api` route. A
  token is a viewer or operator, never above its owner's current role, expires when you choose,
  and its changes show in Activity. Admins also make service tokens.
- An MCP server at `/api/mcp` for Claude, Cursor and Codex: read tools for queues, jobs, logs,
  grouped errors, workers and alerts, and for operator tokens retry, promote, pause and resume.
  Nothing over MCP deletes jobs or queues.

### Read-only mode
- `BULLSHIP_AUTH=viewer` turns sign-in off with everyone a viewer, for a public demo or a
  wallboard: every write answers 403, connections are locked, and the sidebar says "Read only".

### Prometheus
- `/api/metrics` exports every queue on every connection in one scrape: job counts per state under
  BullMQ's own metric names, completed and failed totals, oldest waiting age, workers and paused,
  and whether each connection answered. Prometheus authenticates with `BULLSHIP_METRICS_TOKEN`.

### Metrics history
- A History tab on each queue: throughput, wait time and run time (p50 and p95), and the age of
  the oldest waiting job, over 1 h, 24 h, 7 d or 30 d, compared with the period before. Bullship
  reads each queue every 15 seconds and keeps the readings in `history.db` in the data directory,
  not in Redis. `BULLSHIP_HISTORY_DAYS` sets how long (default 30, up to 90; `0` turns it off).
- A Metrics page comparing every queue over the same ranges: jobs finished, failure rate, wait and
  run p95, run p95 against the range before, and a run time trend. The queue that got slowest comes
  first; each row opens its History tab.

### Jobs
- Add a job to a queue from its page (Add job): name, JSON data, and optionally a delay, priority
  and attempts. Change a waiting job's priority, or a delayed job's delay and priority, from the
  job page's ⋯ menu. Both need the operator role and go in the activity log.

### Redis
- Scripts that read many jobs (payload filters, the Errors and Workers tabs, sorting) run one at a
  time per connection, identical ones within 2 s share one run, and a payload filter stops after
  reading 16 MB of payloads. Redis stays responsive to your workers while people use Bullship.
- A connection to a Redis Cluster node says "Redis Cluster isn't supported yet" on the Connections
  page and in the Add connection test, instead of showing connected with no queues.

### Alerts
- Email destinations, through `BULLSHIP_SMTP_URL`. Without it they can't be added.
- A notice a destination didn't accept is sent again, with backoff, and history says
  "Delivered after retrying".
- A new "Redis unreachable" rule.
- A rule whose queues went away resolves (and closes its PagerDuty incident) instead of firing on.
- Each connection's rules are checked on their own, so one hung Redis no longer delays the rest.

### Accounts
- "Forgot your password?" by email, when `BULLSHIP_SMTP_URL` and `BULLSHIP_URL` are set.
- Settings › Activity: every change people made, with who and when, for admins.

### Running it
- `docker compose up -d` after `git pull` now rebuilds and runs the new version.
- The README's `docker run` keeps `/data` on a volume, and Bullship warns at start when it isn't.
- A data directory Bullship can't write, or a damaged `connections.json` or `.db` file, stops it
  with one line naming the file and what to do. Stack traces name source files (source maps).
- `BULLSHIP_LOG=requests` logs one line per request.
- A request made while Redis reconnects answers 503 with `Retry-After`, not 500.
- When the Bullship server doesn't answer, such as during a restart, one banner says "Can't
  reach Bullship" over the last numbers, dimmed, and the page recovers on its own, instead of a
  "Failed to fetch" on every part of the page. A tab you come back to refreshes at once. Behind
  a sign-in proxy whose session expired, the page reloads once to sign in again.
