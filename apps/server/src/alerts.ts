// Alert rules, evaluated by Bullship's server every 30 seconds. BullMQ has no alerts, so the rules,
// the recorded readings and the history live in Bullship's own SQLite file (<dataDir>/alerts.db,
// node:sqlite), not in the Redis being watched: a full or unreachable Redis is what an alert is for.
//
// A queue whose event stream didn't move since the last check keeps the value it had (see CARRIED),
// so a quiet fleet costs one XREAD per check instead of a few commands per queue and rule; each
// queue is still read in full every REFRESH_MS.
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { createHmac, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { isIP } from 'node:net'
import { join } from 'node:path'
import { dirFiles, openSqlite, type Db, type Files, type Lease } from './db.ts'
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
  type DestinationTest,
  type NewDestination,
  type PagerDutySeverity,
  type WebhookBody,
} from '@bullship/shared'
import { ConnectionInputError, hostOf, SecretBox } from './connections.ts'
import type { Mailer } from './mail.ts'
import { assertAllowedAddress, guardedLookup } from './net-guard.ts'
import { refreshDue, type QueueService } from './queues.ts'
import type { RedisPool } from './redis-pool.ts'

const DAY = 24 * 3_600_000
const KEEP_EVENTS_MS = 30 * DAY
const REPEATS = [0, 30 * 60_000, 60 * 60_000]
const SEND_TIMEOUT_MS = 10_000
const SEVERITIES: PagerDutySeverity[] = ['critical', 'error', 'warning', 'info']

/** A notice to send, in the shapes each kind of destination takes. */
interface Message {
  /** One line: what happened and where. */
  title: string
  /** The value against the threshold. */
  detail: string
  dedup: string
  action: 'trigger' | 'resolve'
  /** Test sends use info; alerts use the destination's own severity. */
  test?: boolean
  link?: string
  body: WebhookBody
}

/** A destination's settings beyond its target. The webhook secret is stored encrypted like the target. */
interface Extra {
  channel?: string
  severity?: PagerDutySeverity
  secret?: string
}

/** Per rule and target (queue, or "" for the connection): where its condition stands. */
interface TargetState {
  /** When the condition started to hold; it fires once it has held for the rule's window. */
  since?: number
  firing: boolean
  firedAt?: number
  notifiedAt?: number
  value?: number
  /** A notice some destinations didn't get, tried again from retryAt. */
  owed?: { action: 'fired' | 'resolved'; ids: string[]; tries: number; retryAt: number }
}

/** Who a notice reached and who it didn't. */
interface Sent {
  sent: string[]
  failed: Array<{ label: string; error: string }>
  failedIds: string[]
}
const NOT_SENT: Sent = { sent: [], failed: [], failedIds: [] }
/** Failed sends are tried again after 30 s, then 1, 2, 4 … minutes, at most every 10 minutes. */
const RETRY_BASE_MS = 30_000
const RETRY_MAX_MS = 10 * 60_000

/**
 * Metrics a queue with no new events keeps from its last reading. Waiting jobs, the oldest one's
 * age (which only grows) and a scheduler's last run change only with an event; failed and stalled
 * jobs in the window can still drop as it slides, so only a 0 is kept.
 */
