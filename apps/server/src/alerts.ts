// Alert rules, evaluated by Bullship's server every 30 seconds. BullMQ has no alerts, so the rules,
// the recorded readings and the history live in Bullship's own SQLite file (<dataDir>/alerts.db,
// node:sqlite), not in the Redis being watched: a full or unreachable Redis is what an alert is for.
import { randomUUID, scryptSync } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import {
  ALERT_INTERVAL_MS,
  ALERT_METRICS,
  ALERT_METRIC_IDS,
  ALERT_OPERATORS,
  ALERT_POINTS,
  ALERT_STEP_MS,
  holds,
  valuePhrase,
  type AlertDetail,
  type AlertEvent,
  type AlertMetric,
  type AlertPreview,
  type AlertRule,
  type AlertRuleInput,
  type AlertRuleView,
  type AlertScope,
  type AlertSeries,
  type AlertsResponse,
  type Destination,
  type DestinationKind,
  type NewDestination,
} from '@bullship/shared'
import { ConnectionInputError, decrypt, encrypt, hostOf } from './connections.ts'
import type { QueueService } from './queues.ts'
import type { RedisPool } from './redis-pool.ts'

const DAY = 24 * 3_600_000
const KEEP_EVENTS_MS = 30 * DAY
const REPEATS = [0, 30 * 60_000, 60 * 60_000]
const SEND_TIMEOUT_MS = 10_000

/** Per rule and target (queue, or "" for the connection): where its condition stands. */
interface TargetState {
  /** When the condition started to hold; it fires once it has held for the rule's window. */
  since?: number
  firing: boolean
  firedAt?: number
  notifiedAt?: number
  value?: number
}

interface Reading {
  at: number
  value?: number
  problem?: string
}

/** The series a rule's readings are recorded under. Rules watching the same thing share it. */
export function seriesKey(rule: Pick<AlertRuleInput, 'metric' | 'scope' | 'windowMs'>): string {
  const s = rule.scope
  const scope =
    s.kind === 'queue' ? `q:${s.queue}` : s.kind === 'match' ? `m:${s.pattern}` : s.kind === 'all' ? 'all' : 'conn'
  return `${rule.metric}|${scope}|${ALERT_METRICS[rule.metric].kind === 'count' ? rule.windowMs : 0}`
}

export class AlertService {
  private readonly db: DatabaseSync
  private readonly pool: RedisPool
  private readonly service: QueueService
  private readonly key?: Buffer
  private readonly url?: string
  /** The latest check of each rule; rebuilt within 30 s after a restart. */
  private readonly latest = new Map<string, Reading>()
  private timer?: ReturnType<typeof setInterval>
  private running = false

  private constructor(
    db: DatabaseSync,
    pool: RedisPool,
    service: QueueService,
    opts: { secretKey?: string; url?: string }
  ) {
    this.db = db
    this.pool = pool
    this.service = service
    this.key = opts.secretKey ? scryptSync(opts.secretKey, 'bullship-destinations-v1', 32) : undefined
    this.url = opts.url
  }

