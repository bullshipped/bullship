// The Flows page: parent jobs (FlowProducer or opts.parent) and the children they wait for, on
// every queue of the connection. A row opens into a waterfall of the flow's jobs on one time axis.
// Status filter (?fs=) and sort (?fsort=) live in the URL.
import { ChevronDown, ChevronRight, Copy, FileText, RotateCcw, TriangleAlert } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import type {
  FlowDetail,
  FlowNode,
  FlowStatus,
  FlowSummary,
  FlowsResponse,
  HealthTone,
  QueueListResponse,
} from '@bullship/shared'
import { verdictOf } from '@bullship/shared'
import { formatCount, formatSpan, post, shortId, usePolled } from './api.ts'
import { useDenied } from './auth.tsx'
import { Dot, Frame, NewRowsPill, PageSkeleton, RowMenu, Skeleton, useAutoUpdate, visibleName } from './components.tsx'
import { flowsHref, go, homeHref, jobHref, queueHref, withParams } from './router.ts'
import { wall } from './prefs.ts'

const enc = encodeURIComponent
const PAGE = 50
export const flowsPath = (conn: string, limit = PAGE, fs?: FlowStatus) =>
  `/c/${enc(conn)}/flows?limit=${limit}${fs ? `&fs=${fs}` : ''}`

const TONE: Record<FlowStatus, 'info' | 'warning' | 'danger' | 'success'> = {
  running: 'info',
  blocked: 'warning',
  failed: 'danger',
  completed: 'success',
}
const LABEL: Record<FlowStatus, string> = {
  running: 'Running',
  blocked: 'Blocked',
  failed: 'Failed',
  completed: 'Completed',
}

type Sort = 'newest' | 'attention' | 'longest' | 'most'
const SORT_LABEL: Record<Sort, string> = {
  newest: 'Newest',
  attention: 'Needs attention first',
  longest: 'Longest running',
  most: 'Most jobs',
}
const ATTENTION: Record<FlowStatus, number> = { blocked: 0, failed: 1, running: 2, completed: 3 }

const pad = (n: number) => String(n).padStart(2, '0')
function hms(ms: number) {
  const d = wall(ms)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}
