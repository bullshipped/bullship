// The Metrics page: every queue's history on the connection, compared with the range before. One
// throughput chart for all queues, then a sortable table (?sort=, ?dir=, ?search=, ?page=) whose
// default order puts the queue whose run time p95 grew most first. Each row opens that queue's
// History tab at the same range.
import { Search } from 'lucide-react'
import { useState } from 'react'
import {
  HISTORY_RANGES,
  HISTORY_SORTS,
  type ConnectionHistory,
  type HistoryRange,
  type HistorySort,
} from '@bullship/shared'
import { formatCount, usePolled } from './api.ts'
import { Frame, PageSkeleton, SortHeader, visibleName } from './components.tsx'
import { HistoryChart, ms, perMin } from './HistoryTab.tsx'
import { wall } from './prefs.ts'
import { go, homeHref, metricsHref, queueHref, withParams } from './router.ts'

const enc = encodeURIComponent
const PAGE_SIZE = 50
/** Direction a column sorts in on its first click: names A to Z, everything else worst first. */
const FIRST_DIR: Record<HistorySort, 'asc' | 'desc'> = {
  queue: 'asc',
  completed: 'desc',
  failed: 'desc',
  wait: 'desc',
  run: 'desc',
  change: 'desc',
  oldest: 'desc',
}

/** Run p95 change as \"+46%\", red once it is 25% slower. */
function Change({ v }: { v: number | null }) {
  if (v === null) return <span className="faint">—</span>
  if (Math.abs(v) < 0.05) return <span className="muted">±0%</span>
  const text = `${v > 0 ? '+' : '−'}${Math.round(Math.abs(v) * 100)}%`
  return <span className={v >= 0.25 ? 'bad' : v < 0 ? 'muted' : undefined}>{text}</span>
}

/** A row's run p95 per step on a baseline spanning the range, so a queue that only just started reads as
 * a line at the right end. Steps without jobs are gaps; a reading with no neighbour is a dot. */
function Trend({ values }: { values: Array<number | null> }) {
  const W = 120
  const H = 22
  const max = Math.max(1, ...values.map((v) => v ?? 0))
  const x = (i: number) => (i / Math.max(1, values.length - 1)) * (W - 4) + 2
  const y = (v: number) => H - 3 - (v / max) * (H - 6)
  let d = ''
  const dots: Array<[number, number]> = []
  values.forEach((v, i) => {
    if (v === null) return
    const prev = values[i - 1] ?? null
    const next = values[i + 1] ?? null
    if (prev === null && next === null) dots.push([x(i), y(v)])
    else d += `${prev === null ? 'M' : 'L'}${x(i).toFixed(1)} ${y(v).toFixed(1)}`
  })
  return (
    <svg className="mt-trend" width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden="true">
      <line className="base" x1={0} x2={W} y1={H - 0.5} y2={H - 0.5} />
      {d && <path d={d} />}
      {dots.map(([cx, cy]) => (
        <circle key={cx} cx={cx} cy={cy} r={1.75} />
      ))}
    </svg>
  )
}

