// Metrics history. Every 15 seconds Bullship reads each queue once (HISTORY_READING: finished
// counts, a small even sample of the jobs that finished, the waiting count and the oldest waiting
// job) and keeps per-minute rows, rolled up into hours and days, in its own SQLite file
// (<dataDir>/history.db). Nothing is written to the Redis being watched, and the current minute is
// the only thing held in memory.
//
// Most queues are quiet most of the time, and some Redis services bill every command, so a queue
// whose event stream didn't move between two readings is not read again: one XREAD for all of them
// tells which got new events, and the rest carry their last reading forward (nothing finished, the
// same backlog). Every queue is still read in full every 5 minutes (REFRESH_MS), for writes that add
// no event, such as a drain by another tool.
//
// Wait and run times are kept as log-scale histograms (buckets 15% wide), so minutes merge into
// hours and hours into any range exactly, and a p95 is within about 7% of the true value.
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { openSqlite, type Db, type Lease } from './db.ts'
import {
  HISTORY_RANGES,
  type ConnectionHistory,
  type HistoryQueueRow,
  type HistoryRange,
  type HistorySort,
  type Percentiles,
  type QueueHistory,
} from '@bullship/shared'
import { refreshDue, type HistoryRow, type QueueService } from './queues.ts'
import { noteWork } from './load.ts'

/** How often each queue is read unless BULLSHIP_HISTORY_INTERVAL says otherwise. */
export const READ_INTERVAL_MS = 15_000
/** Finished jobs sampled per state and reading: up to 32 a minute each for wait and run times. */
const SAMPLE = 8
/**
 * How far behind Bullship's clock a worker's may be without losing jobs: a job it finishes carries
 * its own clock's finishedOn, so it can reach Redis after the reading whose window holds that time.
 * Each reading counts again the jobs kept from the last full reading's final stretch this long, and
 * adds the ones that weren't there then.
 */
const LATE_MS = 60_000
/** Queues per pipeline; each pipeline holds Redis for well under a millisecond per queue. */
const BATCH = 25
const MINUTE = 60_000
const HOUR = 3_600_000
const DAY = 24 * HOUR
/** Minute rows are kept two days (the 24 h range and the 24 h before it), hours for `days`. */
const KEEP_MINUTES_MS = 2 * DAY + HOUR
/** Days the daily rollup sums at most per reading, so filling in after an upgrade spreads out. */
const DAYS_PER_ROUND = 7

/** Jobs a queue needs in both ranges before its run time change is shown. */
const MIN_COMPARE = 20
const SORT_KEY: Record<HistorySort, (r: HistoryQueueRow) => number | null> = {
  queue: () => 0,
  // The Finished column: completed and failed jobs.
  completed: (r) => r.completed + r.failed,
  failed: (r) => (r.completed + r.failed ? r.failed / (r.completed + r.failed) : null),
  wait: (r) => r.wait?.p95 ?? null,
  run: (r) => r.run?.p95 ?? null,
  change: (r) => r.runChange,
  oldest: (r) => r.oldestMaxMs || null,
}

const GROWTH = 1.15
const LOG_GROWTH = Math.log(GROWTH)
const bucketOf = (ms: number) => (ms < 1 ? 0 : 1 + Math.floor(Math.log(ms) / LOG_GROWTH))
/** A bucket's geometric middle. */
const valueOf = (b: number) => (b === 0 ? 0 : GROWTH ** (b - 0.5))

/** Weighted counts per bucket, and the longest value seen. */
interface Hist {
  b: Map<number, number>
  max: number
}
const newHist = (): Hist => ({ b: new Map(), max: 0 })

function add(h: Hist, ms: number, weight: number) {
  const k = bucketOf(ms)
  h.b.set(k, (h.b.get(k) ?? 0) + weight)
  if (ms > h.max) h.max = ms
}

/** Stored as JSON: [max, bucket, weight, bucket, weight, …]. */
function encode(h: Hist): string | null {
  if (!h.b.size) return null
  const out = [Math.round(h.max)]
  for (const [k, w] of h.b) out.push(k, Math.round(w * 100) / 100)
  return JSON.stringify(out)
}

function decodeInto(into: Hist, text: string | null) {
  if (!text) return
  const a = JSON.parse(text) as number[]
  if (a[0] > into.max) into.max = a[0]
  for (let i = 1; i < a.length; i += 2) into.b.set(a[i], (into.b.get(a[i]) ?? 0) + a[i + 1])
}

export function percentiles(h: Hist): Percentiles | null {
  let total = 0
  for (const w of h.b.values()) total += w
  if (total <= 0) return null
  const keys = [...h.b.keys()].sort((a, b) => a - b)
  const at = (q: number) => {
    let cum = 0
    for (const k of keys) {
      cum += h.b.get(k)!
      if (cum >= q * total) return Math.min(Math.round(valueOf(k)), Math.round(h.max))
    }
    return Math.round(h.max)
  }
  return { p50: at(0.5), p95: at(0.95), p99: at(0.99), max: Math.round(h.max), n: Math.round(total) }
}

