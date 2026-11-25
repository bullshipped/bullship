import { Pause, Play, RotateCcw, Search, ArrowRight } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { QueueDetail, QueueErrorsResponse, QueueListResponse, QueueSort, QueueSummary, SortDir } from '../../src/shared/types.ts'
import { QUEUE_SORTS } from '../../src/shared/types.ts'
import { formatCount, post, usePolled } from './api.ts'
import { Action, Dot, Frame, Pager, Pill, Skeleton, SortHeader, Sparkline, Status, StepChart, useConfirm } from './components.tsx'
import { go, homeHref, isTyping, jobHref, queueHref, withParams } from './router.ts'

const enc = encodeURIComponent
const PAGE_SIZE = 50
/** Direction a column sorts in on its first click: names A to Z, health worst first, counts largest first. */
const FIRST_DIR: Record<QueueSort, SortDir> = {
  name: 'asc',
  health: 'asc',
  waiting: 'desc',
  active: 'desc',
  completed: 'desc',
  failed: 'desc',
  workers: 'desc',
  throughput: 'desc',
}
const COMPLETED_HELP =
  'Jobs completed in the last 24 hours, from BullMQ worker metrics. Redis itself keeps only the newest completed jobs (removeOnComplete), so its count is shown in the inspector as \u201ckept\u201d.'

/**
 * Home: every queue in one dense table, unhealthy first, with an inspector beside it.
 * Selection, filter, sort and page are all in the URL (?sel=&search=&sort=&dir=&page=).
 */
