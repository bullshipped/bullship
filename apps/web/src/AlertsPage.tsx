// The Alerts page: rules Bullship's server checks against Redis every 30 s on this connection, where
// it sends them, and the rule editor drawer (?edit=new|<id>). Status filter (?as=) and sort
// (?asort=) live in the URL. Destinations are managed in Settings › Alert destinations.
import {
  BellOff,
  Bell,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Database,
  Hash,
  Layers,
  Mail,
  Pencil,
  RotateCcw,
  Send,
  Server,
  Siren,
  Timer,
  Trash2,
  TriangleAlert,
  Webhook,
  X,
  type LucideIcon,
} from 'lucide-react'
import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  ALERT_METRICS,
  ALERT_METRIC_IDS,
  ALERT_OPERATORS,
  replay,
  valuePhrase,
  verdictOf,
  type AlertDetail,
  type AlertEvent,
  type AlertMetric,
  type AlertOperator,
  type AlertPreview,
  type AlertRuleInput,
  type AlertRuleView,
  type AlertScope,
  type AlertStatus,
  type AlertsResponse,
  type Destination,
  type DestinationKind,
  type HealthTone,
  type QueueListResponse,
} from '@bullship/shared'
import { AlertChart, hm, readingParts } from './AlertChart.tsx'
import { api, formatCount, usePolled } from './api.ts'
import { useDenied } from './auth.tsx'
import { Dot, Frame, useConfirm } from './components.tsx'
import { JobMenu } from './JobPage.tsx'
import { alertsHref, go, homeHref, queueHref, settingsHref, withParams } from './router.ts'

const enc = encodeURIComponent
const HOUR = 3_600_000

const call = <T,>(path: string, method: string, body?: unknown) =>
  api<T>(path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })

const METRIC_ICON: Record<AlertMetric, LucideIcon> = {
  failed: TriangleAlert,
  waiting: Layers,
  oldest: Timer,
  workers: Server,
  stalled: RotateCcw,
  scheduler: Clock,
  memory: Database,
}
const DEST_ICON: Record<DestinationKind, LucideIcon> = { slack: Hash, pagerduty: Siren, email: Mail, webhook: Webhook }

type Sort = 'firing' | 'last' | 'most' | 'name'
const SORT_LABEL: Record<Sort, string> = {
  firing: 'Firing first',
  last: 'Last fired',
  most: 'Most fired',
  name: 'Name',
}
const STATUS_ORDER: Record<AlertStatus, number> = { firing: 0, ok: 1, muted: 2 }
const STATUS_LABEL: Record<AlertStatus, string> = { firing: 'Firing', ok: 'OK', muted: 'Muted' }
const STATUS_TONE: Record<AlertStatus, 'danger' | 'success' | 'idle'> = {
  firing: 'danger',
  ok: 'success',
  muted: 'idle',
}

function sorted(rules: AlertRuleView[], sort: Sort) {
  const out = [...rules]
  const byName = (a: AlertRuleView, b: AlertRuleView) => a.name.localeCompare(b.name)
  if (sort === 'name') out.sort(byName)
  else if (sort === 'last') out.sort((a, b) => (b.lastFired ?? 0) - (a.lastFired ?? 0) || byName(a, b))
  else if (sort === 'most') out.sort((a, b) => b.fired7d - a.fired7d || byName(a, b))
  else out.sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || byName(a, b))
  return out
}

/** 16 min, 2 h 5 min, 3 d. */
function dur(ms: number) {
  const m = Math.max(1, Math.round(ms / 60_000))
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60)
  if (h >= 48) return `${Math.floor(h / 24)} d`
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`
}
function dayTime(ms: number, now: number) {
  const d = new Date(ms)
  if (d.toDateString() === new Date(now).toDateString()) return `Today ${hm(ms)}`
  if (d.toDateString() === new Date(now - 24 * HOUR).toDateString()) return `Yesterday ${hm(ms)}`
  return `${d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })} ${hm(ms)}`
}
const untilText = (ms: number, now: number) =>
  new Date(ms).toDateString() === new Date(now).toDateString() ? hm(ms) : dayTime(ms, now)
const times = (n: number) => (n === 1 ? 'once' : n === 2 ? 'twice' : `${formatCount(n)} times`)
function list(xs: string[]) {
  return xs.length < 2 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`
}
const windowLabel = (metric: AlertMetric, ms: number) => {
  const label = ALERT_METRICS[metric].windows.find((w) => w.ms === ms)?.label ?? ''
  return label === 'right away' ? '' : label
}
const repeatLabel = (ms: number) =>
  ms === 0 ? 'Once when it fires' : `Every ${ms >= HOUR ? 'hour' : '30 min'} while firing`

function Condition({ r }: { r: Pick<AlertRuleInput, 'metric' | 'op' | 'threshold' | 'windowMs'> }) {
  const def = ALERT_METRICS[r.metric]
  if (!def.threshold)
    return (
      <span className="al-cond">
        A scheduler's last run <span className="mono al-op">=</span> <b>failed</b>
      </span>
    )
  const label = r.metric === 'memory' ? 'used_memory' : def.label
  const tail = r.metric === 'oldest' ? ' seconds' : r.metric === 'memory' ? ' of maxmemory' : ''
  const win = windowLabel(r.metric, r.windowMs)
  return (
    <span className="al-cond">
      {label} <span className="mono al-op">{ALERT_OPERATORS[r.op].sign}</span>{' '}
      <b>
        {r.threshold.toLocaleString('en-US')}
        {r.metric === 'memory' ? '%' : ''}
      </b>
      {tail}
      {win && ` ${win}`}
    </span>
  )
}