const CARRIED: Partial<Record<AlertMetric, (value: number) => boolean>> = {
  waiting: () => true,
  oldest: () => true,
  scheduler: () => true,
  failed: (v) => v === 0,
  stalled: (v) => v === 0,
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
  private readonly db: Db
  private readonly pool: RedisPool
  private readonly service: QueueService
  private readonly key?: SecretBox
  /** With Postgres, only the instance holding this lease checks the rules. */
  private readonly lease?: Lease
  /** BULLSHIP_URL, when set; links in alerts then always use it. */
  private readonly envUrl?: string
  /** The origin of the latest signed-in request, saved so the evaluator has a link without BULLSHIP_URL. */
  private visitUrl?: string
  /** Sends email destinations; without BULLSHIP_SMTP_URL there are none. */
  private readonly mail?: Mailer
  /** The latest check of each rule; rebuilt within 30 s after a restart. */
  private readonly latest = new Map<string, Reading>()
  private timer?: ReturnType<typeof setInterval>
  /** Connections whose rules are being checked now (their "Redis unreachable" rules apart). */
  private readonly busy = new Set<string>()
  /** Per rule, its notices still being sent, one after another, after the check that decided them. */
  private readonly sending = new Map<string, Promise<void>>()
  /** Per connection and queue: its newest event when last read, when that was, and whether it had moved since the read before. */
  private readonly seen = new Map<
    string,
    Map<string, { eventId: string; at: number; fullAt: number; quiet: boolean }>
  >()
  /** Per rule, each queue's last value and when it was read, kept while the queue is quiet. */
  private readonly carried = new Map<string, Map<string, { value: number; at: number }>>()

  private constructor(
    db: Db,
    pool: RedisPool,
    service: QueueService,
    opts: { key?: SecretBox; url?: string; mail?: Mailer; lease?: Lease; origin?: string }
  ) {
    this.db = db
    this.pool = pool
    this.service = service
    this.key = opts.key
    this.lease = opts.lease
    this.envUrl = opts.url
    this.mail = opts.mail
    this.visitUrl = opts.origin
  }

  /** The base URL alert links use: BULLSHIP_URL, else the origin of the last visit. */
  get url(): string | undefined {
    return this.envUrl ?? this.visitUrl
  }

  /** Where Settings › General says the base URL comes from. */
  baseUrl(): { url?: string; source?: 'env' | 'visit' } {
    if (this.envUrl) return { url: this.envUrl, source: 'env' }
    return this.visitUrl ? { url: this.visitUrl, source: 'visit' } : {}
  }

  /** Remembers the origin a signed-in person reached Bullship at; writes only when it changes. */
  async noteOrigin(origin: string) {
    if (this.envUrl || origin === this.visitUrl) return
    this.visitUrl = origin
    await this.db.run(
      "INSERT INTO meta (key, value) VALUES ('origin', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      origin
    )
  }

  /** In <dataDir>/alerts.db, or in `db` (Postgres) when given, with `files` for secret-salt. */
  static async open(
    pool: RedisPool,
    service: QueueService,
    opts: {
      dataDir: string
      db?: Db
      files?: Files
      lease?: Lease
      secretKey?: string
      url?: string
      mail?: Mailer
    }
  ): Promise<AlertService> {
    if (!opts.db) mkdirSync(opts.dataDir, { recursive: true, mode: 0o700 })
    const db = opts.db ?? (await openSqlite(join(opts.dataDir, 'alerts.db')))
    await db.exec(`
      CREATE TABLE IF NOT EXISTS rules (id TEXT PRIMARY KEY, conn TEXT NOT NULL, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS state (rule TEXT NOT NULL, target TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (rule, target));
      CREATE TABLE IF NOT EXISTS samples (conn TEXT NOT NULL, series TEXT NOT NULL, bucket INTEGER NOT NULL, hi REAL NOT NULL, lo REAL NOT NULL, PRIMARY KEY (conn, series, bucket));
      CREATE INDEX IF NOT EXISTS samples_bucket ON samples (bucket);
      CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, conn TEXT NOT NULL, rule TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS events_rule ON events (rule, at);
      CREATE TABLE IF NOT EXISTS destinations (id TEXT PRIMARY KEY, kind TEXT NOT NULL, label TEXT NOT NULL, target TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `)
    if (!(await db.columns('destinations')).includes('extra'))
      await db.exec("ALTER TABLE destinations ADD COLUMN extra TEXT NOT NULL DEFAULT '{}'")
    const key = opts.secretKey
      ? await SecretBox.make(opts.secretKey, opts.files ?? dirFiles(opts.dataDir), 'destinations')
      : undefined
    const origin = await db.get<{ value: string }>("SELECT value FROM meta WHERE key = 'origin'")
    const alerts = new AlertService(db, pool, service, { ...opts, key, origin: origin?.value })
    if (key) await alerts.reseal(key)
    await alerts.relabel()
    return alerts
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

  /**
   * Every destination, with its id, label and settings. Only admins, who manage them, also get the
   * target with its secret part hidden: no part of a URL, key or address reaches anyone else.
   */
  async destinations(admin = false): Promise<Destination[]> {
    const rows = await this.db.all<Destination & { target: string; extra: string }>(
      'SELECT id, kind, label, target, extra FROM destinations ORDER BY kind, label'
    )
    const used = new Map<string, number>()
    for (const rule of await this.allRules()) for (const d of rule.destinations) used.set(d, (used.get(d) ?? 0) + 1)
    return rows.map(({ target, extra, ...d }) => {
      const x = JSON.parse(extra) as Extra
      return {
        ...d,
        ...(admin && { masked: maskTarget(d.kind, this.plain(target)) }),
        rules: used.get(d.id) ?? 0,
        ...(x.channel && { channel: x.channel }),
        ...(d.kind === 'pagerduty' && { severity: x.severity ?? 'error' }),
        ...(d.kind === 'webhook' && { signed: !!x.secret }),
      }
    })
  }

  private plain(stored: string): string {
    if (!this.key) return stored
    return this.key.open(stored) ?? ''
  }

  private seal(value: string): string {
    return this.key ? this.key.seal(value) : value
  }

  /** Seals again, with the current key derivation, the targets and webhook secrets older versions sealed. */
  private async reseal(key: SecretBox) {
    const rows = await this.db.all<{ id: string; target: string; extra: string }>(
      'SELECT id, target, extra FROM destinations'
    )
    for (const row of rows) {
      const extra = JSON.parse(row.extra) as Extra
      if (!SecretBox.legacy(row.target) && !(extra.secret && SecretBox.legacy(extra.secret))) continue
      const target = key.open(row.target)
      const secret = extra.secret === undefined ? undefined : key.open(extra.secret)
      // A wrong key opens nothing; leave the row as it is, and sending says the key changed.
      if (target === undefined || (extra.secret !== undefined && secret === undefined)) continue
      await this.db.run(
        'UPDATE destinations SET target = ?, extra = ? WHERE id = ?',
        key.seal(target),
        JSON.stringify(secret === undefined ? extra : { ...extra, secret: key.seal(secret) }),
        row.id
      )
    }
  }

  /**
   * Unnamed webhooks and email destinations used to take their whole host name or address as their
   * label, which everyone sees, and some services put the secret in a subdomain. Such labels become
   * the site's name or "Email". Rule history, which viewers read, keeps a label and an error per
   * failed send: older versions wrote those with the host or address in them, so they are cleaned too.
   */
  private async relabel() {
    const rows = await this.db.all<{ id: string; kind: DestinationKind; label: string; target: string; extra: string }>(
      'SELECT id, kind, label, target, extra FROM destinations'
    )
    const renamed = new Map<string, string>()
    const sealed: Array<{ labels: string[]; target: string; secret?: string }> = []
    for (const row of rows) {
      const target = this.plain(row.target)
      const secret = (JSON.parse(row.extra) as Extra).secret
      const d = { labels: [row.label], target, secret: secret && this.plain(secret) }
      sealed.push(d)
      const host = row.kind === 'webhook' ? hostnameOf(target) : undefined
      const label =
        host && row.label === host && siteOf(host) !== host
          ? siteOf(host)
          : row.kind === 'email' && target && row.label === target
            ? 'Email'
            : undefined
      if (!label) continue
      d.labels.push(label)
      renamed.set(row.label, label)
      await this.db.run('UPDATE destinations SET label = ? WHERE id = ?', label, row.id)
    }
    const events = await this.db.all<{ id: number; json: string }>(
      "SELECT id, json FROM events WHERE kind IN ('fired', 'resolved', 'delivered')"
    )
    for (const row of events) {
      const e = JSON.parse(row.json) as AlertEvent
      const rename = (label: string) => renamed.get(label) ?? label
      // With the destination the error came from; a removed or renamed one could be any of them.
      const clean = (label: string, error: string) => {
        const from = sealed.filter((d) => d.labels.includes(label))
        return (from.length ? from : sealed).reduce((out, d) => scrub(out, d.target, d.secret), error)
      }
      const json = JSON.stringify({
        ...e,
        sent: e.sent.map(rename),
        failed: e.failed.map((f) => ({ label: rename(f.label), error: clean(f.label, f.error) })),
      })
      if (json !== row.json) await this.db.run('UPDATE events SET json = ? WHERE id = ?', json, row.id)
    }
  }

  /** Changes a destination's name or settings, or its target when a new one is given. */
  async updateDestination(id: string, input: Partial<NewDestination>): Promise<Destination> {
    const row = await this.db.get<{ kind: DestinationKind; label: string; target: string; extra: string }>(
      'SELECT kind, label, target, extra FROM destinations WHERE id = ?',
      id
    )
    if (!row) throw new ConnectionInputError('No such destination', 404)
    const old = JSON.parse(row.extra) as Extra
    const checked = this.checkDestination({
      kind: row.kind,
      label: input.label ?? row.label,
      target: input.target?.trim() ? input.target.trim() : this.plain(row.target),
      channel: input.channel ?? old.channel,
      severity: input.severity ?? old.severity,
      secret: input.secret ?? (old.secret ? this.plain(old.secret) : undefined),
    })
    await this.db.run(
      'UPDATE destinations SET label = ?, target = ?, extra = ? WHERE id = ?',
      checked.label,
      this.seal(checked.target),
      JSON.stringify(this.sealExtra(checked.extra)),
      id
    )
    return (await this.destinations(true)).find((d) => d.id === id)!
  }

  /** Sends a sample message to one saved destination. */
  testDestination(id: string) {
    return this.deliver([id], this.sample())
  }

  /** Sends a sample message to a destination that isn't saved yet, so the add dialog can check it first. */
  async testUnsaved(input: NewDestination): Promise<DestinationTest> {
    const checked = this.checkDestination(input)
    const started = Date.now()
    try {
      const { status } = await post(input.kind, checked.target, checked.extra, this.sample(), this.mail)
      return { ok: true, status, ms: Date.now() - started }
    } catch (error) {
      const e = error as Error & { status?: number }
      return {
        ok: false,
        ...(e.status && { status: e.status }),
        ms: Date.now() - started,
        error: scrub(e.message, checked.target, checked.extra.secret),
      }
    }
  }

  private sample(): Message {
    return {
      title: 'Test from Bullship',
      detail: 'Alerts sent here will look like this.',
      dedup: `bullship:test:${randomUUID()}`,
      action: 'trigger',
      test: true,
      ...(this.url && { link: this.url }),
      body: {
        event: 'alert.test',
        rule: 'Test from Bullship',
        connection: 'test',
        queue: null,
        value: 0,
        threshold: null,
        window: null,
        url: this.url ?? null,
      },
    }
  }

  async addDestination(input: NewDestination): Promise<Destination> {
    const { label, target, extra } = this.checkDestination(input)
    const id = randomUUID().slice(0, 8)
    await this.db.run(
      'INSERT INTO destinations (id, kind, label, target, extra) VALUES (?, ?, ?, ?, ?)',
      id,
      input.kind,
      label,
      this.seal(target),
      JSON.stringify(this.sealExtra(extra))
    )
    return (await this.destinations(true)).find((x) => x.id === id)!
  }

  private sealExtra(x: Extra): Extra {
    return x.secret ? { ...x, secret: this.seal(x.secret) } : x
  }

  private checkDestination(input: NewDestination): { label: string; target: string; extra: Extra } {
    const kinds: DestinationKind[] = ['slack', 'pagerduty', 'email', 'webhook']
    if (!kinds.includes(input?.kind)) throw new ConnectionInputError('Pick Slack, PagerDuty, email or webhook')
    const target = String(input.target ?? '').trim()
    let label = String(input.label ?? '').trim()
    const extra: Extra = {}
    if (input.kind === 'email') {
      // Without SMTP, a saved email destination would look like it works and notify nobody.
      if (!this.mail) throw new ConnectionInputError(NO_SMTP)
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(target)) throw new ConnectionInputError('Enter an email address')
      // Everyone sees labels; only admins see who gets alerts.
      label ||= 'Email'
    } else if (input.kind === 'pagerduty') {
      if (!/^[\w-]{20,64}$/.test(target))
        throw new ConnectionInputError('Enter the integration key of a PagerDuty Events API v2 service')
      const severity = input.severity ?? 'error'
      if (!SEVERITIES.includes(severity)) throw new ConnectionInputError('Pick critical, error, warning or info')
      extra.severity = severity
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
        let channel = String(input.channel ?? '').trim()
        if (channel && !channel.startsWith('#')) channel = `#${channel}`
        if (channel) extra.channel = channel
        label ||= channel
        if (!label) throw new ConnectionInputError('Name it, or give the Slack channel, such as #ops-alerts')
      } else {
        const secret = String(input.secret ?? '').trim()
        if (secret) extra.secret = secret
        label ||= siteOf(url.hostname)
      }
    }
    if (label.length > 60) throw new ConnectionInputError('Keep the name under 60 characters')
    return { label, target, extra }
  }

  /** Forgets a removed connection: its rules, their state and history, and its recorded readings. */
  async removeConnection(conn: string) {
    for (const r of await this.allRules(conn)) await this.sending.get(r.id)
    await this.db.tx(async (db) => {
      for (const r of await db.all<{ id: string }>('SELECT id FROM rules WHERE conn = ?', conn)) {
        await db.run('DELETE FROM state WHERE rule = ?', r.id)
        this.latest.delete(r.id)
        this.carried.delete(r.id)
      }
      for (const t of ['rules', 'events', 'samples']) await db.run(`DELETE FROM ${t} WHERE conn = ?`, conn)
    })
  }

  async removeDestination(id: string) {
    await this.db.run('DELETE FROM destinations WHERE id = ?', id)
    // Rules keep their other destinations.
    for (const rule of await this.allRules()) {
      if (!rule.destinations.includes(id)) continue
      rule.destinations = rule.destinations.filter((d) => d !== id)
      await this.saveRule(rule)
    }
  }

  // Rules

  private async allRules(conn?: string): Promise<Array<AlertRule & { conn: string }>> {
    const rows = conn
      ? await this.db.all<{ conn: string; json: string }>('SELECT conn, json FROM rules WHERE conn = ?', conn)
      : await this.db.all<{ conn: string; json: string }>('SELECT conn, json FROM rules')
    return rows.map((r) => ({ ...(JSON.parse(r.json) as AlertRule), conn: r.conn }))
  }

  private async rule(conn: string, id: string): Promise<AlertRule> {
    const row = await this.db.get<{ json: string }>('SELECT json FROM rules WHERE conn = ? AND id = ?', conn, id)
    if (!row) throw new ConnectionInputError(`No alert rule ${id} on this connection`, 404)
    return JSON.parse(row.json) as AlertRule
  }

  private async saveRule(rule: AlertRule & { conn?: string }, conn?: string) {
    const { conn: c, ...plain } = rule
    await this.db.run(
      'INSERT INTO rules (id, conn, json) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET json = excluded.json',
      plain.id,
      conn ?? c!,
      JSON.stringify(plain)
    )
  }

  private async check(input: AlertRuleInput): Promise<AlertRuleInput> {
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
    const saved = await this.destinations()
    const known = new Set(saved.map((d) => d.id))
    const destinations = [...new Set(Array.isArray(input.destinations) ? input.destinations.map(String) : [])]
    if (!destinations.length) throw new ConnectionInputError('Pick at least one destination')
    if (destinations.some((d) => !known.has(d)))
      throw new ConnectionInputError('One of the destinations no longer exists')
    const email = saved.filter((d) => d.kind === 'email' && destinations.includes(d.id))
    if (email.length && !this.mail)
      throw new ConnectionInputError(`${email[0].label} is an email destination. ${NO_SMTP}`)
    const repeatMs = Number(input.repeatMs)
    if (!REPEATS.includes(repeatMs)) throw new ConnectionInputError('Repeat every 30 min, every hour, or once')
    return { name, metric, scope, op: def.threshold ? op : 'above', threshold, windowMs, destinations, repeatMs }
  }

  async create(conn: string, input: AlertRuleInput, by: string): Promise<AlertRule> {
    // Every rule is read on every 30 s tick, so their number bounds the evaluator's Redis work.
    const n = Number((await this.db.get<{ n: number }>('SELECT count(*) AS n FROM rules WHERE conn = ?', conn))!.n)
    if (n >= MAX_RULES)
      throw new ConnectionInputError(`A connection has at most ${MAX_RULES} alert rules; remove one you no longer need`)
    const rule: AlertRule = {
      ...(await this.check(input)),
      id: randomUUID().slice(0, 8),
      createdAt: Date.now(),
      createdBy: by,
    }
    await this.saveRule(rule, conn)
    return rule
  }

  async update(conn: string, id: string, input: AlertRuleInput): Promise<AlertRule> {
    const old = await this.rule(conn, id)
    const rule: AlertRule = { ...old, ...(await this.check(input)) }
    // A notice still going out saves its target's state when it's done; let it, before starting over.
    await this.sending.get(id)
    // A different condition starts over: it fires again, and notifies, when the new one holds.
    if (seriesKey(old) !== seriesKey(rule) || old.op !== rule.op || old.threshold !== rule.threshold) {
      await this.db.run('DELETE FROM state WHERE rule = ?', id)
      this.latest.delete(id)
    }
    this.carried.delete(id)
    await this.saveRule(rule, conn)
    return rule
  }

  async remove(conn: string, id: string) {
    await this.rule(conn, id)
    await this.sending.get(id)
    await this.db.run('DELETE FROM rules WHERE id = ?', id)
    await this.db.run('DELETE FROM state WHERE rule = ?', id)
    await this.db.run('DELETE FROM events WHERE rule = ?', id)
    this.latest.delete(id)
    this.carried.delete(id)
  }

  /** Mutes until `until` (ms), or unmutes with null. Muted rules are still checked but notify nobody. */
  async mute(conn: string, id: string, until: number | null, by: string): Promise<AlertRule> {
    const rule = await this.rule(conn, id)
    const now = Date.now()
    if (until && until > now) {
      rule.mutedUntil = until
      rule.mutedBy = by
      await this.event(conn, id, { at: now, kind: 'muted', target: '', until, by, sent: [], failed: [] })
    } else {
      if (!rule.mutedUntil || rule.mutedUntil <= now) return rule
      delete rule.mutedUntil
      delete rule.mutedBy
      await this.event(conn, id, { at: now, kind: 'unmuted', target: '', by, sent: [], failed: [] })
    }
    await this.saveRule(rule, conn)
    return rule
  }

  // Views

  async list(conn: string, admin = false): Promise<AlertsResponse> {
    const now = Date.now()
    const rules = await Promise.all((await this.allRules(conn)).map((r) => this.view(conn, r, now)))
    const fired = rules.reduce((sum, r) => sum + r.fired7d, 0)
    const noisiest = [...rules].sort((a, b) => b.fired7d - a.fired7d)[0]
    const config = this.pool.connection(conn)
    return {
      now,
      host: config ? hostOf(config.url) : '',
      rules,
      destinations: await this.destinations(admin),
      fired7d: fired,
      ...(noisiest?.fired7d && { noisiest: { name: noisiest.name, count: noisiest.fired7d } }),
    }
  }

  /** How many rules fire now, for the sidebar. */
  async firingCount(conn: string): Promise<number> {
    let n = 0
    for (const r of await this.allRules(conn)) if ((await this.targetStates(r.id)).some((t) => t.firing)) n++
    return n
  }

  async detail(conn: string, id: string): Promise<AlertDetail> {
    const rule = await this.view(conn, { ...(await this.rule(conn, id)), conn }, Date.now())
    const events = (
      await this.db.all<{ json: string }>(
        'SELECT json FROM events WHERE rule = ? ORDER BY at DESC, id DESC LIMIT 50',
        id
      )
    ).map((e) => JSON.parse(e.json) as AlertEvent)
    return { rule, events }
  }

  private async targetStates(ruleId: string): Promise<Array<TargetState & { target: string }>> {
    return (
      await this.db.all<{ target: string; json: string }>('SELECT target, json FROM state WHERE rule = ?', ruleId)
    ).map((r) => ({ ...(JSON.parse(r.json) as TargetState), target: r.target }))
  }

  private async view(conn: string, rule: AlertRule & { conn?: string }, now: number): Promise<AlertRuleView> {
    const { conn: _conn, ...plain } = rule
    const states = await this.targetStates(rule.id)
    const on = states.filter((t) => t.firing)
    const muted = !!rule.mutedUntil && rule.mutedUntil > now
    const stats = (await this.db.get<{ n: number; last: number | null }>(
      "SELECT count(*) AS n, max(at) AS last FROM events WHERE rule = ? AND kind = 'fired' AND at > ?",
      rule.id,
      now - 7 * DAY
    ))!
    const last = (await this.db.get<{ last: number | null }>(
      "SELECT max(at) AS last FROM events WHERE rule = ? AND kind = 'fired'",
      rule.id
    ))!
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
      series: await this.series(conn, seriesKey(rule), now),
    }
  }

  private async series(conn: string, key: string, now: number): Promise<AlertSeries> {
    const start = Math.floor(now / ALERT_STEP_MS) * ALERT_STEP_MS - (ALERT_POINTS - 1) * ALERT_STEP_MS
    const hi: Array<number | null> = Array(ALERT_POINTS).fill(null)
    const lo: Array<number | null> = Array(ALERT_POINTS).fill(null)
    const rows = await this.db.all<{ bucket: number; hi: number; lo: number }>(
      'SELECT bucket, hi, lo FROM samples WHERE conn = ? AND series = ? AND bucket >= ?',
      conn,
      key,
      start
    )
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
    const stored = await this.series(conn, seriesKey({ metric, scope, windowMs: input.windowMs }), now)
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

  /** A reading of each target. With `carry` (the evaluator's), quiet queues keep their last value instead of being read. */
  private async read(
    conn: string,
    metric: AlertMetric,
    targets: string[],
    windowMs: number,
    scope: AlertScope,
    carry?: { rule: string; quiet: Map<string, number>; now: number }
  ) {
    if (!targets.length)
      return {
        values: new Map<string, number>(),
        hi: undefined,
        lo: undefined,
        problem:
          scope.kind === 'queue'
            ? `There is no queue named ${scope.queue} on this connection`
            : scope.kind === 'match'
              ? 'No queue matches this pattern yet'
              : 'No queues yet',
      }
    const keeps = carry && CARRIED[metric]
    const last = (keeps && this.carried.get(carry.rule)) || new Map<string, { value: number; at: number }>()
    // Only a value read after the queue's newest event was noted, so a reading that failed then can't leave an older one.
    const kept = keeps
      ? targets.filter((q) => (last.get(q)?.at ?? -1) >= (carry.quiet.get(q) ?? Infinity) && keeps(last.get(q)!.value))
      : []
    const keptSet = new Set(kept)
    const ask = targets.filter((q) => !keptSet.has(q))
    const { values, problem } = ask.length
      ? await this.service.alertReadings(conn, metric, ask, windowMs)
      : { values: new Map<string, number>(), problem: undefined }
    if (keeps) {
      const next = new Map<string, { value: number; at: number }>()
      for (const q of kept) {
        const c = last.get(q)!
        next.set(q, c)
        // The oldest waiting job is the same one, so it has waited that much longer.
        values.set(q, metric === 'oldest' && c.value > 0 ? c.value + Math.round((carry.now - c.at) / 1000) : c.value)
      }
      for (const q of ask) if (values.has(q)) next.set(q, { value: values.get(q)!, at: carry.now })
      this.carried.set(carry.rule, next)
    }
    const all = [...values.values()]
    return {
      values,
      hi: all.length ? Math.max(...all) : undefined,
      lo: all.length ? Math.min(...all) : undefined,
      problem,
    }
  }

  // Evaluation

  /**
   * Checks every rule once. Each connection's rules run on their own, so a Redis that hangs delays
   * only its own rules; a connection still checking from the last tick is skipped this time. Its
   * "Redis unreachable" rules run apart from the rest, and notices don't hold up any checks.
   */
  async tick() {
    const now = Date.now()
    // With Postgres, another instance may hold the lease; this one then checks nothing and keeps
    // no readings, so its state can't go stale for when it takes over.
    if (this.lease && !(await this.lease.held('alerts', now).catch(() => false))) {
      this.latest.clear()
      this.seen.clear()
      this.carried.clear()
      return
    }
    if (this.db.kind === 'postgres' && !this.envUrl)
      this.visitUrl =
        (await this.db.get<{ value: string }>("SELECT value FROM meta WHERE key = 'origin'"))?.value ?? this.visitUrl
    const byConn = new Map<string, Array<AlertRule & { conn: string }>>()
    for (const rule of await this.allRules()) byConn.set(rule.conn, [...(byConn.get(rule.conn) ?? []), rule])
    await this.db.run('DELETE FROM samples WHERE bucket < ?', now - DAY - ALERT_STEP_MS)
    await this.db.run('DELETE FROM events WHERE at < ?', now - KEEP_EVENTS_MS)
    await Promise.all(
      [...byConn].flatMap(([conn, rules]) => {
        if (!this.pool.connection(conn)) return []
        // "Redis unreachable" is checked on its own: a Redis that hangs makes every other read
        // wait for the command timeout, and that must not hold back the rule that reports it.
        const down = rules.filter((r) => r.metric === 'down')
        const rest = rules.filter((r) => r.metric !== 'down')
        return [
          this.checkRules(`${conn}\u0000down`, down, now),
          this.checkRules(conn, rest, now, () => this.quietQueues(conn, rest, now)),
        ]
      })
    )
    // Notices go out after the checks, which don't wait for them; this tick resolves once they're sent.
    await Promise.all(this.sending.values())
  }

  /** Checks rules one after another, unless the same rules are still being checked from the last tick. */
  private async checkRules(
    key: string,
    rules: Array<AlertRule & { conn: string }>,
    now: number,
    quietOf?: () => Promise<Map<string, number>>
  ) {
    if (!rules.length || this.busy.has(key)) return
    this.busy.add(key)
    try {
      const quiet = quietOf ? await quietOf().catch(() => new Map<string, number>()) : undefined
      for (const rule of rules)
        await this.evaluate(rule, now, quiet).catch((error: Error) => {
          this.latest.set(rule.id, { at: now, problem: error.message })
        })
    } finally {
      this.busy.delete(key)
    }
  }

  /**
   * The queues the rules watch that are quiet (no event since they were last read, and not due a
   * full read), with when their newest event was noted. Ids are noted before any rule reads the
   * queues, so an event that comes while the rules run counts as a change next time.
   */
  private async quietQueues(conn: string, rules: AlertRule[], now: number): Promise<Map<string, number>> {
    const watched = new Set<string>()
    for (const rule of rules)
      if (CARRIED[rule.metric]) for (const q of await this.service.alertTargets(conn, rule.scope)) if (q) watched.add(q)
    let seen = this.seen.get(conn)
    if (!seen) this.seen.set(conn, (seen = new Map()))
    for (const q of seen.keys()) if (!watched.has(q)) seen.delete(q)
    const ask = [...watched].flatMap((name) => {
      const s = seen.get(name)
      return s?.quiet && !refreshDue(name, s.fullAt, now) ? [{ name, eventId: s.eventId, since: s.at }] : []
    })
    const changed = ask.length ? await this.service.changedQueues(conn, ask) : new Set<string>()
    const quiet = new Map<string, number>()
    for (const q of ask)
      if (!changed.has(q.name)) {
        const s = seen.get(q.name)!
        s.at = now
        quiet.set(q.name, s.fullAt)
      }
    const read = [...watched].filter((q) => !quiet.has(q))
    const ids = read.length ? await this.service.lastEventIds(conn, read) : []
    read.forEach((name, i) => {
      const prev = seen.get(name)
      seen.set(name, { eventId: ids[i], at: now, fullAt: now, quiet: ids[i] !== '' && prev?.eventId === ids[i] })
    })
    return quiet
  }

  private async evaluate(rule: AlertRule & { conn: string }, now: number, quiet = new Map<string, number>()) {
    const conn = rule.conn
    const targets = await this.service.alertTargets(conn, rule.scope)
    const r = await this.read(conn, rule.metric, targets, rule.windowMs, rule.scope, { rule: rule.id, quiet, now })
    // The value shown is the worst queue's: the highest for "is above", the lowest otherwise.
    const value = rule.op === 'above' ? r.hi : r.lo
    this.latest.set(rule.id, { at: now, value, problem: r.problem })
    if (r.hi !== undefined && r.lo !== undefined) {
      const bucket = Math.floor(now / ALERT_STEP_MS) * ALERT_STEP_MS
      // SQLite's two-argument max and min are Postgres's greatest and least.
      const [max, min] = this.db.kind === 'postgres' ? ['greatest', 'least'] : ['max', 'min']
      await this.db.run(
        `INSERT INTO samples (conn, series, bucket, hi, lo) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (conn, series, bucket) DO UPDATE SET hi = ${max}(samples.hi, excluded.hi), lo = ${min}(samples.lo, excluded.lo)`,
        conn,
        seriesKey(rule),
        bucket,
        r.hi,
        r.lo
      )
    }
    // A metric that can't be read leaves things as they are. No targets at all (a pattern that
    // matches nothing now) is a reading: every queue it fired on went away.
    if (targets.length && r.problem && !r.values.size) return
    // Notices from the last check are still going out (a destination that hangs): their outcome
    // isn't known yet, so the rule's state moves on at the next check after they're done.
    if (this.sending.has(rule.id)) return

    const muted = !!rule.mutedUntil && rule.mutedUntil > now
    if (rule.mutedUntil && !muted) {
      // The mute ran out.
      delete rule.mutedUntil
      delete rule.mutedBy
      await this.saveRule(rule)
      await this.event(conn, rule.id, { at: now, kind: 'unmuted', target: '', sent: [], failed: [] })
    }
    const hold = ALERT_METRICS[rule.metric].kind === 'level' ? rule.windowMs : 0
    const states = new Map((await this.targetStates(rule.id)).map((t) => [t.target, t]))
    const save = async (target: string, s: TargetState) => {
      if (s.firing || s.since !== undefined || s.owed)
        await this.db.run(
          'INSERT INTO state (rule, target, json) VALUES (?, ?, ?) ON CONFLICT (rule, target) DO UPDATE SET json = excluded.json',
          rule.id,
          target,
          JSON.stringify(s)
        )
      else await this.db.run('DELETE FROM state WHERE rule = ? AND target = ?', rule.id, target)
    }
    /** Remembers the destinations a notice didn't reach, to try again later with backoff. */
    const owe = (s: TargetState, action: 'fired' | 'resolved', ids: string[]) => {
      if (!ids.length) delete s.owed
      else {
        const tries = s.owed?.action === action ? s.owed.tries + 1 : 1
        s.owed = { action, ids, tries, retryAt: now + Math.min(RETRY_BASE_MS * 2 ** (tries - 1), RETRY_MAX_MS) }
      }
    }
    /**
     * Sends a notice after this check, behind the rule's earlier ones, then records the outcome
     * with `done` and saves the target's state again. The checks of this rule and the others
     * don't wait for it, so a destination that hangs can't hold up "Redis unreachable".
     */
    const later = (target: string, s: TargetState, send: () => Promise<Sent>, done: (res: Sent) => Promise<void>) => {
      const sends: Promise<void> = (this.sending.get(rule.id) ?? Promise.resolve())
        .then(async () => {
          await done(await send())
          await save(target, s)
        })
        .catch((error: Error) => {
          this.latest.set(rule.id, { ...this.latest.get(rule.id), at: now, problem: error.message })
        })
        .finally(() => {
          if (this.sending.get(rule.id) === sends) this.sending.delete(rule.id)
        })
      this.sending.set(rule.id, sends)
    }
    /** Sends what is owed when it is due; records it once it reaches somebody. */
    const retry = (target: string, s: TargetState, value: number | undefined) => {
      const o = s.owed
      if (!o || muted || now < o.retryAt) return
      // A destination taken off the rule since is owed nothing.
      const ids = o.ids.filter((id) => rule.destinations.includes(id))
      if (!ids.length) return owe(s, o.action, [])
      const firedAt = s.firedAt
      later(
        target,
        s,
        () => this.send(rule, conn, target, o.action, value ?? s.value ?? 0, firedAt, ids),
        async (res) => {
          if (res.sent.length)
            await this.event(conn, rule.id, {
              at: now,
              kind: 'delivered',
              target,
              value,
              sent: res.sent,
              failed: res.failed,
            })
          owe(s, o.action, res.failedIds)
        }
      )
    }
    const resolve = async (target: string, s: TargetState, v: number | undefined) => {
      if (s.firing) {
        const firedAt = s.firedAt
        const resolved = async (res: Sent) => {
          await this.event(conn, rule.id, {
            at: now,
            kind: 'resolved',
            target,
            value: v,
            since: firedAt,
            sent: res.sent,
            failed: res.failed,
          })
          owe(s, 'resolved', res.failedIds)
        }
        if (s.notifiedAt !== undefined && !muted)
          later(target, s, () => this.send(rule, conn, target, 'resolved', v ?? 0, firedAt), resolved)
        else await resolved(NOT_SENT)
      } else if (s.owed?.action === 'resolved') retry(target, s, v)
      else delete s.owed
      s.firing = false
      delete s.since
      delete s.firedAt
      delete s.notifiedAt
    }

    for (const [target, v] of r.values) {
      const s: TargetState = states.get(target) ?? { firing: false }
      states.delete(target)
      s.value = v
      if (holds(rule.op, v, rule.threshold)) {
        s.since ??= now
        if (s.owed?.action === 'resolved') delete s.owed
        if (!s.firing && now - s.since >= hold) {
          s.firing = true
          s.firedAt = now
          delete s.notifiedAt
          const fired = (res: Sent) =>
            this.event(conn, rule.id, {
              at: now,
              kind: 'fired',
              target,
              value: v,
              sent: res.sent,
              failed: res.failed,
            })
          if (muted) await fired(NOT_SENT)
          else {
            s.notifiedAt = now
            later(
              target,
              s,
              () => this.send(rule, conn, target, 'fired', v),
              async (res) => {
                owe(s, 'fired', res.failedIds)
                await fired(res)
              }
            )
          }
        } else if (
          s.firing &&
          !muted &&
          (s.notifiedAt === undefined || (rule.repeatMs && now - s.notifiedAt >= rule.repeatMs))
        ) {
          // A reminder while it keeps firing, or the first notice after a mute ended.
          s.notifiedAt = now
          later(
            target,
            s,
            () => this.send(rule, conn, target, 'fired', v),
            async (res) => owe(s, 'fired', res.failedIds)
          )
        } else if (s.firing) retry(target, s, v)
      } else await resolve(target, s, v)
      await save(target, s)
    }
    // Queues that went away (obliterated, or no longer matching): what fired there resolves. When
    // the connection has more queues than Bullship lists, a missing queue may just be unlisted.
    const partial =
      (rule.scope.kind === 'all' || rule.scope.kind === 'match') && (await this.service.listNames(conn, true)).truncated
    if (!partial)
      for (const [target, s] of states) {
        await resolve(target, s, undefined)
        await save(target, s)
      }
  }

  private async event(conn: string, rule: string, e: AlertEvent) {
    await this.db.run(
      'INSERT INTO events (conn, rule, at, kind, json) VALUES (?, ?, ?, ?, ?)',
      conn,
      rule,
      e.at,
      e.kind,
      JSON.stringify(e)
    )
  }

  // Sending

  /** Sends a sample message to destinations, for the editor's Send test. */
  async test(conn: string, input: { name?: string; destinations?: string[] }) {
    const ids = Array.isArray(input.destinations) ? input.destinations.map(String) : []
    if (!ids.length) throw new ConnectionInputError('Pick at least one destination')
    const name = String(input.name ?? '').trim() || 'Test alert'
    const connName = this.pool.connection(conn)?.name ?? conn
    const sample = this.sample()
    return this.deliver(ids, {
      ...sample,
      title: `Test: ${name} on ${connName}`,
      detail: 'Alerts from this rule will arrive here.',
      body: { ...sample.body, rule: name, connection: connName },
    })
  }

  private async send(
    rule: AlertRule,
    conn: string,
    target: string,
    kind: 'fired' | 'resolved',
    value: number,
    since?: number,
    only?: string[]
  ) {
    const connName = this.pool.connection(conn)?.name ?? conn
    const where = target ? `${target} (${connName})` : connName
    const def = ALERT_METRICS[rule.metric]
    const cond = def.threshold
      ? `${def.label} ${ALERT_OPERATORS[rule.op].sign} ${rule.threshold}${def.unit === '%' ? '%' : ''}`
      : def.label
    const link = this.url ? `${this.url.replace(/\/$/, '')}/#/c/${encodeURIComponent(conn)}/alerts` : undefined
    const window = def.kind === 'count' ? windowText(rule.windowMs) : null
    return this.deliver(only ?? rule.destinations, {
      title: `${rule.name} ${kind} on ${where}`,
      detail:
        kind === 'fired'
          ? `${valuePhrase(rule.metric, value, rule.windowMs)} (${cond}).`
          : `Back within ${cond}${since ? ` after ${Math.max(1, Math.round((Date.now() - since) / 60_000))} min` : ''}.`,
      // One PagerDuty incident per rule and queue; the resolve closes the same one.
      dedup: `bullship:${rule.id}:${target}`,
      action: kind === 'fired' ? 'trigger' : 'resolve',
      ...(link && { link }),
      body: {
        event: kind === 'fired' ? 'alert.fired' : 'alert.resolved',
        rule: rule.name,
        connection: connName,
        queue: target || null,
        value,
        threshold: def.threshold ? rule.threshold : null,
        window,
        url: link ?? null,
      },
    })
  }

  private async deliver(ids: string[], msg: Message): Promise<Sent> {
    const rows = (
      await Promise.all(
        ids.map((id) =>
          this.db.get<Destination & { target: string; extra: string }>(
            'SELECT id, kind, label, target, extra FROM destinations WHERE id = ?',
            id
          )
        )
      )
    ).filter((d) => !!d)
    const results = await Promise.all(
      rows.map(async (d) => {
        const target = this.plain(d.target)
        const extra = JSON.parse(d.extra) as Extra
        if (extra.secret) extra.secret = this.plain(extra.secret)
        try {
          if (!target || /^v[12]\./.test(target))
            throw new Error('BULLSHIP_SECRET_KEY changed, so the destination cannot be read')
          await post(d.kind, target, extra, msg, this.mail)
          return { id: d.id, label: d.label }
        } catch (error) {
          // Kept in the rule's history, which viewers read.
          return { id: d.id, label: d.label, error: scrub((error as Error).message, target, extra.secret) }
        }
      })
    )
    return {
      sent: results.filter((r) => !r.error).map((r) => r.label),
      failed: results.filter((r) => r.error).map((r) => ({ label: r.label, error: r.error! })),
      failedIds: results.filter((r) => r.error).map((r) => r.id),
    }
  }
}