export function HomePage({ conn, connName, host, params }: { conn: string; connName: string; host?: string; params: URLSearchParams }) {
  const search = params.get('search') ?? ''
  const sortParam = params.get('sort') as QueueSort | null
  const sort: QueueSort = sortParam && (QUEUE_SORTS as readonly string[]).includes(sortParam) ? sortParam : 'health'
  const dir: SortDir = params.get('dir') === 'desc' || params.get('dir') === 'asc' ? (params.get('dir') as SortDir) : FIRST_DIR[sort]
  const page = Math.max(1, Number(params.get('page')) || 1)
  const sel = params.get('sel')
  const set = (changes: Record<string, string | number | undefined | null>, replace = true) =>
    go(homeHref(conn, withParams(params, changes)), replace)

  const { data, error } = usePolled<QueueListResponse>(
    `/c/${enc(conn)}/queues?page=${page}&pageSize=${PAGE_SIZE}&sort=${sort}&dir=${dir}&search=${enc(search)}`,
    3_000
  )
  // Live refreshes keep rows in place under the pointer; a sort, filter or page the user picks applies at once.
  const rows = useStableOrder(data?.queues, `${sort}:${dir}:${search}:${page}`)
  const selected = rows.find((q) => q.name === sel) ?? null

  // Select the first (least healthy) queue when nothing valid is selected.
  useEffect(() => {
    if (rows.length && !selected) set({ sel: rows[0].name })
  }, [rows.length, selected === null])

  // j/k and arrows move the selection; Enter opens the selected queue.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isTyping(e) || e.metaKey || e.ctrlKey || e.altKey || document.querySelector('.overlay')) return
      const i = rows.findIndex((q) => q.name === sel)
      if (e.key === 'j' || e.key === 'ArrowDown' || e.key === 'k' || e.key === 'ArrowUp') {
        e.preventDefault()
        const step = e.key === 'j' || e.key === 'ArrowDown' ? 1 : -1
        const next = rows[Math.max(0, Math.min(rows.length - 1, i + step))]
        if (next) {
          set({ sel: next.name })
          document.querySelector<HTMLElement>(`[data-queue="${CSS.escape(next.name)}"]`)?.focus()
        }
      } else if (e.key === 'Enter' && sel && i >= 0) {
        go(queueHref(conn, sel))
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [rows, sel, conn, params])

  const pages = data ? Math.max(1, Math.ceil(data.total / PAGE_SIZE)) : 1
  return (
    <Frame
      crumbs={[connName, <span key="q" className="here">Queues</span>]}
      aside={selected ? <Inspector key={selected.name} conn={conn} summary={selected} /> : <p className="caption insp-sec">Select a queue.</p>}
    >
      <div className="page">
        <header className="page-head">
          <div>
            <h1>Queues</h1>
            <p className="subtitle">
              {data
                ? `${formatCount(data.total)} queue${data.total === 1 ? '' : 's'}${host ? ` on ${host}` : ''}, ${data.overall.attention ? `${formatCount(data.overall.attention)} need${data.overall.attention === 1 ? 's' : ''} attention` : 'all healthy'}`
                : '\u00a0'}
            </p>
          </div>
        </header>
        <div className="toolbar">
          <span className="spacer" />
          <label className="search-input">
            <Search size={14} aria-hidden="true" />
            <input placeholder="Filter by name" aria-label="Filter queues by name" value={search} onChange={(e) => set({ search: e.target.value, page: undefined })} />
          </label>
        </div>
        {error && <div className="error">{error}</div>}
        {data?.truncated && <div className="notice">Showing the first {formatCount(data.total)} queues found.</div>}
        {data && <Overview data={data} />}
        <div className="qtable" role="listbox" aria-label="Queues">
          <div className="qrow head">
            {(
              [
                ['name', 'Queue'],
                ['health', 'Status'],
                ['waiting', 'Waiting', true],
                ['active', 'Active', true],
                ['completed', 'Done 24 h', true, COMPLETED_HELP],
                ['failed', 'Failed', true, 'Failed jobs kept in Redis'],
                ['workers', 'Workers', true],
                ['throughput', 'Last 30 min', false, 'Jobs finished per minute in the last 30 minutes'],
              ] as Array<[QueueSort, string, boolean?, string?]>
            ).map(([column, label, numeric, title]) => (
              <SortHeader
                key={column}
                column={column}
                label={label}
                numeric={numeric}
                title={title}
                sort={sort}
                dir={dir}
                firstDir={FIRST_DIR[column]}
                onSort={(c, d) => set({ sort: c === 'health' && d === 'asc' ? undefined : c, dir: c === 'health' && d === 'asc' ? undefined : d, page: undefined })}
              />
            ))}
          </div>
          {!data &&
            Array.from({ length: 6 }, (_, i) => (
              <div key={i} className="qrow">
                <Skeleton width="60%" />
                <Skeleton width="50%" />
                <Skeleton />
                <Skeleton />
                <Skeleton />
                <Skeleton />
              </div>
            ))}
          {rows.map((q) => {
            const waiting = q.counts.waiting + q.counts.prioritized
            return (
              <button
                key={q.name}
                data-queue={q.name}
                className="qrow"
                role="option"
                aria-selected={q.name === sel}
                onClick={() => set({ sel: q.name })}
                onDoubleClick={() => go(queueHref(conn, q.name))}
              >
                <span className="qname">
                  <Dot tone={q.health.tone} />
                  <span className="truncate">{q.name}</span>
                </span>
                <span className="truncate">
                  <Pill health={q.health} />
                </span>
                <Num n={waiting} />
                <Num n={q.counts.active} />
                {q.day ? <Num n={q.day.completed} /> : <span className="num zero" title="No worker metrics for this queue">—</span>}
                <Num n={q.counts.failed} danger={q.counts.failed > 0} />
                {q.workers === null ? <span className="num zero" title="This Redis server does not allow CLIENT LIST">—</span> : <Num n={q.workers} danger={q.workers === 0 && waiting > 0} />}
                <Sparkline spark={q.spark} />
              </button>
            )
          })}
          {data && rows.length === 0 && (
            <p className="caption empty">{search ? `No queue matches \u201c${search}\u201d.` : 'No BullMQ queues found under this prefix.'}</p>
          )}
        </div>
        {pages > 1 && <Pager page={page} pages={pages} setPage={(p) => set({ page: p === 1 ? undefined : p }, false)} />}
        <p className="caption hint">
          Click a column to sort. Done 24 h counts completions from worker metrics; Redis keeps fewer completed jobs (removeOnComplete). <kbd>j</kbd> <kbd>k</kbd> move between queues, <kbd>Enter</kbd> opens one.
        </p>
      </div>
    </Frame>
  )
}

/** A count cell: red when it signals a problem, otherwise faint at zero. */
function Num({ n, danger }: { n: number; danger?: boolean }) {
  return <span className={`num${danger ? ' danger-text' : n === 0 ? ' zero' : ''}`}>{formatCount(n)}</span>
}

const total = (xs: number[]) => xs.reduce((a, b) => a + b, 0)

