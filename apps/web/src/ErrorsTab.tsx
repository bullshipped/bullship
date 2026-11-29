// The queue page's Errors tab: failed jobs grouped by error type (a fingerprint with emails,
// ids and numbers swapped out), one row per type. Rows open into a split view: a bar chart and
// facts on the left, the latest job's stack trace, data and the distinct messages on the right.
// Resolve and mute state lives in Redis (bullship:errors:<prefix>:<queue>), shared by everyone
// using the connection. Window, list and sort live in the URL (?ewin=&ev=&esort=).
import {
  BellOff,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  Bell,
  Ellipsis,
  FileText,
  RotateCcw,
  Trash2,
} from 'lucide-react'
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react'
import type {
  ErrorStateEntry,
  ErrorTabGroup,
  ErrorTabResponse,
  ErrorWindow,
  JobDetail,
  MuteMode,
} from '@bullship/shared'
import { ERROR_WINDOWS } from '@bullship/shared'
import { api, formatAgo, formatCount, usePolled } from './api.ts'
import { Skeleton } from './components.tsx'
import { Json, pretty } from './JobPage.tsx'
import { hhmm } from './jobFilters.ts'
import { go, isTyping, jobHref, queueHref } from './router.ts'
import { useDenied } from './auth.tsx'
import { wall, tzOffset } from './prefs.ts'

type Ask = (o: {
  title: string
  body: ReactNode
  confirmLabel: string
  typeToConfirm?: string
  danger?: boolean
}) => Promise<boolean>
type List = 'open' | 'muted' | 'resolved'
type Sort = 'count' | 'latest' | 'oldest'

const enc = encodeURIComponent
const WINDOW_LABEL: Record<ErrorWindow, string> = { '1h': '1 hour', '24h': '24 hours', '7d': '7 days', all: 'All time' }
const AXIS_START: Record<ErrorWindow, string> = {
  '1h': '1 h ago',
  '24h': '24 h ago',
  '7d': '7 days ago',
  all: '30 days ago',
}
const SORT_LABEL: Record<Sort, string> = { count: 'Most failures', latest: 'Latest', oldest: 'Oldest' }
const HOT_MS = 3 * 3_600_000
const DAY = 86_400_000

const isToday = (ms: number) => wall(ms).toDateString() === wall(Date.now()).toDateString()
const weekday = (ms: number) => wall(ms).toLocaleDateString([], { weekday: 'short' })
/** "Today 14:15", "Mon 09:12", or "Nov 12 09:12" past a week. */
function dayTime(ms: number) {
  if (isToday(ms)) return `Today ${hhmm(ms)}`
  if (Date.now() - ms < 6 * DAY) return `${weekday(ms)} ${hhmm(ms)}`
  return `${wall(ms).toLocaleDateString([], { month: 'short', day: 'numeric' })} ${hhmm(ms)}`
}
const ago = (ms: number) => formatAgo(Math.min(ms, Date.now()))
/** "Tue 18:00 – 24:00" for a chart slot. */
function slotLabel(start: number, end: number, slotMs: number) {
  if (slotMs >= DAY) return wall(start).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })
  const endText = wall(end).getHours() === 0 && wall(end).getMinutes() === 0 ? '24:00' : hhmm(end)
  return `${isToday(start) ? 'Today' : weekday(start)} ${hhmm(start)} – ${endText}`
}

/** The fingerprint with its placeholders in muted text. */
function Fp({ fp }: { fp: string }) {
  return (
    <>
      {fp.split(/(<email>|<n>|<id>|<key>)/).map((part, i) =>
        i % 2 ? (
          <span key={i} className="ph">
            {part}
          </span>
        ) : (
          <Fragment key={i}>{part}</Fragment>
        )
      )}
    </>
  )
}

function muteText(e: ErrorStateEntry) {
  if (e.until) return `Muted · ${Math.max(1, Math.ceil((e.until - Date.now()) / 3_600_000))} h left`
  return e.mode === 'worse' ? 'Muted · until it gets worse' : 'Muted'
}

