// Recommendations: findings worked out from what Bullship already reads, each with the numbers behind
// it, a suggested change and where to make it. Bullship applies none of them.
//
// Cheap on Redis by design. Nothing runs until someone asks (the page, the sidebar count, a queue's
// card or the MCP tool), and a connection's checks then run at most every 5 minutes, shared by
// everyone. Most rules start from history.db and Redis INFO, which cost Redis nothing here; only the
// few queues history points at are read from Redis, with bounded scripts and a cap per check.
//
// Bullship can't see worker hosts' CPU, database connections or providers' quotas, so each finding
// says what it is based on, and a rule stays silent when its evidence doesn't hold up.
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  RECOMMENDATION_RULES,
  type Evidence,
  type Percentiles,
  type QueueSummary,
  type Recommendation,
  type RecommendationRule,
  type RecommendationState,
  type RecommendationsResponse,
  type RedisFacts,
  type SchedulerRow,
} from '@bullship/shared'
import { SharedResults } from './cache.ts'
import type { ConnectionMonitor } from './connection-health.ts'
import type { HistoryMinute, HistoryService } from './history.ts'
import { openSqlite, type Db } from './db.ts'
import { LIMITS, type QueueService } from './queues.ts'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
/** Checks run again when this old, and only when someone asks. */
export const CHECK_EVERY_MS = 5 * MINUTE
/** How long one instance's claim on a check lasts before another may take it over. */
const CLAIM_MS = 2 * MINUTE
/** The window the wait, concurrency and stall rules look at, and the minutes of it history must cover. */
const WINDOW_MS = 30 * MINUTE
const WINDOW_MIN_COVERED = 15
/** The scheduler rule compares 24 h of minutes and needs this much history first. */
const SCHEDULER_MIN_COVERED = 3 * 60

// Jobs wait: the wait and backlog thresholds for the concurrency and global limit rules.
const MIN_JOBS = 60
const MIN_WAIT_P95 = 30_000
const MIN_WAIT_P50 = 5_000
/** Share of covered minutes with jobs waiting, and share of those spent at the limit. */
const BACKLOG_SHARE = 0.6
const AT_LIMIT_SHARE = 0.8

// Errors: at least this many failures in 24 h, and this share of them, before a finding.
const MIN_FAILURES = 20
const ERROR_SHARE = 0.3
/** Retries never fix it: every attempt threw the same error in this share of retried jobs. */
const SAME_SHARE = 0.95
const MIN_COMPLETED_SEEN = 100

// Memory: Redis must hold at least this much, and the finished jobs a queue keeps this share of it.
const MIN_USED_MEMORY = 32 * 1024 * 1024
const MIN_KEPT = 10_000
const MEMORY_SHARE = 0.2

// Stalls: long jobs, and stalls spread over the window rather than one burst.
const LONG_RUN_P95 = 10_000
const LONG_RUN_MAX = 30_000
// Or jobs held in progress at least this many job-minutes per job that finished: jobs that lose
// their lock mid-run rarely finish, so their run times never reach History.
const MIN_HELD_MINUTES = 10
// A worker's own stalls show up to a stall check (30 s) after it dies: those after a restart aren't a lock problem.
const RESTART_GRACE_MS = 90_000
const MIN_STALLS = 5
const MIN_STALL_SLOTS = 3
const STALL_SLOT_MS = 5 * MINUTE
const MIN_STALL_SHARE = 0.01

// Schedulers: this many firing in the same minute, with jobs waiting this much longer then.
const MIN_BUNCH = 4
const BUNCH_WAIT_MIN = 10_000
const BUNCH_WAIT_RATIO = 3
const MIN_BUNCH_HITS = 3

/** Queues one check reads from Redis per rule, worst first, so a large fleet costs the same as a small one. */
const MAX_QUEUES = { settings: 20, errors: 10, footprint: 5, stalls: 10, schedulers: 5 }

const THROTTLE = /\b429\b|too many requests|rate.?limit|throttl|quota|too many (concurrent |simultaneous )?connections/i
const CONNECTIONS = /too many (concurrent |simultaneous )?connections/i
const TIMEOUT = /time[ds]? ?out|ETIMEDOUT|ESOCKETTIMEDOUT|deadline exceeded/i
/** BullMQ's own message for a job that stalled too often: a stall, not a timeout. */
const BULLMQ_STALLED = /stalled more than allowable limit/i

type Found = Omit<Recommendation, 'since' | 'state'>

interface Check {
  checkedAt: number
  queues: number
  found: Array<Found & { since: number }>
  rules: RecommendationsResponse['rules']
  historySince?: number
}

export class Recommendations {
  private readonly db: Db
  private readonly service: QueueService
  private readonly history?: HistoryService
  private readonly monitor: ConnectionMonitor
  private readonly checks = new SharedResults<Check>({ max: 64, ttlMs: CHECK_EVERY_MS, staleMs: 6 * HOUR })

  private constructor(db: Db, service: QueueService, monitor: ConnectionMonitor, history?: HistoryService) {
    this.db = db
    this.service = service
    this.monitor = monitor
    this.history = history
  }

  /** In <dataDir>/recommendations.db, or in `db` (Postgres) when given. */
  static async open(
    service: QueueService,
    monitor: ConnectionMonitor,
    opts: { dataDir: string; db?: Db; history?: HistoryService }
  ): Promise<Recommendations> {
    if (!opts.db) mkdirSync(opts.dataDir, { recursive: true, mode: 0o700 })
    const db = opts.db ?? (await openSqlite(join(opts.dataDir, 'recommendations.db')))
    // The last check per connection is kept too, so instances sharing Postgres run the rules once
    // between them, and every instance shows the same findings first seen at the same time.
    await db.exec(`
      CREATE TABLE IF NOT EXISTS recommendation_state (conn TEXT NOT NULL, id TEXT NOT NULL, state TEXT NOT NULL,
        until INTEGER, actor TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (conn, id)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS recommendation_checks (conn TEXT PRIMARY KEY, at INTEGER NOT NULL,
        claimed INTEGER NOT NULL, redaction TEXT, body TEXT);
    `)
    return new Recommendations(db, service, monitor, opts.history)
  }