function ScopeLine({
  conn,
  scope,
  host,
  tones,
}: {
  conn: string
  scope: AlertScope
  host: string
  tones: Record<string, HealthTone | undefined>
}) {
  if (scope.kind === 'queue')
    return (
      <a className="sc-queue one-line" href={queueHref(conn, scope.queue)} onClick={(e) => e.stopPropagation()}>
        <Dot tone={tones[scope.queue] ?? 'idle'} />
        <span className="mono">{scope.queue}</span>
      </a>
    )
  if (scope.kind === 'connection')
    return (
      <span className="sc-queue one-line">
        <Database size={12} aria-hidden="true" />
        <span className="mono">{host}</span>
      </span>
    )
  return (
    <span className="sc-queue one-line">
      <Layers size={12} aria-hidden="true" />
      <span className="mono">{scope.kind === 'match' ? scope.pattern : 'All queues'}</span>
    </span>
  )
}

function DestChips({ ids, destinations }: { ids: string[]; destinations: Destination[] }) {
  const ds = ids.map((id) => destinations.find((d) => d.id === id)).filter((d) => !!d)
  return (
    <div className="al-dests">
      {ds.map((d) => {
        const Icon = DEST_ICON[d.kind]
        return (
          <span key={d.id} className="al-dest" title={d.label}>
            <Icon size={12} aria-hidden="true" />
            {d.label}
          </span>
        )
      })}
    </div>
  )
}

function StatusPill({ r, now }: { r: AlertRuleView; now: number }) {
  if (r.status === 'firing')
    return (
      <span className="pill al-pill" data-tone="danger">
        <i className="al-pulse" aria-hidden="true" />
        Firing · {dur(now - (r.firingSince ?? now))}
      </span>
    )
  if (r.status === 'muted') return <span className="pill">Muted until {untilText(r.mutedUntil ?? now, now)}</span>
  return (
    <span className="pill" data-tone="success">
      OK
    </span>
  )
}

function destSummary(ds: Destination[]) {
  const n = (k: DestinationKind) => ds.filter((d) => d.kind === k).length
  const parts: string[] = []
  if (n('slack')) parts.push(`${n('slack')} Slack channel${n('slack') === 1 ? '' : 's'}`)
  if (n('pagerduty')) parts.push(n('pagerduty') === 1 ? 'PagerDuty' : `${n('pagerduty')} PagerDuty services`)
  if (n('email')) parts.push(n('email') === 1 ? 'email' : `${n('email')} emails`)
  if (n('webhook')) parts.push(`${n('webhook')} webhook${n('webhook') === 1 ? '' : 's'}`)
  return parts.join(' · ')
}

function useNow(ms: number) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms)
    return () => clearInterval(t)
  }, [ms])
  return now
}