/** One minute (or hour) of one queue. */
interface Point {
  at: number
  completed: number
  failed: number
  waiting: number | null
  oldest: number | null
  wait: Hist
  run: Hist
  exact: boolean
}
const newPoint = (at: number): Point => ({
  at,
  completed: 0,
  failed: 0,
  waiting: null,
  oldest: null,
  wait: newHist(),
  run: newHist(),
  exact: true,
})

/** What the sampler remembers between readings of one queue. */
interface QueueState {
  to: number
  /** BullMQ's completed and failed counters at the last reading, -1 when metrics are off. */
  counters: [number, number]
  /** How many completed and failed jobs Redis kept at the last reading. */
  kept: [number, number]
  /** Completed and failed jobs kept after tailFrom at the last full reading (-1 when unknown). */
  tail: [number, number]
  tailFrom: number
  /** The minutes not yet written: at most the previous and the current one. */
  points: Map<number, Point>
  /** The newest event at the last full reading ('' with no event stream), and when that was. */
  eventId: string
  fullAt: number
  /** No events between the last two full readings, so the next tick only asks whether it changed. */
  quiet: boolean
  /** The last full reading's figures (the 18 before the sampled jobs), carried forward while quiet. */
  head: number[]
}

type Row = {
  queue?: string
  at: number
  completed: number
  failed: number
  waiting: number | null
  oldest: number | null
  wait: string | null
  run: string | null
  exact: number
}

export class HistoryService {
  private readonly db: Db
  private readonly service: QueueService
  /** With Postgres, only the instance holding this lease reads Redis. */
  private readonly lease?: Lease
  private readonly keepMs: number
  private readonly intervalMs: number
  private readonly states = new Map<string, Map<string, QueueState>>()
  /** Per connection, the coverage run being extended (its rowid) and where it ends. */
  private readonly runs = new Map<string, { id: number; end: number }>()
  private readonly busy = new Set<string>()
  /**
   * Per connection and range, the Metrics page's figures for every queue up to the last full minute.
   * They change only when a new minute is written, so polling, sorting, searching and paging within
   * a minute reuse them instead of reading the range again.
   */
  private readonly figures = new Map<string, { end: number; value: Promise<RangeFigures> }>()
  private timer?: ReturnType<typeof setInterval>
  private connections: () => string[] = () => []
  /** How long the last round took per connection, its queues and how many it read in full, for /api/health. */
  readonly lastRound = new Map<string, { ms: number; queues: number; read: number; at: number }>()

  private constructor(db: Db, service: QueueService, keepDays: number, intervalMs: number, lease?: Lease) {
    this.db = db
    this.service = service
    this.keepMs = keepDays * DAY
    this.intervalMs = intervalMs
    this.lease = lease
  }

  /** In <dataDir>/history.db, or in `db` (Postgres) when given. */
  static async open(
    service: QueueService,
    opts: { dataDir: string; db?: Db; lease?: Lease; keepDays?: number; intervalMs?: number }
  ): Promise<HistoryService> {
    if (!opts.db) mkdirSync(opts.dataDir, { recursive: true, mode: 0o700 })
    const db =
      opts.db ??
      (await openSqlite(join(opts.dataDir, 'history.db'), 'PRAGMA synchronous = NORMAL; PRAGMA cache_size = -1024;'))
    // "end" is quoted: it is a keyword in Postgres.
    await db.exec(`
      CREATE TABLE IF NOT EXISTS points (conn TEXT NOT NULL, queue TEXT NOT NULL, res INTEGER NOT NULL, at INTEGER NOT NULL,
        completed REAL NOT NULL, failed REAL NOT NULL, waiting INTEGER, oldest INTEGER, wait TEXT, run TEXT, exact INTEGER NOT NULL,
        PRIMARY KEY (conn, queue, res, at)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS points_at ON points (conn, res, at);
      CREATE TABLE IF NOT EXISTS coverage (id INTEGER PRIMARY KEY AUTOINCREMENT, conn TEXT NOT NULL, start INTEGER NOT NULL, "end" INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS rolled (conn TEXT PRIMARY KEY, upto INTEGER NOT NULL);
    `)
    // Where the day rows end; null until the first day is rolled up, as in stores made by earlier versions.
    if (!(await db.columns('rolled')).includes('days')) await db.exec('ALTER TABLE rolled ADD COLUMN days INTEGER')
    return new HistoryService(db, service, opts.keepDays ?? 30, opts.intervalMs ?? READ_INTERVAL_MS, opts.lease)
  }

  start(connections: () => string[]) {
    this.connections = connections
    this.timer = setInterval(() => void this.tick(), this.intervalMs)
    this.timer.unref()
    void this.tick()
  }

  async stop() {
    clearInterval(this.timer)
    // Keep the minute in progress, so a restart loses at most the time since the last reading.
    for (const [conn, queues] of this.states)
      for (const [queue, s] of queues) await this.flush(this.db, conn, queue, s, Infinity)
  }