  /** Forgets a removed connection's dismissals, snoozes and last check. */
  async removeConnection(conn: string) {
    await this.db.run('DELETE FROM recommendation_state WHERE conn = ?', conn)
    await this.db.run('DELETE FROM recommendation_checks WHERE conn = ?', conn)
    this.checks.invalidate(`${conn}\u0000`)
  }

  /** The findings, open first; `queue` narrows to that queue's and the connection's own. */
  async list(conn: string, queue?: string, now = Date.now()): Promise<RecommendationsResponse> {
    // Keyed by the redaction settings too, so a change to them is never answered from before it.
    const redaction = createHash('sha256').update(JSON.stringify(this.service.redaction.get())).digest('hex')
    const check = await this.checks.run(`${conn}\u0000${redaction}`, () => this.shared(conn, redaction, now))
    const states = await this.states(conn, now)
    const order = (r: Recommendation) => (!r.state ? 0 : r.state.state === 'snoozed' ? 1 : 2)
    const recommendations = check.found
      .filter((f) => queue === undefined || f.queue === queue || f.queue === null)
      .map((f): Recommendation => {
        const state = states.get(f.id)
        return { ...f, ...(state && { state }) }
      })
      .sort((a, b) => order(a) - order(b))
    return {
      checkedAt: check.checkedAt,
      queues: check.queues,
      recommendations,
      rules: check.rules,
      ...(check.historySince !== undefined && { historySince: check.historySince }),
    }
  }

  /**
   * The connection's last check when it is under CHECK_EVERY_MS old, else a new one. One instance at
   * a time claims the new check; the others show the last one meanwhile, or wait for the first.
   * A check made under other redaction settings is never shown.
   */
  private async shared(conn: string, redaction: string, now: number): Promise<Check> {
    const read = async () => {
      const row = await this.db.get<{ at: number; claimed: number; redaction: string | null; body: string | null }>(
        'SELECT at, claimed, redaction, body FROM recommendation_checks WHERE conn = ?',
        conn
      )
      const check = row?.body && row.redaction === redaction ? (JSON.parse(row.body) as Check) : undefined
      return { check, at: Number(row?.at ?? 0), claimed: Number(row?.claimed ?? 0) }
    }
    let last = await read()
    if (last.check && now - last.at < CHECK_EVERY_MS) return last.check
    const claimed = await this.db.run(
      `INSERT INTO recommendation_checks (conn, at, claimed) VALUES (?, 0, ?)
       ON CONFLICT (conn) DO UPDATE SET claimed = excluded.claimed WHERE recommendation_checks.claimed < ?`,
      conn,
      Date.now() + CLAIM_MS,
      Date.now()
    )
    if (!claimed) {
      if (last.check) return last.check
      // Another instance is making the first check: wait for it, and take over if it stops.
      last = await read()
      while (!last.check && Date.now() < last.claimed) {
        await new Promise((r) => setTimeout(r, 500))
        last = await read()
      }
      if (last.check) return last.check
    }
    try {
      const check = await this.check(conn, now, last.check)
      await this.db.run(
        'UPDATE recommendation_checks SET at = ?, claimed = 0, redaction = ?, body = ? WHERE conn = ?',
        now,
        redaction,
        JSON.stringify(check),
        conn
      )
      return check
    } catch (error) {
      await this.db.run('UPDATE recommendation_checks SET claimed = 0 WHERE conn = ?', conn).catch(() => {})
      throw error
    }
  }

  /** Dismisses, snoozes (for `days`) or restores one finding; returns it, for the activity log. */
  async setState(
    conn: string,
    id: string,
    change: { action: 'dismiss' | 'snooze' | 'restore'; days?: number; by: string },
    now = Date.now()
  ): Promise<Recommendation | undefined> {
    const found = (await this.list(conn, undefined, now)).recommendations.find((r) => r.id === id)
    if (!found) return undefined
    if (change.action === 'restore')
      await this.db.run('DELETE FROM recommendation_state WHERE conn = ? AND id = ?', conn, id)
    else
      await this.db.run(
        `INSERT INTO recommendation_state (conn, id, state, until, actor, at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (conn, id) DO UPDATE SET state = excluded.state, until = excluded.until, actor = excluded.actor,
           at = excluded.at`,
        conn,
        id,
        change.action === 'dismiss' ? 'dismissed' : 'snoozed',
        change.action === 'snooze' ? now + change.days! * 24 * HOUR : null,
        change.by,
        now
      )
    return found
  }

  private async states(conn: string, now: number): Promise<Map<string, RecommendationState>> {
    await this.db.run("DELETE FROM recommendation_state WHERE state = 'snoozed' AND until <= ?", now)
    const rows = await this.db.all<{
      id: string
      state: 'dismissed' | 'snoozed'
      until: number | null
      actor: string
      at: number
    }>('SELECT id, state, until, actor, at FROM recommendation_state WHERE conn = ?', conn)
    return new Map(
      rows.map((r) => [
        r.id,
        { state: r.state, by: r.actor, at: Number(r.at), ...(r.until !== null && { until: Number(r.until) }) },
      ])
    )
  }