export function AlertsPage({ conn, connName, params }: { conn: string; connName: string; params: URLSearchParams }) {
  const { data, error, reload } = usePolled<AlertsResponse>(`/c/${enc(conn)}/alerts`, 15_000)
  const now = useNow(30_000)
  const [open, setOpen] = useState<Set<string>>(new Set())
  const [note, setNote] = useState<string>()
  const [dialog, ask] = useConfirm()
  const denied = useDenied('operator')

  const as = (['firing', 'ok', 'muted'] as AlertStatus[]).find((s) => s === params.get('as'))
  const sort = (Object.keys(SORT_LABEL) as Sort[]).includes(params.get('asort') as Sort)
    ? (params.get('asort') as Sort)
    : 'firing'
  const edit = params.get('edit') ?? undefined
  const set = (changes: Record<string, string | undefined>) => go(alertsHref(conn, withParams(params, changes)), true)

  const rules = data?.rules ?? []
  const destinations = data?.destinations ?? []
  const host = data?.host ?? ''
  const queues = [...new Set(rules.flatMap((r) => (r.scope.kind === 'queue' ? [r.scope.queue] : [])))].slice(0, 100)
  const { data: health } = usePolled<QueueListResponse>(
    queues.length ? `/c/${enc(conn)}/queues?list=flat&pageSize=100&names=${enc(queues.map(enc).join(','))}` : null,
    15_000
  )
  const tones: Record<string, HealthTone | undefined> = Object.fromEntries(
    (health?.queues ?? []).map((q) => [q.name, verdictOf(q).tone])
  )

  const count = (s: AlertStatus) => rules.filter((r) => r.status === s).length
  const firing = rules.filter((r) => r.status === 'firing')
  const firingOn = [...new Set(firing.flatMap((r) => r.firingOn.map((t) => t || host)))]
  const shown = sorted(as ? rules.filter((r) => r.status === as) : rules, sort)

  const toggle = (id: string) =>
    setOpen((o) => {
      const next = new Set(o)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  const mute = async (r: AlertRuleView, until: number | null) => {
    try {
      await call(`/c/${enc(conn)}/alerts/${enc(r.id)}/mute`, 'POST', { until })
      setNote(until ? `Muted ${r.name} until ${hm(until)}.` : `Unmuted ${r.name}.`)
      reload()
    } catch (e) {
      setNote((e as Error).message)
    }
  }
  const test = async (r: AlertRuleView) => {
    try {
      const res = await call<{ sent: string[]; failed: Array<{ label: string; error: string }> }>(
        `/c/${enc(conn)}/alerts/test`,
        'POST',
        { name: r.name, destinations: r.destinations }
      )
      setNote(
        res.failed.length
          ? `Could not send to ${res.failed.map((f) => `${f.label} (${f.error})`).join(', ')}.`
          : `Sent a test to ${list(res.sent)}.`
      )
    } catch (e) {
      setNote((e as Error).message)
    }
  }
  const remove = async (r: AlertRuleView) => {
    const ok = await ask({
      title: `Delete ${r.name}?`,
      body: <p>Bullship stops checking it and forgets its history.</p>,
      confirmLabel: 'Delete',
      danger: true,
    })
    if (!ok) return
    await call(`/c/${enc(conn)}/alerts/${enc(r.id)}`, 'DELETE').catch((e: Error) => setNote(e.message))
    reload()
  }
  const actions = { mute, test, remove, edit: (r: AlertRuleView) => set({ edit: r.id }) }

  return (
    <Frame
      crumbs={[
        <a key="c" href={homeHref(conn)}>
          {connName}
        </a>,
        <span key="a" className="here">
          Alerts
        </span>,
      ]}
    >
      <div className="page queue gs">
        <header className="gs-head">
          <h1>Alerts</h1>
          <span className="muted">
            Rules Bullship checks on <b>{connName}</b>, and where it sends them
          </span>
        </header>
        {error && !data && <div className="error">{error}</div>}
        {!data ? (
          !error && <p className="caption">Loading…</p>
        ) : (
          <div className="schedulers">
            <div className="card stats wk-stats">
              <div className="stat">
                <span className="stat-label">Firing</span>
                <span className={firing.length ? 'stat-value danger' : 'stat-value'}>
                  {firing.length ? formatCount(firing.length) : 'None'}
                </span>
                <span className="stat-sub one-line">
                  {firingOn.length ? <span className="mono">{firingOn.join(', ')}</span> : 'every rule is OK'}
                </span>
              </div>
              <div className="stat">
                <span className="stat-label">Rules</span>
                <span className="stat-value">{formatCount(rules.length)}</span>
                <span className="stat-sub">{count('muted') ? `${count('muted')} muted · ` : ''}checked every 30 s</span>
              </div>
              <div className="stat">
                <span className="stat-label">Fired, 7 days</span>
                <span className="stat-value">{formatCount(data.fired7d)}</span>
                <span className="stat-sub one-line">
                  {data.noisiest
                    ? `noisiest: ${data.noisiest.name}, ${times(data.noisiest.count)}`
                    : 'nothing fired this week'}
                </span>
              </div>
              <div className="stat">
                <span className="stat-label">Destinations</span>
                <span className="stat-value">{formatCount(destinations.length)}</span>
                <span className="stat-sub one-line">
                  {destinations.length ? (
                    destSummary(destinations)
                  ) : (
                    <a href={settingsHref(conn, 'alerts')}>Add one in Settings</a>
                  )}
                </span>
              </div>
            </div>

            <div className="gs-bar">
              <div className="gs-chips" role="group" aria-label="Status">
                <button type="button" aria-pressed={!as} onClick={() => set({ as: undefined })}>
                  All <span className="n">{formatCount(rules.length)}</span>
                </button>
                {(['firing', 'ok', 'muted'] as AlertStatus[]).map((s) => (
                  <button key={s} type="button" aria-pressed={as === s} onClick={() => set({ as: s })}>
                    <Dot tone={STATUS_TONE[s]} />
                    {STATUS_LABEL[s]} <span className="n">{formatCount(count(s))}</span>
                  </button>
                ))}
              </div>
              <div className="al-bar-end">
                <label className="sort-select">
                  <span className="muted">Sort</span>
                  <select
                    value={sort}
                    onChange={(e) => set({ asort: e.target.value === 'firing' ? undefined : e.target.value })}
                    aria-label="Sort rules"
                  >
                    {(Object.keys(SORT_LABEL) as Sort[]).map((s) => (
                      <option key={s} value={s}>
                        {SORT_LABEL[s]}
                      </option>
                    ))}
                  </select>
                  <ChevronDown size={14} aria-hidden="true" />
                </label>
                <button
                  type="button"
                  className="primary"
                  disabled={!!denied}
                  title={denied || undefined}
                  onClick={() => set({ edit: 'new' })}
                >
                  New rule
                </button>
              </div>
            </div>
            {note && (
              <p className="caption" role="status">
                {note}
              </p>
            )}

            {!rules.length ? (
              <div className="card wk-empty">
                <span className="dot" />
                <div>
                  <b>No alert rules on this connection yet.</b>
                  <p className="muted">
                    Add one with New rule. Bullship checks it against Redis every 30 seconds and tells the destinations
                    you pick.
                  </p>
                </div>
              </div>
            ) : (
              <table className="table sched-table al-table">
                <colgroup>
                  <col style={{ width: '18%' }} />
                  <col style={{ width: '11%' }} />
                  <col style={{ width: '20%' }} />
                  <col style={{ width: '13%' }} />
                  <col style={{ width: '16%' }} />
                  <col style={{ width: '11%' }} />
                  <col style={{ width: '11%' }} />
                </colgroup>
                <thead>
                  <tr>
                    <th>Rule</th>
                    <th>Status</th>
                    <th>Condition</th>
                    <th>Last 24 hours</th>
                    <th>Notifies</th>
                    <th>Last fired</th>
                    <th>
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {shown.flatMap((r) => {
                    const isOpen = open.has(r.id)
                    const row = (
                      <tr
                        key={r.id}
                        className={isOpen ? 'sc-row open' : 'sc-row'}
                        aria-expanded={isOpen}
                        onClick={() => toggle(r.id)}
                      >
                        <td>
                          <div className="sc-id">
                            <ChevronRight size={14} className="sc-chev" aria-hidden="true" />
                            <div>
                              <div className="one-line">{r.name}</div>
                              <ScopeLine conn={conn} scope={r.scope} host={host} tones={tones} />
                            </div>
                          </div>
                        </td>
                        <td>
                          <StatusPill r={r} now={now} />
                        </td>
                        <td>
                          <Condition r={r} />
                        </td>
                        <td>
                          <div className="al-spark">
                            <AlertChart
                              series={r.series}
                              op={r.op}
                              threshold={r.threshold}
                              metric={r.metric}
                              windowMs={r.windowMs}
                              height={28}
                              variant="spark"
                            />
                          </div>
                        </td>
                        <td>
                          <DestChips ids={r.destinations} destinations={destinations} />
                        </td>
                        <td>
                          <div className="tnum">{r.lastFired ? dayTime(r.lastFired, now) : 'Never'}</div>
                          <div className="sc-sub">{r.fired7d ? `${r.fired7d} in 7 days` : 'none in 7 days'}</div>
                        </td>
                        <td onClick={(e) => e.stopPropagation()}>
                          <div className="sc-actions">
                            {r.status === 'firing' && (
                              <button
                                type="button"
                                className="sm"
                                disabled={!!denied}
                                title={denied || 'Mute for 1 hour'}
                                onClick={() => void mute(r, Date.now() + HOUR)}
                              >
                                <BellOff size={13} aria-hidden="true" />
                                Mute
                              </button>
                            )}
                            <RuleMenu r={r} denied={denied} actions={actions} />
                          </div>
                        </td>
                      </tr>
                    )
                    if (!isOpen) return [row]
                    return [
                      row,
                      <tr key={`${r.id}-detail`} className="sc-detail al-detail">
                        <td colSpan={7}>
                          <RuleSheet
                            conn={conn}
                            r={r}
                            host={host}
                            tones={tones}
                            destinations={destinations}
                            now={now}
                            denied={denied}
                            actions={actions}
                          />
                        </td>
                      </tr>,
                    ]
                  })}
                </tbody>
              </table>
            )}
            {rules.length > 0 && !shown.length && <p className="caption">No {as} rules.</p>}
            <p className="wk-foot">
              Bullship's server evaluates these rules against Redis every 30 seconds. BullMQ itself has no alerts.
            </p>
          </div>
        )}
      </div>
      {edit && data && (
        <RuleDrawer
          key={edit}
          conn={conn}
          connName={connName}
          host={host}
          rule={edit === 'new' ? undefined : rules.find((r) => r.id === edit)}
          destinations={destinations}
          ask={ask}
          onClose={() => set({ edit: undefined })}
          onSaved={() => {
            reload()
            set({ edit: undefined })
          }}
        />
      )}
      {dialog}
    </Frame>
  )
}

interface Actions {
  mute: (r: AlertRuleView, until: number | null) => Promise<void>
  test: (r: AlertRuleView) => Promise<void>
  remove: (r: AlertRuleView) => Promise<void>
  edit: (r: AlertRuleView) => void
}

function RuleMenu({ r, denied, actions }: { r: AlertRuleView; denied: string | false; actions: Actions }) {
  return (
    <JobMenu
      items={[
        {
          label: 'Edit rule',
          icon: <Pencil size={14} aria-hidden="true" />,
          onClick: () => actions.edit(r),
          disabled: denied,
        },
        r.status === 'muted'
          ? {
              label: 'Unmute',
              icon: <Bell size={14} aria-hidden="true" />,
              onClick: () => void actions.mute(r, null),
              disabled: denied,
            }
          : {
              label: 'Mute for 1 hour',
              icon: <BellOff size={14} aria-hidden="true" />,
              onClick: () => void actions.mute(r, Date.now() + HOUR),
              disabled: denied,
            },
        {
          label: 'Send test',
          icon: <Send size={14} aria-hidden="true" />,
          onClick: () => void actions.test(r),
          disabled: denied,
        },
        {
          label: 'Delete rule',
          icon: <Trash2 size={14} aria-hidden="true" />,
          danger: true,
          onClick: () => void actions.remove(r),
          disabled: denied,
        },
      ]}
    />
  )
}

function resolvedText(r: AlertRuleView) {
  if (!ALERT_METRICS[r.metric].threshold) return 'Last runs succeeded'
  const th = `${r.threshold.toLocaleString('en-US')}${r.metric === 'memory' ? '%' : ''}`
  return r.op === 'above' ? `Back under ${th}` : r.op === 'below' ? `Back above ${th}` : `No longer ${th}`
}

function EventRow({ e, r, now }: { e: AlertEvent; r: AlertRuleView; now: number }) {
  const on = e.target && r.scope.kind !== 'queue' ? ` on ${e.target}` : ''
  let title: string
  let detail = ''
  if (e.kind === 'fired') {
    title = 'Fired'
    detail = `${e.value !== undefined ? valuePhrase(r.metric, e.value, r.windowMs) : ''}${on}`
  } else if (e.kind === 'resolved') {
    title = 'Resolved'
    detail = `${resolvedText(r)}${on}${e.since ? ` after ${dur(e.at - e.since)}` : ''}`
  } else if (e.kind === 'muted') {
    title = `Muted by ${e.by ?? 'someone'}`
    detail = e.until ? `until ${untilText(e.until, now)}` : ''
  } else title = e.by ? `Unmuted by ${e.by}` : 'Mute ended'
  const sends = e.kind === 'fired' || e.kind === 'resolved'
  return (
    <li>
      <Dot tone={e.kind === 'fired' ? 'danger' : e.kind === 'resolved' ? 'success' : 'idle'} />
      <div>
        <div>
          <b>{title}</b>
          {detail && ` · ${detail}`}
        </div>
        {sends && e.sent.length > 0 && <div className="sub">Sent to {list(e.sent)}</div>}
        {sends && e.failed.length > 0 && (
          <div className="sub danger-text">
            Could not send to {e.failed.map((f) => `${f.label} (${f.error})`).join(', ')}
          </div>
        )}
        {sends && !e.sent.length && !e.failed.length && (
          <div className="sub">Not sent{e.kind === 'fired' ? ': the rule was muted' : ''}</div>
        )}
      </div>
      <span className="t">{dayTime(e.at, now)}</span>
    </li>
  )
}

function RuleSheet({
  conn,
  r,
  host,
  tones,
  destinations,
  now,
  denied,
  actions,
}: {
  conn: string
  r: AlertRuleView
  host: string
  tones: Record<string, HealthTone | undefined>
  destinations: Destination[]
  now: number
  denied: string | false
  actions: Actions
}) {
  const { data } = usePolled<AlertDetail>(`/c/${enc(conn)}/alerts/${enc(r.id)}`, 15_000)
  const def = ALERT_METRICS[r.metric]
  const events = data?.events ?? []
  const firingQueue = r.firingOn.find((t) => t)
  return (
    <div className="al-sheet">
      <div className="al-card">
        <div className="al-card-head">
          <span>
            <b>{def.label}</b>, last 24 hours · checked every 30 s
          </span>
          <NowValue r={r} />
        </div>
        <div className="al-chart">
          <AlertChart
            series={r.series}
            op={r.op}
            threshold={r.threshold}
            metric={r.metric}
            windowMs={r.windowMs}
            height={150}
            now={now}
          />
        </div>
        <div className="al-card-head al-hist-head">
          <span>History</span>
          <span>{r.fired7d ? `${times(r.fired7d)} in 7 days` : 'Not fired in 7 days'}</span>
        </div>
        {events.length ? (
          <ul className="al-hist">
            {events.map((e, i) => (
              <EventRow key={`${e.at}-${i}`} e={e} r={r} now={now} />
            ))}
          </ul>
        ) : (
          <p className="al-none">{data ? 'Nothing has happened yet.' : 'Loading…'}</p>
        )}
      </div>
      <div className="al-card">
        <div className="al-card-head">
          <span>Rule</span>
          {!denied && (
            <button type="button" className="link-btn" onClick={() => actions.edit(r)}>
              Edit
            </button>
          )}
        </div>
        <dl className="al-kv">
          <dt>When</dt>
          <dd>
            <Condition r={r} />
          </dd>
          <dt>On</dt>
          <dd>
            <ScopeLine conn={conn} scope={r.scope} host={host} tones={tones} />
          </dd>
          <dt>Notify</dt>
          <dd>
            <DestChips ids={r.destinations} destinations={destinations} />
          </dd>
          <dt>Repeat</dt>
          <dd>{repeatLabel(r.repeatMs)}</dd>
          <dt>Reads</dt>
          <dd className="al-reads">{def.reads}</dd>
        </dl>
        <div className="al-card-foot">
          {r.firing && (
            <button
              type="button"
              className="sm"
              onClick={() => go(firingQueue ? queueHref(conn, firingQueue) : homeHref(conn))}
            >
              Open queue
            </button>
          )}
          <button
            type="button"
            className="sm"
            disabled={!!denied}
            title={denied || undefined}
            onClick={() => void actions.mute(r, r.status === 'muted' ? null : Date.now() + HOUR)}
          >
            {r.status === 'muted' ? <Bell size={13} aria-hidden="true" /> : <BellOff size={13} aria-hidden="true" />}
            {r.status === 'muted' ? 'Unmute' : 'Mute'}
          </button>
          <button
            type="button"
            className="sm"
            disabled={!!denied}
            title={denied || undefined}
            onClick={() => void actions.test(r)}
          >
            Send test
          </button>
        </div>
      </div>
    </div>
  )
}

function NowValue({ r }: { r: AlertRuleView }) {
  if (r.value === undefined) return <span>{r.problem ?? 'Not checked yet'}</span>
  const [n, rest] = readingParts(r.metric, r.value, r.windowMs)
  return (
    <span title={r.problem}>
      Now <b className={r.firing ? 'danger-text' : undefined}>{n}</b>
      {rest}
    </span>
  )
}

function useDebounced<T>(value: T, ms: number) {
  const [v, setV] = useState(value)
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms)
    return () => clearTimeout(t)
  }, [value, ms])
  return v
}