  /** Forgets a removed connection's history. */
  async removeConnection(conn: string) {
    this.states.delete(conn)
    this.runs.delete(conn)
    for (const key of this.figures.keys()) if (key.startsWith(`${conn}\u0000`)) this.figures.delete(key)
    for (const t of ['points', 'coverage', 'rolled']) await this.db.run(`DELETE FROM ${t} WHERE conn = ?`, conn)
  }

  /**
   * One reading of every connection; a connection still reading from the last tick is skipped.
   * With Postgres, an instance that doesn't hold the lease reads nothing and forgets what it read,
   * so it starts clean if it takes over later.
   */
  async tick(now = Date.now(), connections = this.connections()) {
    if (this.lease && !(await this.lease.held('history', now).catch(() => false))) {
      this.states.clear()
      this.runs.clear()
      return
    }
    await Promise.all(
      connections.map(async (conn) => {
        if (this.busy.has(conn)) return
        this.busy.add(conn)
        try {
          await this.read(conn, now)
        } catch {
          // Redis is down or reconnecting: the gap shows as no data, and reading resumes next tick.
        } finally {
          this.busy.delete(conn)
        }
      })
    )
    await this.prune(now).catch(() => {})
  }

  private async read(conn: string, to: number) {
    const started = performance.now()
    const { names } = await this.service.listNames(conn, true)
    let states = this.states.get(conn)
    if (!states) this.states.set(conn, (states = new Map()))
    const edge = Math.floor(to / MINUTE) * MINUTE
    const near = (t: number) => to - t <= 2 * this.intervalMs + 5_000
    const contiguous = (s: QueueState) => near(s.to)
    // A queue with no reading in memory (after a restart, or a lease handover with Postgres) starts
    // where the connection's last reading ended: everything before it is already written.
    const run = await this.run(conn)
    const resume = run && run.end < to && near(run.end) ? run.end : to - this.intervalMs
    const quiet = names.flatMap((name) => {
      const s = states.get(name)
      return s?.quiet && contiguous(s) && !refreshDue(name, s.fullAt, to)
        ? [{ name, eventId: s.eventId, since: s.to }]
        : []
    })
    const changed = quiet.length ? await this.service.changedQueues(conn, quiet) : new Set<string>()
    const same = new Set(quiet.filter((q) => !changed.has(q.name)).map((q) => q.name))
    const toRead = names.filter((name) => !same.has(name))
    if (same.size)
      await this.db.tx(async (db) => {
        for (const name of same) {
          const s = states.get(name)!
          // What a full reading would find: nothing finished, the same counters, backlog and oldest job.
          const values = s.head.slice()
          for (const st of [0, 8]) values[st] = values[st + 1] = values[st + 5] = values[st + 6] = 0
          await this.apply(
            db,
            conn,
            name,
            states,
            { values, eventId: s.eventId },
            s.to,
            to,
            edge > s.to ? edge : 0,
            false
          )
        }
      })
    for (let i = 0; i < toRead.length; i += BATCH) {
      const batch = toRead.slice(i, i + BATCH).map((name) => {
        const prev = states.get(name)
        // After a gap (Redis down, Bullship paused) start over instead of smearing it into one minute.
        const from = prev && contiguous(prev) ? prev.to : resume
        const lateFrom = prev && contiguous(prev) ? prev.tailFrom : 0
        return { name, from, edge: edge > from ? edge : 0, lateFrom }
      })
      const rows = await this.service.historyReadings(conn, batch, to, SAMPLE, to - LATE_MS)
      await this.db.tx(async (db) => {
        for (const [j, q] of batch.entries()) {
          const row = rows[j]
          if (row) await this.apply(db, conn, q.name, states, row, q.from, to, q.edge, true)
        }
      })
    }
    // Queues that went away keep their rows; only their state in memory goes.
    const live = new Set(names)
    for (const [name, s] of states)
      if (!live.has(name)) {
        await this.flush(this.db, conn, name, s, Infinity)
        states.delete(name)
      }
    await this.cover(conn, to)
    await this.rollup(conn, to)
    noteWork('history', performance.now() - started)
    this.lastRound.set(conn, {
      ms: Math.round(performance.now() - started),
      queues: names.length,
      read: toRead.length,
      at: to,
    })
  }