  /** Runs every rule once for a connection. */
  private async check(conn: string, now: number, last?: Check): Promise<Check> {
    const [all, facts] = await Promise.all([
      this.service.queueOverview(conn),
      this.monitor.facts(conn, CHECK_EVERY_MS).catch(() => undefined),
    ])
    const found: Found[] = []
    const ran = new Set<RecommendationRule>()
    const waiting = new Map<RecommendationRule, number | undefined>()
    const history = this.history
    const window = await history?.covered(conn, now - WINDOW_MS, now)
    const day = await history?.covered(conn, now - 24 * HOUR, now)
    const byName = new Map(all.map((q) => [q.name, q]))

    // Connection: eviction policy, from INFO.
    if (facts) {
      ran.add('eviction')
      const f = eviction(facts)
      if (f) found.push(f)
    }

    if (history && window && window.minutes >= WINDOW_MIN_COVERED) {
      const minutes = await history.minutes(conn, now - WINDOW_MS, now)
      const longJobs: string[] = []
      const waits: Array<{ queue: QueueSummary; rows: HistoryMinute[] }> = []
      for (const [name, rows] of minutes) {
        const queue = byName.get(name)
        if (!queue || queue.isPaused) continue
        const merged = mergeRuns(rows)
        if (jobsWait(rows, window.minutes)) waits.push({ queue, rows })
        if (longRuns(merged) || heldLong(rows)) longJobs.push(name)
      }
      ran.add('concurrency').add('global-limit').add('stalls')
      waits.sort((a, b) => backlogOf(b.rows) - backlogOf(a.rows))
      for (const { queue, rows } of waits.slice(0, MAX_QUEUES.settings)) {
        const [settings, workers] = await Promise.all([
          this.service.queueSettings(conn, queue.name),
          this.service.workers(conn, queue.name),
        ])
        const f = limits(queue.name, rows, window.minutes, settings, workers, now)
        if (f) found.push(f)
      }
      for (const name of longJobs.slice(0, MAX_QUEUES.stalls)) {
        const [times, workers] = await Promise.all([
          this.service.stalledTimes(conn, name, now - WINDOW_MS),
          this.service.workers(conn, name),
        ])
        const f = stalls(name, minutes.get(name)!, times, workers, now)
        if (f) found.push(f)
      }
    } else
      for (const rule of ['concurrency', 'global-limit', 'stalls'] as const)
        waiting.set(rule, readyAt(window?.since, WINDOW_MIN_COVERED, now))

    // Errors: queues with failures in the last 24 h (from history, else the failed jobs Redis keeps).
    const failures = history ? await history.totals(conn, now - 24 * HOUR, now) : undefined
    const failing = all
      .map((q) => ({ name: q.name, failed: failures ? (failures.get(q.name)?.failed ?? 0) : q.counts.failed }))
      .filter((q) => q.failed >= MIN_FAILURES)
      .sort((a, b) => b.failed - a.failed)
      .slice(0, MAX_QUEUES.errors)
    ran.add('throttled').add('retry-futile')
    for (const { name } of failing) {
      const tab = await this.service.errorTab(conn, name, '24h')
      const total = tab.groups.reduce((n, g) => n + g.count, 0)
      const rows = (await history?.minutes(conn, now - 24 * HOUR, now, [name]))?.get(name) ?? []
      const day = rows.length
        ? { peak: Math.max(0, ...rows.map((r) => r.activeMax ?? 0)), runP95: failures?.get(name)?.run?.p95 ?? 0 }
        : undefined
      found.push(...throttled(name, tab.groups, total, day))
      for (const g of tab.groups) {
        if (g.count < MIN_FAILURES || g.latest.maxAttempts < 2 || transient(g.messages)) continue
        const outcome = await this.service.retryOutcomes(conn, name, g.fp)
        const f = futile(name, g, outcome)
        if (f) found.push(f)
      }
    }

    // Memory held by finished jobs: the queues keeping the most, when Redis holds enough to matter.
    if (facts?.usedMemory) {
      ran.add('retention')
      if (facts.usedMemory >= MIN_USED_MEMORY) {
        const big = all
          .filter((q) => q.counts.completed + q.counts.failed >= MIN_KEPT)
          .sort((a, b) => b.counts.completed + b.counts.failed - (a.counts.completed + a.counts.failed))
          .slice(0, MAX_QUEUES.footprint)
        const prints = big.length
          ? await this.service.finishedFootprint(
              conn,
              big.map((q) => q.name)
            )
          : []
        for (const p of prints) {
          if (!p) continue
          const f = retention(p, facts.usedMemory)
          if (f) found.push(...f)
        }
      }
    }

    // Schedulers on the same minute, where the jobs they add wait longer then.
    if (history && day && day.minutes >= SCHEDULER_MIN_COVERED) {
      ran.add('scheduler-bunching')
      const spiky = [...(await history.minutes(conn, now - 24 * HOUR, now))]
        .filter(([name, rows]) => byName.has(name) && spikes(rows) >= MIN_BUNCH_HITS)
        .sort((a, b) => spikes(b[1]) - spikes(a[1]))
        .slice(0, MAX_QUEUES.schedulers)
      for (const [name, rows] of spiky) {
        const { schedulers } = await this.service.schedulers(conn, name)
        const f = bunching(name, schedulers, rows, now, day.since ?? now)
        if (f) found.push(f)
      }
    } else waiting.set('scheduler-bunching', readyAt(day?.since, SCHEDULER_MIN_COVERED, now))

    // First seen: kept while a finding stays, forgotten when it goes.
    const prev = new Map(last?.found.map((f) => [f.id, f.since]))

    return {
      checkedAt: now,
      queues: all.length,
      found: found.map((f) => ({ ...f, since: prev.get(f.id) ?? now })),
      rules: (Object.keys(RECOMMENDATION_RULES) as RecommendationRule[]).map((rule) =>
        ran.has(rule)
          ? { rule, status: 'ran' }
          : !history && rule !== 'eviction' && rule !== 'retention'
            ? { rule, status: 'off' }
            : { rule, status: 'waiting', ...(waiting.get(rule) && { readyAt: waiting.get(rule) }) }
      ),
      ...(day?.since !== undefined && { historySince: day.since }),
    }
  }
}

/** When `needed` minutes of history will have been covered, counting from its first minute. */
function readyAt(since: number | undefined, needed: number, now: number): number | undefined {
  return since === undefined ? now + needed * MINUTE : Math.max(now, since + needed * MINUTE)
}

/** A finding's id: the same rule, queue and key always give the same id. */
function idOf(rule: RecommendationRule, queue: string | null, key = ''): string {
  return createHash('sha256')
    .update(`${rule}\u0000${queue ?? ''}\u0000${key}`)
    .digest('hex')
    .slice(0, 16)
}

// Wait and limits