function Step({ n, children }: { n: number; children: ReactNode }) {
  return (
    <h3>
      <span className="ed-step">{n}</span>
      {children}
    </h3>
  )
}

/** The rule editor. Typing in the threshold redraws only the preview, so the input keeps focus. */
function RuleDrawer({
  conn,
  connName,
  host,
  rule,
  destinations,
  ask,
  onClose,
  onSaved,
}: {
  conn: string
  connName: string
  host: string
  rule?: AlertRuleView
  destinations: Destination[]
  ask: ReturnType<typeof useConfirm>[1]
  onClose: () => void
  onSaved: () => void
}) {
  const denied = useDenied('operator')
  const { data: names } = usePolled<{ names: string[]; truncated: boolean }>(`/c/${enc(conn)}/queue-names`)
  const first = ALERT_METRICS[rule?.metric ?? 'failed'].defaults
  const s0 = rule?.scope
  const [metric, setMetric] = useState<AlertMetric>(rule?.metric ?? 'failed')
  const [scopeKind, setScopeKind] = useState<'queue' | 'all' | 'match'>(
    !s0 || s0.kind === 'connection' ? 'queue' : s0.kind
  )
  const [queue, setQueue] = useState(s0?.kind === 'queue' ? s0.queue : '')
  const [pattern, setPattern] = useState(s0?.kind === 'match' ? s0.pattern : '')
  const [op, setOp] = useState<AlertOperator>(rule?.op ?? first.op)
  const [threshold, setThreshold] = useState(String(rule?.threshold ?? first.threshold))
  const [windowMs, setWindowMs] = useState(rule?.windowMs ?? first.windowMs)
  const [dests, setDests] = useState<string[]>(rule?.destinations ?? [])
  const [repeatMs, setRepeatMs] = useState(rule?.repeatMs ?? 30 * 60_000)
  const [name, setName] = useState(rule?.name ?? '')
  const [named, setNamed] = useState(!!rule)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [tested, setTested] = useState<{ ok: boolean; text: string }>()

  useEffect(() => {
    if (!queue && names?.names[0]) setQueue(names.names[0])
  }, [names])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('.overlay')) onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  const def = ALERT_METRICS[metric]
  const pickMetric = (m: AlertMetric) => {
    if (m === metric) return
    const d = ALERT_METRICS[m].defaults
    setMetric(m)
    setOp(d.op)
    setThreshold(String(d.threshold))
    setWindowMs(d.windowMs)
  }
  const scope: AlertScope = def.connection
    ? { kind: 'connection' }
    : scopeKind === 'queue'
      ? { kind: 'queue', queue }
      : scopeKind === 'match'
        ? { kind: 'match', pattern: pattern.trim() }
        : { kind: 'all' }
  const where = def.connection
    ? host
    : scopeKind === 'queue'
      ? queue
      : scopeKind === 'match'
        ? pattern.trim()
        : 'every queue'
  const shownName = named ? name : `${def.label} on ${where || '…'}`

  const th = Number(threshold)
  const thOk = !def.threshold || (threshold.trim() !== '' && Number.isFinite(th) && th >= 0)
  const scopeOk = !!def.connection || scopeKind === 'all' || (scopeKind === 'queue' ? !!queue : !!pattern.trim())
  const destOk = dests.length > 0
  const valid = thOk && scopeOk && destOk && !!shownName.trim()

  const scopeQ = def.connection
    ? 'scope=connection'
    : scopeKind === 'queue'
      ? `scope=queue&queue=${enc(queue)}`
      : scopeKind === 'match'
        ? `scope=match&pattern=${enc(pattern.trim())}`
        : 'scope=all'
  const previewPath = useDebounced(
    scopeOk ? `/c/${enc(conn)}/alerts/preview?metric=${metric}&op=${op}&window=${windowMs}&${scopeQ}` : null,
    300
  )
  const { data: preview } = usePolled<AlertPreview>(previewPath, 30_000)
  const limit = def.threshold ? th : 0
  const verdict = preview && preview.history !== 'none' && thOk ? replay(preview.series, op, limit) : undefined

  const body = (): AlertRuleInput => ({
    name: shownName.trim(),
    metric,
    scope,
    op,
    threshold: limit,
    windowMs,
    destinations: dests,
    repeatMs,
  })
  const save = async (e?: FormEvent) => {
    e?.preventDefault()
    if (!valid || busy) return
    setBusy(true)
    setError(undefined)
    try {
      if (rule) await call(`/c/${enc(conn)}/alerts/${enc(rule.id)}`, 'PUT', body())
      else await call(`/c/${enc(conn)}/alerts`, 'POST', body())
      onSaved()
    } catch (err) {
      setError((err as Error).message)
      setBusy(false)
    }
  }
  const remove = async () => {
    if (!rule) return
    const ok = await ask({
      title: `Delete ${rule.name}?`,
      body: <p>Bullship stops checking it and forgets its history.</p>,
      confirmLabel: 'Delete',
      danger: true,
    })
    if (!ok) return
    try {
      await call(`/c/${enc(conn)}/alerts/${enc(rule.id)}`, 'DELETE')
      onSaved()
    } catch (err) {
      setError((err as Error).message)
    }
  }
  const sendTest = async () => {
    setTested(undefined)
    try {
      const res = await call<{ sent: string[]; failed: Array<{ label: string; error: string }> }>(
        `/c/${enc(conn)}/alerts/test`,
        'POST',
        { name: shownName, destinations: dests }
      )
      setTested(
        res.failed.length
          ? { ok: false, text: `Failed: ${res.failed.map((f) => `${f.label} (${f.error})`).join(', ')}` }
          : { ok: true, text: 'Sent' }
      )
    } catch (err) {
      setTested({ ok: false, text: (err as Error).message })
    }
  }

  const [nowN, nowRest] = preview?.value !== undefined ? readingParts(metric, preview.value, windowMs) : ['', '']

  return createPortal(
    <>
      <div className="ed-scrim" onClick={onClose} />
      <form className="ed-drawer" role="dialog" aria-modal="true" aria-labelledby="ed-title" onSubmit={save}>
        <header className="ed-head">
          <h2 id="ed-title">{rule ? 'Edit rule' : 'New alert rule'}</h2>
          <span className="muted">on {connName}</span>
          <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
            <X size={16} aria-hidden="true" />
          </button>
        </header>

        <div className="ed-body">
          <section className="ed-sec">
            <Step n={1}>What to watch</Step>
            <div className="ed-metrics" role="group" aria-label="What to watch">
              {ALERT_METRIC_IDS.map((m) => {
                const Icon = METRIC_ICON[m]
                return (
                  <button
                    key={m}
                    type="button"
                    className="ed-metric"
                    aria-pressed={metric === m}
                    onClick={() => pickMetric(m)}
                  >
                    <Icon size={16} aria-hidden="true" />
                    <b>{ALERT_METRICS[m].label}</b>
                    <span>{ALERT_METRICS[m].description}</span>
                  </button>
                )
              })}
            </div>
          </section>

          <section className="ed-sec">
            <Step n={2}>Where</Step>
            {def.connection ? (
              <div className="ed-row">
                <span className="ed-field grow">
                  <Database size={14} aria-hidden="true" className="muted" />
                  <span className="mono">{host}</span>
                </span>
                <span className="faint ed-note">Memory is per Redis server, so this rule watches the connection.</span>
              </div>
            ) : (
              <div className="ed-row">
                <div className="seg" role="group" aria-label="Where">
                  {(
                    [
                      ['queue', 'One queue'],
                      ['all', 'Every queue'],
                      ['match', 'Queues matching'],
                    ] as const
                  ).map(([k, label]) => (
                    <button key={k} type="button" aria-pressed={scopeKind === k} onClick={() => setScopeKind(k)}>
                      {label}
                    </button>
                  ))}
                </div>
                {scopeKind === 'queue' ? (
                  <label className="ed-field grow ed-sel">
                    <select
                      className="mono"
                      value={queue}
                      onChange={(e) => setQueue(e.target.value)}
                      aria-label="Queue"
                    >
                      {!names && <option value={queue}>{queue || 'Loading…'}</option>}
                      {names?.names.map((n) => (
                        <option key={n} value={n}>
                          {n}
                        </option>
                      ))}
                    </select>
                    <ChevronDown size={14} aria-hidden="true" />
                  </label>
                ) : scopeKind === 'match' ? (
                  <label className="ed-field grow">
                    <input
                      className="mono"
                      value={pattern}
                      placeholder="ingest.*"
                      onChange={(e) => setPattern(e.target.value)}
                      aria-label="Queue name pattern"
                    />
                  </label>
                ) : (
                  <span className="faint ed-note">Fires per queue, so each queue alerts on its own.</span>
                )}
              </div>
            )}
            {!scopeOk && (
              <p className="ed-hint">{scopeKind === 'match' ? 'Enter a pattern, such as ingest.*' : 'Pick a queue.'}</p>
            )}
          </section>

          <section className="ed-sec">
            <Step n={3}>When to fire</Step>
            {def.threshold && (
              <div className="ed-row">
                <label className="ed-field ed-sel">
                  <select value={op} onChange={(e) => setOp(e.target.value as AlertOperator)} aria-label="Operator">
                    {(Object.keys(ALERT_OPERATORS) as AlertOperator[]).map((o) => (
                      <option key={o} value={o}>
                        {ALERT_OPERATORS[o].label}
                      </option>
                    ))}
                  </select>
                  <ChevronDown size={14} aria-hidden="true" />
                </label>
                <label className="ed-field ed-th">
                  <input
                    inputMode="decimal"
                    value={threshold}
                    onChange={(e) => setThreshold(e.target.value)}
                    aria-label="Threshold"
                    aria-invalid={!thOk}
                  />
                  <span className="muted">{def.unit}</span>
                </label>
                <label className="ed-field ed-sel">
                  <select value={windowMs} onChange={(e) => setWindowMs(Number(e.target.value))} aria-label="Window">
                    {def.windows.map((w) => (
                      <option key={w.ms} value={w.ms}>
                        {w.label}
                      </option>
                    ))}
                  </select>
                  <ChevronDown size={14} aria-hidden="true" />
                </label>
              </div>
            )}
            {!thOk && <p className="ed-hint">Enter a number.</p>}
            <div className="ed-preview">
              <div className="al-card-head">
                <span className="one-line">
                  <b>{def.label}</b>
                  {!def.connection && (
                    <>
                      {' on '}
                      {scopeKind === 'all' ? 'every queue' : <span className="mono">{where || '…'}</span>}
                    </>
                  )}
                  , last 24 hours
                </span>
                {preview?.value !== undefined ? (
                  <span>
                    Now <b>{nowN}</b>
                    {nowRest}
                  </span>
                ) : (
                  preview?.problem && <span>{preview.problem}</span>
                )}
              </div>
              <div className="al-chart">
                {preview ? (
                  <AlertChart
                    series={preview.series}
                    op={op}
                    threshold={limit}
                    metric={metric}
                    windowMs={windowMs}
                    height={110}
                    now={preview.now}
                  />
                ) : (
                  <div className="ed-chart-wait" />
                )}
              </div>
              <div className="ed-verdict">
                {!preview ? (
                  <span className="muted">Reading the last 24 hours…</span>
                ) : preview.history === 'none' ? (
                  <span className="muted">
                    No readings yet. Bullship records this every 30 s once a rule watches it, so the chart fills in from
                    then.
                  </span>
                ) : verdict && verdict.times > 0 ? (
                  <>
                    <Dot tone="danger" />
                    <span>
                      Would have fired <b>{times(verdict.times)}</b> in the last 24 hours, most recently at{' '}
                      {hm(verdict.last!)}.
                    </span>
                  </>
                ) : (
                  <>
                    <Dot tone="success" />
                    <span>Would not have fired in the last 24 hours.</span>
                  </>
                )}
              </div>
            </div>
          </section>

          <section className="ed-sec">
            <Step n={4}>Who to tell</Step>
            <div className="ed-dests">
              {destinations.map((d) => {
                const Icon = DEST_ICON[d.kind]
                const on = dests.includes(d.id)
                return (
                  <button
                    key={d.id}
                    type="button"
                    className="ed-dest"
                    aria-pressed={on}
                    onClick={() => setDests(on ? dests.filter((x) => x !== d.id) : [...dests, d.id])}
                  >
                    <span className="ed-box">{on && <Check size={10} strokeWidth={3} aria-hidden="true" />}</span>
                    <Icon size={14} aria-hidden="true" />
                    {d.label}
                  </button>
                )
              })}
              <button type="button" className="ed-add" onClick={() => go(settingsHref(conn, 'alerts'))}>
                + Add destination
              </button>
            </div>
            {!destOk && (
              <p className="ed-hint">
                {destinations.length ? 'Pick at least one destination.' : 'Add a destination in Settings first.'}
              </p>
            )}
            <div className="ed-repeat">
              Repeat
              <label className="ed-field ed-sel">
                <select value={repeatMs} onChange={(e) => setRepeatMs(Number(e.target.value))} aria-label="Repeat">
                  <option value={30 * 60_000}>every 30 min</option>
                  <option value={HOUR}>every hour</option>
                  <option value={0}>once</option>
                </select>
                <ChevronDown size={14} aria-hidden="true" />
              </label>
              while firing, and tell them when it resolves.
            </div>
          </section>

          <section className="ed-sec">
            <Step n={5}>Name</Step>
            <label className="ed-field grow">
              <input
                value={shownName}
                maxLength={80}
                onChange={(e) => {
                  setNamed(true)
                  setName(e.target.value)
                }}
                aria-label="Name"
              />
            </label>
          </section>
          {error && (
            <div className="error" role="alert">
              {error}
            </div>
          )}
        </div>

        <footer className="ed-foot">
          {rule && (
            <button type="button" className="ghost danger-ghost" disabled={!!denied} onClick={() => void remove()}>
              <Trash2 size={14} aria-hidden="true" />
              Delete
            </button>
          )}
          <span className="spacer" />
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          {tested && (
            <span className={tested.ok ? 'al-sent' : 'al-sent danger-text'} role="status">
              {tested.text}
            </span>
          )}
          <button type="button" disabled={!destOk || !!denied} onClick={() => void sendTest()}>
            Send test
          </button>
          <button type="submit" className="primary" disabled={!valid || busy || !!denied} title={denied || undefined}>
            {rule ? 'Save' : 'Create rule'}
          </button>
        </footer>
      </form>
    </>,
    document.body
  )
}