  private async apply(
    db: Db,
    conn: string,
    queue: string,
    states: Map<string, QueueState>,
    reading: NonNullable<HistoryRow>,
    from: number,
    to: number,
    edge: number,
    full: boolean
  ) {
    const row = reading.values
    const prev = states.get(queue)
    const s: QueueState =
      prev && prev.to === from
        ? prev
        : {
            to: from,
            counters: [-1, -1],
            kept: [-1, -1],
            tail: [-1, -1],
            tailFrom: 0,
            points: prev?.points ?? new Map(),
            eventId: '',
            fullAt: 0,
            quiet: false,
            head: [],
          }
    const minuteOf = (t: number) => Math.floor(t / MINUTE) * MINUTE
    const point = (t: number) => {
      const m = minuteOf(t)
      let p = s.points.get(m)
      if (!p) s.points.set(m, (p = newPoint(m)))
      return p
    }
    const current = point(to - 1)
    let k = 0
    const heads: Array<{
      n: number
      before: number
      counter: number
      oldestKept: number
      kept: number
      take: number
      late: number
      tail: number
    }> = []
    for (let st = 0; st < 2; st++) {
      const [n, before, counter, oldestKept, kept, take, late, tail] = row.slice(k, k + 8)
      heads.push({ n, before, counter, oldestKept, kept, take, late, tail })
      k += 8
    }
    const waiting = row[k]
    const oldestReady = row[k + 1]
    k += 2
    heads.forEach((h, st) => {
      const fresh = !!prev && prev.to === from
      const was = fresh ? s.counters[st] : -1
      const keptBefore = fresh ? s.kept[st] : -1
      // BullMQ's own counter is exact even when removeOnComplete deletes jobs at once, but only while
      // every worker records metrics: once workers run without them the counter stays and stops, so
      // it counts only when it moved at least as much as the jobs Redis kept from the window.
      // Otherwise count those jobs, and the ones that arrived after the window their finishedOn is in.
      const moved = h.counter >= 0 && was >= 0 && h.counter >= was ? h.counter - was : -1
      const counted = moved >= h.n
      const late = !counted && fresh && s.tail[st] >= 0 ? Math.max(0, h.late - s.tail[st]) : 0
      const total = counted ? moved : h.n
      const early = edge && h.n ? Math.round((total * h.before) / h.n) : 0
      const field = st === 0 ? 'completed' : 'failed'
      if (late) point(from - 1)[field] += late
      if (early) point(edge - 1)[field] += early
      current[field] += total - early
      // Without the counter, jobs from this window may be gone already: Redis keeps nothing older than
      // the window, and it dropped jobs since the last reading (removeOnComplete below 15 s of jobs).
      if (!counted && keptBefore >= 0 && h.oldestKept > from && h.kept < keptBefore + h.n + late) current.exact = false
      s.counters[st] = h.counter
      s.kept[st] = h.kept
      if (full) s.tail[st] = h.tail
      const weight = h.take ? h.n / h.take : 0
      for (let i = 0; i < h.take; i++, k += 5) {
        const [timestamp, processedOn, finishedOn, delay, atm] = row.slice(k, k + 5)
        if (!finishedOn) continue
        const p = point(finishedOn)
        if (processedOn && finishedOn >= processedOn) add(p.run, finishedOn - processedOn, weight)
        // processedOn is the latest attempt's start, so only a first attempt tells how long the job waited.
        if (processedOn && timestamp && atm <= 1) add(p.wait, Math.max(0, processedOn - timestamp - delay), weight)
      }
    })
    current.waiting = Math.max(current.waiting ?? 0, waiting)
    current.oldest = Math.max(current.oldest ?? 0, oldestReady ? Math.max(0, to - oldestReady) : 0)
    s.to = to
    if (full) {
      s.quiet = reading.eventId !== '' && reading.eventId === s.eventId
      s.eventId = reading.eventId
      s.fullAt = to
      s.tailFrom = to - LATE_MS
      s.head = row.slice(0, 18)
    }
    states.set(queue, s)
    await this.flush(db, conn, queue, s, minuteOf(to))
  }

  /** Writes the minutes before `before`. Quiet minutes (nothing finished, nothing waiting) write nothing. */
  private async flush(db: Db, conn: string, queue: string, s: QueueState, before: number) {
    for (const [m, p] of s.points) {
      if (m >= before) continue
      s.points.delete(m)
      await this.write(db, conn, queue, MINUTE, p)
    }
  }

  /** Adds a point to the row already stored for its minute or hour, if any (after a restart, say). */
  private async write(db: Db, conn: string, queue: string, res: number, p: Point) {
    if (!p.completed && !p.failed && !p.waiting && !p.wait.b.size && !p.run.b.size) return
    const old = await db.get<Row>(
      'SELECT at, completed, failed, waiting, oldest, wait, run, exact FROM points WHERE conn = ? AND queue = ? AND res = ? AND at = ?',
      conn,
      queue,
      res,
      p.at
    )
    if (old) fold(p, old)
    await db.run(
      `INSERT INTO points (conn, queue, res, at, completed, failed, waiting, oldest, wait, run, exact)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (conn, queue, res, at) DO UPDATE SET completed = excluded.completed, failed = excluded.failed,
         waiting = excluded.waiting, oldest = excluded.oldest, wait = excluded.wait, run = excluded.run, exact = excluded.exact`,
      conn,
      queue,
      res,
      p.at,
      p.completed,
      p.failed,
      p.waiting,
      p.oldest,
      encode(p.wait),
      encode(p.run),
      p.exact ? 1 : 0
    )
  }

  /** The connection's latest coverage run, read from the database once after a start. */
  private async run(conn: string): Promise<{ id: number; end: number } | undefined> {
    if (!this.runs.has(conn)) {
      const last = await this.db.get<{ id: number; end: number }>(
        'SELECT id, "end" FROM coverage WHERE conn = ? ORDER BY "end" DESC LIMIT 1',
        conn
      )
      if (last) this.runs.set(conn, { id: Number(last.id), end: Number(last.end) })
    }
    return this.runs.get(conn)
  }