/** 1.8 s, 11 s, 2 min 14 s, 1 h 5 min. */
function fdur(ms: number) {
  ms = Math.max(0, ms)
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)} s`
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s} s`
  if (s < 3600) return `${Math.floor(s / 60)} min ${s % 60} s`
  return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`
}
function addedSub(ms: number, now: number) {
  if (now - ms < 3_600_000) return `${Math.max(1, Math.round((now - ms) / 60_000))} min ago`
  if (wall(ms).toDateString() === wall(now).toDateString()) return 'today'
  return wall(ms).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })
}
const flowKey = (f: FlowSummary) => `${f.queue}\u0000${f.id}`
const durationOf = (f: FlowSummary, now: number) => (f.finishedOn ?? now) - f.timestamp

function sorted(flows: FlowSummary[], sort: Sort, now: number) {
  const out = [...flows]
  if (sort === 'attention') out.sort((a, b) => ATTENTION[a.status] - ATTENTION[b.status] || b.timestamp - a.timestamp)
  else if (sort === 'longest') out.sort((a, b) => durationOf(b, now) - durationOf(a, now))
  else if (sort === 'most') out.sort((a, b) => b.children.total - a.children.total)
  else out.sort((a, b) => b.timestamp - a.timestamp)
  return out
}

function useNow(ms: number) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms)
    return () => clearInterval(t)
  }, [ms])
  return now
}

function QueueLink({ conn, queue, tone }: { conn: string; queue: string; tone?: HealthTone }) {
  return (
    <a className="sc-queue one-line" href={queueHref(conn, queue)} onClick={(e) => e.stopPropagation()}>
      <Dot tone={tone ?? 'idle'} />
      <span className="mono">{visibleName(queue)}</span>
    </a>
  )
}

export function FlowsPage({ conn, connName, params }: { conn: string; connName: string; params: URLSearchParams }) {
  const fs = (['running', 'blocked', 'failed', 'completed'] as FlowStatus[]).find((s) => s === params.get('fs'))
  const sort = (Object.keys(SORT_LABEL) as Sort[]).includes(params.get('fsort') as Sort)
    ? (params.get('fsort') as Sort)
    : 'newest'
  const [limit, setLimit] = useState(PAGE)
  useEffect(() => setLimit(PAGE), [fs])
  const path = flowsPath(conn, limit, fs)
  const { data, dataPath, error, reload } = usePolled<FlowsResponse>(path, 10_000)
  const now = useNow(1_000)
  const [open, setOpen] = useState<Set<string>>(new Set())
  const [note, setNote] = useState<string>()
  const denied = useDenied('operator')
  const set = (changes: Record<string, string | undefined>) => go(flowsHref(conn, withParams(params, changes)), true)

  // The table shows a snapshot, like the Jobs tab: each refresh updates the flows already on
  // screen in place, and flows that appeared since wait behind the "N new flows" pill, so rows
  // never move under the reader. A flow is new when it isn't on screen, however old its parent:
  // a job becomes a parent when it adds a child, and a queue is read for flows after it is found.
  // A new filter or page size shows its first answer at once.
  const latest = dataPath === path ? data : undefined
  const [snap, setSnap] = useState<{ path: string; data: FlowsResponse }>()
  if (latest && snap?.path !== path) setSnap({ path, data: latest })
  const byKey = new Map((latest?.flows ?? []).map((f) => [flowKey(f), f]))
  const flows = (snap?.data.flows ?? []).map((f) => byKey.get(flowKey(f)) ?? f)
  const onScreen = new Set(flows.map(flowKey))
  const fresh = latest && snap?.path === path ? latest.flows.filter((f) => !onScreen.has(flowKey(f))).length : 0
  const insert = () => latest && setSnap({ path, data: latest })
  const [auto, setAuto] = useAutoUpdate()
  const [hovering, setHovering] = useState(false)
  useEffect(() => {
    if (auto && fresh > 0 && !hovering) insert()
  }, [auto, fresh, hovering])

  const queues = [...new Set(flows.flatMap((f) => f.queues))].slice(0, 100)
  const { data: health } = usePolled<QueueListResponse>(
    queues.length ? `/c/${enc(conn)}/queues?list=flat&pageSize=100&names=${enc(queues.map(enc).join(','))}` : null,
    10_000
  )
  const tones: Record<string, HealthTone | undefined> = Object.fromEntries(
    (health?.queues ?? []).map((q) => [q.name, verdictOf(q).tone])
  )

  const retry = async (queue: string, id: string) => {
    try {
      await post(`/c/${enc(conn)}/queues/${enc(queue)}/jobs/${enc(id)}/retry`)
      setNote(`Retried #${id} on ${visibleName(queue)}. Its parent goes on once it completes.`)
      reload()
    } catch (e) {
      setNote((e as Error).message)
    }
  }
  const toggle = (key: string) =>
    setOpen((o) => {
      const next = new Set(o)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })

  const counts = data?.counts
  const total = counts ? counts.running + counts.blocked + counts.failed + counts.completed : 0
  const byFailParent = flows.some((f) => f.status === 'failed' && f.culprit)

  return (
    <Frame
      crumbs={[
        <a key="c" href={homeHref(conn)}>
          {connName}
        </a>,
        <span key="f" className="here">
          Flows
        </span>,
      ]}
    >
      <div className="page queue gs">
        <header className="gs-head">
          <h1>Flows</h1>
          <span className="muted">
            Parent jobs and the children they wait for, on <b>{connName}</b>
          </span>
        </header>
        {error && !data && <div className="error">{error}</div>}
        {!data ? (
          !error && (
            <PageSkeleton
              stats={['In progress', 'Blocked', 'Failed, 24 h', 'Completed, 24 h']}
              bar
              columns={['Flow', 'Status', 'Children', 'Queues', 'Added', 'Duration', '']}
            />
          )
        ) : !total ? (
          <div className="card wk-empty">
            <span className="dot" />
            <div>
              <b>No flows on this connection yet.</b>
              <p className="muted">
                Flows appear when you add jobs with <code>FlowProducer</code> or <code>opts.parent</code>.
              </p>
            </div>
          </div>
        ) : (
          <div className="schedulers">
            <div className="card stats wk-stats">
              <div className="stat">
                <span className="stat-label">In progress</span>
                <span className="stat-value">{formatCount(counts!.running + counts!.blocked)}</span>
                <span className="stat-sub">parents not finished · {formatCount(data.liveChildren)} child jobs</span>
              </div>
              <div className="stat">
                <span className="stat-label">Blocked</span>
                <span className={counts!.blocked ? 'stat-value fl-amber' : 'stat-value'}>
                  {counts!.blocked ? formatCount(counts!.blocked) : 'None'}
                </span>
                <span className="stat-sub">
                  {data.latestBlocked ? (
                    <>
                      <span className="mono">{data.latestBlocked.name}</span>
                      {data.latestBlocked.failedAt
                        ? ` · child failed ${fdurAgo(now - data.latestBlocked.failedAt)}`
                        : ''}
                    </>
                  ) : (
                    'no parent waits on a failed child'
                  )}
                </span>
              </div>
              <div className="stat">
                <span className="stat-label">Failed, 24 h</span>
                <span className={data.failed24h ? 'stat-value danger' : 'stat-value'}>
                  {formatCount(data.failed24h)}
                </span>
                <span className="stat-sub">
                  {byFailParent ? 'a child failed with failParentOnFailure' : 'parents that failed'}
                </span>
              </div>
              <div className="stat">
                <span className="stat-label">Completed, 24 h</span>
                <span className="stat-value">{formatCount(data.completed24h)}</span>
                <span className="stat-sub">
                  {data.medianMs !== undefined ? `median ${fdur(data.medianMs)} from add to done` : 'none yet'}
                </span>
              </div>
            </div>

            <div className="gs-bar">
              <div className="gs-chips" role="group" aria-label="Status">
                <button type="button" aria-pressed={!fs} onClick={() => set({ fs: undefined })}>
                  All <span className="n">{formatCount(total)}</span>
                </button>
                {(['running', 'blocked', 'failed', 'completed'] as FlowStatus[]).map((s) => (
                  <button key={s} type="button" aria-pressed={fs === s} onClick={() => set({ fs: s })}>
                    <Dot tone={TONE[s]} />
                    {LABEL[s]} <span className="n">{formatCount(counts![s])}</span>
                  </button>
                ))}
              </div>
              <label className="sort-select">
                <span className="muted">Sort</span>
                <select
                  value={sort}
                  onChange={(e) => set({ fsort: e.target.value === 'newest' ? undefined : e.target.value })}
                  aria-label="Sort flows"
                >
                  {(Object.keys(SORT_LABEL) as Sort[]).map((s) => (
                    <option key={s} value={s}>
                      {SORT_LABEL[s]}
                    </option>
                  ))}
                </select>
                <ChevronDown size={14} aria-hidden="true" />
              </label>
            </div>
            {note && (
              <p className="caption" role="status">
                {note}
              </p>
            )}

            <div className="fl-list">
              <NewRowsPill
                fresh={fresh}
                label={`${formatCount(fresh)} new flow${fresh === 1 ? '' : 's'}`}
                noun="flow"
                auto={auto}
                setAuto={setAuto}
                held={hovering && 'your pointer is on the list'}
                onInsert={insert}
              />
              <table
                className="table sched-table fl-table"
                onPointerEnter={() => setHovering(true)}
                onPointerLeave={() => setHovering(false)}
              >
                <colgroup>
                  <col style={{ width: '20%' }} />
                  <col style={{ width: '9%' }} />
                  <col style={{ width: '19%' }} />
                  <col style={{ width: '22%' }} />
                  <col style={{ width: '9%' }} />
                  <col style={{ width: '9%' }} />
                  <col style={{ width: '12%' }} />
                </colgroup>
                <thead>
                  <tr>
                    <th>Flow</th>
                    <th>Status</th>
                    <th>Children</th>
                    <th>Queues</th>
                    <th>Added</th>
                    <th className="num">Duration</th>
                    <th>
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {sorted(flows, sort, now).flatMap((f) => {
                    const key = flowKey(f)
                    const isOpen = open.has(key)
                    const row = (
                      <tr
                        key={key}
                        className={isOpen ? 'sc-row open' : 'sc-row'}
                        aria-expanded={isOpen}
                        onClick={() => toggle(key)}
                      >
                        <td>
                          <div className="sc-id">
                            <ChevronRight size={14} className="sc-chev" aria-hidden="true" />
                            <div>
                              <div className="one-line">
                                <span className="mono">{f.name}</span>{' '}
                                <span className="faint" title={f.id}>
                                  #{shortId(f.id)}
                                </span>
                              </div>
                              <QueueLink conn={conn} queue={f.queue} tone={tones[f.queue]} />
                            </div>
                          </div>
                        </td>
                        <td>
                          <span className="pill" data-tone={TONE[f.status]}>
                            {LABEL[f.status]}
                          </span>
                        </td>
                        <td>
                          <ChildBar c={f.children} />
                        </td>
                        <td>
                          <div className="fl-queues">
                            {f.queues.slice(0, fitQueues(f.queues)).map((q) => (
                              <span key={q} className="fl-q">
                                <Dot tone={tones[q] ?? 'idle'} />
                                <span className="mono">{q}</span>
                              </span>
                            ))}
                            {f.queues.length > fitQueues(f.queues) && (
                              <span
                                className="faint"
                                title={f.queues.slice(fitQueues(f.queues)).map(visibleName).join(', ')}
                              >
                                +{f.queues.length - fitQueues(f.queues)}
                              </span>
                            )}
                          </div>
                        </td>
                        <td>
                          <div className="tnum">{hms(f.timestamp)}</div>
                          <div className="sc-sub">{addedSub(f.timestamp, now)}</div>
                        </td>
                        <td className="num tnum">{fdur(durationOf(f, now))}</td>
                        <td onClick={(e) => e.stopPropagation()}>
                          <div className="sc-actions">
                            {f.status === 'blocked' && f.culprit && (
                              <button
                                type="button"
                                className="sm"
                                disabled={!!denied}
                                title={denied || `Retry ${f.culprit.name} #${f.culprit.id}`}
                                onClick={() => void retry(f.culprit!.queue, f.culprit!.id)}
                              >
                                <RotateCcw size={14} aria-hidden="true" />
                                Retry child
                              </button>
                            )}
                            <RowMenu
                              items={[
                                {
                                  label: 'Open parent job',
                                  icon: <FileText size={14} aria-hidden="true" />,
                                  onClick: () => go(jobHref(conn, f.queue, f.id)),
                                },
                                {
                                  label: 'Copy parent ID',
                                  icon: <Copy size={14} aria-hidden="true" />,
                                  onClick: () => void navigator.clipboard?.writeText(f.id),
                                },
                              ]}
                            />
                          </div>
                        </td>
                      </tr>
                    )
                    if (!isOpen) return [row]
                    return [
                      row,
                      <tr key={`${key}-detail`} className="sc-detail fl-detail">
                        <td colSpan={7}>
                          <FlowSheet conn={conn} flow={f} now={now} denied={denied} retry={retry} />
                        </td>
                      </tr>,
                    ]
                  })}
                </tbody>
              </table>
            </div>
            {!flows.length && <p className="caption">No {fs ? LABEL[fs].toLowerCase() : ''} flows among those read.</p>}
            <div className="fl-foot">
              <p className="wk-foot">
                Every parent added with <code>FlowProducer</code> or <code>opts.parent</code>. Finished flows come from
                each queue's newest {formatCount(data.scanned)} completed and failed jobs.
                {data.unread > 0 &&
                  ` ${formatCount(data.unread)} queue${data.unread === 1 ? ' is' : 's are'} not read for flows yet; the next refreshes read them.`}
              </p>
              {data.more && (
                <button type="button" className="sm" onClick={() => setLimit((l) => l + PAGE)}>
                  Load {PAGE} more
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </Frame>
  )
}

const fdurAgo = (ms: number) => (ms < 60_000 ? 'just now' : `${formatSpan(Math.round(ms / 1000))} ago`)

function ChildBar({ c }: { c: FlowSummary['children'] }) {
  const parts: Array<[string, number]> = [
    ['done', c.done],
    ['run', c.running],
    ['fail', c.failed],
    ['wait', c.waiting],
  ]
  return (
    <div className="fl-kids">
      <div className="fl-kbar">
        {parts.map(([k, n]) => (n > 0 ? <i key={k} className={k} style={{ flexGrow: n }} /> : null))}
      </div>
      <div className="fl-ktext">
        {formatCount(c.done)} of {formatCount(c.total)} done
        {c.running > 0 && ` · ${formatCount(c.running)} running`}
        {c.failed > 0 && (
          <>
            {' · '}
            <span className="danger-text">{formatCount(c.failed)} failed</span>
          </>
        )}
      </div>
    </div>
  )
}

function FlowSheet(props: {
  conn: string
  flow: FlowSummary
  now: number
  denied: string | false
  retry: (queue: string, id: string) => Promise<void>
}) {
  const { conn, flow: f, now } = props
  const live = f.status === 'running' || f.status === 'blocked'
  const { data, error } = usePolled<FlowDetail>(`/c/${enc(conn)}/flows/${enc(f.queue)}/${enc(f.id)}`, live ? 5_000 : 0)
  const d = data?.flow ?? f
  const c = d.culprit
  return (
    <div className="fl-sheet">
      <div className="fl-facts">
        <span>
          <b>{formatCount(d.children.total + 1)}</b> jobs
        </span>
        <span>
          <b>{d.queues.length}</b> queue{d.queues.length === 1 ? '' : 's'}
        </span>
        <span>
          <b>{d.levels}</b> level{d.levels === 1 ? '' : 's'}
        </span>
        <span>
          Added <b className="mono">{hms(d.timestamp)}</b>
        </span>
        <span>
          {d.status === 'completed' ? 'Took' : d.status === 'failed' ? 'Failed after' : 'Running for'}{' '}
          <b>{fdur(durationOf(d, now))}</b>
        </span>
        {d.status === 'running' && d.pending > 0 && (
          <span>
            Parent runs when <b>{formatCount(d.pending)}</b> more finish
          </span>
        )}
      </div>
      {c && (d.status === 'blocked' || d.status === 'failed') && (
        <div className="fl-callout" data-tone={d.status === 'blocked' ? 'warning' : 'danger'}>
          <TriangleAlert size={18} aria-hidden="true" />
          <div>
            {d.status === 'blocked' ? (
              <>
                <p>
                  <b>Stuck since {c.finishedOn ? hms(c.finishedOn) : 'its child failed'}.</b> <code>{c.name}</code> #
                  {c.id} on <code>{visibleName(c.queue)}</code> failed after {c.attemptsMade} of {c.maxAttempts ?? 1}{' '}
                  attempts.
                </p>
                <p className="muted">
                  The parent <code>{c.parent.name}</code> #{shortId(c.parent.id)} waits for every child, so it stays in
                  waiting-children until this job is retried or removed. Set <code>failParentOnFailure</code> or{' '}
                  <code>ignoreDependencyOnFailure</code> on the child to avoid this.
                </p>
              </>
            ) : (
              <>
                <p>
                  <b>
                    {d.name} #{shortId(d.id)}{' '}
                    {d.rootState === 'failed' ? 'failed' : 'fails as soon as a worker takes it'} because a child failed.
                  </b>{' '}
                  <code>{c.name}</code> #{shortId(c.id)} on <code>{visibleName(c.queue)}</code> has{' '}
                  <code>failParentOnFailure</code>.
                </p>
                {c.reason && <p className="mono fl-reason">{c.reason}</p>}
              </>
            )}
          </div>
          <div className="fl-callout-actions">
            <a className="btn" href={jobHref(conn, c.queue, c.id)}>
              View job
            </a>
            <button
              type="button"
              className="primary"
              disabled={!!props.denied}
              title={
                props.denied ||
                (d.status === 'failed'
                  ? d.rootState === 'failed'
                    ? 'Runs the child again. BullMQ does not move a failed parent back to waiting.'
                    : 'Runs the child again. The parent still fails when a worker takes it.'
                  : undefined)
              }
              onClick={() => void props.retry(c.queue, c.id)}
            >
              <RotateCcw size={14} aria-hidden="true" />
              Retry child
            </button>
          </div>
        </div>
      )}
      {error && !data && <div className="error">{error}</div>}
      {data ? (
        <Waterfall conn={conn} detail={data} now={live ? now : data.now} />
      ) : (
        !error && (
          <div className="wf-skel" aria-busy="true" aria-label="Loading">
            {[72, 54, 64].map((w) => (
              <Skeleton key={w} width={`${w}%`} />
            ))}
          </div>
        )
      )}
    </div>
  )
}

const STEPS = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1200, 1800, 3600, 7200, 10800, 21600, 43200, 86400].map(
  (s) => s * 1000
)

function tickLabel(ms: number) {
  if (ms === 0) return '0'
  if (ms < 10_000 && ms % 1000) return `+${(ms / 1000).toFixed(1)} s`
  const s = Math.round(ms / 1000)
  if (s < 60) return `+${s} s`
  if (s < 3600) return s % 60 ? `+${Math.floor(s / 60)} min ${s % 60} s` : `+${s / 60} min`
  return s % 3600 ? `+${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min` : `+${s / 3600} h`
}

type Row =
  | { kind: 'node'; node: FlowNode; index: number; depth: number; parentRow: number }
  | { kind: 'group'; group: NonNullable<FlowNode['groups']>[number]; depth: number; parentRow: number }

const nodeTone = (s: FlowNode['state']) =>
  s === 'completed' ? 'success' : s === 'active' ? 'info' : s === 'failed' ? 'danger' : 'idle'

/**
 * Every job of the flow on one time axis from when the root was added: waiting as a faint line,
 * runs as bars, parents waiting for children hatched (amber when blocked), delayed jobs dashed,
 * and big fan-outs as one stacked row per job name.
 */
function Waterfall({ conn, detail, now }: { conn: string; detail: FlowDetail; now: number }) {
  const [all, setAll] = useState(false)
  const { flow, nodes } = detail
  const live = flow.status === 'running' || flow.status === 'blocked'
  const t0 = flow.timestamp
  // Siblings of a child with failParentOnFailure can finish after the parent failed.
  const end = Math.max(flow.finishedOn ?? now, ...nodes.map((n) => n.finishedOn ?? 0))
  const dur = Math.max(end - t0, 1000)
  const span = dur * 1.04
  const step = STEPS.find((s) => Math.floor(span / s) + 1 <= 6) ?? STEPS[STEPS.length - 1]
  const ticks: number[] = []
  for (let t = 0; t <= span; t += step) ticks.push(t)
  const x = (t: number) => Math.min(100, Math.max(0, ((t - t0) / span) * 100))
  const pct = (t: number) => `${x(t)}%`
  const width = (a: number, b: number) => `${Math.max(0, x(b) - x(a))}%`
  // A label after a bar end; near the right edge it sits inside the lane, against the end.
  const tagAt = (t: number) => (x(t) > 70 ? { right: `calc(${100 - x(t)}% + 6px)` } : { left: `calc(${pct(t)} + 6px)` })

  const rows: Row[] = []
  const rowOf: number[] = []
  nodes.forEach((n, i) => {
    rowOf[i] = rows.length
    rows.push({ kind: 'node', node: n, index: i, depth: n.depth, parentRow: n.parent < 0 ? -1 : rowOf[n.parent] })
    const me = rows.length - 1
    for (const g of n.groups ?? []) rows.push({ kind: 'group', group: g, depth: n.depth + 1, parentRow: me })
  })
  const isLast = rows.map((r, i) => !rows.some((o, j) => j > i && o.parentRow === r.parentRow))
  const hasKids = rows.map((_, i) => rows.some((o) => o.parentRow === i))
  const shown = rows.length > 60 && !all ? rows.slice(0, 50) : rows
  const blockedParent = flow.status === 'blocked' && flow.culprit ? flow.culprit.parent : undefined

  const guides = (i: number) => {
    const r = rows[i]
    const cols: ReactNode[] = []
    const chain: number[] = []
    for (let a = r.parentRow; a >= 0; a = rows[a].parentRow) chain.unshift(a)
    // chain[k] is the ancestor at depth k; the row's own line sits in column depth - 1.
    for (let k = 0; k < r.depth; k++) {
      const own = k === r.depth - 1
      const at = own ? i : chain[k + 1]
      const cls = own ? (isLast[i] ? 'g elbow last' : 'g elbow') : at !== undefined && !isLast[at] ? 'g line' : 'g'
      cols.push(<i key={k} className={cls} />)
    }
    return cols
  }

  const hover = (n: FlowNode) => (
    <div className="fl-hover">
      <b className="mono">{n.name}</b> <span className="faint">#{shortId(n.id)}</span>
      <div className="mono muted">{visibleName(n.queue)}</div>
      <dl>
        <dt>Waited</dt>
        <dd>{fdur((n.processedOn ?? now) - n.timestamp)}</dd>
        {n.processedOn && (
          <>
            <dt>{n.finishedOn ? 'Ran' : 'Running for'}</dt>
            <dd>{fdur((n.finishedOn ?? now) - n.processedOn)}</dd>
          </>
        )}
        <dt>Attempts</dt>
        <dd>
          {n.attemptsMade}
          {n.maxAttempts ? ` of ${n.maxAttempts}` : ''}
        </dd>
        {n.reason && (
          <>
            <dt>Error</dt>
            <dd className="danger-text">{n.reason}</dd>
          </>
        )}
      </dl>
    </div>
  )

  const lane = (r: Row, i: number) => {
    if (r.kind === 'group') {
      const g = r.group
      const a = g.start ?? t0
      const b = g.end && g.done + g.failed === g.count ? g.end : now
      const seg = (n: number, cls: string) => (n > 0 ? <i className={cls} style={{ flexGrow: n }} /> : null)
      return (
        <>
          <span className="fl-stack" style={{ left: pct(a), width: width(a, b) }}>
            {seg(g.done, 'done')}
            {seg(g.running, 'run')}
            {seg(g.failed, 'fail')}
            {seg(g.count - g.done - g.running - g.failed, 'wait')}
          </span>
          <span className="fl-tag" style={tagAt(b)}>
            {Math.floor((g.done / g.count) * 100)}% done
          </span>
        </>
      )
    }
    const n = r.node
    const parent = hasKids[i] || n.state === 'waiting-children'
    const runEnd = n.finishedOn ?? now
    const runClass = n.state === 'failed' ? 'fail' : n.state === 'active' ? 'run' : 'done'
    const parts: ReactNode[] = []
    if (parent) {
      const hatchEnd = n.state === 'waiting-children' ? now : (n.processedOn ?? n.finishedOn ?? now)
      const blocked = blockedParent && blockedParent.queue === n.queue && blockedParent.id === n.id
      parts.push(
        <span
          key="h"
          className={blocked ? 'fl-hatch blocked' : 'fl-hatch'}
          style={{ left: pct(n.timestamp), width: width(n.timestamp, hatchEnd) }}
        >
          {hover(n)}
        </span>
      )
      if (blocked && flow.culprit?.finishedOn)
        parts.push(
          <span key="bl" className="fl-tag blocked" style={tagAt(hatchEnd)}>
            blocked {fdur(now - flow.culprit.finishedOn)}
          </span>
        )
    } else if (n.state === 'delayed') {
      const at = n.timestamp + n.delay
      parts.push(<span key="d" className="fl-dash" style={{ left: pct(n.timestamp), width: width(n.timestamp, at) }} />)
      parts.push(
        <span key="dl" className="fl-tag" style={tagAt(at)}>
          runs at {hms(at)} →
        </span>
      )
    } else {
      const waitEnd = n.processedOn ?? (n.state === 'failed' || n.state === 'completed' ? n.finishedOn : now) ?? now
      parts.push(
        <span key="w" className="fl-wait" style={{ left: pct(n.timestamp), width: width(n.timestamp, waitEnd) }} />
      )
    }
    if (n.processedOn)
      parts.push(
        <span
          key="r"
          className={`fl-bar ${runClass}`}
          style={{ left: pct(n.processedOn), width: width(n.processedOn, runEnd) }}
        >
          {hover(n)}
        </span>
      )
    return parts
  }

  const durText = (r: Row, i: number) => {
    if (r.kind === 'group') return `${formatCount(r.group.done)}/${formatCount(r.group.count)}`
    const n = r.node
    if (hasKids[i] || n.state === 'waiting-children') return fdur((n.finishedOn ?? now) - n.timestamp)
    if (n.processedOn) return fdur((n.finishedOn ?? now) - n.processedOn)
    return '—'
  }

  return (
    <div className="fl-wf">
      <div className="fl-wf-head">
        <span>
          Timeline from <b className="mono">{hms(t0)}</b>
        </span>
        <span className="fl-legend">
          <span>
            <i className="done" />
            Ran
          </span>
          <span>
            <i className="run" />
            Running
          </span>
          <span>
            <i className="fail" />
            Failed
          </span>
          <span>
            <i className="hatch" />
            Waiting for children
          </span>
        </span>
      </div>
      <div className="fl-grid fl-cols">
        <span>Job</span>
        <span className="fl-axis">
          {ticks.map((t) =>
            // A tick next to "now" gives way to it.
            live && Math.abs(x(t0 + t) - x(now)) < 9 ? null : (
              <span key={t} style={{ left: pct(t0 + t) }}>
                {tickLabel(t)}
              </span>
            )
          )}
          {live && (
            <span className="now" style={{ left: pct(now) }}>
              now
            </span>
          )}
        </span>
        <span className="num">Duration</span>
      </div>
      <div className="fl-body">
        <div className="fl-lines" aria-hidden="true">
          {ticks.map((t) => (
            <i key={t} style={{ left: pct(t0 + t) }} />
          ))}
          {live && <i className="now" style={{ left: pct(now) }} />}
        </div>
        {shown.map((r, i) => (
          <div key={i} className="fl-grid fl-row">
            <span className="fl-tree">
              {guides(i)}
              {r.kind === 'node' ? (
                <>
                  <Dot tone={nodeTone(r.node.state)} />
                  <a className="mono fl-name" href={jobHref(conn, r.node.queue, r.node.id)}>
                    {r.node.name || '(removed)'}
                  </a>
                  <span className="faint" title={r.node.id}>
                    #{shortId(r.node.id)}
                  </span>
                  {i === 0 && <span className="fl-parent-tag">parent</span>}
                </>
              ) : (
                <>
                  <Dot
                    tone={
                      r.group.failed
                        ? 'danger'
                        : r.group.done === r.group.count
                          ? 'success'
                          : r.group.running
                            ? 'info'
                            : 'idle'
                    }
                  />
                  <GroupName conn={conn} group={r.group} />
                </>
              )}
            </span>
            <span className="fl-lane">{lane(r, i)}</span>
            <span className="num tnum muted">{durText(r, i)}</span>
          </div>
        ))}
      </div>
      {(rows.length > shown.length || detail.truncated) && (
        <div className="fl-more">
          {rows.length > shown.length ? (
            <button type="button" className="ghost sm" onClick={() => setAll(true)}>
              Show all {formatCount(rows.length)}
            </button>
          ) : (
            <span className="faint">Showing the first {formatCount(nodes.length)} jobs of this flow.</span>
          )}
        </div>
      )}
    </div>
  )
}

/** A fan-out group's label: its job when it is one, else how many jobs of which name in which queue. */
function GroupName({ conn, group: g }: { conn: string; group: NonNullable<FlowNode['groups']>[number] }) {
  if (g.id && g.queue)
    return (
      <>
        <a className="mono fl-name" href={jobHref(conn, g.queue, g.id)}>
          {g.name}
        </a>
        <span className="faint" title={g.id}>
          #{shortId(g.id)}
        </span>
      </>
    )
  if (!g.queue) return <span className="mono fl-name">{formatCount(g.count)} more, not read</span>
  return (
    <>
      <span className="mono fl-name">
        {formatCount(g.count)} × {g.name || 'jobs'}
      </span>
      <a className="faint mono" href={queueHref(conn, g.queue)}>
        {g.queue}
      </a>
    </>
  )
}

/** How many queue chips fit whole in the Queues column (mono names, about 30 characters), at least one. */
function fitQueues(queues: string[]): number {
  let chars = 0
  let n = 0
  for (const q of queues.slice(0, 2)) {
    chars += q.length + 4
    if (n > 0 && chars > 30) break
    n++
  }
  return n
}
