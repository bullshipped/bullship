// Alert rules: what they watch, how they read it from Redis, and the shapes the API sends.
// BullMQ has no alerts; Bullship stores the rules and evaluates them every 30 seconds.

export const ALERT_INTERVAL_MS = 30_000
/** Recorded values are kept for 24 h at this resolution, for the charts and the editor's preview. */
export const ALERT_STEP_MS = 15 * 60_000
export const ALERT_POINTS = 96

export type AlertMetric = 'failed' | 'waiting' | 'oldest' | 'workers' | 'stalled' | 'scheduler' | 'memory' | 'down'
export type AlertOperator = 'above' | 'below' | 'equals'
export const ALERT_OPERATORS: Record<AlertOperator, { label: string; sign: string }> = {
  above: { label: 'is above', sign: '>' },
  below: { label: 'is below', sign: '<' },
  equals: { label: 'equals', sign: '=' },
}

export interface AlertWindow {
  ms: number
  /** The window select's option, such as "in 5 min" or "for 10 min". */
  label: string
}

export interface AlertMetricDef {
  label: string
  description: string
  /** The threshold's unit after the input; empty for metrics without a threshold. */
  unit: string
  /** count: a count over the last window. level: a reading that must hold for the window. */
  kind: 'count' | 'level'
  windows: AlertWindow[]
  defaults: { op: AlertOperator; threshold: number; windowMs: number }
  /** False for "a scheduler's last run failed", which has no threshold row. */
  threshold: boolean
  /** True when the rule watches the whole Redis server, not queues. */
  connection?: boolean
  /** What the evaluator reads, for the Rule card. */
  reads: string
}

const min = (n: number) => n * 60_000
const countWindows = [1, 5, 15, 60].map((m) => ({ ms: min(m), label: m === 60 ? 'in 1 hour' : `in ${m} min` }))
const holdWindows = [0, 2, 5, 10, 30].map((m) => ({ ms: min(m), label: m ? `for ${m} min` : 'right away' }))

export const ALERT_METRICS: Record<AlertMetric, AlertMetricDef> = {
  failed: {
    label: 'Failed jobs',
    description: 'Jobs that ended up in failed',
    unit: 'jobs',
    kind: 'count',
    windows: countWindows,
    defaults: { op: 'above', threshold: 50, windowMs: min(5) },
    threshold: true,
    reads:
      "Counts the queue's failed set by finishedOn. When removeOnFail may have dropped some, also counts failed events in the event stream and BullMQ's failed metrics, and takes the highest.",
  },
  waiting: {
    label: 'Waiting jobs',
    description: 'Backlog in wait and prioritized',
    unit: 'jobs',
    kind: 'level',
    windows: holdWindows,
    defaults: { op: 'above', threshold: 1000, windowMs: min(10) },
    threshold: true,
    reads: 'Adds the lengths of the wait, paused and prioritized keys.',
  },
  oldest: {
    label: 'Oldest waiting job',
    description: 'How long the next job has waited',
    unit: 's',
    kind: 'level',
    windows: holdWindows,
    defaults: { op: 'above', threshold: 300, windowMs: 0 },
    threshold: true,
    reads:
      'Reads when the job that has waited longest in wait, paused or prioritized became ready: added plus its delay, so time spent delayed does not count.',
  },
  workers: {
    label: 'Workers',
    description: 'Worker connections on the queue',
    unit: 'workers',
    kind: 'level',
    windows: holdWindows,
    defaults: { op: 'equals', threshold: 0, windowMs: min(2) },
    threshold: true,
    reads: "Counts the queue's worker connections in CLIENT LIST, as getWorkers() does.",
  },
  stalled: {
    label: 'Stalled jobs',
    description: 'Jobs whose lock expired mid-run',
    unit: 'jobs',
    kind: 'count',
    windows: countWindows,
    defaults: { op: 'above', threshold: 0, windowMs: min(15) },
    threshold: true,
    reads: "Counts stalled events in the queue's event stream.",
  },
  scheduler: {
    label: 'Scheduler run failed',
    description: "A job scheduler's last run failed",
    unit: '',
    kind: 'level',
    windows: [{ ms: 0, label: 'right away' }],
    defaults: { op: 'above', threshold: 0, windowMs: 0 },
    threshold: false,
    reads: "Reads each job scheduler's newest job in completed and failed.",
  },
  memory: {
    label: 'Redis memory',
    description: 'used_memory as % of maxmemory',
    unit: '%',
    kind: 'level',
    windows: holdWindows,
    defaults: { op: 'above', threshold: 80, windowMs: min(5) },
    threshold: true,
    connection: true,
    reads: 'Reads used_memory and maxmemory from INFO memory.',
  },
  down: {
    label: 'Redis unreachable',
    description: "Bullship can't reach this Redis",
    unit: '',
    kind: 'level',
    windows: holdWindows,
    defaults: { op: 'above', threshold: 0, windowMs: min(2) },
    threshold: false,
    connection: true,
    reads: 'PINGs the connection every 30 seconds; 1 when it does not answer.',
  },
}
export const ALERT_METRIC_IDS = Object.keys(ALERT_METRICS) as AlertMetric[]

export type AlertScope =
  | { kind: 'queue'; queue: string }
  | { kind: 'all' }
  | { kind: 'match'; pattern: string }
  | { kind: 'connection' }

export type DestinationKind = 'slack' | 'pagerduty' | 'email' | 'webhook'

