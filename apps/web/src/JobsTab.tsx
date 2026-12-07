// The queue page's Jobs tab: state tabs, bulk actions, filters, the jobs table with selection,
// and live updates. Everything that changes what the table shows lives in the URL
// (?tab=&sort=&dir=&start=&q= plus the filters in jobFilters.ts).
//
// Live updates never move rows under the reader: the table shows a snapshot, and each poll only
// refreshes the rows already in it and counts the jobs that arrived since (`fresh`, counted in
// Redis for the current tab and filters). New jobs come in when the reader clicks the pill, or
// on their own with Auto-update, except while the pointer is on the table or jobs are selected.
// A row whose job left the tab (it ran, finished, or was deleted) stays where it is, dimmed and
// saying where the job is now, until the reader clears it or Auto-update takes it out with the
// arrivals. The counts, the pager and the bulk actions always count the jobs there are now.
// When rows are inserted above the reader, the first visible row keeps its screen position.
import { ArrowUp, ChevronLeft, ChevronRight, ListFilter, Search, X } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type {
  FilterProgress,
  JobListResponse,
  JobSort,
  JobState,
  JobSummary,
  JobTab,
  QueueDetail,
  SortDir,
} from '@bullship/shared'
import { JOB_SORTS, JOB_TABS } from '@bullship/shared'
import { api, ApiError, apiStream, bulkOf, formatCount, formatTime, idParts } from './api.ts'
import { Dot, Elapsed, NewRowsPill, Skeleton, SortHeader, useAutoUpdate, visibleName } from './components.tsx'
import { FilterChips, FilterPopover } from './JobFilters.tsx'
import { activeFields, filterBody, filterQuery, formatMs, hhmm, readFilters, type FilterField } from './jobFilters.ts'
import { go, homeHref, isTyping, jobHref, queueHref } from './router.ts'
import { useDenied } from './auth.tsx'
import { useRetryFailed } from './RetryFailed.tsx'
import { wall } from './prefs.ts'

type Params = Record<string, string | number | undefined | null>
/** Where the rows a poll no longer returned are now: the ids asked about, and the jobs still in Redis. */
type Looked = { ids: string[]; jobs: JobSummary[] }
type Ask = (o: {
  title: string
  body: ReactNode
  confirmLabel: string
  typeToConfirm?: string
  danger?: boolean
}) => Promise<boolean>

const PAGE_SIZE = 50
/** The server caps a page at 100 rows; inserted jobs grow the first page up to that. */
const MAX_PAGE = 100
const POLL_MS = 3_000
/** Height of the sticky top bar; rows above it are out of view. */
const TOPBAR = 45
const TINT_MS = 2_600

const TAB_LABEL: Record<JobTab, string> = {
  all: 'All',
  waiting: 'Waiting',
  active: 'Active',
  delayed: 'Delayed',
  completed: 'Completed',
  failed: 'Failed',
}
const FIRST_DIR: Record<JobSort, SortDir> = {
  id: 'desc',
  name: 'asc',
  state: 'asc',
  added: 'desc',
  started: 'desc',
  finished: 'desc',
  duration: 'desc',
  attempts: 'desc',
  priority: 'desc',
  error: 'asc',
}
/** The order SORT_JOBS gives in Redis: missing values last either way, newest added first. */
function sortJobs(rows: JobSummary[], sort: JobSort, dir: SortDir): JobSummary[] {
  const value = (j: JobSummary): number | string | undefined => {
    switch (sort) {
      case 'id':
        return /^-?\d+(\.\d+)?$/.test(j.id) ? Number(j.id) : j.id
      case 'name':
        return j.name.toLowerCase()
      case 'state':
        return j.state
      case 'error':
        return j.state === 'failed' ? j.failedReason : undefined
      case 'duration':
        return j.processedOn && j.finishedOn ? j.finishedOn - j.processedOn : undefined
      case 'added':
        return j.timestamp
      case 'started':
        return j.processedOn
      case 'finished':
        return j.finishedOn
      case 'attempts':
        return j.attemptsMade
      case 'priority':
        return j.priority
    }
  }
  const byId = (a: JobSummary, b: JobSummary) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  return rows
    .map((j) => [value(j), j] as const)
    .sort(([x, a], [y, b]) => {
      if (x === undefined || y === undefined)
        return x !== y ? (x === undefined ? 1 : -1) : b.timestamp - a.timestamp || byId(a, b)
      if (x === y) return byId(a, b)
      if (typeof x !== typeof y) return typeof x === 'number' ? -1 : 1
      const lt = x < y
      return dir === 'desc' ? (lt ? 1 : -1) : lt ? -1 : 1
    })
    .map(([, j]) => j)
}

const STATE_TONE: Partial<Record<JobState, 'danger' | 'success' | 'info'>> = {
  failed: 'danger',
  completed: 'success',
  active: 'info',
}
/** When a job enters each tab, for tinting the rows that arrived; Delayed and Completed have no pill. */
const ARRIVED: Partial<Record<JobTab, (j: JobSummary) => number | undefined>> = {
  all: (j) => j.timestamp,
  waiting: (j) => j.timestamp,
  active: (j) => j.processedOn,
  failed: (j) => j.finishedOn,
}