  /** Records that Bullship was reading at `to`, so a chart tells a quiet minute from one it missed. */
  private async cover(conn: string, to: number) {
    let run = await this.run(conn)
    if (run && to - run.end <= 2 * this.intervalMs + 5_000) {
      await this.db.run('UPDATE coverage SET "end" = ? WHERE id = ?', to, run.id)
      run.end = to
    } else {
      const r = await this.db.get<{ id: number }>(
        'INSERT INTO coverage (conn, start, "end") VALUES (?, ?, ?) RETURNING id',
        conn,
        to - this.intervalMs,
        to
      )
      run = { id: Number(r!.id), end: to }
    }
    this.runs.set(conn, run)
  }

  /** Sums each finished hour's minute rows into one hour row, then finished days' hours into day rows. */
  private async rollup(conn: string, now: number) {
    const hour = Math.floor(now / HOUR) * HOUR
    const row = await this.db.get<{ upto: number }>('SELECT upto FROM rolled WHERE conn = ?', conn)
    const from = row ? Number(row.upto) : hour - KEEP_MINUTES_MS
    if (from < hour) await this.rollHours(conn, from, hour)
    await this.rollDays(conn)
  }

  private async rollHours(conn: string, from: number, hour: number) {
    const rows = await this.db.all<Row>(
      'SELECT queue, at, completed, failed, waiting, oldest, wait, run, exact FROM points WHERE conn = ? AND res = ? AND at >= ? AND at < ?',
      conn,
      MINUTE,
      from,
      hour
    )
    const hours = new Map<string, Point>()
    for (const r of rows) {
      const at = Math.floor(r.at / HOUR) * HOUR
      const key = `${r.queue}\u0000${at}`
      let p = hours.get(key)
      if (!p) hours.set(key, (p = newPoint(at)))
      fold(p, r)
    }
    await this.db.tx(async (db) => {
      for (const [key, p] of hours) await this.write(db, conn, key.split('\u0000')[0], HOUR, p)
      await db.run(
        'INSERT INTO rolled (conn, upto) VALUES (?, ?) ON CONFLICT (conn) DO UPDATE SET upto = excluded.upto',
        conn,
        hour
      )
    })
  }

  /**
   * Sums the hour rows of each day the hourly rollup has finished into one day row, so 30 and 90 days
   * read a row per queue and day instead of 24. Days are UTC. A store with hours but no days yet
   * (after an upgrade) is filled in from its oldest hour, DAYS_PER_ROUND days a reading, so no
   * reading waits long; until then the days not rolled up are read as hours.
   */
  private async rollDays(conn: string) {
    const row = await this.db.get<{ upto: number; days: number | null }>(
      'SELECT upto, days FROM rolled WHERE conn = ?',
      conn
    )
    if (!row) return
    const end = Math.floor(Number(row.upto) / DAY) * DAY
    let from = row.days === null ? null : Number(row.days)
    if (from === null) {
      const first = await this.db.get<{ at: number | null }>(
        'SELECT min(at) AS at FROM points WHERE conn = ? AND res = ?',
        conn,
        HOUR
      )
      from = first?.at === null || first?.at === undefined ? end : Math.floor(Number(first.at) / DAY) * DAY
    }
    for (let n = 0; from < end && n < DAYS_PER_ROUND; n++, from += DAY) {
      const days = new Map<string, Point>()
      for await (const r of this.db.iterate<Row>(
        'SELECT queue, at, completed, failed, waiting, oldest, wait, run, exact FROM points WHERE conn = ? AND res = ? AND at >= ? AND at < ?',
        conn,
        HOUR,
        from,
        from + DAY
      )) {
        let p = days.get(r.queue!)
        if (!p) days.set(r.queue!, (p = newPoint(from)))
        fold(p, r)
      }
      const next = from + DAY
      await this.db.tx(async (db) => {
        for (const [queue, p] of days) await this.write(db, conn, queue, DAY, p)
        await db.run('UPDATE rolled SET days = ? WHERE conn = ?', next, conn)
      })
    }
  }

  private prunedAt = 0
  private async prune(now: number) {
    if (now - this.prunedAt < HOUR) return
    this.prunedAt = now
    await this.db.run('DELETE FROM points WHERE res = ? AND at < ?', MINUTE, now - KEEP_MINUTES_MS)
    await this.db.run('DELETE FROM points WHERE res = ? AND at < ?', HOUR, now - this.keepMs - DAY)
    // A day row goes once none of its hours is left.
    await this.db.run('DELETE FROM points WHERE res = ? AND at < ?', DAY, now - this.keepMs - 2 * DAY)
    await this.db.run('DELETE FROM coverage WHERE "end" < ?', now - this.keepMs - DAY)
  }

  // Reading back

  /** The ranges this server keeps. */
  ranges(): HistoryRange[] {
    return (Object.keys(HISTORY_RANGES) as HistoryRange[]).filter((r) => HISTORY_RANGES[r].ms <= this.keepMs)
  }