/** Stat strip and the stepped jobs-per-minute chart, over every queue on the connection. */
function Overview({ data }: { data: QueueListResponse }) {
  const { totals, overall } = data
  const tp = overall.throughput
  const finished = tp ? total(tp.completed) + total(tp.failed) : 0
  const failed30 = tp ? total(tp.failed) : 0
  return (
    <section className="card overview" aria-label="Overview">
      <div className="stats">
        <Stat label="Waiting" value={formatCount(totals.waiting + totals.prioritized)} sub={`across ${formatCount(data.total)} queue${data.total === 1 ? '' : 's'}`} />
        <Stat label="Failed" value={formatCount(totals.failed)} sub={tp ? `${formatCount(failed30)} in the last 30 min` : 'kept in Redis'} />
        <Stat
          label="Throughput"
          value={tp ? <>{formatCount(Math.round(finished / tp.completed.length))}<span className="unit">/min</span></> : '—'}
          sub={tp ? 'average, last 30 min' : 'enable worker metrics'}
        />
        <Stat
          label="Workers"
          value={overall.workers === null ? '—' : formatCount(overall.workers)}
          sub={
            overall.workers === null
              ? 'CLIENT LIST not allowed'
              : overall.queuesWithoutWorkers
                ? `${formatCount(overall.queuesWithoutWorkers)} queue${overall.queuesWithoutWorkers === 1 ? ' has' : 's have'} jobs and none`
                : 'every queue with jobs has one'
          }
        />
      </div>
      <div className="chart-head">
        <span>Jobs per minute, last 30 min</span>
        <span className="legend">
          <span><i className="completed" />Completed</span>
          <span><i className="failed" />Failed</span>
        </span>
      </div>
      <div className="chart-body">
        {tp ? <StepChart series={tp} /> : <p className="caption">No throughput data. BullMQ records it when workers run with the metrics option.</p>}
      </div>
    </section>
  )
}

function Stat({ label, value, sub }: { label: string; value: ReactNode; sub: string }) {
  return (
    <div className="stat">
      <span className="stat-label">{label}</span>
      <span className="stat-value">{value}</span>
      <span className="stat-sub">{sub}</span>
    </div>
  )
}

/**
 * Keeps the previous row order while the pointer is over the table, so a 3-second refresh
 * never moves the row you are about to click. New rows are appended; gone rows dropped.
 */
function useStableOrder(queues: QueueSummary[] | undefined, orderKey: string): QueueSummary[] {
  const hovering = useRef(false)
  const order = useRef<string[]>([])
  const lastKey = useRef(orderKey)
  // The response for a new sort arrives after the click; wait for data newer than the click.
  const staleData = useRef<QueueSummary[] | undefined>(undefined)
  const pending = useRef(false)
  useEffect(() => {
    const table = () => document.querySelector('.qtable')
    const enter = (e: MouseEvent) => {
      hovering.current = !!table()?.contains(e.target as Node)
    }
    window.addEventListener('mouseover', enter)
    return () => window.removeEventListener('mouseover', enter)
  }, [])
  if (!queues) return []
  if (lastKey.current !== orderKey) {
    lastKey.current = orderKey
    staleData.current = queues
    pending.current = true
  }
  const userChanged = pending.current && queues !== staleData.current
  if (userChanged) pending.current = false
  if (!hovering.current || userChanged) {
    order.current = queues.map((q) => q.name)
    return queues
  }
  const byName = new Map(queues.map((q) => [q.name, q]))
  const kept = order.current.filter((n) => byName.has(n))
  const added = queues.map((q) => q.name).filter((n) => !kept.includes(n))
  order.current = [...kept, ...added]
  return order.current.map((n) => byName.get(n)!)
}