export function MetricsPage({ conn, connName, params }: { conn: string; connName: string; params: URLSearchParams }) {
  const range = (Object.keys(HISTORY_RANGES) as HistoryRange[]).includes(params.get('range') as HistoryRange)
    ? (params.get('range') as HistoryRange)
    : '24h'
  const sort = (HISTORY_SORTS as readonly string[]).includes(params.get('sort') ?? '')
    ? (params.get('sort') as HistorySort)
    : 'change'
  const dir = params.get('dir') === 'asc' ? 'asc' : params.get('dir') === 'desc' ? 'desc' : FIRST_DIR[sort]
  const search = params.get('search') ?? ''
  const page = Math.max(1, Number(params.get('page')) || 1)
  const set = (changes: Record<string, string | number | undefined>) =>
    go(metricsHref(conn, withParams(params, changes)), true)

  const qs = new URLSearchParams({ range, sort, dir, page: String(page), pageSize: String(PAGE_SIZE) })
  if (search) qs.set('search', search)
  const {
    data: h,
    error,
    status,
  } = usePolled<ConnectionHistory>(`/c/${enc(conn)}/history?${qs}`, range === '1h' ? 15_000 : 60_000)
  const [hover, setHover] = useState<number | null>(null)
  const label = HISTORY_RANGES[range].label
  const pages = h ? Math.max(1, Math.ceil(h.total / h.pageSize)) : 1
  const finished = h ? h.completed + h.failed : 0

  return (
    <Frame
      crumbs={[
        <a key="c" href={homeHref(conn)}>
          {connName}
        </a>,
        <span key="m" className="here">
          Metrics
        </span>,
      ]}
    >
      <div className="page queue metrics">
        <header className="gs-head">
          <h1>Metrics</h1>
          <span className="muted">
            Every queue on <b>{connName}</b>, compared with the {label} before
          </span>
        </header>
        {status === 404 && /history is off/i.test(error ?? '') ? (
          <p className="caption history-off">
            Metrics history is off on this server. Set <code>BULLSHIP_HISTORY_DAYS</code> to a number of days (1 to 90)
            and restart Bullship.
          </p>
        ) : !h ? (
          error ? (
            <div className="error">{error}</div>
          ) : (
            <PageSkeleton rows={8} columns={['Queue', 'Finished', 'Failed', 'Wait p95', 'Run p95', 'Change', '']} />
          )
        ) : (
          <>
            <div className="toolbar">
              <div className="seg" role="group" aria-label="Range">
                {(h.ranges.includes(range) ? h.ranges : [...h.ranges, range]).map((r) => (
                  <button
                    key={r}
                    type="button"
                    aria-pressed={r === range}
                    onClick={() => set({ range: r === '24h' ? undefined : r, page: undefined })}
                  >
                    {HISTORY_RANGES[r].label}
                  </button>
                ))}
              </div>
              <span className="caption">
                {h.since && h.since > h.start
                  ? `Recording since ${wall(h.since).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })}.`
                  : !h.since
                    ? 'Bullship reads every queue every 15 seconds. The page fills in from now.'
                    : ''}
              </span>
              <label className="search-input mt-search">
                <Search size={14} aria-hidden="true" />
                <input
                  placeholder="Filter by name"
                  aria-label="Filter queues by name"
                  value={search}
                  onChange={(e) => set({ search: e.target.value || undefined, page: undefined })}
                />
              </label>
            </div>

            <div className="card">
              <div className="chart-head">
                <span>
                  Jobs per minute, all queues · {formatCount(finished)} finished
                  {h.failed ? (
                    <span className={h.failed / finished >= 0.05 ? 'bad' : 'muted'}>
                      {' '}
                      · {formatCount(h.failed)} failed
                    </span>
                  ) : null}
                </span>
                <span className="legend">
                  <span>
                    <i className="completed" />
                    Completed
                  </span>
                  <span>
                    <i className="failed" />
                    Failed
                  </span>
                  <span>
                    <i className="gap" />
                    Not recorded
                  </span>
                </span>
              </div>
              <div className="chart-body">
                <HistoryChart
                  h={h}
                  hover={hover}
                  setHover={setHover}
                  label={`Jobs per minute on every queue over ${label}`}
                  format={perMin}
                  lines={[
                    {
                      values: h.completedPerMin.map((c, i) => (c === null ? null : c + (h.failedPerMin[i] ?? 0))),
                      kind: 'area',
                    },
                    { values: h.failedPerMin, kind: 'failed' },
                  ]}
                  readout={(i) =>
                    h.completedPerMin[i] === null
                      ? 'not recorded'
                      : `${perMin(h.completedPerMin[i]!)} completed, ${perMin(h.failedPerMin[i] ?? 0)} failed a minute`
                  }
                />
              </div>
            </div>

            <div className="qtable mt-table" aria-label="Queues">
              <div className="qrow mt-row head">
                {(
                  [
                    ['queue', 'Queue'],
                    ['completed', 'Finished', true],
                    ['failed', 'Failed', true, 'Sorted by failure rate'],
                    ['wait', 'Wait p95', true, 'From ready to a worker starting it'],
                    ['run', 'Run p95', true, "A worker's last attempt, start to finish"],
                    [
                      'change',
                      `vs ${label} before`,
                      true,
                      `Run p95 against the ${label} before; needs 20 jobs in each`,
                    ],
                    ['oldest', 'Oldest waiting', true, 'The longest any job waited in the range'],
                  ] as Array<[HistorySort, string, boolean?, string?]>
                ).map(([column, text, numeric, title]) => (
                  <SortHeader
                    key={column}
                    column={column}
                    label={text}
                    numeric={numeric}
                    title={title}
                    sort={sort}
                    dir={dir}
                    firstDir={FIRST_DIR[column]}
                    onSort={(c, d) =>
                      set({
                        sort: c === 'change' ? undefined : c,
                        dir: d === FIRST_DIR[c] ? undefined : d,
                        page: undefined,
                      })
                    }
                  />
                ))}
                <span className="sorth" title="Run p95 over the range">
                  Run p95 trend
                </span>
              </div>
              {h.queues.map((q) => {
                const done = q.completed + q.failed
                const rate = done ? q.failed / done : 0
                return (
                  <a
                    key={q.queue}
                    className="qrow mt-row"
                    href={queueHref(conn, q.queue, { view: 'history', ...(range !== '24h' && { range }) })}
                  >
                    <span className="mono name">{visibleName(q.queue)}</span>
                    <span className="num">{formatCount(done)}</span>
                    <span className={`num${rate >= 0.05 ? ' bad' : q.failed ? '' : ' faint'}`}>
                      {q.failed ? `${formatCount(q.failed)} (${(rate * 100).toFixed(rate < 0.1 ? 1 : 0)}%)` : '0'}
                    </span>
                    <span className="num">{q.wait ? ms(q.wait.p95) : <span className="faint">—</span>}</span>
                    <span className="num">{q.run ? ms(q.run.p95) : <span className="faint">—</span>}</span>
                    <span className="num">
                      <Change v={q.runChange} />
                    </span>
                    <span className={`num${(q.oldestMaxMs ?? 0) >= 10 * 60_000 ? ' bad' : ''}`}>
                      {q.oldestMaxMs ? ms(q.oldestMaxMs) : <span className="faint">—</span>}
                    </span>
                    <Trend values={q.runP95} />
                  </a>
                )
              })}
              {h.queues.length === 0 && (
                <p className="caption empty">
                  {search ? `No queue matches \u201c${search}\u201d.` : `No queue finished a job in the last ${label}.`}
                </p>
              )}
            </div>
            {pages > 1 && (
              <div className="toolbar mt-pager">
                <span className="caption">
                  {formatCount((h.page - 1) * h.pageSize + 1)}–{formatCount(Math.min(h.total, h.page * h.pageSize))} of{' '}
                  {formatCount(h.total)} queues
                </span>
                <button type="button" disabled={h.page <= 1} onClick={() => set({ page: h.page - 1 || undefined })}>
                  Previous
                </button>
                <button type="button" disabled={h.page >= pages} onClick={() => set({ page: h.page + 1 })}>
                  Next
                </button>
              </div>
            )}
            <p className="wk-foot">
              Only queues that finished a job or had jobs waiting in the range are listed. A change shows once both
              ranges have at least 20 jobs, so a handful of slow jobs never tops the list.
            </p>
          </>
        )}
      </div>
    </Frame>
  )
}