  /**
   * The rows that cover from..to, as [res, from, to] spans, coarsest first where they fit: each whole
   * day already rolled up is one day row (with coarsest DAY), each other whole hour already rolled up
   * an hour row (with HOUR or DAY), and the minutes at the ends and after the rollup minute rows.
   */
  private async spans(
    conn: string,
    from: number,
    to: number,
    coarsest: number
  ): Promise<Array<[number, number, number]>> {
    if (coarsest === MINUTE) return [[MINUTE, from, to]]
    const rolled = await this.db.get<{ upto: number; days: number | null }>(
      'SELECT upto, days FROM rolled WHERE conn = ?',
      conn
    )
    const h0 = Math.min(Math.ceil(from / HOUR) * HOUR, to)
    const h1 = Math.max(h0, Math.min(Number(rolled?.upto ?? 0), Math.floor(to / HOUR) * HOUR))
    const d0 = Math.min(Math.ceil(h0 / DAY) * DAY, h1)
    const d1 = coarsest === DAY ? Math.max(d0, Math.min(Number(rolled?.days ?? 0), Math.floor(h1 / DAY) * DAY)) : d0
    const spans: Array<[number, number, number]> = [
      [MINUTE, from, h0],
      [HOUR, h0, d0],
      [DAY, d0, d1],
      [HOUR, d1, h1],
      [MINUTE, h1, to],
    ]
    return spans.filter(([, a, b]) => a < b)
  }

  /**
   * Rows of one queue, of some (an array) or of all (undefined) between from and to, none coarser
   * than `coarsest` (see spans). Streamed from SQLite one at a time, so a 30-day read over thousands
   * of queues never holds them all (Postgres reads each query's rows at once). With runOnly, only the
   * queue, time and run times of rows that have them, for readers that use nothing else.
   */
  private async *rows(
    conn: string,
    queue: string | string[] | undefined,
    from: number,
    to: number,
    coarsest: number,
    runOnly = false
  ): AsyncGenerator<Row> {
    const args = queue === undefined ? [] : [queue].flat()
    const q = `${queue === undefined ? '' : `AND queue IN (${args.map(() => '?').join(', ')})`}${runOnly ? ' AND run IS NOT NULL' : ''}`
    const columns = runOnly ? 'queue, at, run' : 'queue, at, completed, failed, waiting, oldest, wait, run, exact'
    for (const [res, a, b] of await this.spans(conn, from, to, coarsest))
      yield* this.db.iterate<Row>(
        `SELECT ${columns} FROM points WHERE conn = ? AND res = ? AND at >= ? AND at < ? ${q}`,
        conn,
        res,
        a,
        b,
        ...args
      )
  }

  /** Every queue's finished jobs added up per row time in the database, rows none coarser than `coarsest`. */
  private async sums(conn: string, from: number, to: number, coarsest: number) {
    const out: Array<{ at: number; completed: number; failed: number }> = []
    for (const [res, a, b] of await this.spans(conn, from, to, coarsest))
      out.push(
        ...(await this.db.all<{ at: number; completed: number; failed: number }>(
          'SELECT at, sum(completed) AS completed, sum(failed) AS failed FROM points WHERE conn = ? AND res = ? AND at >= ? AND at < ? GROUP BY at',
          conn,
          res,
          a,
          b
        ))
      )
    return out
  }

  private async coverage(conn: string, from: number, to: number): Promise<Array<[number, number]>> {
    return (
      await this.db.all<{ start: number; end: number }>(
        'SELECT start, "end" FROM coverage WHERE conn = ? AND "end" > ? AND start < ? ORDER BY start',
        conn,
        from,
        to
      )
    ).map((r) => [Number(r.start), Number(r.end)])
  }

  private frame(range: HistoryRange, now: number) {
    const { ms, stepMs } = HISTORY_RANGES[range]
    // Charts end at the last full minute, like the queue overview and Alerts.
    const end = Math.floor(now / MINUTE) * MINUTE
    const steps = Math.round(ms / stepMs)
    // Steps sit on their own boundaries (hours on the hour), so hour rows fall in one step and day
    // labels land at midnight; the last step is the one in progress, up to the last full minute.
    const start = Math.floor((end - 1) / stepMs) * stepMs - (steps - 1) * stepMs
    // The coarsest rows that fit in one step.
    return { ms, stepMs, end, steps, start, res: stepMs < HOUR ? MINUTE : stepMs < DAY ? HOUR : DAY }
  }

