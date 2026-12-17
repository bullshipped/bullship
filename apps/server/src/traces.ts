// Traces: spans received over OTLP (see otlp.ts), kept in <dataDir>/traces.db, for the job page.
//
// Only traces that include a job's BullMQ span are kept. Spans of one trace arrive in many
// requests, often from several services, so a trace's spans wait up to PENDING_MS for one (a span
// with bullmq.queue.name and bullmq.job.id) and are dropped without one. Kept traces go after BULLSHIP_TRACES_DAYS, and
// when the file passes BULLSHIP_TRACES_MAX_MB the waiting traces go first, then the oldest kept
// ones. Each value is cut to a fixed size and redacted with Settings › Redaction before it is
// written, and again when it is read, so fields hidden later are hidden in older spans too.
// Nothing here reads or writes Redis.
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { REDACTED, type JobTraceResponse, type TraceSpan, type TraceSummary } from '@bullship/shared'
import { noteWork } from './load.ts'
import type { AnyValue, IncomingSpan } from './otlp.ts'
import { norm, redactField, redactText, type Rules } from './redaction.ts'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
/**
 * How long a trace's spans wait for a BullMQ span before they are dropped. A worker traced without
 * its producer sends the job's span only when the attempt ends, after the calls made inside it.
 */
export const PENDING_MS = 2 * 60 * MINUTE
/** Spans kept per trace; a request that adds 1,000 jobs still keeps a trace of bounded size. */
export const TRACE_SPANS_MAX = 2000
/**
 * Past TRACE_SPANS_MAX a trace still keeps jobs' own spans, up to this many spans in all. Exporters
 * send a span when it ends, so a job's attempt arrives after the calls made inside it, and a trace
 * without it would be dropped as one that never reached BullMQ.
 */
const TRACE_JOB_SPANS_MAX = 2 * TRACE_SPANS_MAX
/** Spans the Trace tab shows for one job. */
const SHOWN_MAX = 500
/** Traces one job's view reads: the one it was added in, and one per attempt without it. */
const TRACES_PER_JOB = 10
/** Kept per span, per span of each kind (exceptions and the rest), and per event. */
export const ATTRS_MAX = 64
export const EVENTS_MAX = 16
export const EVENT_ATTRS_MAX = 16
const NAME_MAX = 200
/** Traces one pruning transaction deletes. */
const PRUNE_BATCH = 50
/** Pruning lets other work run after about this long. */
const PRUNE_STEP_MS = 20
/** Pages one step of giving back free space moves. */
const VACUUM_PAGES = 256
const VALUE_MAX = 2048
const STACK_MAX = 8192
/** Spans can start this far ahead of Bullship's clock and still be kept. */
const FUTURE_MS = 60 * MINUTE

type Attrs = Array<[string, string]>
interface StoredEvent {
  at: number
  name: string
  attributes: Attrs
}

/** A span as read back, before it is shaped for the page. */
interface Row {
  trace: string
  id: string
  parent: string | null
  name: string
  kind: number
  service: string
  start: number
  dur: number
  error: number
  message: string | null
  queue: string | null
  job: string | null
  op: string | null
  attrs?: string
  events?: string | null
}

export class TraceStore {
  private readonly db: DatabaseSync
  private readonly rules: () => Rules
  private readonly keepMs: number
  private readonly maxBytes: number
  private timer?: ReturnType<typeof setInterval>
  private readonly insert: StatementSync
  private readonly traceRow: StatementSync
  private readonly upsertTrace: StatementSync
  lastReceivedAt?: number