  static async open(
    pool: RedisPool,
    service: QueueService,
    opts: { dataDir: string; secretKey?: string; url?: string }
  ): Promise<AlertService> {
    const { DatabaseSync } = await import('node:sqlite')
    mkdirSync(opts.dataDir, { recursive: true, mode: 0o700 })
    const db = new DatabaseSync(join(opts.dataDir, 'alerts.db'))
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS rules (id TEXT PRIMARY KEY, conn TEXT NOT NULL, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS state (rule TEXT NOT NULL, target TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (rule, target));
      CREATE TABLE IF NOT EXISTS samples (conn TEXT NOT NULL, series TEXT NOT NULL, bucket INTEGER NOT NULL, hi REAL NOT NULL, lo REAL NOT NULL, PRIMARY KEY (conn, series, bucket));
      CREATE INDEX IF NOT EXISTS samples_bucket ON samples (bucket);
      CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, conn TEXT NOT NULL, rule TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS events_rule ON events (rule, at);
      CREATE TABLE IF NOT EXISTS destinations (id TEXT PRIMARY KEY, kind TEXT NOT NULL, label TEXT NOT NULL, target TEXT NOT NULL);
    `)
    return new AlertService(db, pool, service, opts)
  }

  /** Starts the 30-second evaluator. A check that runs long skips the next tick instead of piling up. */
  start() {
    this.timer = setInterval(() => void this.tick(), ALERT_INTERVAL_MS)
    this.timer.unref()
    void this.tick()
  }

  stop() {
    clearInterval(this.timer)
  }

  // Destinations

  destinations(): Destination[] {
    return (this.db.prepare('SELECT id, kind, label FROM destinations ORDER BY kind, label').all() as unknown[]).map(
      (r) => r as Destination
    )
  }

  addDestination(input: NewDestination): Destination {
    const kinds: DestinationKind[] = ['slack', 'pagerduty', 'email', 'webhook']
    if (!kinds.includes(input?.kind)) throw new ConnectionInputError('Pick Slack, PagerDuty, email or webhook')
    const target = String(input.target ?? '').trim()
    let label = String(input.label ?? '').trim()
    if (input.kind === 'email') {
      if (!/^[^\s@]+@[^\s@]+$/.test(target)) throw new ConnectionInputError('Enter an email address')
      label ||= target
    } else if (input.kind === 'pagerduty') {
      if (!/^[\w-]{20,64}$/.test(target))
        throw new ConnectionInputError('Enter the integration key of a PagerDuty Events API v2 service')
      label ||= 'PagerDuty'
    } else {
      let url: URL
      try {
        url = new URL(target)
      } catch {
        throw new ConnectionInputError('Enter the full https:// URL')
      }
      if (url.protocol !== 'https:' && url.protocol !== 'http:')
        throw new ConnectionInputError('The URL must start with https://')
      if (input.kind === 'slack') {
        if (!label) throw new ConnectionInputError('Name the Slack channel, such as #ops-alerts')
        if (!label.startsWith('#')) label = `#${label}`
      } else label ||= url.hostname
    }
    if (label.length > 60) throw new ConnectionInputError('Keep the name under 60 characters')
    const d: Destination = { id: randomUUID().slice(0, 8), kind: input.kind, label }
    this.db
      .prepare('INSERT INTO destinations (id, kind, label, target) VALUES (?, ?, ?, ?)')
      .run(d.id, d.kind, d.label, this.key ? encrypt(target, this.key) : target)
    return d
  }

  removeDestination(id: string) {
    this.db.prepare('DELETE FROM destinations WHERE id = ?').run(id)
    // Rules keep their other destinations.
    for (const rule of this.allRules()) {
      if (!rule.destinations.includes(id)) continue
      rule.destinations = rule.destinations.filter((d) => d !== id)
      this.saveRule(rule)
    }
  }

  // Rules

  private allRules(conn?: string): Array<AlertRule & { conn: string }> {
    const rows = (
      conn
        ? this.db.prepare('SELECT conn, json FROM rules WHERE conn = ?').all(conn)
        : this.db.prepare('SELECT conn, json FROM rules').all()
    ) as Array<{ conn: string; json: string }>
    return rows.map((r) => ({ ...(JSON.parse(r.json) as AlertRule), conn: r.conn }))
  }

  private rule(conn: string, id: string): AlertRule {
    const row = this.db.prepare('SELECT json FROM rules WHERE conn = ? AND id = ?').get(conn, id) as
      | { json: string }
      | undefined
    if (!row) throw new ConnectionInputError(`No alert rule ${id} on this connection`, 404)
    return JSON.parse(row.json) as AlertRule
  }

  private saveRule(rule: AlertRule & { conn?: string }, conn?: string) {
    const { conn: c, ...plain } = rule
    this.db
      .prepare(
        'INSERT INTO rules (id, conn, json) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET json = excluded.json'
      )
      .run(plain.id, conn ?? c!, JSON.stringify(plain))
  }

  private check(input: AlertRuleInput): AlertRuleInput {
    const metric = ALERT_METRIC_IDS.find((m) => m === input?.metric)
    if (!metric) throw new ConnectionInputError('Pick what to watch')
    const def = ALERT_METRICS[metric]
    const name = String(input.name ?? '').trim()
    if (!name || name.length > 80) throw new ConnectionInputError('Give the rule a name of up to 80 characters')
    let scope: AlertScope
    const s = input.scope as AlertScope | undefined
    if (def.connection) scope = { kind: 'connection' }
    else if (s?.kind === 'queue' && typeof s.queue === 'string' && s.queue.trim())
      scope = { kind: 'queue', queue: s.queue.trim() }
    else if (s?.kind === 'match' && typeof s.pattern === 'string' && s.pattern.trim())
      scope = { kind: 'match', pattern: s.pattern.trim() }
    else if (s?.kind === 'all') scope = { kind: 'all' }
    else throw new ConnectionInputError('Pick a queue, every queue, or a pattern such as ingest.*')
    const op = (Object.keys(ALERT_OPERATORS) as Array<keyof typeof ALERT_OPERATORS>).find((o) => o === input.op)
    if (!op) throw new ConnectionInputError('Pick is above, is below or equals')
    const threshold = def.threshold ? Number(input.threshold) : 0
    if (!Number.isFinite(threshold) || threshold < 0) throw new ConnectionInputError('The threshold must be a number')
    const windowMs = Number(input.windowMs)
    if (!def.windows.some((w) => w.ms === windowMs)) throw new ConnectionInputError('Pick a window from the list')
    const known = new Set(this.destinations().map((d) => d.id))
    const destinations = [...new Set(Array.isArray(input.destinations) ? input.destinations.map(String) : [])]
    if (!destinations.length) throw new ConnectionInputError('Pick at least one destination')
    if (destinations.some((d) => !known.has(d)))
      throw new ConnectionInputError('One of the destinations no longer exists')
    const repeatMs = Number(input.repeatMs)
    if (!REPEATS.includes(repeatMs)) throw new ConnectionInputError('Repeat every 30 min, every hour, or once')
    return { name, metric, scope, op: def.threshold ? op : 'above', threshold, windowMs, destinations, repeatMs }
  }

  create(conn: string, input: AlertRuleInput, by: string): AlertRule {
    const rule: AlertRule = { ...this.check(input), id: randomUUID().slice(0, 8), createdAt: Date.now(), createdBy: by }
    this.saveRule(rule, conn)
    return rule
  }

  update(conn: string, id: string, input: AlertRuleInput): AlertRule {
    const old = this.rule(conn, id)
    const rule: AlertRule = { ...old, ...this.check(input) }
    // A different condition starts over: it fires again, and notifies, when the new one holds.
    if (seriesKey(old) !== seriesKey(rule) || old.op !== rule.op || old.threshold !== rule.threshold) {
      this.db.prepare('DELETE FROM state WHERE rule = ?').run(id)
      this.latest.delete(id)
    }
    this.saveRule(rule, conn)
    return rule
  }

  remove(conn: string, id: string) {
    this.rule(conn, id)
    this.db.prepare('DELETE FROM rules WHERE id = ?').run(id)
    this.db.prepare('DELETE FROM state WHERE rule = ?').run(id)
    this.db.prepare('DELETE FROM events WHERE rule = ?').run(id)
    this.latest.delete(id)
  }

  /** Mutes until `until` (ms), or unmutes with null. Muted rules are still checked but notify nobody. */
  mute(conn: string, id: string, until: number | null, by: string): AlertRule {
    const rule = this.rule(conn, id)
    const now = Date.now()
    if (until && until > now) {
      rule.mutedUntil = until
      rule.mutedBy = by
      this.event(conn, id, { at: now, kind: 'muted', target: '', until, by, sent: [], failed: [] })
    } else {
      if (!rule.mutedUntil || rule.mutedUntil <= now) return rule
      delete rule.mutedUntil
      delete rule.mutedBy
      this.event(conn, id, { at: now, kind: 'unmuted', target: '', by, sent: [], failed: [] })
    }
    this.saveRule(rule, conn)
    return rule
  }

  // Views

  list(conn: string): AlertsResponse {
    const now = Date.now()
    const rules = this.allRules(conn).map((r) => this.view(conn, r, now))
    const fired = rules.reduce((sum, r) => sum + r.fired7d, 0)
    const noisiest = [...rules].sort((a, b) => b.fired7d - a.fired7d)[0]
    const config = this.pool.connection(conn)
    return {
      now,
      host: config ? hostOf(config.url) : '',
      rules,
      destinations: this.destinations(),
      fired7d: fired,
      ...(noisiest?.fired7d && { noisiest: { name: noisiest.name, count: noisiest.fired7d } }),
    }
  }

  /** How many rules fire now, for the sidebar. */
  firingCount(conn: string): number {
    return this.allRules(conn).filter((r) => this.targetStates(r.id).some((t) => t.firing)).length
  }

  detail(conn: string, id: string): AlertDetail {
    const rule = this.view(conn, { ...this.rule(conn, id), conn }, Date.now())
    const events = (
      this.db.prepare('SELECT json FROM events WHERE rule = ? ORDER BY at DESC, id DESC LIMIT 50').all(id) as Array<{
        json: string
      }>
    ).map((e) => JSON.parse(e.json) as AlertEvent)
    return { rule, events }
  }

  private targetStates(ruleId: string): Array<TargetState & { target: string }> {
    return (
      this.db.prepare('SELECT target, json FROM state WHERE rule = ?').all(ruleId) as Array<{
        target: string
        json: string
      }>
    ).map((r) => ({ ...(JSON.parse(r.json) as TargetState), target: r.target }))
  }

  private view(conn: string, rule: AlertRule & { conn?: string }, now: number): AlertRuleView {
    const { conn: _conn, ...plain } = rule
    const states = this.targetStates(rule.id)
    const on = states.filter((t) => t.firing)
    const muted = !!rule.mutedUntil && rule.mutedUntil > now
    const stats = this.db
      .prepare("SELECT count(*) AS n, max(at) AS last FROM events WHERE rule = ? AND kind = 'fired' AND at > ?")
      .get(rule.id, now - 7 * DAY) as { n: number; last: number | null }
    const last = this.db
      .prepare("SELECT max(at) AS last FROM events WHERE rule = ? AND kind = 'fired'")
      .get(rule.id) as { last: number | null }
    const reading = this.latest.get(rule.id)
    return {
      ...plain,
      ...(!muted && { mutedUntil: undefined, mutedBy: undefined }),
      status: muted ? 'muted' : on.length ? 'firing' : 'ok',
      firing: on.length > 0,
      ...(on.length && { firingSince: Math.min(...on.map((t) => t.firedAt ?? now)) }),
      firingOn: on.map((t) => t.target),
      ...(reading?.value !== undefined && { value: reading.value }),
      ...(reading && { checkedAt: reading.at }),
      ...(reading?.problem && { problem: reading.problem }),
      ...(last.last && { lastFired: last.last }),
      fired7d: Number(stats.n),
      series: this.series(conn, seriesKey(rule), now),
    }
  }

  private series(conn: string, key: string, now: number): AlertSeries {
    const start = Math.floor(now / ALERT_STEP_MS) * ALERT_STEP_MS - (ALERT_POINTS - 1) * ALERT_STEP_MS
    const hi: Array<number | null> = Array(ALERT_POINTS).fill(null)
    const lo: Array<number | null> = Array(ALERT_POINTS).fill(null)
    const rows = this.db
      .prepare('SELECT bucket, hi, lo FROM samples WHERE conn = ? AND series = ? AND bucket >= ?')
      .all(conn, key, start) as Array<{ bucket: number; hi: number; lo: number }>
    for (const r of rows) {
      const i = Math.round((r.bucket - start) / ALERT_STEP_MS)
      if (i >= 0 && i < ALERT_POINTS) {
        hi[i] = r.hi
        lo[i] = r.lo
      }
    }
    return { start, hi, lo }
  }

  /**
   * The rule editor's live preview: the current reading and the last 24 h, read back from BullMQ
   * for failed and stalled jobs, and from Bullship's recorded readings for the other metrics.
   */
  async preview(
    conn: string,
    input: Pick<AlertRuleInput, 'metric' | 'scope' | 'windowMs' | 'op'>
  ): Promise<AlertPreview> {
    const metric = ALERT_METRIC_IDS.find((m) => m === input.metric)
    if (!metric) throw new ConnectionInputError('Pick what to watch')
    const scope: AlertScope = ALERT_METRICS[metric].connection ? { kind: 'connection' } : input.scope
    const now = Date.now()
    const targets = await this.service.alertTargets(conn, scope)
    const reading = await this.read(conn, metric, targets, input.windowMs, scope)
    const value = input.op === 'above' ? reading.hi : reading.lo
    // Failed and stalled jobs read back from BullMQ cover the whole 24 h; Bullship's own readings
    // only start when a rule first watched this, so they are the fallback.
    const rebuilt = await this.service.alertHistory(conn, metric, targets, input.windowMs)
    const stored = this.series(conn, seriesKey({ metric, scope, windowMs: input.windowMs }), now)
    const series = rebuilt ?? stored
    const history: AlertPreview['history'] = rebuilt ? 'rebuilt' : stored.hi.some((v) => v !== null) ? 'stored' : 'none'
    return {
      now,
      ...(value !== undefined && { value }),
      series,
      history,
      ...(reading.problem && { problem: reading.problem }),
    }
  }

  private async read(conn: string, metric: AlertMetric, targets: string[], windowMs: number, scope: AlertScope) {
    if (!targets.length)
      return {
        values: new Map<string, number>(),
        hi: undefined,
        lo: undefined,
        problem: scope.kind === 'match' ? 'No queue matches this pattern yet' : 'No queues yet',
      }
    const { values, problem } = await this.service.alertReadings(conn, metric, targets, windowMs)
    const all = [...values.values()]
    return {
      values,
      hi: all.length ? Math.max(...all) : undefined,
      lo: all.length ? Math.min(...all) : undefined,
      problem,
    }
  }

  // Evaluation

  /** Checks every rule once. Rules on one connection that watch the same series share a reading. */
  async tick() {
    if (this.running) return
    this.running = true
    try {
      const now = Date.now()
      for (const rule of this.allRules()) {
        if (!this.pool.connection(rule.conn)) continue
        await this.evaluate(rule, now).catch((error: Error) => {
          this.latest.set(rule.id, { at: now, problem: error.message })
        })
      }
      this.db.prepare('DELETE FROM samples WHERE bucket < ?').run(now - DAY - ALERT_STEP_MS)
      this.db.prepare('DELETE FROM events WHERE at < ?').run(now - KEEP_EVENTS_MS)
    } finally {
      this.running = false
    }
  }

  private async evaluate(rule: AlertRule & { conn: string }, now: number) {
    const conn = rule.conn
    const targets = await this.service.alertTargets(conn, rule.scope)
    const r = await this.read(conn, rule.metric, targets, rule.windowMs, rule.scope)
    // The value shown is the worst queue's: the highest for "is above", the lowest otherwise.
    const value = rule.op === 'above' ? r.hi : r.lo
    this.latest.set(rule.id, { at: now, value, problem: r.problem })
    if (r.hi !== undefined && r.lo !== undefined) {
      const bucket = Math.floor(now / ALERT_STEP_MS) * ALERT_STEP_MS
      this.db
        .prepare(
          `INSERT INTO samples (conn, series, bucket, hi, lo) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (conn, series, bucket) DO UPDATE SET hi = max(hi, excluded.hi), lo = min(lo, excluded.lo)`
        )
        .run(conn, seriesKey(rule), bucket, r.hi, r.lo)
    }
    if (r.problem && !r.values.size) return

    const muted = !!rule.mutedUntil && rule.mutedUntil > now
    if (rule.mutedUntil && !muted) {
      // The mute ran out.
      delete rule.mutedUntil
      delete rule.mutedBy
      this.saveRule(rule)
      this.event(conn, rule.id, { at: now, kind: 'unmuted', target: '', sent: [], failed: [] })
    }
    const hold = ALERT_METRICS[rule.metric].kind === 'level' ? rule.windowMs : 0
    const states = new Map(this.targetStates(rule.id).map((t) => [t.target, t]))
    const save = (target: string, s: TargetState) =>
      this.db
        .prepare(
          'INSERT INTO state (rule, target, json) VALUES (?, ?, ?) ON CONFLICT (rule, target) DO UPDATE SET json = excluded.json'
        )
        .run(rule.id, target, JSON.stringify(s))

    for (const [target, v] of r.values) {
      const s: TargetState = states.get(target) ?? { firing: false }
      states.delete(target)
      const on = holds(rule.op, v, rule.threshold)
      s.value = v
      if (on) {
        s.since ??= now
        if (!s.firing && now - s.since >= hold) {
          s.firing = true
          s.firedAt = now
          delete s.notifiedAt
          const sent = muted ? { sent: [], failed: [] } : await this.send(rule, conn, target, 'fired', v)
          if (!muted) s.notifiedAt = now
          this.event(conn, rule.id, { at: now, kind: 'fired', target, value: v, ...sent })
        } else if (
          s.firing &&
          !muted &&
          (s.notifiedAt === undefined || (rule.repeatMs && now - s.notifiedAt >= rule.repeatMs))
        ) {
          // A reminder while it keeps firing, or the first notice after a mute ended.
          await this.send(rule, conn, target, 'fired', v)
          s.notifiedAt = now
        }
      } else {
        if (s.firing) {
          const told = s.notifiedAt !== undefined && !muted
          const sent = told ? await this.send(rule, conn, target, 'resolved', v, s.firedAt) : { sent: [], failed: [] }
          this.event(conn, rule.id, { at: now, kind: 'resolved', target, value: v, since: s.firedAt, ...sent })
        }
        s.firing = false
        delete s.since
        delete s.firedAt
        delete s.notifiedAt
      }
      if (s.firing || s.since !== undefined) save(target, s)
      else this.db.prepare('DELETE FROM state WHERE rule = ? AND target = ?').run(rule.id, target)
    }
    // Queues that went away (obliterated, or no longer matching) stop firing quietly.
    for (const target of states.keys())
      this.db.prepare('DELETE FROM state WHERE rule = ? AND target = ?').run(rule.id, target)
  }

  private event(conn: string, rule: string, e: AlertEvent) {
    this.db
      .prepare('INSERT INTO events (conn, rule, at, kind, json) VALUES (?, ?, ?, ?, ?)')
      .run(conn, rule, e.at, e.kind, JSON.stringify(e))
  }

  // Sending

  /** Sends a sample message to destinations, for the editor's Send test. */
  async test(conn: string, input: { name?: string; destinations?: string[] }) {
    const ids = Array.isArray(input.destinations) ? input.destinations.map(String) : []
    if (!ids.length) throw new ConnectionInputError('Pick at least one destination')
    const name = String(input.name ?? '').trim() || 'Test alert'
    const connName = this.pool.connection(conn)?.name ?? conn
    return this.deliver(ids, {
      text: `Test from Bullship: "${name}" on ${connName}. Alerts from this rule will arrive here.`,
      title: `Test: ${name}`,
      dedup: `bullship-test-${randomUUID()}`,
      action: 'trigger',
      severity: 'info',
    })
  }

  private async send(
    rule: AlertRule,
    conn: string,
    target: string,
    kind: 'fired' | 'resolved',
    value: number,
    since?: number
  ) {
    const connName = this.pool.connection(conn)?.name ?? conn
    const where = target ? `${target} (${connName})` : connName
    const def = ALERT_METRICS[rule.metric]
    const cond = def.threshold
      ? `${def.label} ${ALERT_OPERATORS[rule.op].sign} ${rule.threshold}${def.unit === '%' ? '%' : ''}`
      : def.label
    const link = this.url ? ` ${this.url.replace(/\/$/, '')}/#/c/${encodeURIComponent(conn)}/alerts` : ''
    const text =
      kind === 'fired'
        ? `Firing: ${rule.name} on ${where}. ${valuePhrase(rule.metric, value, rule.windowMs)} (${cond}).${link}`
        : `Resolved: ${rule.name} on ${where}${since ? ` after ${Math.max(1, Math.round((Date.now() - since) / 60_000))} min` : ''}.${link}`
    return this.deliver(rule.destinations, {
      text,
      title: `${rule.name} on ${where}`,
      dedup: `bullship-${rule.id}-${target}`,
      action: kind === 'fired' ? 'trigger' : 'resolve',
      severity: 'error',
    })
  }

  private async deliver(
    ids: string[],
    msg: { text: string; title: string; dedup: string; action: 'trigger' | 'resolve'; severity: 'error' | 'info' }
  ): Promise<{ sent: string[]; failed: Array<{ label: string; error: string }> }> {
    const rows = ids
      .map(
        (id) =>
          this.db.prepare('SELECT id, kind, label, target FROM destinations WHERE id = ?').get(id) as
            | (Destination & { target: string })
            | undefined
      )
      .filter((d) => !!d)
    const results = await Promise.all(
      rows.map(async (d) => {
        try {
          const target = this.key ? decrypt(d.target, this.key) : d.target
          if (!target || target.startsWith('v1.'))
            throw new Error('BULLSHIP_SECRET_KEY changed, so the destination cannot be read')
          await post(d.kind, target, msg)
          return { label: d.label }
        } catch (error) {
          return { label: d.label, error: (error as Error).message }
        }
      })
    )
    return {
      sent: results.filter((r) => !r.error).map((r) => r.label),
      failed: results.filter((r) => r.error).map((r) => ({ label: r.label, error: r.error! })),
    }
  }
}

async function post(
  kind: DestinationKind,
  target: string,
  msg: { text: string; title: string; dedup: string; action: 'trigger' | 'resolve'; severity: 'error' | 'info' }
) {
  let url = target
  let body: unknown
  if (kind === 'slack') body = { text: msg.text }
  else if (kind === 'webhook')
    body = {
      source: 'bullship',
      title: msg.title,
      text: msg.text,
      status: msg.action === 'trigger' ? 'firing' : 'resolved',
    }
  else if (kind === 'pagerduty') {
    url = 'https://events.pagerduty.com/v2/enqueue'
    body = {
      routing_key: target,
      event_action: msg.action,
      dedup_key: msg.dedup,
      ...(msg.action === 'trigger' && {
        payload: { summary: msg.text.slice(0, 1024), source: 'bullship', severity: msg.severity },
      }),
    }
  } else throw new Error("Email needs an SMTP server, which Bullship can't send through yet")
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    redirect: 'error',
  })
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`.trim())
  await res.body?.cancel()
}