const windowText = (ms: number) => (ms % 3_600_000 === 0 ? `${ms / 3_600_000} h` : `${Math.round(ms / 60_000)} min`)

/**
 * What admins see of a destination's target: an email address, or a URL's host. Services keep
 * secrets anywhere after the host, so no part of the path, query or userinfo is shown, and no part
 * of a PagerDuty key.
 */
function maskTarget(kind: DestinationKind, target: string): string {
  if (kind === 'email' && target) return target
  const host = kind === 'pagerduty' ? undefined : hostnameOf(target) && new URL(target).host
  return host ? `${host}/••••` : '••••••••'
}

function hostnameOf(url: string): string | undefined {
  try {
    return new URL(url).hostname || undefined
  } catch {
    return undefined
  }
}

/** A host name's last two labels, such as example.com, as some services put a secret in the subdomain. */
function siteOf(hostname: string): string {
  return isIP(hostname.replace(/^\[|\]$/g, '')) ? hostname : hostname.split('.').slice(-2).join('.')
}

/**
 * A failed send's error without the target or signing key in it, for people who may not see them:
 * network errors name the host, and mail servers the address. The host keeps only its site's name.
 */
function scrub(message: string, target: string, secret?: string): string {
  const parts = [target, secret ?? '']
  const host = hostnameOf(target)
  if (host) {
    const u = new URL(target)
    parts.push(
      u.username,
      u.password,
      u.search.slice(1),
      u.hash.slice(1),
      ...u.pathname.split('/'),
      ...u.searchParams.values()
    )
  }
  let out = message
  for (const part of parts.filter((p) => p.length >= 4).sort((a, b) => b.length - a.length))
    out = out.replaceAll(part, '••••')
  return host && siteOf(host) !== host ? out.replaceAll(host, `••••.${siteOf(host)}`) : out
}