  private constructor(db: DatabaseSync, rules: () => Rules, keepDays: number, maxBytes: number) {
    this.db = db
    this.rules = rules
    this.keepMs = keepDays * DAY
    this.maxBytes = maxBytes
    this.insert = db.prepare(
      `INSERT OR IGNORE INTO spans (trace, id, parent, name, kind, service, start, dur, error, message, queue, job, op, attrs, events)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    this.traceRow = db.prepare('SELECT spans, bullmq, dropped FROM traces WHERE id = ?')
    this.upsertTrace = db.prepare(
      `INSERT INTO traces (id, first_at, last_at, bullmq, spans, dropped) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET last_at = max(last_at, excluded.last_at),
         bullmq = max(bullmq, excluded.bullmq), spans = excluded.spans, dropped = excluded.dropped`
    )
  }

  static async open(opts: {
    dataDir: string
    inMemory?: boolean
    rules: () => Rules
    keepDays: number
    maxBytes: number
  }): Promise<TraceStore> {
    const { DatabaseSync } = await import('node:sqlite')
    if (!opts.inMemory) mkdirSync(opts.dataDir, { recursive: true, mode: 0o700 })
    const db = new DatabaseSync(opts.inMemory ? ':memory:' : join(opts.dataDir, 'traces.db'))
    db.exec(`
      PRAGMA auto_vacuum = INCREMENTAL;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA cache_size = -2048;
      CREATE TABLE IF NOT EXISTS traces (id TEXT PRIMARY KEY, first_at INTEGER NOT NULL, last_at INTEGER NOT NULL,
        bullmq INTEGER NOT NULL, spans INTEGER NOT NULL, dropped INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS traces_last ON traces (last_at);
      CREATE INDEX IF NOT EXISTS traces_pending ON traces (bullmq, first_at);
      CREATE TABLE IF NOT EXISTS spans (trace TEXT NOT NULL, id TEXT NOT NULL, parent TEXT, name TEXT NOT NULL,
        kind INTEGER NOT NULL, service TEXT NOT NULL, start INTEGER NOT NULL, dur INTEGER NOT NULL, error INTEGER NOT NULL,
        message TEXT, queue TEXT, job TEXT, op TEXT, attrs TEXT NOT NULL, events TEXT);
      CREATE UNIQUE INDEX IF NOT EXISTS spans_id ON spans (trace, id);
      CREATE INDEX IF NOT EXISTS spans_job ON spans (queue, job, start) WHERE job IS NOT NULL;
    `)
    // Files written by earlier versions lack the count of spans a trace refused.
    if (!(db.prepare('PRAGMA table_info(traces)').all() as Array<{ name: string }>).some((c) => c.name === 'dropped'))
      db.exec('ALTER TABLE traces ADD COLUMN dropped INTEGER NOT NULL DEFAULT 0')
    return new TraceStore(db, opts.rules, opts.keepDays, opts.maxBytes)
  }

  start() {
    this.timer = setInterval(() => void this.prune(), MINUTE)
    this.timer.unref()
    void this.prune()
  }

  stop() {
    clearInterval(this.timer)
  }

  /** Keeps what it can of one request's spans; returns how many it refused. */
  ingest(spans: IncomingSpan[], now = Date.now()): { rejected: number } {
    const rules = this.rules()
    const traces = new Map<string, { spans: number; bullmq: number; dropped: number }>()
    let rejected = 0
    this.db.exec('BEGIN')
    try {
      for (const s of spans) {
        const row = this.shape(s, rules, now)
        if (!row) {
          rejected++
          continue
        }
        let t = traces.get(row.trace)
        if (!t) {
          const stored = this.traceRow.get(row.trace) as { spans: number; bullmq: number; dropped: number } | undefined
          t = {
            spans: Number(stored?.spans ?? 0),
            bullmq: Number(stored?.bullmq ?? 0),
            dropped: Number(stored?.dropped ?? 0),
          }
          traces.set(row.trace, t)
        }
        if (t.spans >= (row.queue && row.job ? TRACE_JOB_SPANS_MAX : TRACE_SPANS_MAX)) {
          rejected++
          t.dropped++
          continue
        }
        const r = this.insert.run(
          row.trace,
          row.id,
          row.parent,
          row.name,
          row.kind,
          row.service,
          row.start,
          row.dur,
          row.error,
          row.message,
          row.queue,
          row.job,
          row.op,
          row.attrs!,
          row.events ?? null
        )
        if (Number(r.changes)) t.spans++
        // Only a job's span makes a trace worth keeping: workers' housekeeping spans (stalled checks)
        // name a queue but no job, so no page could show them.
        if (row.queue && row.job) t.bullmq = 1
      }
      for (const [id, t] of traces) this.upsertTrace.run(id, now, now, t.bullmq, t.spans, t.dropped)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    if (spans.length > rejected) this.lastReceivedAt = now
    if (this.used() > this.maxBytes) void this.prune(now)
    return { rejected }
  }

  /** One incoming span cut to size and redacted, or undefined when it can't be kept. */
  private shape(s: IncomingSpan, rules: Rules, now: number): Row | undefined {
    if (!/^[0-9a-f]{32}$/.test(s.traceId) || /^0+$/.test(s.traceId)) return undefined
    if (!/^[0-9a-f]{16}$/.test(s.spanId) || /^0+$/.test(s.spanId)) return undefined
    const start = Number(s.start / 1000n)
    const end = Number(s.end / 1000n)
    const startMs = start / 1000
    if (!start || startMs < now - this.keepMs || startMs > now + FUTURE_MS) return undefined
    const attrs = attributes(s.attributes, ATTRS_MAX, rules)
    const text = (k: string) => {
      const v = s.attributes.find(([key]) => key === k)?.[1]
      return typeof v === 'string' || typeof v === 'number' ? String(v).slice(0, NAME_MAX) : null
    }
    // Exceptions first, so a span with many events keeps the one that says what went wrong.
    const events = [...s.events]
      .sort((a, b) => Number(b.name === 'exception') - Number(a.name === 'exception'))
      .slice(0, EVENTS_MAX)
      .map((e): StoredEvent => ({
        at: Number(e.at / 1000n) / 1000,
        name: redactText(e.name.slice(0, NAME_MAX), rules).text,
        attributes: attributes(e.attributes, EVENT_ATTRS_MAX, rules),
      }))
    const exception = events.find((e) => e.name === 'exception')
    // An HTTP call that failed on its status has no message; the status says what happened.
    const status = Number(
      s.attributes.find(([k]) => k === 'http.response.status_code' || k === 'http.status_code')?.[1]
    )
    const message =
      s.message.slice(0, VALUE_MAX) ||
      exception?.attributes.find(([k]) => k === 'exception.message')?.[1] ||
      (status >= 400 ? `HTTP ${status}` : '')
    return {
      trace: s.traceId,
      id: s.spanId,
      parent: s.parentId && /^[0-9a-f]{16}$/.test(s.parentId) && !/^0+$/.test(s.parentId) ? s.parentId : null,
      name: redactText(nameOf(s).slice(0, NAME_MAX) || '(unnamed)', rules).text,
      kind: s.kind >= 0 && s.kind <= 5 ? s.kind : 0,
      service: s.service.slice(0, NAME_MAX),
      start,
      dur: Math.max(0, end - start),
      error: s.status === 2 || !!exception ? 1 : 0,
      message: message ? redactText(message, rules).text : null,
      queue: text('bullmq.queue.name'),
      job: text('bullmq.job.id'),
      op: text('bullmq.queue.operation'),
      attrs: JSON.stringify(attrs),
      events: events.length ? JSON.stringify(events) : null,
    }
  }

  /** What the job page shows before the Trace tab opens. */
  summary(queue: string, job: string, opts: JobWindow): TraceSummary {
    const view = this.view(queue, job, opts, false)
    if (!view) return { traceId: opts.traceId, spans: 0, services: 0 }
    const culprit = view.culprit
    return {
      traceId: opts.traceId,
      spans: view.shown.length,
      services: new Set(view.shown.map((r) => r.service)).size,
      ...(view.unsure && { unsure: view.unsure }),
      culprit: culprit && {
        id: culprit.id,
        name: culprit.name,
        service: culprit.service,
        duration: culprit.dur / 1000,
        error: !!culprit.error,
        message: culprit.message ? redactText(culprit.message, this.rules()).text : undefined,
      },
    }
  }

  /** The job's spans for the Trace tab, with their attributes and events. */
  jobTrace(queue: string, job: string, opts: JobWindow): JobTraceResponse {
    const view = this.view(queue, job, opts, true)
    if (!view) return { traceIds: opts.traceId ? [opts.traceId] : [], spans: [], hidden: 0, dropped: 0 }
    const rules = this.rules()
    const spans = view.shown.map((r): TraceSpan => ({
      id: r.id,
      parent: r.parent && view.depth.has(key(r.trace, r.parent)) ? r.parent : undefined,
      depth: view.depth.get(key(r.trace, r.id)) ?? 0,
      name: redactText(r.name, rules).text,
      service: r.service,
      kind: r.kind,
      start: r.start / 1000,
      duration: r.dur / 1000,
      error: !!r.error,
      message: r.message ? redactText(r.message, rules).text : undefined,
      job: r.queue === queue && r.job === job && (r.op === 'add' || r.op === 'process') ? r.op : undefined,
      attributes: reread(JSON.parse(r.attrs ?? '[]') as Attrs, rules),
      events: ((r.events ? JSON.parse(r.events) : []) as StoredEvent[]).map((e) => ({
        at: e.at,
        name: redactText(e.name, rules).text,
        attributes: reread(e.attributes, rules),
      })),
    }))
    return {
      traceIds: view.traceIds,
      spans,
      hidden: view.total - spans.length,
      dropped: view.dropped,
      ...(view.unsure && { unsure: view.unsure }),
    }
  }

  /**
   * The job's spans and the trace around them: the spans above the job's own (the request that
   * added it), the job's own spans, and every span below them (the calls each attempt made). Other
   * jobs added in the same request are left out.
   */
  private view(queue: string, job: string, opts: JobWindow, full: boolean) {
    const ids = new Set<string>()
    if (
      opts.traceId &&
      this.db
        .prepare('SELECT 1 FROM spans WHERE trace = ? AND queue = ? AND job = ? LIMIT 1')
        .get(opts.traceId, queue, job)
    )
      ids.add(opts.traceId)
    // Workers that trace without the producer start a new trace per attempt; they are found by job id.
    let unsure = 0
    if (!ids.size) {
      const found = this.attemptTraces(queue, job, opts)
      for (const id of found.ids) ids.add(id)
      unsure = found.unsure
    }
    if (!ids.size)
      return unsure
        ? {
            traceIds: [],
            shown: [],
            depth: new Map<string, number>(),
            total: 0,
            dropped: 0,
            unsure,
            culprit: undefined,
          }
        : undefined
    const columns = `trace, id, parent, name, kind, service, start, dur, error, message, queue, job, op${full ? ', attrs, events' : ''}`
    const read = this.db.prepare(`SELECT ${columns} FROM spans WHERE trace = ? LIMIT ${TRACE_JOB_SPANS_MAX}`)
    const rows: Row[] = []
    let dropped = 0
    for (const id of [...ids].slice(0, TRACES_PER_JOB)) {
      const part = read.all(id) as unknown as Row[]
      dropped += Number((this.traceRow.get(id) as { dropped: number } | undefined)?.dropped ?? 0)
      rows.push(...part.map((r) => ({ ...r, kind: Number(r.kind), start: Number(r.start), dur: Number(r.dur) })))
    }
    const byId = new Map(rows.map((r) => [key(r.trace, r.id), r]))
    const children = new Map<string, Row[]>()
    for (const r of rows) {
      if (!r.parent || !byId.has(key(r.trace, r.parent))) continue
      const k = key(r.trace, r.parent)
      const list = children.get(k)
      if (list) list.push(r)
      else children.set(k, [r])
    }
    const mine = rows.filter((r) => r.queue === queue && r.job === job)
    const shownKeys = new Set<string>()
    for (const r of mine) {
      for (let p: Row | undefined = r; p; p = p.parent ? byId.get(key(p.trace, p.parent)) : undefined) {
        const k = key(p.trace, p.id)
        if (shownKeys.has(k)) break
        shownKeys.add(k)
      }
      const stack = [...(children.get(key(r.trace, r.id)) ?? [])]
      while (stack.length && shownKeys.size < SHOWN_MAX * 2) {
        const c = stack.pop()!
        shownKeys.add(key(c.trace, c.id))
        stack.push(...(children.get(key(c.trace, c.id)) ?? []))
      }
    }
    // Tree order: roots by start, each followed by its children by start.
    const depth = new Map<string, number>()
    const shown: Row[] = []
    const byStart = (a: Row, b: Row) => a.start - b.start
    const roots = rows
      .filter((r) => shownKeys.has(key(r.trace, r.id)))
      .filter((r) => !r.parent || !shownKeys.has(key(r.trace, r.parent)))
      .sort(byStart)
    const visit = (r: Row, d: number) => {
      if (shown.length >= SHOWN_MAX) return
      const k = key(r.trace, r.id)
      depth.set(k, d)
      shown.push(r)
      for (const c of (children.get(k) ?? []).filter((x) => shownKeys.has(key(x.trace, x.id))).sort(byStart))
        visit(c, d + 1)
    }
    for (const r of roots) visit(r, 0)
    return {
      traceIds: [...ids],
      shown,
      depth,
      total: rows.length,
      dropped,
      unsure,
      culprit: culpritOf(mine, children),
    }
  }

  /**
   * The traces of a job's attempts, found by queue name and job id, for a job without its own trace.
   * Spans don't say which Redis they came from, and a job on another connection can have the same
   * queue name and id: a job scheduler's ids are the same in every environment that runs it. So an
   * attempt is told by when it started, which BullMQ records on its process span (the job's
   * processedOn, to the millisecond): the latest must start when the job says, and earlier ones
   * before it. Two environments can start the same cron slot in the same millisecond, so when more
   * traces match than the job had attempts, the extra ones can't be told apart and none of them is
   * kept; `unsure` counts them. A trace whose process span doesn't say when it started is kept.
   */
  private attemptTraces(queue: string, job: string, opts: JobWindow): { ids: string[]; unsure: number } {
    const latest: string[] = []
    const earlier: string[] = []
    const unknown: string[] = []
    const startsOf = this.db.prepare(
      `SELECT attrs FROM spans WHERE trace = ? AND queue = ? AND job = ? AND op = 'process'`
    )
    for (const { trace } of this.db
      .prepare('SELECT DISTINCT trace FROM spans WHERE queue = ? AND job = ? AND start BETWEEN ? AND ? LIMIT ?')
      .all(queue, job, opts.from * 1000, opts.to * 1000, TRACES_PER_JOB * 10) as Array<{ trace: string }>) {
      const starts = (startsOf.all(trace, queue, job) as Array<{ attrs: string }>)
        .map(({ attrs }) =>
          Number((JSON.parse(attrs) as Attrs).find(([k]) => k === 'bullmq.job.processed.timestamp')?.[1])
        )
        .filter((t) => t > 0)
      if (!starts.length) unknown.push(trace)
      else if (opts.processedOn === undefined) continue
      else if (starts.includes(opts.processedOn)) latest.push(trace)
      else if (opts.started > 1 && starts.some((t) => t < opts.processedOn!)) earlier.push(trace)
    }
    const latestOk = latest.length <= 1
    const earlierOk = earlier.length <= opts.started - 1
    return {
      ids: [...(latestOk ? latest : []), ...(earlierOk ? earlier : []), ...unknown].slice(0, TRACES_PER_JOB),
      unsure: (latestOk ? 0 : latest.length) + (earlierOk ? 0 : earlier.length),
    }
  }

  size(): { traces: number; spans: number; bytes: number; lastReceivedAt?: number } {
    const t = this.db.prepare('SELECT count(*) AS n, coalesce(sum(spans), 0) AS s FROM traces').get() as {
      n: number
      s: number
    }
    return { traces: Number(t.n), spans: Number(t.s), bytes: this.used(), lastReceivedAt: this.lastReceivedAt }
  }

  /** Bytes in use: pages minus the free ones a delete left. */
  private used(): number {
    return (this.pragma('page_count') - this.pragma('freelist_count')) * this.pragma('page_size')
  }

  /**
   * Drops traces past their time, then the waiting and oldest ones while the file is over 90% of
   * its size, and gives back free pages past a reserve of 10%. It works in small transactions and
   * lets other work run every PRUNE_STEP_MS, since on a slow disk freeing a tenth of a 256 MB file
   * in one go held the server for seconds (#14). One run at a time; a call during one joins it.
   */
  prune(now = Date.now()): Promise<void> {
    this.pruning ??= this.pruneInSteps(now)
      .catch((error: unknown) => console.error(`Pruning traces.db failed: ${(error as Error).message}`))
      .finally(() => (this.pruning = undefined))
    return this.pruning
  }

  private pruning?: Promise<void>

  private async pruneInSteps(now: number) {
    const take = (sql: string, ...args: number[]) =>
      (this.db.prepare(sql).all(...args) as Array<{ id: string }>).map((r) => r.id)
    const batches = [
      () => take(`SELECT id FROM traces WHERE last_at < ? LIMIT ${PRUNE_BATCH}`, now - this.keepMs),
      () => take(`SELECT id FROM traces WHERE bullmq = 0 AND first_at < ? LIMIT ${PRUNE_BATCH}`, now - PENDING_MS),
      () => {
        if (this.used() <= this.maxBytes * 0.9) return []
        const waiting = take(`SELECT id FROM traces WHERE bullmq = 0 ORDER BY first_at LIMIT ${PRUNE_BATCH}`)
        return waiting.length ? waiting : take(`SELECT id FROM traces ORDER BY last_at LIMIT ${PRUNE_BATCH}`)
      },
    ]
    let since = performance.now()
    let busy = 0
    let removed = 0
    const yieldNow = async () => {
      if (performance.now() - since < PRUNE_STEP_MS) return
      busy += performance.now() - since
      await setImmediate()
      since = performance.now()
    }
    for (const next of batches) {
      for (let ids = next(); ids.length; ids = next()) {
        this.remove(ids)
        removed += ids.length
        await yieldNow()
      }
    }
    // Free pages under the reserve stay for new spans; moving pages to shrink the file only to grow it again costs writes.
    const reserve = Math.ceil((this.maxBytes * 0.1) / this.pragma('page_size'))
    while (this.pragma('freelist_count') > reserve) {
      this.db.exec(`PRAGMA incremental_vacuum(${Math.min(VACUUM_PAGES, this.pragma('freelist_count') - reserve)})`)
      await yieldNow()
    }
    noteWork('traces pruned', busy + performance.now() - since, removed)
  }

  private pragma(name: 'page_size' | 'page_count' | 'freelist_count'): number {
    return Number((this.db.prepare(`PRAGMA ${name}`).get() as Record<string, number>)[name])
  }

  private remove(ids: string[]) {
    const spans = this.db.prepare('DELETE FROM spans WHERE trace = ?')
    const traces = this.db.prepare('DELETE FROM traces WHERE id = ?')
    this.db.exec('BEGIN')
    try {
      for (const id of ids) {
        spans.run(id)
        traces.run(id)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
}

/** Where to look for a job's spans: the trace in its options, and its lifetime in milliseconds. */
export interface JobWindow {
  traceId?: string
  from: number
  to: number
  /** When the latest attempt started, and how many attempts have started. */
  processedOn?: number
  started: number
}

const key = (trace: string, id: string) => `${trace}:${id}`

/**
 * The call to point at in the latest attempt: the deepest one that failed, or else the slowest.
 * BullMQ's own bookkeeping spans inside an attempt (moveToFailed, complete) don't count.
 */
function culpritOf(mine: Row[], children: Map<string, Row[]>): Row | undefined {
  const attempt = mine.filter((r) => r.op === 'process').sort((a, b) => b.start - a.start)[0]
  if (!attempt) return undefined
  const below: Row[] = []
  const stack = [...(children.get(key(attempt.trace, attempt.id)) ?? [])]
  while (stack.length && below.length < SHOWN_MAX) {
    const c = stack.pop()!
    if (!c.op) below.push(c)
    stack.push(...(children.get(key(c.trace, c.id)) ?? []))
  }
  const failedBelow = (r: Row): boolean =>
    (children.get(key(r.trace, r.id)) ?? []).some((c) => (c.error && !c.op) || failedBelow(c))
  const failed = below.filter((r) => r.error && !failedBelow(r))
  const pick = failed.length ? failed : below
  return pick.sort((a, b) => b.dur - a.dur)[0]
}

/**
 * OpenTelemetry names an HTTP request by its method alone, "POST", when it knows no route; the
 * path (and for an outgoing call, the host) says which one it was. The query string is left out.
 */
function nameOf(s: IncomingSpan): string {
  if ((s.kind !== 2 && s.kind !== 3) || !/^[A-Z]{3,7}$/.test(s.name)) return s.name
  const attr = (...keys: string[]) => s.attributes.find(([k]) => keys.includes(k))?.[1]
  if (s.kind === 2) {
    const path = attr('url.path', 'http.target')
    return typeof path === 'string' && path.startsWith('/') ? `${s.name} ${path.split('?')[0]}` : s.name
  }
  const url = attr('url.full', 'http.url')
  if (typeof url !== 'string') return s.name
  try {
    const u = new URL(url)
    return `${s.name} ${u.host}${u.pathname === '/' ? '' : u.pathname}`
  } catch {
    return s.name
  }
}

/** Attribute values as text, cut to size, with hidden ones replaced. */
function attributes(input: Array<[string, AnyValue]>, max: number, rules: Rules): Attrs {
  const out: Attrs = []
  for (const [k, v] of input) {
    if (out.length >= max) break
    if (!k) continue
    const name = k.slice(0, NAME_MAX)
    let text = typeof v === 'string' ? v : v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v)
    const cap = name === 'exception.stacktrace' ? STACK_MAX : VALUE_MAX
    const cut = text.length > cap
    if (cut) text = `${text.slice(0, cap)}…`
    out.push([name, redactAttribute(name, text, cut, rules)])
  }
  return out
}

/** Applies the redaction rules as they are now to values stored earlier. */
function reread(attrs: Attrs, rules: Rules): Attrs {
  return attrs.map(([k, v]) => [k, v === REDACTED ? v : redactAttribute(k, v, v.endsWith('…'), rules)])
}

/**
 * Attribute names are dotted (http.request.header.authorization, db.user.password), so a name is
 * hidden when the whole of it or its last part is a hidden name. JSON values, such as the return
 * value BullMQ records as bullmq.job.result, are walked like job data; other text has the value
 * after every hidden name replaced.
 */
export function redactAttribute(name: string, value: string, cut: boolean, rules: Rules): string {
  if (rules.textKeys.has(norm(name)) || rules.textKeys.has(norm(name.split('.').at(-1)!))) return REDACTED
  if (/^\s*[[{]/.test(value)) {
    const paths = name === 'bullmq.job.result' ? rules.returnvalue : []
    return redactField({ value, bytes: Buffer.byteLength(value), truncated: cut }, rules, paths).field.value
  }
  return redactText(value, rules).text
}

/** The trace id in a job's options: BullMQ keeps the W3C context it was added in as `tm`. */
export function traceIdOf(opts: string): string | undefined {
  try {
    const tm = (JSON.parse(opts) as { tm?: unknown }).tm
    if (typeof tm !== 'string') return undefined
    const parent = (JSON.parse(tm) as { traceparent?: unknown }).traceparent
    const id =
      typeof parent === 'string' ? /^[0-9a-f]{2}-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/.exec(parent)?.[1] : undefined
    return id && !/^0+$/.test(id) ? id : undefined
  } catch {
    return undefined
  }
}