function Tags({ g }: { g: ErrorTabGroup }) {
  return (
    <>
      {g.isNew && <span className="etag new">New</span>}
      {g.regressed && <span className="etag regressed">Regressed</span>}
      {g.status === 'muted' && g.entry && (
        <span className="etag quiet">
          <BellOff size={12} aria-hidden="true" />
          {muteText(g.entry)}
        </span>
      )}
      {g.status === 'resolved' && g.entry && <span className="etag quiet">Resolved {dayTime(g.entry.at)}</span>}
    </>
  )
}

export function ErrorsTab(props: {
  conn: string
  queue: string
  base: string
  params: URLSearchParams
  set: (c: Record<string, string | undefined>, replace?: boolean) => void
  ask: Ask
  setNote: (n: string) => void
}) {
  const { conn, queue, base, params, set, ask } = props
  const win = (ERROR_WINDOWS as readonly string[]).includes(params.get('ewin') ?? '')
    ? (params.get('ewin') as ErrorWindow)
    : '24h'
  const list: List =
    params.get('ev') === 'muted' || params.get('ev') === 'resolved' ? (params.get('ev') as List) : 'open'
  const sort: Sort =
    params.get('esort') === 'latest' || params.get('esort') === 'oldest' ? (params.get('esort') as Sort) : 'count'
  const { data, error, reload } = usePolled<ErrorTabResponse>(
    `${base}/error-groups?window=${win}&tz=${tzOffset()}`,
    15_000
  )
  const [openRows, setOpenRows] = useState<Set<string>>(new Set())
  const [toast, setToast] = useState<{ text: string; undo: () => void }>()
  /** The toast that timed out and is fading away; Undo removes a toast at once instead. */
  const [fading, setFading] = useState<typeof toast>()
  const [busy, setBusy] = useState(false)
  const denied = useDenied('operator')

  useEffect(() => {
    if (!toast) return
    const fade = setTimeout(() => setFading(toast), 6000)
    const t = setTimeout(() => setToast(undefined), 6150)
    return () => {
      clearTimeout(fade)
      clearTimeout(t)
    }
  }, [toast])

  const groups = data?.groups ?? []
  const counts = { open: 0, muted: 0, resolved: 0 }
  for (const g of groups) counts[g.status]++
  const shown = groups
    .filter((g) => g.status === list)
    .sort((a, b) =>
      sort === 'latest' ? b.lastAt - a.lastAt : sort === 'oldest' ? a.firstAt - b.firstAt : b.count - a.count
    )
  // The top error opens once when the tab loads, to show its stack; after that rows stay as the user leaves them.
  // Opened while rendering, not in an effect, so the list never paints with every row closed first.
  const [openedTop, setOpenedTop] = useState(false)
  if (!openedTop && shown.length) {
    setOpenedTop(true)
    setOpenRows(new Set([shown[0]!.fp]))
  }

  const changeState = async (g: ErrorTabGroup, action: 'resolve' | 'reopen' | 'mute' | 'unmute', mode?: MuteMode) => {
    const previous = g.entry ?? null
    const body = { fp: g.fp, action, mode, baseline: action === 'mute' && mode === 'worse' ? g.day / 24 : undefined }
    try {
      await api(`${base}/error-groups/state`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      reload()
      if (action === 'resolve' || action === 'mute') {
        setToast({
          text:
            action === 'resolve'
              ? 'Resolved. It reopens if it fails again.'
              : mode === 'worse'
                ? 'Muted until it gets worse.'
                : mode === 'forever'
                  ? 'Muted until you unmute it.'
                  : `Muted for ${mode === '1h' ? '1 hour' : '24 hours'}.`,
          undo: async () => {
            setToast(undefined)
            await api(`${base}/error-groups/state`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ fp: g.fp, action: 'restore', restore: previous }),
            })
            reload()
          },
        })
      }
    } catch (e) {
      props.setNote((e as Error).message)
    }
  }

  // A group's failed jobs in this window, for Retry and Delete.
  const groupFilter = (g: ErrorTabGroup) => ({
    err: g.fp,
    ...(win !== 'all' && data ? { tf: 'finishedOn', from: String(data.slotStart) } : {}),
  })
  const bulk = async (g: ErrorTabGroup, action: 'retry' | 'remove') => {
    const n = formatCount(g.count)
    const ok = await ask(
      action === 'retry'
        ? {
            title: `Retry ${n} failed jobs?`,
            body: (
              <p>
                Moves the jobs that failed with this error back to waiting.
                {g.count > 1000 ? ' Up to 1,000 at a time.' : ''}
              </p>
            ),
            confirmLabel: `Retry ${n}`,
          }
        : {
            title: `Delete ${n} failed jobs?`,
            body: <p>Permanently deletes the jobs that failed with this error from {queue}. This cannot be undone.</p>,
            confirmLabel: `Delete ${n}`,
            danger: true,
          }
    )
    if (!ok) return
    setBusy(true)
    try {
      const res = await api<{ done: number; skipped: string[] }>(`${base}/jobs-bulk/${action}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tab: 'failed', filter: groupFilter(g) }),
      })
      props.setNote(`${action === 'retry' ? 'Retried' : 'Deleted'} ${formatCount(res.done)} jobs.`)
      reload()
    } catch (e) {
      props.setNote((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  // R resolves (or reopens) the one open row.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isTyping(e) || e.metaKey || e.ctrlKey || e.altKey || document.querySelector('.overlay, .emenu')) return
      if ((e.key === 'r' || e.key === 'R') && openRows.size === 1 && !denied) {
        const g = shown.find((x) => openRows.has(x.fp))
        if (!g) return
        e.preventDefault()
        void changeState(g, g.status === 'resolved' ? 'reopen' : 'resolve')
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [openRows, shown, denied])

  const toggle = (fp: string) =>
    setOpenRows((s) => {
      const next = new Set(s)
      if (next.has(fp)) next.delete(fp)
      else next.add(fp)
      return next
    })

  return (
    <div className="errors">
      <p className="caption errors-intro">
        {win === 'all' ? 'Every failed job still in Redis' : `Failed jobs from the last ${WINDOW_LABEL[win]}`}, grouped
        by error type. Numbers, IDs and email addresses don't split a group, so one problem is one row.
        {data && data.sampled < data.failed
          ? ` Reads the newest ${formatCount(data.sampled)} of ${formatCount(data.failed)} failed jobs.`
          : ''}
      </p>
      <div className="toolbar errors-bar">
        <div className="seg" role="group" aria-label="Error list">
          {(['open', 'muted', 'resolved'] as const).map((l) => (
            <button
              key={l}
              type="button"
              aria-pressed={list === l}
              onClick={() => set({ ev: l === 'open' ? undefined : l })}
            >
              {l[0].toUpperCase() + l.slice(1)} <span className="seg-count">{data ? counts[l] : ''}</span>
            </button>
          ))}
        </div>
        <label className="sort-select">
          <span className="muted">Sort</span>
          <select
            value={sort}
            onChange={(e) => set({ esort: e.target.value === 'count' ? undefined : e.target.value })}
            aria-label="Sort errors"
          >
            {(Object.keys(SORT_LABEL) as Sort[]).map((s) => (
              <option key={s} value={s}>
                {SORT_LABEL[s]}
              </option>
            ))}
          </select>
          <ChevronDown size={14} aria-hidden="true" />
        </label>
        <div className="seg" role="group" aria-label="Time window">
          {ERROR_WINDOWS.map((w) => (
            <button
              key={w}
              type="button"
              aria-pressed={win === w}
              onClick={() => set({ ewin: w === '24h' ? undefined : w })}
            >
              {WINDOW_LABEL[w]}
            </button>
          ))}
        </div>
      </div>
      {list === 'muted' && (
        <p className="caption faint-line">
          Muted errors don't count toward the error count or alerts. Their jobs still fail and stay in Redis.
        </p>
      )}
      {list === 'resolved' && (
        <p className="caption faint-line">
          A resolved error reopens, tagged Regressed, as soon as a job fails with it again.
        </p>
      )}
      {error && <div className="error">{error}</div>}

      {!data ? (
        <p className="caption">Grouping failed jobs…</p>
      ) : shown.length === 0 ? (
        <div className="errors-empty">
          {list === 'open' ? (
            <>
              <p>No open errors in the {win === 'all' ? 'failed jobs Redis keeps' : `last ${WINDOW_LABEL[win]}`}.</p>
              <p className="caption">
                {counts.muted + counts.resolved > 0
                  ? 'Muted and resolved errors are in their own lists.'
                  : win === 'all'
                    ? ''
                    : 'Pick a longer window to see older errors.'}
              </p>
            </>
          ) : list === 'muted' ? (
            <p className="caption">
              No muted errors. Mute one from its ⋯ menu to stop it counting while you work on it.
            </p>
          ) : (
            <p className="caption">No resolved errors. Resolve one from its ⋯ menu, or press R with its row open.</p>
          )}
        </div>
      ) : (
        <div className="err-list">
          {shown.map((g) => (
            <ErrorRow
              key={g.fp}
              g={g}
              data={data}
              win={win}
              open={openRows.has(g.fp)}
              busy={busy}
              conn={conn}
              queue={queue}
              base={base}
              onToggle={() => toggle(g.fp)}
              onState={(action, mode) => changeState(g, action, mode)}
              onBulk={(action) => bulk(g, action)}
            />
          ))}
        </div>
      )}

      {toast && (
        <div className={fading === toast ? 'toast leaving' : 'toast'} role="status">
          {toast.text}
          <button type="button" className="link" onClick={toast.undo}>
            Undo
          </button>
        </div>
      )}
    </div>
  )
}

function hotSlots(g: ErrorTabGroup, data: ErrorTabResponse) {
  const hot = g.spiking || g.isNew || !!g.regressed
  return (i: number) => hot && data.slotStart + (i + 1) * data.slotMs > data.now - HOT_MS
}

function ErrorRow(props: {
  g: ErrorTabGroup
  data: ErrorTabResponse
  win: ErrorWindow
  open: boolean
  busy: boolean
  conn: string
  queue: string
  base: string
  onToggle: () => void
  onState: (action: 'resolve' | 'reopen' | 'mute' | 'unmute', mode?: MuteMode) => void
  onBulk: (action: 'retry' | 'remove') => void
}) {
  const { g, data, open, conn, queue } = props
  const denied = useDenied('operator')
  const hot = hotSlots(g, data)
  const n = formatCount(g.count)
  const names = g.names.map((x) => x.name)
  const viewHref = queueHref(conn, queue, { tab: 'failed', err: g.fp })
  const actions = (
    <div className="err-actions" onClick={(e) => e.stopPropagation()}>
      <a className="btn sm" href={viewHref}>
        View {n} job{g.count === 1 ? '' : 's'}
      </a>
      <button
        type="button"
        className="sm"
        disabled={props.busy || !!denied}
        title={denied || undefined}
        onClick={() => props.onBulk('retry')}
      >
        <RotateCcw size={14} aria-hidden="true" />
        Retry {n}
      </button>
      <ErrorMenu g={g} conn={conn} queue={queue} onState={props.onState} onDelete={() => props.onBulk('remove')} />
    </div>
  )
  return (
    <div className={open ? 'err-row open' : 'err-row'}>
      <div
        className="err-head"
        role="button"
        tabIndex={0}
        aria-expanded={open}
        onClick={props.onToggle}
        onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), props.onToggle())}
      >
        <span className="err-chev">
          {open ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
        </span>
        <span className="err-count">{n}</span>
        <div className="err-text">
          <div className="err-fp">
            <span className="mono">
              <Fp fp={g.fp} />
            </span>
            <Tags g={g} />
          </div>
          {!open && (
            <div className="caption err-meta">
              First {dayTime(g.firstAt)} · last {ago(g.lastAt)}
              {names.length > 0 && (
                <>
                  {' '}
                  · in <span className="mono">{names.slice(0, 3).join(', ')}</span>
                  {names.length > 3 ? ` +${names.length - 3}` : ''}
                </>
              )}
              {g.distinct > 1 ? ` · ${g.distinct >= 200 ? '200+' : g.distinct} different messages` : ''}
            </div>
          )}
        </div>
        {!open && <Spark buckets={g.buckets} hot={hot} />}
        {actions}
      </div>
      {open && <ErrorDetail {...props} hot={hot} />}
    </div>
  )
}

function Spark({ buckets, hot }: { buckets: number[]; hot: (i: number) => boolean }) {
  const max = Math.max(1, ...buckets)
  const w = 120 / buckets.length
  return (
    <svg className="err-spark" width="120" height="28" viewBox="0 0 120 28" aria-hidden="true">
      {buckets.map((v, i) => {
        const h = v ? Math.max(2, (v / max) * 28) : 0
        return (
          <rect
            key={i}
            x={i * w + 0.5}
            y={28 - h}
            width={Math.max(1, w - 1.5)}
            height={h}
            className={hot(i) ? 'hot' : undefined}
          />
        )
      })}
    </svg>
  )
}

function ErrorDetail(props: {
  g: ErrorTabGroup
  data: ErrorTabResponse
  win: ErrorWindow
  conn: string
  queue: string
  base: string
  hot: (i: number) => boolean
}) {
  const { g, data, win, conn, queue, base, hot } = props
  const [tip, setTip] = useState<number | null>(null)
  const max = Math.max(1, ...g.buckets)
  const mid = data.slotStart + Math.floor(data.slots / 2) * data.slotMs
  const midLabel =
    data.slotMs >= DAY
      ? wall(mid).toLocaleDateString([], { month: 'short', day: 'numeric' })
      : data.slotMs >= 6 * 3_600_000
        ? weekday(mid)
        : hhmm(mid)
  const out = g.latest.attemptsMade >= g.latest.maxAttempts
  const openSlot = (i: number) => {
    const start = data.slotStart + i * data.slotMs
    const end = Math.min(data.now, start + data.slotMs)
    const params: Record<string, string> = { tab: 'failed', err: g.fp }
    // Clock-time filters cover today only, so older slots open the whole error.
    if (isToday(start) && data.slotMs < DAY)
      Object.assign(params, {
        ftf: 'finished',
        ffrom: hhmm(start),
        fto: end >= data.now - 60_000 ? '' : hhmm(end - 60_000),
      })
    go(queueHref(conn, queue, params))
  }
  return (
    <div className="err-detail">
      <div className="err-left">
        <div className="err-chart-head">
          <span>Failures, {win === 'all' ? 'all time' : `last ${WINDOW_LABEL[win]}`}</span>
          <span className="faint">{formatCount(g.count)} · click a bar for its jobs</span>
        </div>
        <div className="err-chart" onPointerLeave={() => setTip(null)}>
          {g.buckets.map((v, i) => (
            <button
              key={i}
              type="button"
              className={hot(i) ? 'ebar hot' : 'ebar'}
              aria-label={`${formatCount(v)} failures, ${slotLabel(data.slotStart + i * data.slotMs, data.slotStart + (i + 1) * data.slotMs, data.slotMs)}`}
              onPointerEnter={() => setTip(i)}
              onFocus={() => setTip(i)}
              onBlur={() => setTip(null)}
              onClick={() => v > 0 && openSlot(i)}
            >
              <span style={{ height: v ? `${Math.max(4, (v / max) * 100)}%` : 0 }} />
              {tip === i && (
                <span className="ebar-tip" role="tooltip">
                  <b>
                    {formatCount(v)} failure{v === 1 ? '' : 's'}
                  </b>
                  <span>
                    {slotLabel(data.slotStart + i * data.slotMs, data.slotStart + (i + 1) * data.slotMs, data.slotMs)}
                  </span>
                </span>
              )}
            </button>
          ))}
        </div>
        <div className="err-axis">
          <span>{AXIS_START[win]}</span>
          <span>{midLabel}</span>
          <span>now</span>
        </div>
        {g.regressed && (
          <p className="err-note">
            Resolved {dayTime(g.regressed.resolvedAt)}
            {g.regressed.by ? ` by ${g.regressed.by}` : ''}. Came back{' '}
            {isToday(g.regressed.backAt) ? 'today' : weekday(g.regressed.backAt)} at {hhmm(g.regressed.backAt)}.
          </p>
        )}
        <dl className="err-facts">
          <div>
            <dt>First seen</dt>
            <dd>{dayTime(g.firstAt)}</dd>
          </div>
          <div>
            <dt>Last seen</dt>
            <dd>{ago(g.lastAt)}</dd>
          </div>
          <div>
            <dt>Latest job</dt>
            <dd>
              <a href={jobHref(conn, queue, g.latest.id)}>#{g.latest.id}</a>{' '}
              <span className="muted">· {isToday(g.latest.at) ? hhmm(g.latest.at) : dayTime(g.latest.at)}</span>
            </dd>
          </div>
          <div>
            <dt>Attempts</dt>
            <dd>
              {g.latest.attemptsMade} of {g.latest.maxAttempts}
              {out && <span className="muted"> · out of retries</span>}
            </dd>
          </div>
          {g.names.length > 0 && (
            <div className="wide">
              <dt>Job names</dt>
              <dd className="chips">
                {g.names.map((x) => (
                  <span key={x.name} className="chip mono">
                    {x.name}
                  </span>
                ))}
              </dd>
            </div>
          )}
        </dl>
      </div>
      <ErrorPanel g={g} base={base} conn={conn} queue={queue} />
    </div>
  )
}

function ErrorPanel({ g, base, conn, queue }: { g: ErrorTabGroup; base: string; conn: string; queue: string }) {
  const [tab, setTab] = useState<'trace' | 'data' | 'messages'>('trace')
  const [all, setAll] = useState(false)
  const { data: job, error } = usePolled<JobDetail>(`${base}/jobs/${enc(g.latest.id)}`)
  const failedAttempt = job ? [...job.attempts].reverse().find((a) => a.trace || a.reason) : undefined
  const trace = failedAttempt?.trace?.value ?? failedAttempt?.reason?.value
  const multi = g.distinct > 1
  return (
    <div className="err-panel">
      <div className="err-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={tab === 'trace'} onClick={() => setTab('trace')}>
          Stack trace
        </button>
        <button type="button" role="tab" aria-selected={tab === 'data'} onClick={() => setTab('data')}>
          Job data
        </button>
        {multi && (
          <button type="button" role="tab" aria-selected={tab === 'messages'} onClick={() => setTab('messages')}>
            Messages <span className="muted">{g.distinct >= 200 ? '200+' : g.distinct}</span>
          </button>
        )}
        <span className="err-latest caption">
          Latest: #{g.latest.id} · {g.latest.name} · {isToday(g.latest.at) ? hhmm(g.latest.at) : dayTime(g.latest.at)}
        </span>
        <a className="err-open" href={jobHref(conn, queue, g.latest.id)}>
          Open job
        </a>
      </div>
      {tab === 'trace' ? (
        <pre className="err-trace">
          {error ? (
            <span className="muted">This job is no longer in Redis.</span>
          ) : !job ? (
            <Skeleton width="60%" />
          ) : trace ? (
            trace.split('\n').map((line, i) => (
              <span
                key={i}
                className={
                  i === 0
                    ? 'tl err'
                    : line.includes('node_modules') || line.includes('node:internal')
                      ? 'tl lib'
                      : 'tl own'
                }
              >
                {line}
                {'\n'}
              </span>
            ))
          ) : (
            <span className="muted">BullMQ kept no stack trace for this job.</span>
          )}
        </pre>
      ) : tab === 'data' ? (
        <pre className="err-trace err-data">
          {job ? (
            <Json text={pretty(job.data)} />
          ) : error ? (
            <span className="muted">This job is no longer in Redis.</span>
          ) : (
            <Skeleton width="40%" />
          )}
        </pre>
      ) : (
        <div className="err-msgs">
          {all ? (
            <>
              <div className="err-msgs-box">
                {g.messages.map((m) => (
                  <Msg key={m.text} m={m} />
                ))}
              </div>
              <div className="err-msgs-foot">
                <span className="caption">
                  {formatCount(g.messages.length)} messages
                  {g.distinct > g.messages.length
                    ? `, the most common of ${g.distinct >= 200 ? '200+' : g.distinct}`
                    : ''}{' '}
                  · scroll for more
                </span>
                <button type="button" className="sm" onClick={() => setAll(false)}>
                  Show fewer
                  <ChevronUp size={14} aria-hidden="true" />
                </button>
              </div>
            </>
          ) : (
            <div className="err-msgs-short">
              {g.messages.slice(0, 3).map((m) => (
                <Msg key={m.text} m={m} />
              ))}
              {g.messages.length > 3 && (
                <button type="button" className="sm more-msgs" onClick={() => setAll(true)}>
                  and {formatCount(g.messages.length - 3)} more · Show all
                  <ChevronDown size={14} aria-hidden="true" />
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

const Msg = ({ m }: { m: { text: string; count: number } }) => (
  <div className="err-msg">
    <span className="mono">{m.text}</span>
    <span className="faint">{formatCount(m.count)}</span>
  </div>
)

function ErrorMenu(props: {
  g: ErrorTabGroup
  conn: string
  queue: string
  onState: (action: 'resolve' | 'reopen' | 'mute' | 'unmute', mode?: MuteMode) => void
  onDelete: () => void
}) {
  const { g } = props
  const [open, setOpen] = useState(false)
  const denied = useDenied('operator')
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const onDown = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && setOpen(false)
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false)
    document.addEventListener('pointerdown', onDown)
    document.addEventListener('keydown', onKey)
    ref.current?.querySelector<HTMLElement>('.emenu button')?.focus()
    return () => {
      document.removeEventListener('pointerdown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])
  const pick = (fn: () => void) => () => {
    setOpen(false)
    fn()
  }
  return (
    <div className="emenu-wrap" ref={ref}>
      <button
        type="button"
        className="row-more"
        aria-label="More actions"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <Ellipsis size={16} aria-hidden="true" />
      </button>
      {open && (
        <div className="menu emenu" role="menu">
          {g.status === 'resolved' ? (
            <button
              type="button"
              role="menuitem"
              disabled={!!denied}
              title={denied || undefined}
              onClick={pick(() => props.onState('reopen'))}
            >
              <RotateCcw size={14} aria-hidden="true" />
              Reopen
            </button>
          ) : (
            <button
              type="button"
              role="menuitem"
              disabled={!!denied}
              title={denied || undefined}
              onClick={pick(() => props.onState('resolve'))}
            >
              <Check size={14} aria-hidden="true" />
              Resolve
              <kbd>R</kbd>
            </button>
          )}
          {g.status === 'muted' ? (
            <button
              type="button"
              role="menuitem"
              disabled={!!denied}
              title={denied || undefined}
              onClick={pick(() => props.onState('unmute'))}
            >
              <Bell size={14} aria-hidden="true" />
              Unmute
            </button>
          ) : (
            <>
              <div className="menu-label emenu-label">
                <BellOff size={14} aria-hidden="true" />
                Mute
              </div>
              {(
                [
                  ['1h', 'For 1 hour'],
                  ['24h', 'For 24 hours'],
                  ['worse', 'Until it gets worse'],
                  ['forever', 'Until I unmute'],
                ] as const
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  role="menuitem"
                  className="indent"
                  disabled={!!denied}
                  title={denied || undefined}
                  onClick={pick(() => props.onState('mute', mode))}
                >
                  {label}
                </button>
              ))}
            </>
          )}
          <div className="sep" />
          <button
            type="button"
            role="menuitem"
            onClick={pick(() => navigator.clipboard?.writeText(g.messages[0]?.text ?? g.fp))}
          >
            <Copy size={14} aria-hidden="true" />
            Copy error
          </button>
          <button type="button" role="menuitem" disabled title="Alerts come with the Alerts page">
            <Bell size={14} aria-hidden="true" />
            Alert when this recurs
          </button>
          <button type="button" role="menuitem" onClick={pick(() => go(jobHref(props.conn, props.queue, g.latest.id)))}>
            <FileText size={14} aria-hidden="true" />
            Open latest job
            <span className="menu-aside">#{g.latest.id}</span>
          </button>
          <div className="sep" />
          <button
            type="button"
            role="menuitem"
            className="danger-text"
            disabled={!!denied}
            title={denied || undefined}
            onClick={pick(props.onDelete)}
          >
            <Trash2 size={14} aria-hidden="true" />
            Delete {formatCount(g.count)} failed jobs
          </button>
        </div>
      )}
    </div>
  )
}
