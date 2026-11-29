// Metrics history. Every 15 seconds Bullship reads each queue once (HISTORY_READING: finished
// counts, a small even sample of the jobs that finished, the waiting count and the oldest waiting
// job) and keeps per-minute rows, rolled up into hours, in its own SQLite file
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

/** How often each queue is read unless BULLSHIP_HISTORY_INTERVAL says otherwise. */
export const READ_INTERVAL_MS = 15_000
/** Finished jobs sampled per state and reading: up to 32 a minute each for wait and run times. */
const SAMPLE = 8
/** Queues per pipeline; each pipeline holds Redis for well under a millisecond per queue. */
const BATCH = 25
const MINUTE = 60_000
const HOUR = 3_600_000
const DAY = 24 * HOUR
/** Minute rows are kept two days (the 24 h range and the 24 h before it), hours for `days`. */
const KEEP_MINUTES_MS = 2 * DAY + HOUR

/** Jobs a queue needs in both ranges before its run time change is shown. */
const MIN_COMPARE = 20
const SORT_KEY: Record<HistorySort, (r: HistoryQueueRow) => number | null> = {
  queue: () => 0,
  completed: (r) => r.completed,
  failed: (r) => (r.completed + r.failed ? r.failed / (r.completed + r.failed) : null),
  wait: (r) => r.wait?.p95 ?? null,
  run: (r) => r.run?.p95 ?? null,
  change: (r) => r.runChange,
  oldest: (r) => r.oldestMaxMs || null,
}

const COLUMNS = 'at, completed, failed, waiting, oldest, amin, amax, wait, run, exact'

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

/** One queue's minute, as Recommendations reads it. */
export interface HistoryMinute {
  at: number
  completed: number
  failed: number
  /** The most jobs waiting at any reading. */
  waiting: number | null
  /** The fewest and most jobs in progress at any reading; null in rows from older versions. */
  activeMin: number | null
  activeMax: number | null
  wait: Percentiles | null
  run: Percentiles | null
}

export interface HistoryTotals {
  completed: number
  failed: number
  wait: Percentiles | null
  run: Percentiles | null
}

/** One minute (or hour) of one queue. */
interface Point {
  at: number
  completed: number
  failed: number
  waiting: number | null
  oldest: number | null
  /** The fewest and most jobs in progress at any reading. */
  activeMin: number | null
  activeMax: number | null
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
  activeMin: null,
  activeMax: null,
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
  /** The minutes not yet written: at most the previous and the current one. */
  points: Map<number, Point>
  /** The newest event at the last full reading ('' with no event stream), and when that was. */
  eventId: string
  fullAt: number
  /** No events between the last two full readings, so the next tick only asks whether it changed. */
  quiet: boolean
  /** The last full reading's figures (the 15 before the sampled jobs), carried forward while quiet. */
  head: number[]
}