const PLACEHOLDER: Record<DestinationKind, { target: string; label?: string }> = {
  slack: { target: 'https://hooks.slack.com/services/…', label: '#ops-alerts' },
  pagerduty: { target: 'Integration key (Events API v2)' },
  email: { target: 'oncall@example.com' },
  webhook: { target: 'https://ops.example.com/hooks/bullship', label: 'Name (optional)' },
}

/** Settings › Alert destinations: where alert rules send. Admins add and remove them. */
export function DestinationsSection() {
  const { data, reload } = usePolled<Destination[]>('/destinations')
  const denied = useDenied('admin')
  const [kind, setKind] = useState<DestinationKind>('slack')
  const [label, setLabel] = useState('')
  const [target, setTarget] = useState('')
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)

  const add = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(undefined)
    try {
      await call('/destinations', 'POST', { kind, label, target })
      setLabel('')
      setTarget('')
      reload()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const remove = async (id: string) => {
    await call(`/destinations/${enc(id)}`, 'DELETE').catch((err: Error) => setError(err.message))
    reload()
  }

  return (
    <section className="card settings-card">
      <div className="settings-body">
        <h2>Alert destinations</h2>
        <p className="settings-lede">
          Where alert rules send, on every connection. Webhook URLs and keys stay on Bullship's server and are encrypted
          when BULLSHIP_SECRET_KEY is set. Email needs an SMTP server, which Bullship can't send through yet.
        </p>
        <ul className="al-destlist">
          {data?.map((d) => {
            const Icon = DEST_ICON[d.kind]
            return (
              <li key={d.id}>
                <Icon size={14} aria-hidden="true" />
                <span>{d.label}</span>
                <span className="faint">{d.kind === 'pagerduty' ? 'PagerDuty' : d.kind}</span>
                {!denied && (
                  <button type="button" className="ghost sm danger-ghost" onClick={() => void remove(d.id)}>
                    Remove
                  </button>
                )}
              </li>
            )
          })}
          {data && !data.length && <li className="muted">None yet.</li>}
        </ul>
        {denied ? (
          <p className="muted">Only admins add destinations.</p>
        ) : (
          <form className="al-destform" onSubmit={add}>
            <select value={kind} onChange={(e) => setKind(e.target.value as DestinationKind)} aria-label="Kind">
              <option value="slack">Slack</option>
              <option value="pagerduty">PagerDuty</option>
              <option value="email">Email</option>
              <option value="webhook">Webhook</option>
            </select>
            {PLACEHOLDER[kind].label && (
              <input
                value={label}
                placeholder={PLACEHOLDER[kind].label}
                onChange={(e) => setLabel(e.target.value)}
                aria-label="Name"
              />
            )}
            <input
              className="grow"
              value={target}
              placeholder={PLACEHOLDER[kind].target}
              onChange={(e) => setTarget(e.target.value)}
              aria-label="Target"
            />
            <button type="submit" className="primary" disabled={busy || !target.trim()}>
              Add
            </button>
          </form>
        )}
        {error && (
          <div className="error" role="alert">
            {error}
          </div>
        )}
      </div>
    </section>
  )
}
