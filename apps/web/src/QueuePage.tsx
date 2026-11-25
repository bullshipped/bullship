// A queue's jobs: tabs (All, Waiting, Active, Delayed, Completed, Failed), a filter, and a
// table sorted by its headers. Tab, sort, direction, filter and page live in the URL
// (?tab=&sort=&dir=&q=&start=). Sorting and filtering run in Redis; see QueueService.jobs.
import { Pause, Pin, PinOff, Play, RotateCcw, Search } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { JobListResponse, JobSort, JobState, JobSummary, JobTab, QueueDetail, SortDir } from '@bullship/shared'
import { JOB_SORTS, JOB_TABS } from '@bullship/shared'
import { api, formatCount, formatTime, post, usePolled } from './api.ts'
import { Action, Dot, Frame, Pager, SortHeader, useConfirm } from './components.tsx'
import { usePins } from './pins.ts'
import { QueueHealth } from './QueueHealth.tsx'
import { SchedulersSection, WorkersSection } from './sections.tsx'
import { go, homeHref, isTyping, jobHref, queueHref, withParams } from './router.ts'

const enc = encodeURIComponent
const PAGE_SIZE = 50
const TAB_LABEL: Record<JobTab, string> = {
  all: 'All',
  waiting: 'Waiting',
  active: 'Active',
  delayed: 'Delayed',
  completed: 'Completed',
  failed: 'Failed',
}
/** The single BullMQ state bulk actions apply to on each tab. */
const TAB_STATE: Partial<Record<JobTab, JobState>> = { waiting: 'waiting', delayed: 'delayed', completed: 'completed', failed: 'failed' }
const FIRST_DIR: Record<JobSort, SortDir> = {
  id: 'desc',
  name: 'asc',
  state: 'asc',
  added: 'desc',
  finished: 'desc',
  duration: 'desc',
  attempts: 'desc',
  priority: 'desc',
}
const COLUMNS: Array<[JobSort, string, boolean?]> = [
  ['id', 'Job'],
  ['name', 'Name'],
  ['state', 'State'],
  ['added', 'Added'],
  ['finished', 'Finished'],
  ['duration', 'Duration', true],
  ['attempts', 'Attempts', true],
  ['priority', 'Priority', true],
]
const STATE_TONE: Partial<Record<JobState, 'danger' | 'success' | 'info'>> = { failed: 'danger', completed: 'success', active: 'info' }

function clock(ms?: number) {
  if (!ms) return ''
  const d = new Date(ms)
  const sameDay = d.toDateString() === new Date().toDateString()
  return sameDay ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : d.toLocaleDateString([], { month: 'short', day: 'numeric' })
}