type Row = {
  queue?: string
  at: number
  completed: number
  failed: number
  waiting: number | null
  oldest: number | null
  amin: number | null
  amax: number | null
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
    // Jobs in progress per minute for Recommendations; rows from older versions have none.
    const cols = await db.columns('points')
    if (!cols.includes('amin')) await db.exec('ALTER TABLE points ADD COLUMN amin INTEGER')
    if (!cols.includes('amax')) await db.exec('ALTER TABLE points ADD COLUMN amax INTEGER')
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
    const contiguous = (s: QueueState) => to - s.to <= 2 * this.intervalMs + 5_000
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
          for (const st of [0, 6]) values[st] = values[st + 1] = values[st + 5] = 0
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
        const from = prev && contiguous(prev) ? prev.to : to - this.intervalMs
        // The last full reading's newest event and jobs in progress (index 14 of its figures).
        const last = prev?.eventId && prev.head.length ? { eventId: prev.eventId, active: prev.head[14] } : undefined
        return { name, from, edge: edge > from ? edge : 0, last }
      })
      const rows = await this.service.historyReadings(conn, batch, to, SAMPLE)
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
    const heads: Array<{ n: number; before: number; counter: number; oldestKept: number; kept: number; take: number }> =
      []
    for (let st = 0; st < 2; st++) {
      const [n, before, counter, oldestKept, kept, take] = row.slice(k, k + 6)
      heads.push({ n, before, counter, oldestKept, kept, take })
      k += 6
    }
    const waiting = row[k]
    const oldestReady = row[k + 1]
    const active = row[k + 2]
    k += 3
    heads.forEach((h, st) => {
      const fresh = !!prev && prev.to === from
      const was = fresh ? s.counters[st] : -1
      const keptBefore = fresh ? s.kept[st] : -1
      // BullMQ's own counter is exact even when removeOnComplete deletes jobs at once; without
      // metrics, count the finished jobs Redis still keeps from the window.
      const counted = h.counter >= 0 && was >= 0 && h.counter >= was
      const total = counted ? h.counter - was : h.n
      const early = edge && h.n ? Math.round((total * h.before) / h.n) : 0
      const field = st === 0 ? 'completed' : 'failed'
      if (early) point(edge - 1)[field] += early
      current[field] += total - early
      // Without the counter, jobs from this window may be gone already: Redis keeps nothing older than
      // the window, and it dropped jobs since the last reading (removeOnComplete below 15 s of jobs).
      if (!counted && keptBefore >= 0 && h.oldestKept > from && h.kept < keptBefore + h.n) current.exact = false
      s.counters[st] = h.counter
      s.kept[st] = h.kept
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
    current.activeMin = Math.min(current.activeMin ?? active, active)
    current.activeMax = Math.max(current.activeMax ?? 0, active)
    current.oldest = Math.max(current.oldest ?? 0, oldestReady ? Math.max(0, to - oldestReady) : 0)
    s.to = to
    if (full) {
      s.quiet = reading.eventId !== '' && reading.eventId === s.eventId
      s.eventId = reading.eventId
      s.fullAt = to
      s.head = row.slice(0, 15)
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
    if (!p.completed && !p.failed && !p.waiting && !p.activeMax && !p.wait.b.size && !p.run.b.size) return
    const old = await db.get<Row>(
      `SELECT ${COLUMNS} FROM points WHERE conn = ? AND queue = ? AND res = ? AND at = ?`,
      conn,
      queue,
      res,
      p.at
    )
    if (old) fold(p, old)
    await db.run(
      `INSERT INTO points (conn, queue, res, at, completed, failed, waiting, oldest, amin, amax, wait, run, exact)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (conn, queue, res, at) DO UPDATE SET completed = excluded.completed, failed = excluded.failed,
         waiting = excluded.waiting, oldest = excluded.oldest, amin = excluded.amin, amax = excluded.amax,
         wait = excluded.wait, run = excluded.run, exact = excluded.exact`,
      conn,
      queue,
      res,
      p.at,
      p.completed,
      p.failed,
      p.waiting,
      p.oldest,
      p.activeMin,
      p.activeMax,
      encode(p.wait),
      encode(p.run),
      p.exact ? 1 : 0
    )
  }

  /** Records that Bullship was reading at `to`, so a chart tells a quiet minute from one it missed. */
  private async cover(conn: string, to: number) {
    let run = this.runs.get(conn)
    if (!run) {
      const last = await this.db.get<{ id: number; end: number }>(
        'SELECT id, "end" FROM coverage WHERE conn = ? ORDER BY "end" DESC LIMIT 1',
        conn
      )
      if (last) run = { id: Number(last.id), end: Number(last.end) }
    }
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

  /** Sums each finished hour's minute rows into one hour row. */
  private async rollup(conn: string, now: number) {
    const hour = Math.floor(now / HOUR) * HOUR
    const row = await this.db.get<{ upto: number }>('SELECT upto FROM rolled WHERE conn = ?', conn)
    const from = row ? Number(row.upto) : hour - KEEP_MINUTES_MS
    if (from >= hour) return
    const rows = await this.db.all<Row>(
      `SELECT queue, ${COLUMNS} FROM points WHERE conn = ? AND res = ? AND at >= ? AND at < ?`,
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

  private prunedAt = 0
  private async prune(now: number) {
    if (now - this.prunedAt < HOUR) return
    this.prunedAt = now
    await this.db.run('DELETE FROM points WHERE res = ? AND at < ?', MINUTE, now - KEEP_MINUTES_MS)
    await this.db.run('DELETE FROM points WHERE res = ? AND at < ?', HOUR, now - this.keepMs - DAY)
    await this.db.run('DELETE FROM coverage WHERE "end" < ?', now - this.keepMs - DAY)
  }

  // Reading back

  /** The ranges this server keeps. */
  ranges(): HistoryRange[] {
    return (Object.keys(HISTORY_RANGES) as HistoryRange[]).filter((r) => HISTORY_RANGES[r].ms <= this.keepMs)
  }

  /**
   * Rows of one queue (or all, with queue undefined) between from and to, minutes or hours. Streamed
   * from SQLite one at a time, so a 30-day read over thousands of queues never holds them all
   * (Postgres reads each query's rows at once).
   */
  private async *rows(
    conn: string,
    queue: string | undefined,
    from: number,
    to: number,
    fine: boolean
  ): AsyncGenerator<Row> {
    const q = queue === undefined ? '' : 'AND queue = ?'
    const args = queue === undefined ? [] : [queue]
    const read = (res: number, a: number, b: number) =>
      this.db.iterate<Row>(
        `SELECT queue, ${COLUMNS} FROM points WHERE conn = ? AND res = ? AND at >= ? AND at < ? ${q}`,
        conn,
        res,
        a,
        b,
        ...args
      )
    if (fine) return yield* read(MINUTE, from, to)
    // Whole hours from the rollup, and the minutes of the hours not rolled up yet.
    const upto = Number(
      (await this.db.get<{ upto: number }>('SELECT upto FROM rolled WHERE conn = ?', conn))?.upto ?? 0
    )
    yield* read(HOUR, Math.floor(from / HOUR) * HOUR, Math.min(to, upto))
    yield* read(MINUTE, Math.max(from, upto), to)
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
    return { ms, stepMs, end, steps, start, fine: stepMs < HOUR }
  }

  async queue(conn: string, queue: string, range: HistoryRange, now = Date.now()): Promise<QueueHistory> {
    const f = this.frame(range, now)
    const points = Array.from({ length: f.steps }, (_, i) => newPoint(f.start + i * f.stepMs))
    const all = newPoint(f.start)
    for await (const r of this.rows(conn, queue, f.start, f.end, f.fine)) {
      const i = Math.floor((r.at - f.start) / f.stepMs)
      if (i < 0 || i >= f.steps) continue
      fold(points[i], r)
      fold(all, r)
    }
    const covered = await this.coveredSteps(conn, f)
    const prev = newPoint(f.start - f.ms)
    for await (const r of this.rows(conn, queue, f.start - f.ms, f.start, f.fine)) fold(prev, r)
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
    const totals = Array.from({ length: f.steps }, () => ({ completed: 0, failed: 0 }))
    const byQueue = new Map<string, Point>()
    for await (const r of this.rows(conn, undefined, f.start, f.end, f.fine)) {
      const i = Math.floor((r.at - f.start) / f.stepMs)
      if (i < 0 || i >= f.steps) continue
      totals[i].completed += r.completed
      totals[i].failed += r.failed
      let p = byQueue.get(r.queue!)
      if (!p) byQueue.set(r.queue!, (p = newPoint(f.start)))
      fold(p, r)
    }
    // The range before, run times only, for each queue's change.
    const before = new Map<string, Hist>()
    for await (const r of this.rows(conn, undefined, f.start - f.ms, f.start, f.fine)) {
      if (!r.run || !byQueue.has(r.queue!)) continue
      let h = before.get(r.queue!)
      if (!h) before.set(r.queue!, (h = newHist()))
      decodeInto(h, r.run)
    }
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
      // Queues without a value go last whichever way the column sorts.
      if (x === null || y === null) return x === y ? a.queue.localeCompare(b.queue) : x === null ? 1 : -1
      return sign * (x - y) || a.queue.localeCompare(b.queue)
    })
    const pageSize = Math.min(100, Math.max(1, opts.pageSize))
    const page = Math.max(1, opts.page)
    rows = rows.slice((page - 1) * pageSize, page * pageSize)
    for (const row of rows) {
      const steps = Array.from({ length: f.steps }, newHist)
      for await (const r of this.rows(conn, row.queue, f.start, f.end, f.fine)) {
        const i = Math.floor((r.at - f.start) / f.stepMs)
        if (i >= 0 && i < f.steps) decodeInto(steps[i], r.run)
      }
      row.runP95 = steps.map((h) => percentiles(h)?.p95 ?? null)
    }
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

  /**
   * For Recommendations: each queue's minute rows from `from` to `to` (minute rows are kept two
   * days), oldest first, or only those of `queues`. Minutes with nothing to record have no row.
   */
  async minutes(
    conn: string,
    from: number,
    to: number,
    queues?: Iterable<string>
  ): Promise<Map<string, HistoryMinute[]>> {
    const out = new Map<string, HistoryMinute[]>()
    const take = (r: Row, queue: string) => {
      let list = out.get(queue)
      if (!list) out.set(queue, (list = []))
      const wait = newHist()
      const run = newHist()
      decodeInto(wait, r.wait)
      decodeInto(run, r.run)
      list.push({
        at: Number(r.at),
        completed: r.completed,
        failed: r.failed,
        waiting: r.waiting,
        activeMin: r.amin ?? null,
        activeMax: r.amax ?? null,
        wait: percentiles(wait),
        run: percentiles(run),
      })
    }
    if (queues) for (const q of queues) for await (const r of this.rows(conn, q, from, to, true)) take(r, q)
    else for await (const r of this.rows(conn, undefined, from, to, true)) take(r, r.queue!)
    for (const list of out.values()) list.sort((a, b) => a.at - b.at)
    return out
  }

  /** For Recommendations: each queue's finished jobs and wait and run percentiles from `from` to `to`. */
  async totals(conn: string, from: number, to: number): Promise<Map<string, HistoryTotals>> {
    const byQueue = new Map<string, Point>()
    for await (const r of this.rows(conn, undefined, from, to, to - from <= 2 * HOUR)) {
      let p = byQueue.get(r.queue!)
      if (!p) byQueue.set(r.queue!, (p = newPoint(from)))
      fold(p, r)
    }
    const out = new Map<string, HistoryTotals>()
    for (const [queue, p] of byQueue)
      out.set(queue, {
        completed: Math.round(p.completed),
        failed: Math.round(p.failed),
        wait: percentiles(p.wait),
        run: percentiles(p.run),
      })
    return out
  }

  /** Minutes from `from` to `to` Bullship was reading during, and when it first read this connection. */
  async covered(conn: string, from: number, to: number): Promise<{ minutes: number; since?: number }> {
    let ms = 0
    for (const [a, b] of await this.coverage(conn, from, to)) ms += Math.min(b, to) - Math.max(a, from)
    const first = await this.db.get<{ at: number | null }>('SELECT min(start) AS at FROM coverage WHERE conn = ?', conn)
    const at = first?.at ?? null
    return { minutes: Math.floor(ms / MINUTE), ...(at !== null && { since: Number(at) }) }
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

function fold(p: Point, r: Row) {
  p.completed += r.completed
  p.failed += r.failed
  if (r.waiting !== null) p.waiting = Math.max(p.waiting ?? 0, r.waiting)
  if (r.oldest !== null) p.oldest = Math.max(p.oldest ?? 0, r.oldest)
  if (r.amin !== null && r.amin !== undefined) p.activeMin = Math.min(p.activeMin ?? r.amin, r.amin)
  if (r.amax !== null && r.amax !== undefined) p.activeMax = Math.max(p.activeMax ?? 0, r.amax)
  decodeInto(p.wait, r.wait)
  decodeInto(p.run, r.run)
  if (!r.exact) p.exact = false
}

const round = (n: number) => Math.round(n * 100) / 100