/** Wait and run percentiles over several minutes, weighted by the jobs each minute sampled. */
function mergeRuns(rows: HistoryMinute[]) {
  let finished = 0
  let runMax = 0
  const runs: Percentiles[] = []
  const waits: Percentiles[] = []
  for (const r of rows) {
    finished += r.completed + r.failed
    if (r.run) {
      runs.push(r.run)
      runMax = Math.max(runMax, r.run.max)
    }
    if (r.wait) waits.push(r.wait)
  }
  return {
    finished,
    runMax,
    runP50: weighted(runs, 'p50'),
    runP95: weighted(runs, 'p95'),
    waitP50: weighted(waits, 'p50'),
    waitP95: weighted(waits, 'p95'),
  }
}

/**
 * A percentile across minutes, from each minute's own: the value below which that share of the
 * sampled jobs fall, treating each minute's jobs as sitting at its percentile. Close enough to
 * decide a threshold; the numbers shown come from the same calculation every time.
 */
function weighted(list: Percentiles[], key: 'p50' | 'p95'): number {
  const total = list.reduce((n, p) => n + p.n, 0)
  if (!total) return 0
  const q = key === 'p50' ? 0.5 : 0.95
  const sorted = [...list].sort((a, b) => a[key] - b[key])
  let cum = 0
  for (const p of sorted) {
    cum += p.n
    if (cum >= q * total) return p[key]
  }
  return sorted.at(-1)![key]
}

const backlogOf = (rows: HistoryMinute[]) => rows.filter((r) => (r.waiting ?? 0) > 0).length

/** Jobs waited for most of the window, long enough to matter, with enough jobs to tell. */
function jobsWait(rows: HistoryMinute[], covered: number): boolean {
  const m = mergeRuns(rows)
  return (
    m.finished >= MIN_JOBS &&
    m.waitP95 >= MIN_WAIT_P95 &&
    m.waitP50 >= MIN_WAIT_P50 &&
    backlogOf(rows) >= BACKLOG_SHARE * covered
  )
}

/**
 * Jobs wait while the queue runs as many jobs as it ever does: the global concurrency or rate
 * limit when one holds the queue at its value, otherwise the workers' own concurrency. Null when
 * the jobs in progress dipped below the most while jobs waited (something else holds them back),
 * or when workers came and went during the window.
 */
function limits(
  queue: string,
  rows: HistoryMinute[],
  covered: number,
  settings: { concurrency: number | null; rate: { max: number; duration: number | null } | null },
  workers: Array<{ age: number }>,
  now: number
): Found | undefined {
  const m = mergeRuns(rows)
  const backlog = rows.filter((r) => (r.waiting ?? 0) > 0 && r.activeMax !== null)
  if (backlog.length < BACKLOG_SHARE * covered) return undefined
  const peak = Math.max(...backlog.map((r) => r.activeMax!))
  if (!peak) return undefined
  const atPeak = (r: HistoryMinute) => (r.activeMin ?? 0) >= peak - Math.floor(peak / 10)
  const held = backlog.filter(atPeak).length
  const waitLabel = `wait p95, last ${WINDOW_MS / MINUTE} min`
  const waited: Evidence = {
    value: dur(m.waitP95),
    label: waitLabel,
    link: { view: 'history', params: { range: '1h' } },
  }
  const backlogEv: Evidence = {
    value: count(backlog.length),
    unit: `of ${covered} min`,
    label: 'had jobs waiting',
    link: { view: 'history', params: { range: '1h' } },
  }
  const runMean = Math.max(1, m.runP50)
  const arriving = perMin(rows)

  // A global concurrency the queue sits at.
  const g = settings.concurrency
  if (
    g &&
    peak <= g &&
    held >= AT_LIMIT_SHARE * backlog.length &&
    (backlog.at(-1)!.activeMin ?? 0) >= g - Math.floor(g / 10)
  ) {
    const target = Math.min(2 * g, Math.max(g + 1, Math.ceil((arriving * runMean * 1.25) / MINUTE)))
    return {
      id: idOf('global-limit', queue, 'concurrency'),
      rule: 'global-limit',
      queue,
      title: `Jobs wait while the global concurrency of ${g} holds this queue at ${g} jobs at once`,
      evidence: [
        waited,
        backlogEv,
        {
          value: count(held),
          unit: `of ${backlog.length} min`,
          label: `at the limit of ${g}`,
          link: { view: 'settings' },
        },
      ],
      change: `Raise the global concurrency from ${g} to ${target} in the queue's Settings tab, unless ${g} protects something downstream.`,
      where: 'settings',
      effect: `Up to ${count(target)} jobs at once instead of ${count(g)}: about ${count(Math.round((target * MINUTE) / runMean))} a minute can start, for the ${count(Math.round(arriving))} a minute arriving.`,
      basis: `Based on History: jobs in progress, waiting jobs and wait times every 15 s. A global concurrency is often there on purpose, to protect a database or an API Bullship can't see. If so, keep it and dismiss this.`,
    }
  }
  // A global rate limit the queue runs at.
  const rate = settings.rate
  if (rate?.duration) {
    const cap = (rate.max * MINUTE) / rate.duration
    const atRate = backlog.filter((r) => r.completed + r.failed >= 0.9 * cap).length
    if (atRate >= AT_LIMIT_SHARE * backlog.length)
      return {
        id: idOf('global-limit', queue, 'rate'),
        rule: 'global-limit',
        queue,
        title: `Jobs wait while the global rate limit of ${count(rate.max)} per ${dur(rate.duration)} sets the pace`,
        evidence: [
          waited,
          backlogEv,
          {
            value: count(atRate),
            unit: `of ${backlog.length} min`,
            label: `ran at the limit, ${count(Math.round(cap))} a minute`,
            link: { view: 'settings' },
          },
        ],
        change: `Raise the global rate limit in the queue's Settings tab, if what it protects allows more.`,
        where: 'settings',
        effect: `Jobs start as fast as the new limit allows; at ${count(Math.round(arriving))} a minute arriving, a limit above that clears the backlog.`,
        basis: `Based on History: jobs finished per minute against the limit. A rate limit usually matches a provider's quota, which Bullship can't see. If it does, keep it and dismiss this.`,
      }
  }
  // Workers' own concurrency, over the minutes since the youngest worker connected, so the most
  // jobs held at once is what these workers can hold. Too few such minutes, and nothing is said.
  const w = workers.length
  if (!w) return undefined
  const since = now - Math.min(WINDOW_MS, Math.min(...workers.map((x) => x.age * 1000)))
  const steady = backlog.filter((r) => r.at >= since)
  if (
    Math.floor((now - since) / MINUTE) < WINDOW_MIN_COVERED ||
    steady.length < (BACKLOG_SHARE * (now - since)) / MINUTE
  )
    return undefined
  const top = Math.max(...steady.map((r) => r.activeMax!))
  const steadyHeld = steady.filter((r) => (r.activeMin ?? 0) >= top - Math.floor(top / 10)).length
  if (steadyHeld < AT_LIMIT_SHARE * steady.length) return undefined
  if (g && top >= g) return undefined
  const each = top / w
  const eachText = Number.isInteger(each) ? `${each}` : `about ${Math.round(each * 10) / 10}`
  const now1 = Math.max(1, Math.round(each))
  const target = Math.min(2 * now1, Math.max(now1 + 1, Math.ceil((arriving * runMean * 1.25) / MINUTE / w)))
  return {
    id: idOf('concurrency', queue),
    rule: 'concurrency',
    queue,
    title: 'Jobs wait while every worker runs as many jobs as it ever has',
    evidence: [
      waited,
      backlogEv,
      {
        value: count(top),
        unit: 'at once',
        label: `${w === 1 ? '1 worker' : `${w} workers, ${eachText} each,`} at their most in ${steadyHeld} of ${steady.length} minutes`,
        link: { view: 'workers' },
      },
    ],
    change: `Raise worker concurrency from ${eachText} to ${target}.`,
    where: 'code',
    snippet: `new Worker('${queue}', processor, {\n  concurrency: ${target}, // ${eachText} now\n})`,
    effect: `Room for ${count(target * w)} jobs at once: about ${count(Math.round((target * w * MINUTE) / runMean))} a minute can start, for the ${count(Math.round(arriving))} a minute arriving. Wait should drop to a few seconds.`,
    basis: `Based on History and the jobs in progress, read every 15 s over the last ${Math.round((now - since) / MINUTE)} minutes, while these workers were connected. Workers don't store their concurrency in Redis, so Bullship infers it from the most jobs they held. More jobs at once also means more database connections and more calls to the services these jobs use, which Bullship can't see. If these jobs keep the CPU busy, add workers instead.`,
  }
}