function Inspector({ conn, summary }: { conn: string; summary: QueueSummary }) {
  const base = `/c/${enc(conn)}/queues/${enc(summary.name)}`
  const { data: detail, reload } = usePolled<QueueDetail>(base, 3_000)
  const { data: errors, reload: reloadErrors } = usePolled<QueueErrorsResponse>(`${base}/errors`, 10_000)
  const [confirmDialog, ask] = useConfirm()
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<string>()
  const q = detail ?? summary
  const failed = q.counts.failed

  const run = async (path: string, done: string) => {
    setBusy(true)
    try {
      await post(path)
      setNote(done)
      reload()
      reloadErrors()
    } catch (e) {
      setNote((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const retryFailed = async () => {
    const ok = await ask({
      title: `Retry ${formatCount(failed)} failed jobs?`,
      body: (
        <p>
          Moves every failed job in <code>{q.name}</code> back to waiting. Jobs that partly ran before failing will run again.
        </p>
      ),
      confirmLabel: `Retry ${formatCount(failed)} jobs`,
    })
    if (ok) run(`${base}/bulk/retry?state=failed`, `Moved ${formatCount(failed)} jobs from failed back to waiting.`)
  }

  const togglePause = async () => {
    if (q.isPaused) return run(`${base}/resume`, `Resumed ${q.name}.`)
    const waiting = q.counts.waiting + q.counts.prioritized
    const ok = await ask({
      title: `Pause ${q.name}?`,
      body: (
        <p>
          Workers finish {formatCount(q.counts.active)} active jobs and take no new ones. {formatCount(waiting)} waiting jobs stay queued.
        </p>
      ),
      confirmLabel: 'Pause queue',
    })
    if (ok) run(`${base}/pause`, `Paused ${q.name}. Workers finish active jobs and take no new ones.`)
  }

  const cleanFailed = async () => {
    const ok = await ask({
      title: `Delete failed jobs in ${q.name}?`,
      body: <p>Permanently deletes up to 1,000 failed jobs. This cannot be undone.</p>,
      confirmLabel: 'Delete failed jobs',
      typeToConfirm: q.name,
      danger: true,
    })
    if (ok) run(`${base}/bulk/clean?state=failed`, `Deleted failed jobs in ${q.name}.`)
  }

  const rate = q.recent ? Math.round((q.recent.completed + q.recent.failed) / 30) : null
  return (
    <>
      {confirmDialog}
      <section className="insp-sec">
        <div className="insp-head">
          <a className="qname title truncate" href={queueHref(conn, q.name)}>
            {q.name}
          </a>
          <a className="btn" href={queueHref(conn, q.name)}>
            Open queue <ArrowRight size={14} aria-hidden="true" />
          </a>
        </div>
        <Status health={q.health} />
        <div className="actions">
          <Action variant="primary" busy={busy} onClick={retryFailed} disabledReason={failed === 0 && 'No failed jobs to retry'}>
            <RotateCcw size={14} aria-hidden="true" />
            Retry {failed ? formatCount(failed) : ''} failed
          </Action>
          <Action busy={busy} onClick={togglePause}>
            {q.isPaused ? <Play size={14} aria-hidden="true" /> : <Pause size={14} aria-hidden="true" />}
            {q.isPaused ? 'Resume' : 'Pause'}
          </Action>
        </div>
        {note && (
          <p className="caption" role="status">
            {note}
          </p>
        )}
      </section>
      <section className="insp-sec">
        <dl className="stat-grid">
          <InspStat label="Waiting" value={formatCount(q.counts.waiting + q.counts.prioritized)} />
          <InspStat label="Active" value={formatCount(q.counts.active)} />
          <InspStat label="Failed" value={formatCount(failed)} danger={failed > 0} />
          <InspStat label="Delayed" value={formatCount(q.counts.delayed)} />
          <InspStat label="Workers" value={q.workers === null ? '—' : formatCount(q.workers)} title={q.workers === null ? 'This Redis server does not allow CLIENT LIST' : undefined} />
          <InspStat label="Rate" value={rate === null ? '—' : <>{formatCount(rate)}<span className="unit">/min</span></>} title="Finished jobs per minute, last 30 min" />
          <InspStat label="Completed" value={formatCount(q.counts.completed)} title="Completed jobs Redis still keeps; BullMQ deletes older ones per removeOnComplete" />
          <InspStat label="Done 24 h" value={q.day ? formatCount(q.day.completed) : '—'} title="Completions in the last 24 hours, from BullMQ worker metrics" />
        </dl>
      </section>
      <section className="insp-sec">
        <div className="sec-head">
          <h2>Throughput, last 30 min</h2>
          <span className="caption">completed / failed</span>
        </div>
        {q.recent ? (
          <Sparkline spark={detail?.spark ?? summary.spark} width={300} height={48} fill />
        ) : (
          <p className="caption">No throughput data. Enable BullMQ worker metrics to see the last 30 minutes.</p>
        )}
      </section>
      <section className="insp-sec">
        <div className="sec-head">
          <h2>Top errors</h2>
          {errors && errors.sampled > 0 && <span className="caption">newest {formatCount(errors.sampled)} failed</span>}
        </div>
        {!errors && <Skeleton />}
        {errors?.groups.length === 0 && <span className="caption">No failed jobs.</span>}
        <div className="error-list">
          {errors?.groups.slice(0, 5).map((g) => (
            <a key={g.signature} className="error-line" href={jobHref(conn, q.name, g.latestJobId)} title={g.signature}>
              <code className="truncate">{g.signature}</code>
              <span className="num danger-text">{formatCount(g.count)}</span>
            </a>
          ))}
        </div>
      </section>
      <section className="insp-sec">
        <Action busy={busy} onClick={cleanFailed} disabledReason={failed === 0 && 'No failed jobs to delete'}>
          Delete failed jobs…
        </Action>
      </section>
    </>
  )
}

function InspStat({ label, value, danger, title }: { label: string; value: ReactNode; danger?: boolean; title?: string }) {
  return (
    <div title={title}>
      <dt>{label}</dt>
      <dd className={danger ? 'danger-text' : undefined}>{value}</dd>
    </div>
  )
}