  async queue(conn: string, queue: string, range: HistoryRange, now = Date.now()): Promise<QueueHistory> {
    const f = this.frame(range, now)
    const points = Array.from({ length: f.steps }, (_, i) => newPoint(f.start + i * f.stepMs))
    const all = newPoint(f.start)
    for await (const r of this.rows(conn, queue, f.start, f.end, f.res)) {
      const i = Math.floor((r.at - f.start) / f.stepMs)
      if (i < 0 || i >= f.steps) continue
      fold(points[i], r)
      fold(all, r)
    }
    const covered = await this.coveredSteps(conn, f)
    const prev = newPoint(f.start - f.ms)
    for await (const r of this.rows(conn, queue, f.start - f.ms, f.start, DAY)) fold(prev, r)
    const first = (await this.db.get<{ at: number | null }>(
      'SELECT min(at) AS at FROM points WHERE conn = ? AND queue = ?',
      conn,
      queue
    ))!
    const firstCover = (await this.db.get<{ at: number | null }>(
      'SELECT min(start) AS at FROM coverage WHERE conn = ?',
      conn
    ))!
    const since = firstCover.at ?? first.at
    const perMin = f.stepMs / MINUTE
    return {
      range,
      ranges: this.ranges(),
      start: f.start,
      stepMs: f.stepMs,
      end: f.end,
      completedPerMin: points.map((p, i) => (covered[i] ? round(p.completed / perMin) : null)),
      failedPerMin: points.map((p, i) => (covered[i] ? round(p.failed / perMin) : null)),
      wait: points.map((p) => percentiles(p.wait)),
      run: points.map((p) => percentiles(p.run)),
      waiting: points.map((p, i) => (covered[i] ? (p.waiting ?? 0) : null)),
      oldestMs: points.map((p, i) => (covered[i] ? (p.oldest ?? 0) : null)),
      summary: {
        completed: Math.round(all.completed),
        failed: Math.round(all.failed),
        wait: percentiles(all.wait),
        run: percentiles(all.run),
        waitingMax: all.waiting,
        oldestMaxMs: all.oldest,
      },
      previous: {
        wait: percentiles(prev.wait),
        run: percentiles(prev.run),
        completed: Math.round(prev.completed),
        failed: Math.round(prev.failed),
      },
      ...(since !== null && since !== undefined && { since: Number(since) }),
      exactCounts: all.exact,
    }
  }

  /**
   * What connection() needs from the whole range, read once per minute and shared by every request
   * in that minute. Figures are kept only once a reading at or after the range's end has written its
   * last minute (on any instance sharing the database), so they never miss a minute still to come. A
   * job a worker reports late is added to an earlier minute; it shows from the next minute on.
   */
  private async rangeFigures(conn: string, range: HistoryRange, f: ReturnType<HistoryService['frame']>) {
    const key = `${conn}\u0000${range}`
    const hit = this.figures.get(key)
    if (hit?.end === f.end) return hit.value
    const value = this.readFigures(conn, f)
    const covered = await this.db.get<{ end: number | null }>(
      'SELECT max("end") AS "end" FROM coverage WHERE conn = ?',
      conn
    )
    if (Number(covered?.end ?? 0) >= f.end) {
      this.figures.set(key, { end: f.end, value })
      // A failed read is not kept.
      value.catch(() => this.figures.get(key)?.value === value && this.figures.delete(key))
    }
    return value
  }

  private async readFigures(conn: string, f: ReturnType<HistoryService['frame']>): Promise<RangeFigures> {
    const totals = Array.from({ length: f.steps }, () => ({ completed: 0, failed: 0 }))
    const count = (r: { at: number; completed: number; failed: number }) => {
      const i = Math.floor((r.at - f.start) / f.stepMs)
      if (i < 0 || i >= f.steps) return
      totals[i].completed += r.completed
      totals[i].failed += r.failed
    }
    // Each queue's figures over the whole range don't need its steps, so whole days and hours come
    // from the rollups: 90 days read about one row per queue and day instead of 24 or 1,440. Where a
    // row can be wider than a step, the chart adds up its steps' rows in the database instead.
    const inSteps = f.res === DAY
    const byQueue = new Map<string, Point>()
    for await (const r of this.rows(conn, undefined, f.start, f.end, DAY)) {
      if (inSteps) count(r)
      let p = byQueue.get(r.queue!)
      if (!p) byQueue.set(r.queue!, (p = newPoint(f.start)))
      fold(p, r)
    }
    if (!inSteps) for (const r of await this.sums(conn, f.start, f.end, f.res)) count(r)
    // The range before, run times only, for each queue's change.
    const before = new Map<string, Hist>()
    for await (const r of this.rows(conn, undefined, f.start - f.ms, f.start, DAY, true)) {
      if (!byQueue.has(r.queue!)) continue
      let h = before.get(r.queue!)
      if (!h) before.set(r.queue!, (h = newHist()))
      decodeInto(h, r.run)
    }
    return { byQueue, before, totals }
  }