/** Jobs arriving per minute over the window: those finished, plus the growth of the backlog. */
function perMin(rows: HistoryMinute[]): number {
  if (!rows.length) return 0
  const finished = rows.reduce((n, r) => n + r.completed + r.failed, 0)
  const span = Math.max(1, (rows.at(-1)!.at - rows[0].at) / MINUTE + 1)
  const growth = Math.max(0, (rows.at(-1)!.waiting ?? 0) - (rows[0].waiting ?? 0))
  return (finished + growth) / span
}

// Errors

type ErrorGroupLike = {
  fp: string
  count: number
  latest: { maxAttempts: number; attemptsMade: number }
  messages: Array<{ text: string; count: number }>
}

/** The kind of error most of a group's messages are. */
function kindOf(messages: Array<{ text: string; count: number }>): 'throttle' | 'timeout' | undefined {
  let throttle = 0
  let timeout = 0
  let total = 0
  for (const m of messages) {
    total += m.count
    if (BULLMQ_STALLED.test(m.text)) continue
    if (THROTTLE.test(m.text)) throttle += m.count
    else if (TIMEOUT.test(m.text)) timeout += m.count
  }
  if (throttle * 2 > total) return 'throttle'
  if (timeout * 2 > total) return 'timeout'
  return undefined
}
const transient = (messages: Array<{ text: string; count: number }>) => kindOf(messages) !== undefined

/**
 * How a finding quotes an error: its fingerprint, which has emails, ids and long numbers swapped
 * out and the values of Settings › Redaction's key names hidden, so no job's details end up in a
 * title that is shown and logged everywhere.
 */
const quote = (fp: string) => (fp.length > 90 ? `${fp.slice(0, 89)}…` : fp)