function duration(ms: number) {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)} s`
  return `${(ms / 60_000).toFixed(1)} min`
}

/** "data:text" searches inside job data; anything else matches the job id or name. */
function parseFilter(q: string) {
  return q.startsWith('data:') ? { name: '', data: q.slice(5) } : { name: q, data: '' }
}

export function QueuePage({ conn, connName, queue, params }: { conn: string; connName: string; queue: string; params: URLSearchParams }) {
  const tab = (params.get('tab') as JobTab) in JOB_TABS ? (params.get('tab') as JobTab) : 'all'
  const sortParam = params.get('sort') as JobSort | null
  const sort = sortParam && (JOB_SORTS as readonly string[]).includes(sortParam) ? sortParam : null
  const dir: SortDir = params.get('dir') === 'asc' ? 'asc' : params.get('dir') === 'desc' ? 'desc' : sort ? FIRST_DIR[sort] : 'desc'
  const start = Math.max(0, Number(params.get('start')) || 0)
  const q = params.get('q') ?? ''
  const set = (changes: Record<string, string | number | undefined | null>, replace = true) =>
    go(queueHref(conn, queue, withParams(params, changes)), replace)

  const base = `/c/${enc(conn)}/queues/${enc(queue)}`
  const { data: detail, error, reload } = usePolled<QueueDetail>(base, 3_000)
  const filter = parseFilter(q)
  const listPath = `${base}/jobs?tab=${tab}&pageSize=${PAGE_SIZE}&start=${start}${sort ? `&sort=${sort}&dir=${dir}` : ''}${filter.name ? `&name=${enc(filter.name)}` : ''}${filter.data ? `&data=${enc(filter.data)}` : ''}`
  const { data: list, error: listError } = usePolled<JobListResponse>(listPath, 3_000)

  // A filter scans the tab in chunks; "Load more" appends further chunks.
  const [more, setMore] = useState<{ jobs: JobSummary[]; nextCursor: number | null; scanned: number } | null>(null)
  useEffect(() => setMore(null), [listPath])
  const loadMore = async () => {
    const cursor = more?.nextCursor ?? list?.nextCursor
    if (cursor == null) return
    const res = await api<JobListResponse>(`${listPath}&cursor=${cursor}`)
    setMore((prev) => ({ jobs: [...(prev?.jobs ?? []), ...res.jobs], nextCursor: res.nextCursor ?? null, scanned: (prev?.scanned ?? list?.scanned ?? 0) + (res.scanned ?? 0) }))
  }
  const scanning = list?.nextCursor !== undefined
  const jobs = [...(list?.jobs ?? []), ...(more?.jobs ?? [])]

  const [filterInput, setFilterInput] = useState(q)
  useEffect(() => {
    if (filterInput === q) return
    const t = setTimeout(() => set({ q: filterInput, start: undefined }), 250)
    return () => clearTimeout(t)
  }, [filterInput])

  const [cursor, setCursor] = useState(0)
  useEffect(() => setCursor(0), [listPath])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isTyping(e) || e.metaKey || e.ctrlKey || document.querySelector('.overlay')) return
      if (e.key === 'j' || e.key === 'ArrowDown') setCursor((c) => Math.min(jobs.length - 1, c + 1))
      else if (e.key === 'k' || e.key === 'ArrowUp') setCursor((c) => Math.max(0, c - 1))
      else if (e.key === 'Enter' && jobs[cursor]) go(jobHref(conn, queue, jobs[cursor].id))
      else if (e.key === 'Escape') go(homeHref(conn, { sel: queue }))
      else return
      e.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [jobs, cursor, conn, queue])

  const [pins, togglePin] = usePins(conn)
  const pinned = pins.includes(queue)
  const [confirmDialog, ask] = useConfirm()
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<string>()
  const tabCount = (t: JobTab) => (detail ? JOB_TABS[t].reduce((n, s) => n + detail.counts[s], 0) : undefined)
  const state = TAB_STATE[tab]
  const count = tabCount(tab) ?? 0

  const bulk = async (action: 'retry' | 'promote' | 'clean') => {
    const ok = await ask(
      action === 'clean'
        ? {
            title: `Delete ${state} jobs in ${queue}?`,
            body: <p>Permanently deletes up to 1,000 of {formatCount(count)} {state} jobs. This cannot be undone.</p>,
            confirmLabel: `Delete ${state} jobs`,
            typeToConfirm: queue,
            danger: true,
          }
        : {
            title: action === 'retry' ? `Retry ${formatCount(count)} ${state} jobs?` : `Promote ${formatCount(count)} delayed jobs?`,
            body: <p>{action === 'retry' ? 'Moves them back to waiting.' : 'Moves them to waiting now instead of at their scheduled time.'}</p>,
            confirmLabel: action === 'retry' ? 'Retry' : 'Promote',
          }
    )
    if (!ok) return
    setBusy(true)
    try {
      const res = await post<{ removed?: number | null }>(`${base}/bulk/${action}?state=${state}`)
      setNote(res.removed != null ? `Deleted ${formatCount(res.removed)} jobs.` : 'Done.')
      reload()
    } catch (e) {
      setNote((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const togglePause = async () => {
    setBusy(true)
    try {
      await post(`${base}/${detail?.isPaused ? 'resume' : 'pause'}`)
      reload()
    } finally {
      setBusy(false)
    }
  }

  const failedCount = detail?.counts.failed ?? 0
  const retryFailed = async () => {
    const ok = await ask({
      title: `Retry ${formatCount(failedCount)} failed jobs?`,
      body: <p>Moves every failed job in <code>{queue}</code> back to waiting.</p>,
      confirmLabel: `Retry ${formatCount(failedCount)} jobs`,
    })
    if (!ok) return
    setBusy(true)
    try {
      await post(`${base}/bulk/retry?state=failed`)
      setNote(`Moved ${formatCount(failedCount)} jobs from failed back to waiting.`)
      reload()
    } catch (e) {
      setNote((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Frame crumbs={[<a key="c" href={homeHref(conn, { sel: queue })}>{connName}</a>, <code key="q" className="here">{queue}</code>]}>
    <div className="page">
      {confirmDialog}
      {(() => {
        const actions = (
          <div className="actions">
            {failedCount > 0 && (
              <Action variant="primary" busy={busy} onClick={retryFailed}>
                <RotateCcw size={14} aria-hidden="true" />
                Retry {formatCount(failedCount)} failed
              </Action>
            )}
            <Action busy={busy} onClick={togglePause}>
              {detail?.isPaused ? <Play size={14} aria-hidden="true" /> : <Pause size={14} aria-hidden="true" />}
              {detail?.isPaused ? 'Resume' : 'Pause'}
            </Action>
            <button
              type="button"
              className="icon-btn pin tip"
              aria-pressed={pinned}
              aria-label={pinned ? 'Unpin' : 'Pin to sidebar'}
              data-tip={pinned ? 'Unpin' : 'Pin to sidebar'}
              onClick={() => togglePin(queue)}
            >
              {pinned ? <PinOff size={15} aria-hidden="true" /> : <Pin size={15} aria-hidden="true" />}
            </button>
          </div>
        )
        return detail ? (
          <QueueHealth q={detail} base={base} actions={actions} />
        ) : (
          <div className="qh-head">
            <h1 className="mono qh-title">{queue}</h1>
            {actions}
          </div>
        )
      })()}
      {(error || listError) && <div className="error">{error || listError}</div>}
      {note && (
        <p className="caption" role="status">
          {note}
        </p>
      )}

      <div className="toolbar">
        <div className="tabs" role="tablist" aria-label="Job states">
          {(Object.keys(JOB_TABS) as JobTab[]).map((t) => (
            <button
              key={t}
              role="tab"
              aria-selected={t === tab}
              title={t === 'completed' ? 'Completed jobs Redis still keeps; BullMQ deletes older ones per removeOnComplete' : undefined}
              onClick={() => set({ tab: t === 'all' ? undefined : t, start: undefined }, false)}
            >
              {TAB_LABEL[t]} <span className="count">{tabCount(t) !== undefined ? formatCount(tabCount(t)!) : ''}</span>
            </button>
          ))}
        </div>
        <span className="spacer" />
        <label className="search-input" title="Matches the job ID or name. Start with data: to search inside job data.">
          <Search size={14} aria-hidden="true" />
          <input placeholder="Filter by job ID or name" aria-label="Filter jobs" value={filterInput} onChange={(e) => setFilterInput(e.target.value)} />
        </label>
      </div>
      <div className="toolbar sub">
        <span className="caption">
          {tab === 'completed' && detail
            ? `Redis keeps ${formatCount(detail.counts.completed)} completed jobs; ${detail.day ? `${formatCount(detail.day.completed)} completed in the last 24 h.` : 'older ones are removed per removeOnComplete.'}`
            : ''}
          {list?.sortNote}
          {tab === 'all' ? ' Bulk actions work on one state; open its tab.' : tab === 'active' ? ' Active jobs are locked by workers, so bulk actions are off.' : count === 0 ? ` No ${state} jobs for bulk actions.` : ''}
        </span>
        <span className="spacer" />
        <Action
          quiet
          busy={busy}
          onClick={() => bulk('retry')}
          disabledReason={!(tab === 'failed' || tab === 'completed') ? 'Retry works on the Failed or Completed tab' : count === 0 && `No ${state} jobs`}
        >
          Retry all
        </Action>
        <Action quiet busy={busy} onClick={() => bulk('promote')} disabledReason={tab !== 'delayed' ? 'Open the Delayed tab to promote' : count === 0 && 'No delayed jobs'}>
          Promote all
        </Action>
        <Action
          quiet
          busy={busy}
          onClick={() => bulk('clean')}
          disabledReason={!state ? (tab === 'active' ? 'Active jobs are locked by workers' : 'Open a state tab to clean') : count === 0 && `No ${state} jobs`}
        >
          Delete all…
        </Action>
      </div>

      <table className="table jobs">
        <thead>
          <tr>
            {COLUMNS.map(([column, label, numeric]) => (
              <th key={column} className={numeric ? 'num' : undefined}>
                <SortHeader
                  column={column}
                  label={label}
                  numeric={numeric}
                  sort={sort}
                  dir={dir}
                  firstDir={FIRST_DIR[column]}
                  onSort={(c, d) => set({ sort: c, dir: d, start: undefined })}
                  title={column === 'finished' || column === 'duration' ? 'Unfinished jobs stay at the end in either direction' : undefined}
                />
              </th>
            ))}
            <th>Error</th>
          </tr>
        </thead>
        <tbody>
          {jobs.map((j, i) => {
            const ran = j.processedOn ? (j.finishedOn ?? Date.now()) - j.processedOn : undefined
            return (
              <tr key={`${j.state}:${j.id}`} aria-selected={i === cursor} onClick={() => go(jobHref(conn, queue, j.id))}>
                <td className="mono">
                  <Dot tone={STATE_TONE[j.state]} />
                  <a className="plain" href={jobHref(conn, queue, j.id)} onClick={(e) => e.stopPropagation()}>
                    #{j.id}
                  </a>
                </td>
                <td className="mono">{j.name}</td>
                <td className={j.state === 'failed' ? 'danger-text' : 'muted'}>{TAB_LABEL[j.state as JobTab] ?? j.state[0].toUpperCase() + j.state.slice(1)}</td>
                <td title={formatTime(j.timestamp)}>{clock(j.timestamp)}</td>
                <td title={formatTime(j.finishedOn)}>{clock(j.finishedOn)}</td>
                <td className="num">
                  {ran === undefined ? '' : j.finishedOn ? duration(ran) : j.state === 'active' ? <span className="caption">running {duration(ran)}</span> : ''}
                </td>
                <td className="num">
                  {j.attemptsMade || j.state === 'active' ? `${Math.max(j.attemptsMade, j.state === 'active' ? 1 : 0)}${j.maxAttempts ? ` of ${j.maxAttempts}` : ''}` : ''}
                </td>
                <td className={j.priority ? 'num' : 'num zero'}>{j.priority}</td>
                <td className={j.state === 'failed' ? 'error-cell' : 'error-cell earlier'} title={j.state === 'failed' ? undefined : 'Error from an earlier attempt'}>{j.failedReason}</td>
              </tr>
            )
          })}
          {jobs.length === 0 && (
            <tr>
              <td colSpan={9} className="caption">
                {!list ? 'Loading…' : q ? (scanning && (more?.nextCursor ?? list.nextCursor) != null ? 'No matches yet.' : `No jobs match “${q}”.`) : `No ${tab === 'all' ? '' : `${TAB_LABEL[tab].toLowerCase()} `}jobs.`}
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {scanning ? (
        <div className="pager">
          <span className="caption">
            Checked {formatCount(more?.scanned ?? list?.scanned ?? 0)} of {formatCount(list?.total ?? 0)} jobs
          </span>
          <button disabled={(more ? more.nextCursor : list?.nextCursor) == null} onClick={loadMore}>
            Load more
          </button>
        </div>
      ) : (
        list &&
        list.total > PAGE_SIZE && (
          <Pager
            page={Math.floor(start / PAGE_SIZE) + 1}
            pages={Math.ceil(list.total / PAGE_SIZE)}
            setPage={(p) => set({ start: p === 1 ? undefined : (p - 1) * PAGE_SIZE }, false)}
          />
        )
      )}
      {detail && detail.schedulerCount > 0 && <SchedulersSection path={`${base}/schedulers`} />}
      {detail && detail.workerList.length > 0 && <WorkersSection workers={detail.workerList} />}
    </div>
    </Frame>
  )
}