  /**
   * Every queue on the connection over a range: throughput per step for all of them, and one line per
   * queue compared with the range before. Rows are sorted and paged here; only the page's queues get
   * a per-step run time trend, so the response and the work stay small with thousands of queues.
   */
  async connection(
    conn: string,
    range: HistoryRange,
    opts: { sort: HistorySort; dir: 'asc' | 'desc'; search?: string; page: number; pageSize: number },
    now = Date.now()
  ): Promise<ConnectionHistory> {
    const f = this.frame(range, now)
    const { byQueue, before, totals } = await this.rangeFigures(conn, range, f)
    const search = opts.search?.toLowerCase()
    let rows: HistoryQueueRow[] = []
    for (const [queue, p] of byQueue) {
      if (search && !queue.toLowerCase().includes(search)) continue
      const run = percentiles(p.run)
      const prev = before.has(queue) ? percentiles(before.get(queue)!) : null
      // Only a change both ranges have enough jobs for, so 3 slow jobs never top the list.
      const runChange =
        run && prev && run.n >= MIN_COMPARE && prev.n >= MIN_COMPARE && prev.p95 > 0 ? run.p95 / prev.p95 - 1 : null
      rows.push({
        queue,
        completed: Math.round(p.completed),
        failed: Math.round(p.failed),
        wait: percentiles(p.wait),
        run,
        runChange,
        oldestMaxMs: p.oldest,
        runP95: [],
      })
    }
    const total = rows.length
    const key = SORT_KEY[opts.sort]
    const sign = opts.dir === 'asc' ? 1 : -1
    rows.sort((a, b) => {
      if (opts.sort === 'queue') return sign * a.queue.localeCompare(b.queue)
      const x = key(a)
      const y = key(b)
      // Queues without a value go last whichever way the column sorts. Without a change (too few
      // jobs to compare, as on a new install), the busiest come first, so Queue A to Z differs.
      if (x === null || y === null) {
        if (x !== y) return x === null ? 1 : -1
        if (opts.sort === 'change')
          return b.completed + b.failed - (a.completed + a.failed) || a.queue.localeCompare(b.queue)
        return a.queue.localeCompare(b.queue)
      }
      return sign * (x - y) || a.queue.localeCompare(b.queue)
    })
    const pageSize = Math.min(100, Math.max(1, opts.pageSize))
    const page = Math.max(1, opts.page)
    rows = rows.slice((page - 1) * pageSize, page * pageSize)
    // The page's trends in one read.
    const trends = new Map(rows.map((row) => [row.queue, Array.from({ length: f.steps }, newHist)]))
    if (rows.length)
      for await (const r of this.rows(conn, [...trends.keys()], f.start, f.end, f.res, true)) {
        const i = Math.floor((r.at - f.start) / f.stepMs)
        if (i >= 0 && i < f.steps) decodeInto(trends.get(r.queue!)![i], r.run)
      }
    for (const row of rows) row.runP95 = trends.get(row.queue)!.map((h) => percentiles(h)?.p95 ?? null)
    const covered = await this.coveredSteps(conn, f)
    const perMin = f.stepMs / MINUTE
    const firstCover = (await this.db.get<{ at: number | null }>(
      'SELECT min(start) AS at FROM coverage WHERE conn = ?',
      conn
    ))!
    let completed = 0
    let failed = 0
    for (const t of totals) {
      completed += t.completed
      failed += t.failed
    }
    return {
      range,
      ranges: this.ranges(),
      start: f.start,
      stepMs: f.stepMs,
      end: f.end,
      completedPerMin: totals.map((t, i) => (covered[i] ? round(t.completed / perMin) : null)),
      failedPerMin: totals.map((t, i) => (covered[i] ? round(t.failed / perMin) : null)),
      completed: Math.round(completed),
      failed: Math.round(failed),
      queues: rows,
      total,
      page,
      pageSize,
      ...(firstCover.at !== null && { since: Number(firstCover.at) }),
    }
  }

  /** Which steps Bullship was reading during, at least partly. */
  private async coveredSteps(
    conn: string,
    f: { start: number; end: number; stepMs: number; steps: number }
  ): Promise<boolean[]> {
    const out = Array<boolean>(f.steps).fill(false)
    for (const [a, b] of await this.coverage(conn, f.start, f.end)) {
      const i0 = Math.max(0, Math.floor((a - f.start) / f.stepMs))
      const i1 = Math.min(f.steps - 1, Math.floor((b - 1 - f.start) / f.stepMs))
      for (let i = i0; i <= i1; i++) out[i] = true
    }
    return out
  }

  /** Rows stored and their size on disk, for /api/health. */
  async size(): Promise<{ rows: number; bytes: number }> {
    const rows = (await this.db.get<{ n: number }>('SELECT count(*) AS n FROM points'))!
    if (this.db.kind === 'postgres') {
      const size = await this.db.get<{ bytes: number }>(
        "SELECT pg_total_relation_size('points') + pg_total_relation_size('coverage') AS bytes"
      )
      return { rows: Number(rows.n), bytes: Number(size!.bytes) }
    }
    const pages = (await this.db.get<{ page_count: number }>('PRAGMA page_count'))!
    const size = (await this.db.get<{ page_size: number }>('PRAGMA page_size'))!
    return { rows: Number(rows.n), bytes: Number(pages.page_count) * Number(size.page_size) }
  }
}

interface RangeFigures {
  byQueue: Map<string, Point>
  before: Map<string, Hist>
  totals: Array<{ completed: number; failed: number }>
}

function fold(p: Point, r: Row) {
  p.completed += r.completed
  p.failed += r.failed
  if (r.waiting !== null) p.waiting = Math.max(p.waiting ?? 0, r.waiting)
  if (r.oldest !== null) p.oldest = Math.max(p.oldest ?? 0, r.oldest)
  decodeInto(p.wait, r.wait)
  decodeInto(p.run, r.run)
  if (!r.exact) p.exact = false
}

const round = (n: number) => Math.round(n * 100) / 100