/** Most failures are a service refusing (429, too many connections) or timing out. */
function throttled(
  queue: string,
  groups: ErrorGroupLike[],
  total: number,
  day: { peak: number; runP95: number } | undefined
): Found[] {
  if (total < MIN_FAILURES) return []
  const out: Found[] = []
  for (const kind of ['throttle', 'timeout'] as const) {
    const mine = groups.filter((g) => kindOf(g.messages) === kind)
    const n = mine.reduce((s, g) => s + g.count, 0)
    if (n < MIN_FAILURES || n < ERROR_SHARE * total) continue
    const top = [...mine].sort((a, b) => b.count - a.count)[0]
    const short = quote(top.fp)
    const share: Evidence = {
      value: pct(n / total),
      label: `${count(n)} of ${count(total)} failed jobs, last 24 h`,
      link: { view: 'errors', params: { ewin: '24h' } },
    }
    const jobs: Evidence = {
      value: count(top.count),
      label:
        mine.length > 1 ? `with this error, the most common of ${mine.length} kinds` : 'failed jobs with this error',
      link: { view: 'jobs', params: { tab: 'failed', err: top.fp } },
    }
    if (kind === 'throttle') {
      const connections = CONNECTIONS.test(top.messages[0]?.text ?? top.fp)
      const peak: Evidence[] = day?.peak
        ? [
            {
              value: count(day.peak),
              unit: 'at once',
              label: 'the most jobs in progress, last 24 h',
              link: { view: 'workers' },
            },
          ]
        : []
      out.push({
        id: idOf('throttled', queue, 'throttle'),
        rule: 'throttled',
        queue,
        title: `Most failures are a service refusing: ${short}`,
        evidence: [share, jobs, ...peak],
        change: connections
          ? 'Run fewer of these jobs at once: lower the worker concurrency, or set a global concurrency in the Settings tab.'
          : 'Add a limiter, so workers start these jobs no faster than the service allows.',
        where: 'code',
        snippet: connections
          ? `new Worker('${queue}', processor, {\n  concurrency: SERVICE_MAX_CONNECTIONS, // what the service allows at once\n})`
          : `new Worker('${queue}', processor, {\n  limiter: { max: SERVICE_LIMIT_PER_SECOND, duration: 1000 },\n})`,
        effect: 'Fewer refused calls and fewer retries. Jobs wait a little longer at peaks instead of failing.',
        basis: `Based on the failed jobs Redis keeps from the last 24 h, grouped by their error. Bullship can't see the service's limit: start below it, and raise it while these errors stay away.`,
      })
    } else
      out.push({
        id: idOf('throttled', queue, 'timeout'),
        rule: 'throttled',
        queue,
        title: `Most failures are timeouts: ${short}`,
        evidence: [
          share,
          jobs,
          ...(day?.runP95
            ? [
                {
                  value: dur(day.runP95),
                  label: 'run p95 of all its jobs, last 24 h',
                  link: { view: 'history' as const, params: { range: '24h' } },
                },
              ]
            : []),
        ],
        change:
          'If the call needs longer than its timeout, raise the timeout. If the service slows down under load, run fewer jobs at once or add a limiter.',
        where: 'code',
        effect: 'Fewer jobs failing on calls that would have finished, and fewer retries piling onto a slow service.',
        basis: `Based on the failed jobs Redis keeps from the last 24 h, grouped by their error. Bullship can't see the service or its load, so it can't tell which of the two it is; the History tab shows whether timeouts follow busy minutes.`,
      })
  }
  return out
}

/** Every retried job failed the same way on every attempt, and no completed job ever recovered from it. */
function futile(
  queue: string,
  g: ErrorGroupLike,
  o: { failed: number; retried: number; same: number; completedRead: number; recovered: number }
): Found | undefined {
  if (o.retried < MIN_FAILURES || o.same < SAME_SHARE * o.retried) return undefined
  if (o.completedRead < MIN_COMPLETED_SEEN || o.recovered > 0) return undefined
  const attempts = g.latest.maxAttempts
  const short = quote(g.fp)
  return {
    id: idOf('retry-futile', queue, g.fp),
    rule: 'retry-futile',
    queue,
    title: `Retrying never fixes: ${short}`,
    evidence: [
      {
        value: count(o.same),
        unit: `of ${count(o.retried)}`,
        label: `retried jobs threw it on every attempt`,
        link: { view: 'jobs', params: { tab: 'failed', err: g.fp } },
      },
      {
        value: '0',
        unit: `of ${count(o.completedRead)}`,
        label: 'newest completed jobs recovered from it',
        link: { view: 'jobs', params: { tab: 'completed', fatt: 'retried' } },
      },
      { value: count(g.count), label: 'failed with it, last 24 h', link: { view: 'errors', params: { ewin: '24h' } } },
    ],
    change: `Fail at once on this error: throw UnrecoverableError where it happens, so BullMQ skips the remaining ${attempts - 1} attempts.`,
    where: 'code',
    snippet: `import { UnrecoverableError } from 'bullmq'\n\n// In the processor, where this error is thrown:\nthrow new UnrecoverableError(err.message)`,
    effect: `About ${count(g.count * (attempts - 1))} fewer attempts a day, and these jobs show up as failed right away instead of after their backoff.`,
    basis: `Based on the newest ${count(LIMITS.retryScan)} failed and completed jobs: their error on each attempt and whether a retry ever succeeded. A code bug or bad input fails every time; an outage doesn't, so this check skips rate-limit and timeout errors.`,
  }
}

// Memory

/** A queue's completed or failed jobs, as finishedFootprint measures them. */
type Finished = { kept: number; sampled: number; bytes: number; opts: Array<Record<string, unknown>>; recent: number }

/** Finished jobs a queue keeps hold a large share of Redis memory. */
function retention(
  p: {
    queue: string
    completed: Finished
    failed: Finished
  },
  used: number
): Found[] {
  const out: Found[] = []
  for (const state of ['completed', 'failed'] as const) {
    const s = p[state]
    if (!s.sampled || s.kept < MIN_KEPT) continue
    // Each job also costs its entry in the state's sorted set: about 64 bytes.
    const each = s.bytes / s.sampled + 64
    const held = each * s.kept
    if (held < MEMORY_SHARE * used) continue
    const option = state === 'completed' ? 'removeOnComplete' : 'removeOnFail'
    const set = s.opts.map((o) => o[option]).find((v) => v !== undefined && v !== false)
    // Keep a day of jobs, and at least 1,000 (failed: a week, and 10,000), so History, search and
    // the Errors tab still have them. The jobs Redis keeps from that day or week say how many that is.
    const ageS = state === 'completed' ? 86_400 : 7 * 86_400
    const floor = state === 'completed' ? 1_000 : 10_000
    const keep = Math.max(floor, Math.ceil(s.recent * 1.2))
    if (keep >= s.kept * 0.8) continue
    const freed = (s.kept - keep) * each
    out.push({
      id: idOf('retention', p.queue, state),
      rule: 'retention',
      queue: p.queue,
      title: `${state === 'completed' ? 'Completed' : 'Failed'} jobs use ${pct(held / used)} of Redis memory`,
      evidence: [
        {
          value: count(s.kept),
          label: `${state} jobs kept${set === undefined ? ', no ' + option : ''}`,
          link: { view: 'jobs', params: { tab: state } },
        },
        { value: bytes(each), unit: 'each', label: `measured on ${s.sampled} of them` },
        { value: bytes(held), unit: `of ${bytes(used)}`, label: 'Redis memory in use', link: { view: 'connections' } },
      ],
      change: `${set === undefined ? 'Set' : 'Lower'} ${option} so Redis keeps ${state === 'completed' ? 'a day' : 'a week'} of ${state} jobs, at most ${count(keep)}.`,
      where: 'code',
      snippet: `queue.add(name, data, {\n  ${option}: { age: ${ageS === 86_400 ? '86_400' : '604_800'}, count: ${keep.toLocaleString('en-US').replace(/,/g, '_')} },\n})\n// or once for every job: new Queue('${p.queue}', { defaultJobOptions: { ${option}: … } })`,
      effect: `Frees about ${bytes(freed)} of Redis memory now, and keeps it from growing with the queue.`,
      basis: `Based on MEMORY USAGE of ${s.sampled} jobs spread through the set, and Redis INFO. ${count(s.recent)} of the jobs kept ${state} in the last ${state === 'completed' ? 'day' : 'week'}. Jobs older than that leave Redis for good, so search and the job page can't show them.`,
    })
  }
  return out
}