/** A place alerts are sent. Its URL, key or address stays on the server; the label is what people see. */
export interface Destination {
  id: string
  kind: DestinationKind
  label: string
  /** Admins only: the email address, or the URL's host alone, such as hooks.slack.com/•••• */
  masked?: string
  /** Rules on every connection that send here. */
  rules?: number
  /** Slack: the channel the webhook posts to, as typed when it was added. */
  channel?: string
  /** PagerDuty: the severity of the incidents it opens. */
  severity?: PagerDutySeverity
  /** Webhook: whether requests carry an X-Bullship-Signature. */
  signed?: boolean
}

export type PagerDutySeverity = 'critical' | 'error' | 'warning' | 'info'

export interface NewDestination {
  kind: DestinationKind
  /** How it shows in the rule editor. Defaults to the Slack channel, or from the target. */
  label?: string
  /** Slack or webhook URL, PagerDuty routing key, or email address. */
  target: string
  channel?: string
  severity?: PagerDutySeverity
  /** Webhook: the HMAC-SHA256 key for X-Bullship-Signature. */
  secret?: string
}

/** What a test send to a destination got back. */
export interface DestinationTest {
  ok: boolean
  /** The HTTP status the service answered with. */
  status?: number
  ms: number
  error?: string
}

/** The JSON body Bullship POSTs to a webhook destination. */
export interface WebhookBody {
  event: 'alert.fired' | 'alert.resolved' | 'alert.test'
  rule: string
  connection: string
  queue: string | null
  value: number
  threshold: number | null
  window: string | null
  url: string | null
}

export interface AlertRuleInput {
  name: string
  metric: AlertMetric
  scope: AlertScope
  op: AlertOperator
  threshold: number
  windowMs: number
  destinations: string[]
  /** Notify again this often while it fires; 0 notifies once. */
  repeatMs: number
}

export interface AlertRule extends AlertRuleInput {
  id: string
  createdAt: number
  createdBy: string
  mutedUntil?: number
  mutedBy?: string
}

export type AlertStatus = 'firing' | 'ok' | 'muted'

/** The last 24 h at ALERT_STEP_MS, oldest first, from `start`. hi and lo are each step's highest and
 * lowest reading (across queues too); a chart of an "is below" or "equals" rule uses lo. Null: no reading. */
export interface AlertSeries {
  start: number
  hi: Array<number | null>
  lo: Array<number | null>
}

export interface AlertRuleView extends AlertRule {
  status: AlertStatus
  /** True while the condition holds, muted or not. */
  firing: boolean
  firingSince?: number
  /** The queues (or "" for the connection) it fires on now. */
  firingOn: string[]
  /** The latest reading, worst across queues. */
  value?: number
  checkedAt?: number
  lastFired?: number
  fired7d: number
  series: AlertSeries
  /** Why the latest check could not read the metric, such as maxmemory not being set. */
  problem?: string
}

export interface AlertsResponse {
  now: number
  host: string
  rules: AlertRuleView[]
  destinations: Destination[]
  fired7d: number
  noisiest?: { name: string; count: number }
}

export interface AlertEvent {
  at: number
  /** delivered: a fired or resolved notice that failed reached its destinations on a later try. */
  kind: 'fired' | 'resolved' | 'delivered' | 'muted' | 'unmuted'
  /** The queue it fired or resolved on; "" for the connection. */
  target: string
  value?: number
  /** Muted until, or how long it fired before it resolved. */
  until?: number
  since?: number
  by?: string
  sent: string[]
  failed: Array<{ label: string; error: string }>
}

export interface AlertDetail {
  rule: AlertRuleView
  events: AlertEvent[]
}

export interface AlertPreview {
  now: number
  value?: number
  series: AlertSeries
  /** stored: Bullship recorded it. rebuilt: read back from the failed set or the event stream. none: no history. */
  history: 'stored' | 'rebuilt' | 'none'
  problem?: string
}

export function holds(op: AlertOperator, value: number, threshold: number): boolean {
  return op === 'above' ? value > threshold : op === 'below' ? value < threshold : value === threshold
}

/** The series a chart of this operator draws. */
export const seriesFor = (s: AlertSeries, op: AlertOperator) => (op === 'above' ? s.hi : s.lo)

/** Replays a series against a condition: how often it would have started firing, and the last time. */
export function replay(s: AlertSeries, op: AlertOperator, threshold: number): { times: number; last?: number } {
  let times = 0
  let last: number | undefined
  let was = false
  seriesFor(s, op).forEach((v, i) => {
    const on = v !== null && holds(op, v, threshold)
    if (on && !was) {
      times++
      last = s.start + i * ALERT_STEP_MS
    }
    was = on
  })
  return { times, last }
}

/** "ingest.*" matches ingest.a and ingest.b.c; * is the only wildcard. */
export function queueMatches(pattern: string, name: string): boolean {
  const re = new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`)
  return re.test(name)
}

/** The rule's metric reading as a phrase: "343 failed in 5 min", "1,200 waiting", "4 workers". */
export function valuePhrase(metric: AlertMetric, value: number, windowMs: number): string {
  const n = value.toLocaleString('en-US')
  const w = windowMs >= 3_600_000 ? '1 hour' : `${Math.round(windowMs / 60_000)} min`
  switch (metric) {
    case 'failed':
      return `${n} failed in ${w}`
    case 'stalled':
      return `${n} stalled in ${w}`
    case 'waiting':
      return `${n} waiting`
    case 'oldest':
      return `oldest waited ${n} s`
    case 'workers':
      return `${n} worker${value === 1 ? '' : 's'}`
    case 'scheduler':
      return `${n} scheduler${value === 1 ? '' : 's'} failed last run`
    case 'memory':
      return `memory at ${n}%`
    case 'down':
      return value ? 'Redis does not answer' : 'Redis answers'
  }
}