/** Alert rules per connection. */
const MAX_RULES = 100

const NO_SMTP = 'Email needs an SMTP server: set BULLSHIP_SMTP_URL, or use Slack, PagerDuty or a webhook'

/** Sends one message. Answers the HTTP status, or throws with the status or network error. */
async function post(
  kind: DestinationKind,
  target: string,
  extra: Extra,
  msg: Message,
  mail?: Mailer
): Promise<{ status: number }> {
  if (kind === 'email') {
    if (!mail) throw new Error(NO_SMTP)
    await mail(target, msg.title, `${msg.detail}${msg.link ? `\n\nOpen in Bullship: ${msg.link}` : ''}\n`)
    // SMTP has no HTTP status; 250 is its "accepted".
    return { status: 250 }
  }
  let url = target
  let body: unknown
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (kind === 'slack')
    body = {
      text: msg.title,
      attachments: [
        {
          color: msg.test ? '#8b8d98' : msg.action === 'trigger' ? '#e5484d' : '#30a46c',
          text: msg.detail,
          ...(msg.link && { actions: [{ type: 'button', text: 'Open in Bullship', url: msg.link }] }),
        },
      ],
    }
  else if (kind === 'webhook') body = msg.body
  else if (kind === 'pagerduty') {
    url = 'https://events.pagerduty.com/v2/enqueue'
    body = {
      routing_key: target,
      event_action: msg.action,
      dedup_key: msg.dedup,
      ...(msg.action === 'trigger' && {
        payload: {
          summary: `${msg.title}. ${msg.detail}`.slice(0, 1024),
          source: 'bullship',
          severity: msg.test ? 'info' : (extra.severity ?? 'error'),
        },
      }),
      ...(msg.link && { links: [{ href: msg.link, text: 'Open in Bullship' }] }),
    }
  } else throw new Error(`Unknown destination kind: ${String(kind)}`)
  const json = JSON.stringify(body)
  if (kind === 'webhook' && extra.secret)
    headers['x-bullship-signature'] = `sha256=${createHmac('sha256', extra.secret).update(json).digest('hex')}`
  const { status, statusText } = await send(url, headers, json)
  if (status < 200 || status > 299) throw Object.assign(new Error(`${status} ${statusText}`.trim()), { status })
  return { status }
}

/**
 * POSTs the body and answers the status. Redirects are not followed (a 3xx is a failed send). The
 * address goes through guardedLookup, so with BULLSHIP_BLOCK_PRIVATE_ADDRESSES a destination
 * can't reach the network Bullship runs in, even with a name whose DNS answer changes.
 */
function send(url: string, headers: Record<string, string>, body: string) {
  const u = new URL(url)
  const request = u.protocol === 'https:' ? httpsRequest : httpRequest
  assertAllowedAddress(u.hostname)
  return new Promise<{ status: number; statusText: string }>((resolve, reject) => {
    const req = request(
      u,
      {
        method: 'POST',
        headers: { ...headers, 'content-length': String(Buffer.byteLength(body)) },
        lookup: guardedLookup(),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      },
      (res) => {
        // Only the status matters; the body is never read.
        res.destroy()
        resolve({ status: res.statusCode ?? 0, statusText: res.statusMessage ?? '' })
      }
    )
    req.on('error', reject)
    req.end(body)
  })
}