// Stalls

const longRuns = (m: ReturnType<typeof mergeRuns>) =>
  m.finished >= 10 && (m.runP95 >= LONG_RUN_P95 || m.runMax >= LONG_RUN_MAX)

/** Job-minutes some job was in progress for the whole minute, when that is long per job finished. */
function heldLong(rows: HistoryMinute[]): number {
  const held = rows.reduce((n, r) => n + (r.activeMin ?? 0), 0)
  const finished = rows.reduce((n, r) => n + r.completed + r.failed, 0)
  return held >= MIN_HELD_MINUTES && (held * MINUTE) / Math.max(1, finished) >= LONG_RUN_MAX ? held : 0
}

function stalls(
  queue: string,
  rows: HistoryMinute[],
  all: number[],
  workers: Array<{ age: number }>,
  now: number
): Found | undefined {
  const m = mergeRuns(rows)
  // Only stalls while the workers connected now were running: a worker that died leaves stalls of its own.
  const since = workers.length ? now - Math.min(...workers.map((w) => w.age * 1000)) + RESTART_GRACE_MS : 0
  const times = all.filter((t) => t >= since)
  if (times.length < MIN_STALLS || times.length < MIN_STALL_SHARE * m.finished) return undefined
  const slots = new Set(times.map((t) => Math.floor((now - t) / STALL_SLOT_MS)))
  if (slots.size < MIN_STALL_SLOTS) return undefined
  const total = WINDOW_MS / STALL_SLOT_MS
  const slotsEvidence: Evidence = {
    value: count(slots.size),
    unit: `of ${total}`,
    label: 'five-minute slots had a stall',
    link: { view: 'history', params: { range: '1h' } },
  }
  const basis = `Based on stalled events in the queue's event stream, jobs in progress and run times from History, and how long the connected workers have been up. A worker that blocks its event loop longer than lockDuration loses its lock. Stalls in one burst, or from a worker that has since restarted, aren't a lock problem, so this check needs them spread over the time these workers have been running.`
  if (!longRuns(m)) {
    // The jobs held a slot for minutes but too few finished to measure how long they run.
    const held = heldLong(rows)
    return {
      id: idOf('stalls', queue),
      rule: 'stalls',
      queue,
      title: `Long jobs stall: ${count(times.length)} stalls in the last ${WINDOW_MS / MINUTE} minutes`,
      evidence: [
        {
          value: count(held),
          unit: 'job-minutes',
          label: `in progress, ${count(m.finished)} jobs finished`,
          link: { view: 'history', params: { range: '1h' } },
        },
        slotsEvidence,
        { value: count(times.length), label: 'stalls', link: { view: 'jobs' } },
      ],
      change: `Move CPU-heavy work into a sandboxed processor, or raise lockDuration above the longest run. Too few of these jobs finished for Bullship to measure how long they run.`,
      where: 'code',
      snippet: `// A sandboxed processor runs in its own process, so the worker keeps renewing its lock.
new Worker('${queue}', new URL('./processor.js', import.meta.url), {
  lockDuration: 30_000, // raise above the longest run if you keep the work inline
})`,
      effect: 'Workers keep their lock through long runs, so jobs stop being picked up twice or failing as stalled.',
      basis,
    }
  }
  const longest = Math.max(m.runP95, m.runMax)
  const lock = Math.min(10 * MINUTE, Math.max(MINUTE, Math.ceil((2 * longest) / 30_000) * 30_000))
  return {
    id: idOf('stalls', queue),
    rule: 'stalls',
    queue,
    title: `Long jobs stall: ${count(times.length)} stalls in the last ${WINDOW_MS / MINUTE} minutes`,
    evidence: [
      {
        value: dur(m.runP95),
        label: `run p95, longest ${dur(m.runMax)}`,
        link: { view: 'history', params: { range: '1h' } },
      },
      slotsEvidence,
      {
        value: pct(times.length / Math.max(1, m.finished)),
        label: `${count(times.length)} stalls, ${count(m.finished)} jobs finished`,
        link: { view: 'jobs' },
      },
    ],
    change: `Raise lockDuration to ${dur(lock)}, or move CPU-heavy work into a sandboxed processor so the worker keeps renewing its lock.`,
    where: 'code',
    snippet: `new Worker('${queue}', processor, {\n  lockDuration: ${lock.toLocaleString('en-US').replace(/,/g, '_')}, // 30 s unless you set it\n})`,
    effect: 'Workers keep their lock through long runs, so jobs stop being picked up twice or failing as stalled.',
    basis,
  }
}

// Schedulers

/** Minutes whose wait p95 is far above the queue's usual, a sign of bursts. */
function spikes(rows: HistoryMinute[]): number {
  const waits = rows.flatMap((r) => (r.wait ? [r.wait.p95] : [])).sort((a, b) => a - b)
  if (waits.length < 10) return 0
  const usual = waits[Math.floor(waits.length / 2)]
  return waits.filter((w) => w >= BUNCH_WAIT_MIN && w >= BUNCH_WAIT_RATIO * usual).length
}