/** 24-hour time today, or the date for older jobs. */
function clock(ms?: number) {
  if (!ms) return ''
  const d = wall(ms)
  return d.toDateString() === wall(Date.now()).toDateString()
    ? hhmm(ms)
    : d.toLocaleDateString([], { month: 'short', day: 'numeric' })
}

export function JobsTab(props: {
  conn: string
  queue: string
  base: string
  params: URLSearchParams
  detail?: QueueDetail
  set: (changes: Params, replace?: boolean) => void
  reloadDetail: () => void
  ask: Ask
  setNote: (note: string) => void
}) {
  const { conn, queue, base, params, detail, set, ask } = props
  const tab = (params.get('tab') as JobTab) in JOB_TABS ? (params.get('tab') as JobTab) : 'all'
  const sortParam = params.get('sort') as JobSort | null
  const picked = sortParam && (JOB_SORTS as readonly string[]).includes(sortParam) ? sortParam : null
  // The server's default order when none is picked: Finished, newest first.
  const sort: JobSort = picked ?? 'finished'
  const dir: SortDir = params.get('dir') === 'asc' ? 'asc' : params.get('dir') === 'desc' ? 'desc' : FIRST_DIR[sort]
  const start = Math.max(0, Number(params.get('start')) || 0)
  const q = params.get('q') ?? ''
  const filters = readFilters(params)
  const fq = filterQuery(filters, q)
  const filtered = fq !== ''
  const view = `${tab}|${sort}|${dir}|${start}|${fq}`
  const pillTab = !!ARRIVED[tab] && start === 0

  // The snapshot the table shows, and what the polls report about it.
  const [rows, setRows] = useState<JobSummary[] | null>(null)
  // The tab those rows are from: until the new tab's rows land, the old ones keep their columns.
  const [rowsTab, setRowsTab] = useState(tab)
  const [total, setTotal] = useState(0)
  const [scanned, setScanned] = useState<number>()
  // While a filter reads the tab, how far it has got; cleared when its rows arrive.
  const [progress, setProgress] = useState<FilterProgress>()
  const [sortNote, setSortNote] = useState<string>()
  // False when the tab was too big to sort and came back in queue order.
  const [sorted, setSorted] = useState(true)
  // Rows whose job left the tab: where it is now, or 'gone' once its hash is gone from Redis.
  const [left, setLeft] = useState<Map<string, JobState | 'gone'>>(new Map())
  const [since, setSince] = useState<number>()
  const [fresh, setFresh] = useState(0)
  const [pageSize, setPageSize] = useState(PAGE_SIZE)
  const [error, setError] = useState<string>()
  const [tick, setTick] = useState(0)
  const [inserted, setInserted] = useState(false)
  const loaded = useRef<string | null>(null)
  /** True from a view change until its first rows arrive; the old rows show dimmed meanwhile. */
  const instant = useRef<string | null>(null)
  const pending = loaded.current !== view && rows !== null && instant.current !== view

  const [selected, setSelected] = useState<Map<string, JobState>>(new Map())
  const [hovering, setHovering] = useState(false)
  const [auto, setAuto] = useAutoUpdate()
  const [tinted, setTinted] = useState<Set<string>>(new Set())
  const [above, setAbove] = useState(0)
  // The j/k position: none until the first key press, so no row looks hovered on load.
  const [cursor, setCursor] = useState<number | null>(null)
  const [popover, setPopover] = useState<{ field: FilterField | null } | null>(null)
  const [busy, setBusy] = useState(false)
  // Viewers see the actions disabled, with the role they need.
  const denied = useDenied('operator')
  const [searchInput, setSearchInput] = useState(q)
  const tableRef = useRef<HTMLTableElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const anchor = useRef<{ id: string; top: number } | null>(null)
  // What the table shows, for the poll that asks where its missing rows went.
  const shown = useRef({ rows, left })
  shown.current = { rows, left }

  const tabCount = (t: JobTab) => (detail ? JOB_TABS[t].reduce((n, s) => n + detail.counts[s], 0) : undefined)

  // A new view starts from scratch; changing tab or filters also drops the selection. The rows on
  // screen stay until the new ones arrive, so the table keeps its height. When only the sort
  // changed and every row of the view is already here, they are reordered at once, the way Redis
  // will order them.
  const shownView = useRef(view)
  useEffect(() => {
    const before = shownView.current.split('|')
    shownView.current = view
    const after = view.split('|')
    const sortOnly = before[0] === after[0] && before[3] === '0' && after[3] === '0' && before[4] === after[4]
    loaded.current = null
    instant.current = rows && sortOnly && rows.length >= total ? view : null
    if (instant.current) setRows(sortJobs(rows!, sort, dir))
    setSince(undefined)
    setProgress(undefined)
    setFresh(0)
    setLeft(new Map())
    setPageSize(PAGE_SIZE)
    setInserted(false)
    setAbove(0)
    setCursor(null)
  }, [view])
  useEffect(() => setSelected(new Map()), [tab, fq])
  useEffect(() => {
    if (searchInput === q) return
    const t = setTimeout(() => set({ q: searchInput, start: undefined }), 250)
    return () => clearTimeout(t)
  }, [searchInput])

  const listPath = (size: number, withSince: boolean) =>
    `${base}/jobs?tab=${tab}&pageSize=${size}&start=${start}${picked ? `&sort=${picked}&dir=${dir}` : ''}${fq}${withSince && since ? `&since=${since}` : ''}`

  /** Applies a poll; `looked` is where the rows it no longer returned are now (see `load`). */
  const onData = useRef<(res: JobListResponse, forView: string, looked?: Looked) => void>(() => {})
  onData.current = (res, forView, looked) => {
    if (forView !== view) return
    if (loaded.current !== view) {
      // A page past the end, such as a link kept after jobs finished: open the last page instead.
      if (start > 0 && res.jobs.length === 0 && res.total > 0) {
        set({ start: Math.floor((res.total - 1) / PAGE_SIZE) * PAGE_SIZE || undefined })
        return
      }
      loaded.current = view
      setRows(res.jobs)
      setLeft(new Map())
      setRowsTab(tab)
      setTotal(res.total)
      setScanned(res.scanned)
      setProgress(undefined)
      setSortNote(res.sortNote)
      setSorted(res.sort !== null)
      setSince(res.now)
      return
    }
    // Same view: refresh the rows on screen in place, mark the ones whose job left the tab, and
    // count arrivals. Nothing moves.
    const now = new Map(res.jobs.map((j) => [j.id, j]))
    for (const j of looked?.jobs ?? []) if (!now.has(j.id)) now.set(j.id, j)
    const asked = new Set(looked?.ids)
    const inTab = new Set<JobState>(JOB_TABS[tab])
    const before = shown.current.left
    const next = new Map<string, JobState | 'gone'>()
    for (const r of shown.current.rows ?? []) {
      const j = now.get(r.id)
      if (j) {
        if (!inTab.has(j.state)) next.set(r.id, j.state)
      } else if (asked.has(r.id) || before.get(r.id) === 'gone') next.set(r.id, 'gone')
      else if (before.has(r.id)) next.set(r.id, before.get(r.id)!)
    }
    setRows((prev) => prev && prev.map((r) => now.get(r.id) ?? r))
    setLeft(next)
    setTotal(res.total)
    setScanned(res.scanned)
    setFresh(res.fresh ?? 0)
  }

  /** Takes the rows whose job left the tab out of the table. */
  const clearLeft = () => {
    captureAnchor()
    setRows((prev) => prev && prev.filter((r) => !shown.current.left.has(r.id)))
    setLeft(new Map())
  }

  const path = listPath(pageSize, true)
  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let stopped = false
    const forView = view
    const load = async () => {
      if (document.visibilityState === 'visible') {
        try {
          // A view's first filtered read searches the whole tab, so it streams how far it has got.
          const res =
            filtered && loaded.current !== forView
              ? await apiStream<JobListResponse, FilterProgress>(
                  `${path}&stream=1`,
                  (p) => !stopped && setProgress(p),
                  { signal: controller.signal }
                )
              : await api<JobListResponse>(path, { signal: controller.signal })
          // Rows on screen this page no longer has either left the tab or moved to another page
          // (newer jobs pushed them down, or older ones left above them): ask where they are.
          let looked: Looked | undefined
          const { rows: onScreen, left: marked } = shown.current
          if (!stopped && loaded.current === forView && onScreen) {
            const here = new Set(res.jobs.map((j) => j.id))
            let query = ''
            const ids: string[] = []
            for (const r of onScreen) {
              if (here.has(r.id) || marked.get(r.id) === 'gone') continue
              const part = `&id=${encodeURIComponent(r.id)}`
              // Kept under a safe URL length; a row whose id doesn't fit stays as it was.
              if (query.length + part.length > 6_000) continue
              query += part
              ids.push(r.id)
            }
            if (ids.length)
              looked = {
                ids,
                jobs: (
                  await api<{ jobs: JobSummary[] }>(`${base}/jobs-by-id?${query.slice(1)}`, {
                    signal: controller.signal,
                  })
                ).jobs,
              }
          }
          if (!stopped) {
            onData.current(res, forView, looked)
            setError(undefined)
          }
        } catch (e) {
          // While Redis (503) or Bullship (0) is unreachable, one banner already says so.
          if (!stopped && !controller.signal.aborted)
            setError(e instanceof ApiError && (e.status === 503 || e.status === 0) ? undefined : (e as Error).message)
        }
      }
      if (!stopped) timer = setTimeout(load, POLL_MS)
    }
    void load()
    return () => {
      stopped = true
      controller.abort()
      clearTimeout(timer)
    }
  }, [path, tick])

  /** Reloads the view from scratch, after an action changed jobs. */
  const refresh = () => {
    loaded.current = null
    setTick((t) => t + 1)
    props.reloadDetail()
  }

  /** Brings in the jobs that arrived, where the current sort puts them. */
  const applying = useRef(false)
  const insert = async () => {
    if (applying.current || !rows) return
    applying.current = true
    try {
      const size = Math.min(MAX_PAGE, Math.max(PAGE_SIZE, rows.length + fresh))
      const res = await api<JobListResponse>(listPath(size, false))
      const old = new Set(rows.map((r) => r.id))
      const arrived = ARRIVED[tab]
      const added = res.jobs.filter((j) => !old.has(j.id) && (arrived?.(j) ?? 0) > (since ?? 0)).map((j) => j.id)
      captureAnchor()
      const table = tableRef.current?.getBoundingClientRect()
      if (table && table.top < TOPBAR) setAbove((n) => n + added.length)
      setRows(res.jobs)
      setLeft(new Map())
      setTotal(res.total)
      setScanned(res.scanned)
      setPageSize(size)
      setSince(res.now)
      setFresh(0)
      setInserted(true)
      if (added.length) {
        setTinted((t) => new Set([...t, ...added]))
        setTimeout(() => setTinted((t) => new Set([...t].filter((id) => !added.includes(id)))), TINT_MS)
      }
    } finally {
      applying.current = false
    }
  }

  // Scroll anchoring: while the table's top is scrolled away, the first visible row stays put.
  const captureAnchor = () => {
    anchor.current = null
    const table = tableRef.current
    if (!table || table.getBoundingClientRect().top >= TOPBAR) return
    const headBottom = Math.max(TOPBAR, table.tHead?.getBoundingClientRect().bottom ?? TOPBAR)
    for (const tr of table.tBodies[0]?.rows ?? []) {
      const r = tr.getBoundingClientRect()
      if (r.bottom > headBottom) {
        anchor.current = { id: tr.dataset.id!, top: r.top }
        return
      }
    }
  }
  useLayoutEffect(() => {
    const a = anchor.current
    anchor.current = null
    if (!a) return
    const tr = tableRef.current?.querySelector<HTMLElement>(`tr[data-id="${CSS.escape(a.id)}"]`)
    if (tr) window.scrollBy(0, tr.getBoundingClientRect().top - a.top)
  }, [rows])
  useEffect(() => {
    if (!above) return
    const onScroll = () => {
      if ((tableRef.current?.getBoundingClientRect().top ?? 0) >= TOPBAR - 1) setAbove(0)
    }
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [above])

  const held = hovering || selected.size > 0
  useEffect(() => {
    // A failed insert leaves the pill up; the next poll tries again.
    if (auto && pillTab && fresh > 0 && !held) insert().catch(() => {})
    // Auto-update also takes out the rows that left, under the same hold.
    else if (auto && pillTab && left.size > 0 && !held) clearLeft()
  }, [auto, fresh, held, pillTab, left])

  const jobs = rows ?? []
  const colTab = rows ? rowsTab : tab
  const showState = colTab === 'all'
  const showStarted = colTab !== 'waiting' && colTab !== 'delayed'
  const showError = colTab === 'all' || colTab === 'failed'

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isTyping(e) || e.metaKey || e.ctrlKey || e.altKey || document.querySelector('.overlay')) return
      if (e.key === '/') searchRef.current?.focus()
      else if (e.key === 'f' || e.key === 'F') {
        // Bring the Filter button out from under the top bar, so the popover opens under it.
        const top = document.querySelector('.filter-btn')?.getBoundingClientRect().top ?? TOPBAR
        if (top < TOPBAR + 8) window.scrollBy({ top: top - TOPBAR - 16, behavior: 'instant' })
        setPopover({ field: null })
      } else if (popover) return
      else if (e.key === 'j' || e.key === 'ArrowDown')
        setCursor((c) => (c === null ? 0 : Math.min(jobs.length - 1, c + 1)))
      else if (e.key === 'k' || e.key === 'ArrowUp') setCursor((c) => (c === null ? 0 : Math.max(0, c - 1)))
      else if (e.key === 'Enter' && cursor !== null && jobs[cursor]) go(jobHref(conn, queue, jobs[cursor].id))
      else if (e.key === 'Escape') {
        if (selected.size) setSelected(new Map())
        else go(homeHref(conn, { sel: queue }))
      } else return
      e.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [jobs, cursor, conn, queue, popover, selected])

  const run = async (fn: () => Promise<string>) => {
    setBusy(true)
    try {
      props.setNote(await fn())
      refresh()
    } catch (e) {
      props.setNote((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const postJson = <T,>(p: string, body: unknown) =>
    api<T>(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

  // Bulk actions for the current state tab, labelled with how many jobs they change: always the
  // count now, like the queue's header, whatever the rows on screen still show.
  const n = filtered ? total : (tabCount(tab) ?? 0)
  const nText = formatCount(n)
  // Retry and promote change at most 1,000 jobs a call.
  const bulk = bulkOf(n)
  const onMatching = (action: 'retry' | 'promote' | 'remove', verb: string) =>
    run(async () => {
      const res = await postJson<{ done: number; skipped: string[] }>(`${base}/jobs-bulk/${action}`, {
        tab,
        filter: filterBody(filters, q),
      })
      return `${verb} ${formatCount(res.done)} jobs.${res.skipped.length ? ` ${formatCount(res.skipped.length)} changed state first and were skipped.` : ''}`
    })
  const onState = (action: 'retry' | 'promote' | 'clean', state: string, verb: string) =>
    run(async () => {
      const res = await api<{ removed?: number | null }>(`${base}/bulk/${action}?state=${state}`, { method: 'POST' })
      return res.removed != null ? `Deleted ${formatCount(res.removed)} jobs.` : `${verb} ${bulk.count} jobs.`
    })
  // Every failed job goes through the retry dialog, which can retry them all; matching ones, up to 1,000.
  const [retryDialog, retryFailed] = useRetryFailed(base, queue, (note) => {
    props.setNote(note)
    refresh()
  })
  const retry = () =>
    filtered
      ? ask({
          title: `Retry ${bulk.count} failed jobs?`,
          body: <p>Moves them back to waiting.{bulk.note}</p>,
          confirmLabel: `Retry ${bulk.count}`,
        }).then((ok) => void (ok && onMatching('retry', 'Retried')))
      : retryFailed(n)
  const promote = () =>
    ask({
      title: `Promote ${bulk.count} delayed jobs?`,
      body: <p>Moves them to waiting now instead of at their scheduled time.{bulk.note}</p>,
      confirmLabel: `Promote ${bulk.count}`,
    }).then(
      (ok) => void (ok && (filtered ? onMatching('promote', 'Promoted') : onState('promote', 'delayed', 'Promoted')))
    )
  // Deletes at most 1,000 jobs. Jobs that haven't run need the queue name typed; finished ones don't.
  // Draining every waiting job is in Settings › Danger zone.
  const destroy = (state: 'waiting' | 'failed' | 'completed') =>
    ask({
      title: `Delete ${bulk.count} ${filtered ? 'matching ' : ''}${state} jobs?`,
      body: (
        <p>
          Permanently deletes them from {visibleName(queue)}. There is no undo.{bulk.note} Child jobs of a deleted
          parent are kept and still run.
        </p>
      ),
      confirmLabel: `Delete ${bulk.count}`,
      typeToConfirm: state === 'waiting' ? queue : undefined,
      danger: true,
    }).then(
      (ok) =>
        void (
          ok &&
          (filtered ? onMatching('remove', 'Deleted') : onState('clean', state as 'failed' | 'completed', 'Deleted'))
        )
    )
  const bulkButtons: ReactNode =
    n === 0 ? null : tab === 'failed' ? (
      <>
        <button type="button" disabled={busy || !!denied} title={denied || undefined} onClick={retry}>
          Retry {nText}
        </button>
        <button
          type="button"
          className="danger-ghost"
          disabled={busy || !!denied}
          title={denied || undefined}
          onClick={() => destroy('failed')}
        >
          Delete {nText}…
        </button>
      </>
    ) : tab === 'delayed' ? (
      <button type="button" disabled={busy || !!denied} title={denied || undefined} onClick={promote}>
        Promote {nText}
      </button>
    ) : tab === 'waiting' && filtered ? (
      <button
        type="button"
        className="danger-ghost"
        disabled={busy || !!denied}
        title={denied || undefined}
        onClick={() => destroy('waiting')}
      >
        Delete {nText}…
      </button>
    ) : tab === 'waiting' ? (
      <span className="caption">
        To delete every waiting job, use{' '}
        <a href={queueHref(conn, queue, { view: 'settings' })}>Settings › Danger zone</a>
      </span>
    ) : tab === 'completed' ? (
      <button
        type="button"
        className="danger-ghost"
        disabled={busy || !!denied}
        title={denied || undefined}
        onClick={() => destroy('completed')}
      >
        Delete {nText}…
      </button>
    ) : null

  // Selection: only the actions every selected job allows.
  const states = [...selected.values()]
  const anyActive = states.includes('active')
  const canRetry = states.length > 0 && states.every((s) => s === 'failed' || s === 'completed')
  const canPromote = states.length > 0 && states.every((s) => s === 'delayed')
  const onSelected = (action: 'retry' | 'promote' | 'remove', verb: string) =>
    run(async () => {
      const res = await postJson<{ done: number; skipped: string[] }>(`${base}/jobs-bulk/${action}`, {
        ids: [...selected.keys()],
      })
      setSelected(new Map())
      return `${verb} ${formatCount(res.done)} jobs.${res.skipped.length ? ` ${formatCount(res.skipped.length)} changed state first and were skipped.` : ''}`
    })
  const toggle = (j: JobSummary) =>
    setSelected((s) => {
      const next = new Map(s)
      if (next.has(j.id)) next.delete(j.id)
      else next.set(j.id, j.state)
      return next
    })
  const allSelected = jobs.length > 0 && jobs.every((j) => selected.has(j.id))
  const someSelected = jobs.some((j) => selected.has(j.id))

  const noun = filtered ? 'matching jobs' : tab === 'all' ? 'jobs' : `${tab} jobs`
  // Rows still in the tab, for the pager.
  const live = jobs.length - left.size
  const freshLabel = `${formatCount(fresh)} new ${filtered ? 'matching ' : ''}job${fresh === 1 ? '' : 's'}${!inserted && !filtered ? ' since you opened this' : ''}`
  const filterCount = activeFields(filters).length

  return (
    <>
      {retryDialog}
      <div className="toolbar jobs-bar">
        <div className="tabs" role="tablist" aria-label="Job states">
          {(Object.keys(JOB_TABS) as JobTab[]).map((t) => {
            const c = tabCount(t)
            return (
              <button
                key={t}
                role="tab"
                aria-selected={t === tab}
                title={
                  t === 'completed'
                    ? 'Completed jobs Redis still keeps; BullMQ deletes older ones per removeOnComplete'
                    : undefined
                }
                onClick={() => set({ tab: t === 'all' ? undefined : t, start: undefined }, false)}
              >
                {TAB_LABEL[t]}{' '}
                <span
                  className={
                    c && t === 'failed' ? 'count danger-text' : c && t === 'active' ? 'count info-text' : 'count'
                  }
                >
                  {c !== undefined ? formatCount(c) : ''}
                </span>
              </button>
            )
          })}
        </div>
        <span className="spacer" />
        {bulkButtons}
        <div className="filter-wrap">
          <button
            type="button"
            className={filterCount ? 'filter-btn on' : 'filter-btn'}
            aria-expanded={!!popover}
            aria-keyshortcuts="F"
            onClick={() => setPopover(popover ? null : { field: null })}
          >
            <ListFilter size={14} aria-hidden="true" />
            Filter
            {filterCount > 0 && <span className="filter-count">{filterCount}</span>}
          </button>
          {popover && (
            <FilterPopover
              base={base}
              tab={tab}
              filters={filters}
              field={popover.field}
              onApply={(p) => set({ ...p, start: undefined })}
              onClose={() => setPopover(null)}
            />
          )}
        </div>
        <label className="search-input">
          <Search size={14} aria-hidden="true" />
          <input
            ref={searchRef}
            placeholder="Search job ID or name"
            aria-label="Search jobs by ID or name"
            aria-keyshortcuts="/"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
          />
          {/* With no filter row to say how far a search has got, the box says it, in the hint's place. */}
          {progress && !activeFields(filters).length ? (
            <span
              className="caption"
              role="status"
              aria-label={`Searching: read ${formatCount(progress.scanned)} of ${formatCount(progress.total)} jobs`}
            >
              {Math.floor((100 * progress.scanned) / Math.max(1, progress.total))}%
            </span>
          ) : (
            <kbd aria-hidden="true">/</kbd>
          )}
        </label>
      </div>
      <FilterChips
        base={base}
        filters={filters}
        failed={detail?.counts.failed ?? 0}
        matched={rows ? total : undefined}
        scanned={scanned}
        progress={progress}
        onEdit={(field) => setPopover({ field })}
        onApply={(p) => set({ ...p, start: undefined })}
      />
      {error && <div className="error">{error}</div>}
      {sortNote && <p className="caption">{sortNote}</p>}

      {pillTab && (
        <NewRowsPill
          fresh={fresh}
          label={freshLabel}
          noun="job"
          auto={auto}
          setAuto={(on) => {
            setAuto(on)
            if (!on) setAbove(0)
          }}
          held={held && (hovering ? 'your pointer is on the list' : 'jobs are selected')}
          onInsert={insert}
        />
      )}
      {auto && above > 0 && (
        <button
          type="button"
          className="above-chip"
          onClick={() => {
            const top = tableRef.current?.getBoundingClientRect().top ?? 0
            window.scrollTo({ top: window.scrollY + top - TOPBAR - 60, behavior: 'instant' })
            setAbove(0)
          }}
        >
          <ArrowUp size={14} aria-hidden="true" />
          {formatCount(above)} new job{above === 1 ? '' : 's'} above
        </button>
      )}

      <table
        aria-busy={pending || undefined}
        ref={tableRef}
        className="table jobs"
        onPointerEnter={() => setHovering(true)}
        onPointerLeave={() => setHovering(false)}
      >
        {/* Fixed widths, so a long ID, name or error truncates instead of widening the table. */}
        <colgroup>
          <col style={{ width: 36 }} />
          <col style={{ width: 200 }} />
          <col style={showError ? { width: 170 } : undefined} />
          {showState && <col style={{ width: 96 }} />}
          <col style={{ width: 76 }} />
          {showStarted && <col style={{ width: 76 }} />}
          <col style={{ width: 84 }} />
          {/* Room for "running 1:02:09". */}
          <col style={{ width: 116 }} />
          <col style={{ width: 88 }} />
          <col style={{ width: 76 }} />
          {showError && <col />}
        </colgroup>
        <thead>
          <tr>
            <th className="check">
              <input
                type="checkbox"
                aria-label="Select every job on this page"
                checked={allSelected}
                ref={(el) => {
                  if (el) el.indeterminate = someSelected && !allSelected
                }}
                onChange={() =>
                  setSelected((s) => {
                    const next = new Map(s)
                    if (allSelected) for (const j of jobs) next.delete(j.id)
                    else for (const j of jobs) next.set(j.id, j.state)
                    return next
                  })
                }
              />
            </th>
            {(
              [
                ['id', 'Job'],
                ['name', 'Name'],
                showState && ['state', 'State'],
                ['added', 'Added'],
                showStarted && ['started', 'Started'],
                ['finished', 'Finished'],
                ['duration', 'Duration', true],
                ['attempts', 'Attempts', true],
                ['priority', 'Priority', true],
                showError && ['error', 'Error'],
              ].filter(Boolean) as Array<[JobSort, string, boolean?]>
            ).map(([column, label, numeric]) => (
              <th key={column} className={numeric ? 'num' : undefined}>
                <SortHeader
                  column={column}
                  label={label}
                  numeric={numeric}
                  sort={sorted ? sort : null}
                  dir={dir}
                  firstDir={FIRST_DIR[column]}
                  onSort={(c, d) => set({ sort: c, dir: d, start: undefined })}
                  title="Jobs without a value stay at the end in either direction"
                />
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {jobs.map((j, i) => (
            <JobRow
              key={j.id}
              j={j}
              href={jobHref(conn, queue, j.id)}
              cursor={i === cursor}
              selected={selected.has(j.id)}
              tinted={tinted.has(j.id)}
              left={left.get(j.id)}
              tab={colTab}
              showState={showState}
              showStarted={showStarted}
              showError={showError}
              onToggle={() => toggle(j)}
            />
          ))}
          {!rows &&
            // Rows at their final height, so the table doesn't grow under the pointer once jobs arrive.
            Array.from({ length: 8 }, (_, n) => (
              <tr key={n} className="skel-row" aria-hidden="true">
                <td />
                {Array.from({ length: 7 + Number(showState) + Number(showStarted) + Number(showError) }, (_, c) => (
                  <td
                    key={c}
                    className={
                      c >= 4 + Number(showState) + Number(showStarted) &&
                      c < 7 + Number(showState) + Number(showStarted)
                        ? 'num'
                        : undefined
                    }
                  >
                    <Skeleton width={c === 0 ? 64 + ((n * 37) % 40) : c === 1 ? 110 : 40} />
                  </td>
                ))}
              </tr>
            ))}
          {rows && jobs.length === 0 && (
            <tr>
              <td colSpan={11} className="caption">
                {filtered ? 'No jobs match.' : `No ${tab === 'all' ? '' : `${TAB_LABEL[tab].toLowerCase()} `}jobs.`}
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {rows && (total > 0 || left.size > 0) && (
        <div className="pager">
          <span className="caption">
            {live > 0 && `${formatCount(start + 1)}–${formatCount(start + live)} of `}
            {formatCount(total)} {noun}
          </span>
          {left.size > 0 && (
            <span className="caption">
              · {formatCount(left.size)} dimmed {left.size === 1 ? 'job' : 'jobs'} no longer{' '}
              {tab === 'all' ? 'in the queue' : TAB_LABEL[tab].toLowerCase()}
              <button type="button" className="link" onClick={clearLeft}>
                Clear
              </button>
            </span>
          )}
          <span className="spacer" />
          <button
            type="button"
            disabled={start === 0}
            onClick={() => set({ start: Math.max(0, start - PAGE_SIZE) || undefined }, false)}
          >
            <ChevronLeft size={14} aria-hidden="true" />
            Newer
          </button>
          <button type="button" disabled={start + live >= total} onClick={() => set({ start: start + live }, false)}>
            Older
            <ChevronRight size={14} aria-hidden="true" />
          </button>
        </div>
      )}

      {selected.size > 0 && (
        <div className="sel-bar" role="toolbar" aria-label="Selected jobs">
          <span>
            <b>{formatCount(selected.size)}</b> selected
          </span>
          <span className="sel-div" aria-hidden="true" />
          {canRetry && (
            <button
              type="button"
              className="ghost sm"
              disabled={busy || !!denied}
              title={denied || undefined}
              onClick={() => onSelected('retry', 'Retried')}
            >
              Retry
            </button>
          )}
          {canPromote && (
            <button
              type="button"
              className="ghost sm"
              disabled={busy || !!denied}
              title={denied || undefined}
              onClick={() => onSelected('promote', 'Promoted')}
            >
              Promote
            </button>
          )}
          {anyActive ? (
            <span className="caption">Active jobs can't be changed</span>
          ) : (
            <button
              type="button"
              className="ghost sm danger-text"
              disabled={busy || !!denied}
              title={denied || undefined}
              onClick={() =>
                ask({
                  title: `Delete ${formatCount(selected.size)} jobs?`,
                  body: (
                    <p>
                      Deletes the selected jobs from {visibleName(queue)}. This cannot be undone. Child jobs of a
                      deleted parent are kept and still run.
                    </p>
                  ),
                  confirmLabel: 'Delete',
                  danger: true,
                }).then((ok) => void (ok && onSelected('remove', 'Deleted')))
              }
            >
              Delete
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            aria-label="Clear selection"
            onClick={() => setSelected(new Map())}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      )}
    </>
  )
}

function JobRow(props: {
  j: JobSummary
  href: string
  cursor: boolean
  selected: boolean
  tinted: boolean
  left?: JobState | 'gone'
  tab: JobTab
  showState: boolean
  showStarted: boolean
  showError: boolean
  onToggle: () => void
}) {
  const { j, left } = props
  const id = idParts(j.id)
  const ran = j.processedOn && j.finishedOn ? j.finishedOn - j.processedOn : undefined
  const made = j.state === 'active' ? Math.max(1, j.attemptsMade) : j.attemptsMade
  const retriedOk = j.state === 'completed' && j.attemptsMade > 1
  const colon = j.failedReason?.indexOf(':') ?? -1
  return (
    <tr
      data-id={j.id}
      aria-selected={props.selected}
      className={
        [props.cursor && 'cursor', props.tinted && 'arrived', left && 'left'].filter(Boolean).join(' ') || undefined
      }
      title={
        left === 'gone'
          ? 'This job is no longer in Redis: it finished and BullMQ removed it, or it was deleted'
          : left
            ? `This job left ${props.tab === 'all' ? 'the queue' : `the ${TAB_LABEL[props.tab]} tab`}; it is ${left} now`
            : undefined
      }
      onClick={() => go(props.href)}
    >
      <td className="check" onClick={(e) => (e.stopPropagation(), props.onToggle())}>
        <input
          type="checkbox"
          aria-label={`Select job ${j.id}`}
          checked={props.selected}
          onChange={() => {}}
          onClick={(e) => (e.stopPropagation(), props.onToggle())}
        />
      </td>
      <td className="mono job-id" title={id.at ? `${j.id} · run at ${id.at}` : j.id}>
        <Dot tone={j.lockExpired ? 'warning' : STATE_TONE[j.state]} />
        {/* A scheduler run shows its scheduler's name in full; the run time is in the tooltip. */}
        <a className="plain" href={props.href} onClick={(e) => e.stopPropagation()}>
          <span className="job-id-name">#{id.name}</span>
        </a>
      </td>
      {j.missing ? (
        <td
          className="faint"
          title="This id is still in the queue's lists, but the job's hash is gone (removed, expired or evicted from Redis)"
        >
          {left && <span className="left-tag">{left === 'gone' ? 'Gone' : `Now ${left}`}</span>}
          Job data missing
        </td>
      ) : (
        <td className="mono" title={j.name}>
          {left && <span className="left-tag">{left === 'gone' ? 'Gone' : `Now ${left}`}</span>}
          {j.name}
        </td>
      )}
      {props.showState && (
        <td className={j.state === 'failed' ? 'danger-text' : j.state === 'active' ? 'info-text' : 'muted'}>
          {j.state[0].toUpperCase() + j.state.slice(1)}
        </td>
      )}
      <td title={formatTime(j.timestamp)}>{clock(j.timestamp)}</td>
      {props.showStarted && (
        <td
          title={
            j.processedOn ? `Waited ${formatMs(j.processedOn - j.timestamp - (j.delay || 0))} in the queue` : undefined
          }
        >
          {clock(j.processedOn)}
        </td>
      )}
      <td title={formatTime(j.finishedOn)}>{clock(j.finishedOn)}</td>
      <td className="num">
        {ran !== undefined ? (
          formatMs(ran)
        ) : j.lockExpired && !left ? (
          <span
            className="caption warn-text"
            title="No worker holds this job's lock: its worker stopped. It stays active until a worker of this queue checks for stalled jobs."
          >
            stalled
          </span>
        ) : j.state === 'active' && j.processedOn && left !== 'gone' ? (
          <span className="caption">
            running <Elapsed since={j.processedOn} />
          </span>
        ) : (
          ''
        )}
      </td>
      <td
        className={retriedOk ? 'num warn-text' : 'num'}
        title={retriedOk ? `Succeeded on attempt ${j.attemptsMade}` : undefined}
      >
        {made ? `${made}${j.maxAttempts ? ` of ${j.maxAttempts}` : ''}` : ''}
      </td>
      <td className={j.priority ? 'num' : 'num zero'}>{j.priority}</td>
      {props.showError && (
        <td className="error-cell" title={j.state === 'failed' ? j.failedReason : undefined}>
          {j.state === 'failed' && j.failedReason ? (
            colon > 0 ? (
              <>
                <span className="err-class">{j.failedReason.slice(0, colon + 1)}</span>
                {j.failedReason.slice(colon + 1)}
              </>
            ) : (
              j.failedReason
            )
          ) : null}
        </td>
      )}
    </tr>
  )
}