function bunching(
  queue: string,
  schedulers: SchedulerRow[],
  rows: HistoryMinute[],
  now: number,
  since: number
): Found | undefined {
  // Runs per minute over the last 24 h that history covers, from each scheduler's next 24 h shifted back a day.
  const byMinute = new Map<number, Set<string>>()
  for (const s of schedulers)
    for (const t of s.upcoming) {
      const m = Math.floor((t - 24 * HOUR) / MINUTE) * MINUTE
      if (m > now - MINUTE || m < since) continue
      let set = byMinute.get(m)
      if (!set) byMinute.set(m, (set = new Set()))
      set.add(s.id)
    }
  const bunches = [...byMinute].filter(([, ids]) => ids.size >= MIN_BUNCH)
  if (!bunches.length) return undefined
  const rowAt = new Map(rows.map((r) => [r.at, r]))
  const waits = rows.flatMap((r) => (r.wait ? [r.wait.p95] : [])).sort((a, b) => a - b)
  const usual = waits[Math.floor(waits.length / 2)] ?? 0
  const at = (m: number) => Math.max(rowAt.get(m)?.wait?.p95 ?? 0, rowAt.get(m + MINUTE)?.wait?.p95 ?? 0)
  const hits = bunches.filter(([m]) => at(m) >= BUNCH_WAIT_MIN && at(m) >= BUNCH_WAIT_RATIO * usual)
  if (hits.length < MIN_BUNCH_HITS || hits.length < bunches.length / 2) return undefined
  const ids = new Set(hits.flatMap(([, s]) => [...s]))
  const named = schedulers.filter((s) => ids.has(s.id))
  const peakWait = Math.max(...hits.map(([m]) => at(m)))
  const minuteOf = new Date(hits[0][0]).getUTCMinutes()
  const spread = named.slice(0, 6).map((s, i) => {
    const minute = Math.floor((i * 60) / Math.min(named.length, 6))
    return s.pattern
      ? `queue.upsertJobScheduler('${s.id}', { pattern: '${spreadPattern(s.pattern, minute)}' }, …)`
      : `queue.upsertJobScheduler('${s.id}', { every: ${s.every}, offset: ${Math.round(((s.every ?? MINUTE) * i) / Math.min(named.length, 6))} }, …)`
  })
  return {
    id: idOf('scheduler-bunching', queue, [...ids].sort().join(',')),
    rule: 'scheduler-bunching',
    queue,
    title: `${count(named.length)} schedulers add their jobs in the same minute, and those jobs wait`,
    evidence: [
      {
        value: count(named.length),
        unit: 'schedulers',
        label: `fire together, such as at :${String(minuteOf).padStart(2, '0')} UTC`,
        link: { view: 'schedulers' },
      },
      {
        value: dur(peakWait),
        unit: `vs ${dur(usual)}`,
        label: 'wait p95 then, against the usual',
        link: { view: 'history', params: { range: '24h' } },
      },
      { value: count(hits.length), unit: `of ${bunches.length}`, label: 'of those minutes in the last 24 h' },
    ],
    change: 'Spread their run times over the hour, so each adds its jobs when workers are free.',
    where: 'code',
    snippet: spread.join('\n') + (named.length > 6 ? `\n// …and ${named.length - 6} more` : ''),
    effect: 'The same jobs, without the burst: the wait at those minutes should drop to the usual.',
    basis: `Based on each scheduler's run times and History's wait times per minute over the last 24 h. Bullship only counts a minute when the jobs it adds wait ${BUNCH_WAIT_RATIO}× longer than usual. Moving a schedule changes when its work happens; check nothing depends on the exact minute.`,
  }
}

/** A cron pattern with its minute field set to `minute`, when that field is a plain number. */
function spreadPattern(pattern: string, minute: number): string {
  const parts = pattern.trim().split(/\s+/)
  // Six fields start with seconds.
  const i = parts.length === 6 ? 1 : 0
  if (/^\d+$/.test(parts[i] ?? '')) parts[i] = String(minute)
  return parts.join(' ')
}

// Connection

function eviction(f: RedisFacts): Found | undefined {
  if (!f.policy || f.policy === 'noeviction' || !f.maxMemory) return undefined
  return {
    id: idOf('eviction', null, f.policy),
    rule: 'eviction',
    queue: null,
    title: `Redis may delete BullMQ keys when it's full: maxmemory-policy is ${f.policy}`,
    evidence: [
      { value: f.policy, label: 'maxmemory-policy', link: { view: 'connections' } },
      { value: bytes(f.maxMemory), label: 'maxmemory', link: { view: 'connections' } },
      ...(f.usedMemory !== undefined
        ? [
            {
              value: pct(f.usedMemory / f.maxMemory),
              label: `in use, ${bytes(f.usedMemory)}`,
              link: { view: 'connections' as const },
            },
          ]
        : []),
    ],
    change: 'Set the eviction policy to noeviction, in your Redis config or your provider’s console.',
    where: 'redis',
    snippet: 'CONFIG SET maxmemory-policy noeviction',
    effect:
      'At the limit, Redis refuses new writes instead of silently deleting jobs, locks and queue keys. BullMQ warns about this too.',
    basis:
      'Based on Redis INFO. CONFIG SET lasts until Redis restarts; put the same setting in redis.conf or your provider’s settings to keep it.',
  }
}

// Formatting

function dur(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)} ms`
  if (ms < 60_000) return `${ms < 10_000 ? (ms / 1_000).toFixed(1) : Math.round(ms / 1_000)} s`
  if (ms < HOUR) return `${(ms / MINUTE).toFixed(ms < 10 * MINUTE ? 1 : 0)} min`
  return `${(ms / HOUR).toFixed(1)} h`
}
const count = (n: number) => Math.round(n).toLocaleString('en-US')
const pct = (x: number) => `${x < 0.1 ? (Math.round(x * 1000) / 10).toString() : Math.round(x * 100)}%`
function bytes(n: number): string {
  if (n < 1024) return `${Math.round(n)} B`
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`
  if (n < 1024 ** 3) return `${Math.round(n / 1024 ** 2)} MB`
  return `${(n / 1024 ** 3).toFixed(1)} GB`
}
