import { ChevronDown, ChevronRight, Folder, List, RotateCcw, Search, X } from 'lucide-react'
import { Fragment, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import type {
  QueueDetail,
  QueueErrorsResponse,
  QueueFilter,
  QueueListResponse,
  QueueDismissal,
  QueueSort,
  QueueSummary,
  SortDir,
} from '@bullship/shared'
import { QUEUE_FILTERS, QUEUE_SORTS } from '@bullship/shared'
import {
  OTHER_GROUP,
  QUEUE_FILTER_MATCH,
  THROUGHPUT_MINUTES,
  groupQueues,
  sortQueues,
  throughputOf,
  verdictOf,
  type QueueGroup,
} from '@bullship/shared'
import { answerTime, api, bulkOf, formatCount, post, usePolled } from './api.ts'
import { useDenied } from './auth.tsx'
import { ColumnDrag, useColumnOrder } from './ColumnDrag.tsx'
import {
  Dot,
  Frame,
  LiveDot,
  LoadError,
  Pager,
  QueueName,
  Skeleton,
  SortHeader,
  Sparkline,
  StepChart,
  useConfirm,
  useHold,
  visibleName,
} from './components.tsx'
import { verdict } from './QueueHealth.tsx'
import { SparkHover } from './SparkHover.tsx'
import { wall } from './prefs.ts'
import { go, homeHref, isTyping, queueHref, settingsHref, withParams } from './router.ts'

const enc = encodeURIComponent
const PAGE_SIZE = 50
// Each connection's queue count, kept across visits, so Queues opens straight on the request it
// used last time (and finds that answer cached) instead of starting on the server-side list.
export const fleetSize = new Map<string, number>()
// When the answer behind each fleetSize arrived. The queue list and the sidebar switch requests on
// the count, so a cached answer from before the fleet crossed a threshold would switch them back,
// and the other cached answer forth again, without end ("Maximum update depth exceeded").
const fleetAt = new Map<string, number>()
/** Records a connection's queue count from the answer to `path`, unless a newer answer set it; true when it changed. */
export function noteFleetSize(conn: string, size: number, path: string): boolean {
  const at = answerTime(path)
  if (at < (fleetAt.get(conn) ?? 0)) return false
  fleetAt.set(conn, at)
  if (fleetSize.get(conn) === size) return false
  fleetSize.set(conn, size)
  return true
}
/** Every queue of a fleet that fits on one page; the sidebar polls it too then, sharing the request. */
// Both carry the queues dismissed from the attention badge; the second leaves them out of its rows.
export const localPath = (conn: string) => `/c/${enc(conn)}/queues?pageSize=${PAGE_SIZE}&list=flat&dismissals=1`
const attentionPath = (conn: string) =>
  `/c/${enc(conn)}/queues?filter=attention&sort=health&dir=asc&pageSize=${ATTENTION_ROWS}&dismissals=1`

/** What Queues opens with, for the sidebar to preload; `total` is the connection's queue count. */
export function homePaths(conn: string, total: number): string[] {
  if (!fleetSize.has(conn)) fleetSize.set(conn, total)
  return fleetSize.get(conn)! <= PAGE_SIZE ? [localPath(conn)] : [attentionPath(conn)]
}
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
const COMPLETED_HELP = 'Completed jobs BullMQ still keeps (removeOnComplete may drop older ones)'
const THROUGHPUT_HELP = `Jobs finished (completed and failed) per minute, average of the last ${THROUGHPUT_MINUTES} full minutes`

/** The table's columns: every sort plus the sparkline. */
type Column = QueueSort | 'spark'
/**
 * Each column's header and grid width, in the order they first show. `narrow` is the width on a
 * narrow screen; columns without one are hidden there. The Queue column stays first.
 */
const COLUMNS: Record<
  Column,
  { label: string; width: string; narrow?: string; numeric?: boolean; title?: string; noGroup?: boolean }
> = {
  name: { label: 'Queue', width: 'minmax(200px, 1.2fr)', narrow: 'minmax(120px, 1fr)' },
  health: { label: 'Status', width: '120px', noGroup: true },
  waiting: { label: 'Waiting', width: '80px', narrow: '60px', numeric: true },
  active: { label: 'Active', width: '72px', numeric: true },
  completed: { label: 'Completed', width: '120px', numeric: true, title: COMPLETED_HELP },
  failed: { label: 'Failed', width: '80px', narrow: '60px', numeric: true, title: 'Failed jobs kept in Redis' },
  workers: { label: 'Workers', width: '80px', narrow: '56px', numeric: true },
  throughput: { label: 'Throughput', width: '104px', numeric: true, title: THROUGHPUT_HELP },
  spark: {
    label: 'Last 30 min',
    width: 'minmax(140px, 1fr)',
    title: 'Jobs finished each minute in the last 30 minutes',
    noGroup: true,
  },
}
const DEFAULT_ORDER = Object.keys(COLUMNS) as Column[]
const FIXED: readonly Column[] = ['name']
const COLUMN_LABELS = Object.fromEntries(DEFAULT_ORDER.map((c) => [c, COLUMNS[c].label])) as Record<Column, string>
const COLUMNS_KEY = 'bullship-queue-columns'

/** The sort picked last, kept in this browser, for a visit whose URL names none. */
const SORT_KEY = 'bullship-queue-sort'
function storedSort(): { sort?: string; dir?: string } {
  try {
    const v = JSON.parse(localStorage.getItem(SORT_KEY) ?? 'null')
    return v && typeof v === 'object' ? v : {}
  } catch {
    return {}
  }
}
const FILTER_LABEL: Record<QueueFilter, string> = {
  all: 'All',
  attention: 'Needs attention',
  failed: 'Has failed jobs',
  paused: 'Paused',
}

/**
 * Home: an attention bar, the fleet overview, then every queue in one table, worst first.
 * Rows open the queue page. Filter, search, sort, page and the keyboard cursor are in the URL
 * (?show=&search=&sort=&dir=&page=&sel=).
 */
export function HomePage({
  conn,
  connName,
  params,
}: {
  conn: string
  connName: string
  host?: string
  params: URLSearchParams
}) {
  const search = params.get('search') ?? ''
  // A URL that names a sort wins; otherwise the sort picked last in this browser.
  const kept = params.has('sort') || params.has('dir') ? {} : storedSort()
  const showParam = params.get('show') as QueueFilter | null
  const show: QueueFilter = showParam && (QUEUE_FILTERS as readonly string[]).includes(showParam) ? showParam : 'all'
  const sortParam = (params.get('sort') ?? kept.sort) as QueueSort | undefined
  const sort: QueueSort = sortParam && (QUEUE_SORTS as readonly string[]).includes(sortParam) ? sortParam : 'health'
  const dirParam = params.get('dir') ?? kept.dir
  const dir: SortDir = dirParam === 'desc' || dirParam === 'asc' ? dirParam : FIRST_DIR[sort]
  const page = Math.max(1, Number(params.get('page')) || 1)
  const sel = params.get('sel')
  const set = (changes: Record<string, string | number | undefined | null>, replace = true) =>
    go(homeHref(conn, withParams(params, changes)), replace)

  const listParam =
    params.get('list') === 'groups' || params.get('list') === 'flat' ? (params.get('list') as 'groups' | 'flat') : null
  const [flipped, toggleGroup] = useGroupState(conn)
  const [columns, setColumns, columnsMoved] = useColumnOrder<Column>(COLUMNS_KEY, DEFAULT_ORDER)
  // The grid tracks follow the column order, on wide screens and on narrow ones (fewer columns).
  const gridStyle = {
    '--qcols': columns.map((c) => COLUMNS[c].width).join(' '),
    '--qcols-narrow': columns.flatMap((c) => COLUMNS[c].narrow ?? []).join(' '),
  } as CSSProperties

  // When every queue fits on one page, fetch them all once and filter, search and group in the
  // browser, so switching a filter or opening a group needs no round trip. Larger fleets do
  // that on the server, which sends rows only for open groups.
  const fleet = fleetSize.get(conn)
  const local = fleet !== undefined && fleet <= PAGE_SIZE
  const groupQuery = `&list=${listParam ?? 'auto'}&flip=${encList(flipped)}`
  const listPath = local
    ? localPath(conn)
    : `/c/${enc(conn)}/queues?page=${page}&pageSize=${PAGE_SIZE}&sort=${sort}&dir=${dir}&filter=${show}&search=${enc(search)}${groupQuery}`
  const {
    data: polled,
    dataPath,
    error,
    status: httpStatus,
    updatedAt,
    reload: reloadList,
  } = usePolled<QueueListResponse>(listPath, 3_000)
  // Switching to the local list keeps the last server response until the flat one arrives; a grouped
  // response has no rows of its own, so filtering it here would read as "no queues". Wait instead.
  const data = local && polled?.view === 'groups' ? undefined : polled
  // A local answer holds every queue; a server answer counts them all only without a search.
  if (data && dataPath === localPath(conn)) noteFleetSize(conn, data.total, dataPath)
  else if (data && dataPath === listPath && !search) noteFleetSize(conn, data.filterCounts.all, dataPath)
  // Sorting a fleet that fits on one page happens here too, so it is instant and keeps the URL fixed.
  const view =
    local && data ? filterLocally({ ...data, queues: sortQueues(data.queues, sort, dir) }, show, search) : data
  // Fewer than two groups is not worth grouping, so the Grouped / Flat switch hides and the list stays flat.
  const canGroup = !!view && view.grouping.on && view.groupCount >= 2
  const grouped = !canGroup ? false : local ? (listParam ?? 'groups') === 'groups' : view!.view === 'groups'
  const liveGroups =
    view && grouped
      ? local
        ? groupQueues(
            data!.queues.map((q) => q.name),
            view.queues,
            view.grouping,
            new Set(flipped)
          )
        : (view.groups ?? [])
      : null
  // Live refreshes keep rows in place under the pointer; a sort, filter, page or group the user picks applies at once.
  const stable = useStableOrder<Pick<QueueGroup, 'key' | 'open' | 'rows'>>(
    liveGroups ?? (view ? [{ key: null, open: true, rows: view.queues }] : undefined),
    `${sort}:${dir}:${show}:${search}:${page}:${grouped}:${encList(flipped)}`,
    dataPath === listPath
  )
  const groups = liveGroups && (stable as QueueGroup[])
  const rows = stable.flatMap((g) => g.rows)
  // The attention bar sits above everything else, so the page waits for it too. A fleet on one
  // page already holds every queue, so its bar is read from that list instead of a request of its own.
  const { data: polledAttention, reload: reloadAttention } = usePolled<QueueListResponse>(
    local ? null : attentionPath(conn),
    5_000
  )
  const attention = local ? data && attentionOf(data) : polledAttention
  const hold = useHold((!!data && !!attention) || !!error)

  const tableRef = useRef<HTMLDivElement>(null)
  // "/" focuses the name filter.
  const filterRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '/' || isTyping(e) || e.metaKey || e.ctrlKey || e.altKey || document.querySelector('.overlay'))
        return
      e.preventDefault()
      filterRef.current?.focus()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // j/k and arrows move the keyboard cursor between rows; Enter opens that queue.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isTyping(e) || e.metaKey || e.ctrlKey || e.altKey || document.querySelector('.overlay')) return
      const i = rows.findIndex((q) => q.name === sel)
      if (e.key === 'j' || e.key === 'ArrowDown' || e.key === 'k' || e.key === 'ArrowUp') {
        e.preventDefault()
        const step = e.key === 'j' || e.key === 'ArrowDown' ? 1 : -1
        const next = rows[i === -1 ? 0 : Math.max(0, Math.min(rows.length - 1, i + step))]
        if (next) {
          set({ sel: next.name })
          document.querySelector<HTMLElement>(`[data-queue="${CSS.escape(next.name)}"]`)?.focus()
        }
      } else if (
        e.key === 'Enter' &&
        sel &&
        i >= 0 &&
        !(e.target instanceof HTMLButtonElement || e.target instanceof HTMLAnchorElement)
      ) {
        go(queueHref(conn, sel))
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [rows, sel, conn, params])

  const pages = view && !groups ? Math.max(1, Math.ceil(view.total / PAGE_SIZE)) : 1
  // A page past the end, such as a link kept after queues went away: open the last page instead.
  const pastEnd = !!view && !groups && dataPath === listPath && page > pages
  useEffect(() => {
    if (pastEnd) set({ page: pages === 1 ? undefined : pages })
  }, [pastEnd, pages])
  return (
    <Frame
      crumbs={[
        <span key="c">{connName}</span>,
        <span key="q" className="here">
          Queues
        </span>,
      ]}
      after={<LiveDot failed={!!error} />}
    >
      <div className={`page home${httpStatus === 503 ? ' stale' : ''}`} hidden={hold}>
        <AttentionBar conn={conn} data={attention} reload={local ? reloadList : reloadAttention}>
          <h1>Queues</h1>
        </AttentionBar>
        <LoadError error={error} status={httpStatus} since={updatedAt} />
        {data?.truncated && (
          <div className="notice">Showing the first {formatCount(data.filterCounts.all)} queues found.</div>
        )}
        {data ? <Overview data={data} /> : <OverviewSkeleton />}
        <div className="toolbar">
          <span className="filter-label">All queues</span>
          <div className="tabs" role="tablist" aria-label="Filter queues">
            {QUEUE_FILTERS.map((f) => (
              <button
                key={f}
                role="tab"
                aria-selected={f === show}
                onClick={() => set({ show: f === 'all' ? undefined : f, page: undefined }, false)}
              >
                {FILTER_LABEL[f]} <span className="count">{view ? formatCount(view.filterCounts[f]) : ''}</span>
              </button>
            ))}
          </div>
          <span className="spacer" />
          {(!view || canGroup) && (
            <div className="seg" role="group" aria-label="List layout">
              <button type="button" aria-pressed={grouped} onClick={() => set({ list: 'groups', page: undefined })}>
                <Folder size={14} aria-hidden="true" />
                Grouped
              </button>
              <button type="button" aria-pressed={view ? !grouped : false} onClick={() => set({ list: 'flat' })}>
                <List size={14} aria-hidden="true" />
                Flat
              </button>
            </div>
          )}
          <label className="search-input">
            <Search size={14} aria-hidden="true" />
            <input
              ref={filterRef}
              placeholder="Filter by name"
              aria-label="Filter queues by name"
              aria-keyshortcuts="/"
              value={search}
              onChange={(e) => set({ search: e.target.value, page: undefined })}
            />
            <kbd aria-hidden="true">/</kbd>
          </label>
        </div>
        <div className="qtable qcols" aria-label="Queues" ref={tableRef} style={gridStyle}>
          <div className="qrow head">
            {columns.map((column) => {
              const { label, numeric, title } = COLUMNS[column]
              return column === 'spark' ? (
                <span key={column} className="sorth" data-col={column}>
                  <span className="sorth-label" title={title}>
                    {label}
                  </span>
                </span>
              ) : (
                <SortHeader
                  key={column}
                  column={column}
                  label={label}
                  numeric={numeric}
                  title={title}
                  sort={sort}
                  dir={dir}
                  firstDir={FIRST_DIR[column]}
                  onSort={(c, d) => {
                    const first = c === 'health' && d === 'asc'
                    if (first) localStorage.removeItem(SORT_KEY)
                    else localStorage.setItem(SORT_KEY, JSON.stringify({ sort: c, dir: d }))
                    set({ sort: first ? undefined : c, dir: first ? undefined : d, page: undefined })
                  }}
                />
              )
            })}
          </div>
          {!data &&
            Array.from({ length: 6 }, (_, i) => (
              <div key={i} className="qrow qrow-skel" aria-hidden="true">
                {columns.map((c) => (
                  <span key={c} data-col={c} className={COLUMNS[c].numeric ? 'num' : undefined}>
                    {c === 'spark' ? null : (
                      <Skeleton width={c === 'name' ? `${[62, 48, 70, 55, 40, 58][i]}%` : c === 'health' ? 56 : 28} />
                    )}
                  </span>
                ))}
              </div>
            ))}
          {groups
            ? groups.map((g) => {
                const token = g.key ?? OTHER_GROUP
                return (
                  <Fragment key={token}>
                    <GroupRow group={g} columns={columns} onToggle={() => toggleGroup(token)} />
                    {g.rows.map((q) => (
                      <QueueRow
                        key={q.name}
                        q={q}
                        columns={columns}
                        conn={conn}
                        sel={sel}
                        onSelect={(n) => set({ sel: n })}
                        child
                      />
                    ))}
                  </Fragment>
                )
              })
            : rows.map((q) => (
                <QueueRow
                  key={q.name}
                  q={q}
                  columns={columns}
                  conn={conn}
                  sel={sel}
                  onSelect={(n) => set({ sel: n })}
                />
              ))}
          <SparkHover table={tableRef} rows={rows} generatedAt={data?.generatedAt} />
          <ColumnDrag table={tableRef} order={columns} fixed={FIXED} labels={COLUMN_LABELS} onReorder={setColumns} />
          {view && !pastEnd && (groups ? groups.length === 0 : rows.length === 0) && (
            <p className="caption empty">
              {search
                ? `No queue matches \u201c${search}\u201d.`
                : show !== 'all'
                  ? `No queues under \u201c${FILTER_LABEL[show]}\u201d.`
                  : 'No BullMQ queues found under this prefix.'}
            </p>
          )}
        </div>
        {pages > 1 && (
          <Pager page={page} pages={pages} setPage={(p) => set({ page: p === 1 ? undefined : p }, false)} />
        )}
        {groups && view ? (
          <p className="caption hint group-hint">
            {formatCount(view.groupCount)} group{view.groupCount === 1 ? '' : 's'} from{' '}
            {formatCount(view.filterCounts.all)} queues (split at <kbd>{view.grouping.sep}</kbd>). Groups with a problem
            start open. <a href={settingsHref(conn, 'grouping')}>Change grouping</a>
            {columnsMoved && <ResetColumns onReset={() => setColumns(null)} />}
          </p>
        ) : (
          <p className="caption hint">
            Click a column to sort, drag one to move it. Completed counts the jobs Redis still keeps, which{' '}
            <code>removeOnComplete</code> caps. <kbd>j</kbd> <kbd>k</kbd> move between queues, <kbd>←</kbd> <kbd>→</kbd>{' '}
            step through a queue's last 30 minutes, <kbd>Enter</kbd> opens one.
            {columnsMoved && <ResetColumns onReset={() => setColumns(null)} />}
          </p>
        )}
      </div>
    </Frame>
  )
}

function QueueRow({
  q,
  columns,
  conn,
  sel,
  onSelect,
  child,
}: {
  q: QueueSummary
  columns: Column[]
  conn: string
  sel: string | null
  onSelect: (name: string) => void
  child?: boolean
}) {
  const waiting = q.counts.waiting + q.counts.prioritized
  const v = verdictOf(q)
  const cell = (c: Column): ReactNode => {
    switch (c) {
      case 'name':
        return (
          <span className="qname" data-col={c}>
            <Dot tone={v.tone ?? 'idle'} />
            <QueueName name={q.name} title={q.name} />
          </span>
        )
      case 'health':
        return (
          <span data-col={c}>
            <span className="pill" data-tone={v.tone ?? 'idle'} title={q.health.label}>
              {v.word}
            </span>
          </span>
        )
      case 'waiting':
        return <Num col={c} n={waiting} />
      case 'active':
        return <Num col={c} n={q.counts.active} info={q.counts.active > 0} />
      case 'completed':
        return <Num col={c} n={q.counts.completed} />
      case 'failed':
        return <Num col={c} n={q.counts.failed} danger={q.counts.failed > 0} />
      case 'workers':
        return q.workers === null ? (
          <span className="num zero" data-col={c} title="This Redis server does not allow CLIENT LIST">
            —
          </span>
        ) : (
          <Num col={c} n={q.workers} danger={q.workers === 0 && waiting > 0} />
        )
      case 'throughput':
        return <Rate col={c} n={throughputOf(q)} />
      case 'spark':
        return (
          <span data-col={c}>
            <Sparkline spark={q.spark} fill />
          </span>
        )
    }
  }
  return (
    <a
      data-queue={q.name}
      className={`qrow${child ? ' in-grp' : ''}${q.name === sel ? ' sel' : ''}`}
      href={queueHref(conn, q.name)}
      onFocus={() => q.name !== sel && onSelect(q.name)}
    >
      {columns.map((c) => (
        <Fragment key={c}>{cell(c)}</Fragment>
      ))}
    </a>
  )
}

const WORST_TONE: Record<string, 'danger' | 'warning' | 'success' | 'paused' | 'idle'> = {
  Failing: 'danger',
  Stalled: 'danger',
  Degraded: 'warning',
  Healthy: 'success',
  Idle: 'idle',
  Paused: 'paused',
}
const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 })
const oneDecimal = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 })

/**
 * A group's header: toggles open and closed; sums its queues' counts. Its name runs on over the
 * columns right after it that have no group figure (Status, Last 30 min), so its counts have room.
 */
function GroupRow({ group: g, columns, onToggle }: { group: QueueGroup; columns: Column[]; onToggle: () => void }) {
  const tone = WORST_TONE[g.worst]
  const cells: ReactNode[] = []
  for (let i = 0; i < columns.length; i++) {
    const c = columns[i]
    if (c === 'name') {
      let span = 1
      while (COLUMNS[columns[i + span]]?.noGroup) span++
      cells.push(
        <span key={c} className="grp-name" data-col={c} style={{ '--span': span } as CSSProperties}>
          {g.open ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
          <Dot tone={tone} />
          {g.key === null ? <span>Other</span> : <span className="mono truncate">{g.key}</span>}
          <span className="faint">{formatCount(g.count)}</span>
          {g.attention > 0 && (
            <span className={`grp-att ${tone === 'danger' ? 'danger-text' : 'warn-text'}`}>
              {formatCount(g.attention)} need{g.attention === 1 ? 's' : ''} attention
            </span>
          )}
          {g.paused > 0 && <span className="grp-paused">{formatCount(g.paused)} paused</span>}
        </span>
      )
      i += span - 1
    } else if (c === 'waiting') cells.push(<Num key={c} col={c} n={g.sums.waiting} />)
    else if (c === 'active') cells.push(<Num key={c} col={c} n={g.sums.active} info={g.sums.active > 0} />)
    else if (c === 'completed')
      cells.push(
        <span
          key={c}
          data-col={c}
          className={`num${g.sums.completed === 0 ? ' zero' : ''}`}
          title={formatCount(g.sums.completed)}
        >
          {compact.format(g.sums.completed)}
        </span>
      )
    else if (c === 'failed') cells.push(<Num key={c} col={c} n={g.sums.failed} danger={g.sums.failed > 0} />)
    else if (c === 'workers')
      cells.push(
        g.sums.workers === null ? (
          <span key={c} data-col={c} className="num zero">
            —
          </span>
        ) : (
          <Num key={c} col={c} n={g.sums.workers} />
        )
      )
    else if (c === 'throughput') cells.push(<Rate key={c} col={c} n={g.sums.throughput} />)
    else cells.push(<span key={c} data-col={c} />)
  }
  return (
    <button type="button" className="qrow grp" aria-expanded={g.open} onClick={onToggle}>
      {cells}
    </button>
  )
}

/** Puts the columns back in their first order. */
function ResetColumns({ onReset }: { onReset: () => void }) {
  return (
    <>
      {' '}
      <button type="button" className="link-btn reset-cols" onClick={onReset}>
        Reset column order
      </button>
    </>
  )
}

const encList = (xs: string[]) => enc(xs.map(enc).join(','))

/**
 * Which groups the user opened or closed against their default.
 * Kept in this browser, per connection.
 */
function useGroupState(conn: string): [string[], (token: string) => void] {
  const key = `bullship-groups:${conn}`
  const read = (): string[] => {
    try {
      const v = JSON.parse(localStorage.getItem(key) ?? '')
      return Array.isArray(v.flip) ? v.flip : []
    } catch {
      return []
    }
  }
  const [flip, setFlip] = useState(read)
  useEffect(() => setFlip(read()), [key])
  const toggle = (t: string) => {
    const next = flip.includes(t) ? flip.filter((x) => x !== t) : [...flip, t]
    localStorage.setItem(key, JSON.stringify({ flip: next }))
    setFlip(next)
  }
  return [flip, toggle]
}

/** The server's filter and name search, applied to a list that already holds every queue. */
function filterLocally(data: QueueListResponse, show: QueueFilter, search: string): QueueListResponse {
  const needle = search.toLowerCase()
  const named = needle ? data.queues.filter((q) => q.name.toLowerCase().includes(needle)) : data.queues
  const filterCounts = { all: named.length, attention: 0, failed: 0, paused: 0 }
  for (const q of named)
    for (const f of ['attention', 'failed', 'paused'] as const) if (QUEUE_FILTER_MATCH[f](q)) filterCounts[f]++
  const queues = show === 'all' ? named : named.filter(QUEUE_FILTER_MATCH[show])
  return { ...data, queues, total: queues.length, filterCounts }
}

const ATTENTION_KEY = 'bullship-attention-open'
const ATTENTION_ROWS = 10

/** What attentionPath answers, worked out from a list that holds every queue. */
function attentionOf(data: QueueListResponse): QueueListResponse {
  const all = filterLocally({ ...data, queues: sortQueues(data.queues, 'health', 'asc') }, 'attention', '')
  if (data.dismissed) all.queues = all.queues.filter((q) => !Object.hasOwn(data.dismissed!, q.name))
  all.total = all.queues.length
  return { ...all, queues: all.queues.slice(0, ATTENTION_ROWS), pageSize: ATTENTION_ROWS }
}

/**
 * The page title, with a badge beside it while queues are failing, stalled or degraded, worst
 * first. The badge sits in the title's row, so it comes and goes without moving the page. Open,
 * a list below gives each queue its headline and reason, read from its own detail only while open.
 */
function AttentionBar({
  conn,
  data,
  reload,
  children,
}: {
  conn: string
  data?: QueueListResponse
  /** Asks again for `data`, after a dismiss or restore. */
  reload: () => void
  children: ReactNode
}) {
  // Open is what the user last chose, but a list that would appear on its own when a queue starts
  // needing attention mid-visit stays shut, so the page below never jumps without a click.
  const [open, setOpen] = useState<boolean>()
  const [note, setNote] = useState<string>()
  const denied = useDenied('operator')
  const dismissed = Object.entries(data?.dismissed ?? {}).sort(([a], [b]) => a.localeCompare(b))
  const n = data?.total ?? 0
  if (data && open === undefined) setOpen(n > 0 && localStorage.getItem(ATTENTION_KEY) === '1')
  if (data && n === 0 && !dismissed.length && open) setOpen(false)
  const worst = !!data?.queues.some((q) => verdictOf(q).tone === 'danger')
  const toggle = () => {
    localStorage.setItem(ATTENTION_KEY, open ? '0' : '1')
    setOpen(!open)
  }
  const setDismissed = async (name: string, value: boolean) => {
    try {
      await api(`/c/${enc(conn)}/queues/${enc(name)}/attention`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dismissed: value }),
      })
      setNote(
        value
          ? `Dismissed ${visibleName(name)} for everyone. It comes back if it gets worse or has a new problem.`
          : undefined
      )
    } catch (e) {
      setNote((e as Error).message)
    }
    reload()
  }
  return (
    <>
      <div className="home-head">
        {children}
        {/* Only dismissed queues left: a quiet badge, so they can still be seen and restored. */}
        {data && n === 0 && dismissed.length > 0 && (
          <section className="att-badge" aria-label="Queues dismissed from Needs attention">
            <button
              type="button"
              className="att-toggle"
              data-tone="quiet"
              aria-expanded={!!open}
              aria-controls="att-list"
              onClick={toggle}
            >
              <span className="att-count">{formatCount(dismissed.length)} dismissed</span>
              <ChevronDown className="att-chev" size={14} aria-hidden="true" />
            </button>
          </section>
        )}
        {data && n > 0 && (
          <section className="att-badge" aria-label="Queues that need attention">
            <button
              type="button"
              className="att-toggle"
              data-tone={worst ? 'danger' : 'warning'}
              aria-expanded={!!open}
              aria-controls="att-list"
              onClick={toggle}
            >
              <i aria-hidden="true" />
              <span className="att-count">
                {n === 1 ? '1 queue needs attention' : `${formatCount(n)} queues need attention`}
              </span>
              <span className="att-names mono">
                {data.queues.map((q) => visibleName(q.name)).join(', ')}
                {n > data.queues.length ? ', …' : ''}
              </span>
              <ChevronDown className="att-chev" size={14} aria-hidden="true" />
            </button>
          </section>
        )}
      </div>
      {data && open && (
        <div className="att-list" id="att-list">
          {note && (
            <p className="att-row att-note" role="status">
              {note}
            </p>
          )}
          {data.queues.map((q) => (
            <AttentionRow
              key={q.name}
              conn={conn}
              summary={q}
              denied={denied}
              onDismiss={() => void setDismissed(q.name, true)}
            />
          ))}
          {n > data.queues.length && (
            <a className="att-row att-more" href={homeHref(conn, { show: 'attention' })}>
              {formatCount(n - data.queues.length)} more in the table below
            </a>
          )}
          {dismissed.length > 0 && (
            <details className="att-dismissed" open={n === 0 || undefined}>
              <summary className="att-row att-more">
                {formatCount(dismissed.length)} dismissed, back if they get worse or have a new problem
              </summary>
              {dismissed.map(([name, d]) => (
                <DismissedRow
                  key={name}
                  conn={conn}
                  name={name}
                  d={d}
                  denied={denied}
                  onRestore={() => void setDismissed(name, false)}
                />
              ))}
            </details>
          )}
        </div>
      )}
    </>
  )
}

/** A queue dismissed from the badge: its name, why it was dismissed, and Restore. */
function DismissedRow({
  conn,
  name,
  d,
  denied,
  onRestore,
}: {
  conn: string
  name: string
  d: QueueDismissal
  denied: string | false
  onRestore: () => void
}) {
  const at = wall(d.at)
  const when =
    at.toDateString() === wall(Date.now()).toDateString()
      ? at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      : at.toLocaleDateString([], { day: 'numeric', month: 'short' })
  return (
    <div className="att-row">
      <a className="att-main" href={queueHref(conn, name)}>
        <span className="att-name">
          <Dot />
          <QueueName name={name} title={name} />
        </span>
        <span className="att-why">
          {d.word} when {d.by ?? 'someone'} dismissed it at {when}
        </span>
      </a>
      <button type="button" className="sm" disabled={!!denied} title={denied || undefined} onClick={onRestore}>
        Restore
      </button>
    </div>
  )
}

function AttentionRow({
  conn,
  summary,
  denied,
  onDismiss,
}: {
  conn: string
  summary: QueueSummary
  denied: string | false
  onDismiss: () => void
}) {
  const base = `/c/${enc(conn)}/queues/${enc(summary.name)}`
  const { data: detail, reload } = usePolled<QueueDetail>(base, 5_000)
  const q = detail ?? null
  const { data: errors } = usePolled<QueueErrorsResponse>(
    (summary.recent?.failed ?? 0) > 0 ? `${base}/errors?minutes=30` : null,
    15_000
  )
  const [confirmDialog, ask] = useConfirm()
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<string>()
  const v = q ? verdict(q, errors) : null
  const word = verdictOf(summary).word
  const failed = (q ?? summary).counts.failed

  const retry = async () => {
    const bulk = bulkOf(failed)
    const ok = await ask({
      title: `Retry ${bulk.count} failed jobs?`,
      body: (
        <p>
          Moves failed jobs in <code>{summary.name}</code> back to waiting. Jobs that partly ran before failing will run
          again.{bulk.note}
        </p>
      ),
      confirmLabel: `Retry ${bulk.count} jobs`,
    })
    if (!ok) return
    setBusy(true)
    try {
      await post(`${base}/bulk/retry?state=failed`)
      setNote(`Moved ${bulk.count} jobs back to waiting.`)
      reload()
    } catch (e) {
      setNote((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="att-row">
      {confirmDialog}
      <a className="att-main" href={queueHref(conn, summary.name)}>
        <span className="att-name">
          <Dot tone={verdictOf(summary).tone === 'danger' ? 'danger' : 'warning'} />
          <QueueName name={summary.name} title={summary.name} />
        </span>
        <span className="att-text">
          <span>{v?.headline ?? <Skeleton width={180} />}</span>
          {/* Two lines from the start, so the row doesn't grow when the queue's detail lands. */}
          <span className="att-why" role={note ? 'status' : undefined}>
            {note ?? v?.why ?? <Skeleton width={260} />}
          </span>
        </span>
      </a>
      {word === 'Stalled' ? (
        <a className="btn sm" href={queueHref(conn, summary.name)}>
          View workers
        </a>
      ) : (
        failed > 0 && (
          <button type="button" className="sm" disabled={busy} onClick={retry}>
            <RotateCcw size={12} aria-hidden="true" />
            Retry {formatCount(failed)}
          </button>
        )
      )}
      <button
        type="button"
        className="icon-btn tip"
        aria-label={`Dismiss ${visibleName(summary.name)}`}
        data-tip={denied || 'Dismiss for everyone until it gets worse'}
        disabled={!!denied}
        onClick={onDismiss}
      >
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  )
}

function Num({ col, n, danger, info }: { col: Column; n: number; danger?: boolean; info?: boolean }) {
  return (
    <span data-col={col} className={`num${danger ? ' danger-text' : info ? ' info-text' : n === 0 ? ' zero' : ''}`}>
      {formatCount(n)}
    </span>
  )
}

/** Jobs a minute: one decimal under 10, so a slow queue doesn't read as stopped; a dash without worker metrics. */
function Rate({ col, n }: { col: Column; n: number | null }) {
  if (n === null)
    return (
      <span data-col={col} className="num zero" title="No worker metrics on this queue">
        —
      </span>
    )
  return (
    <span data-col={col} className={`num rate${n === 0 ? ' zero' : ''}`}>
      {n < 10 ? oneDecimal.format(n) : n < 10_000 ? formatCount(Math.round(n)) : compact.format(n)}
      <span className="unit">/min</span>
    </span>
  )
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
        <Stat
          label="Waiting"
          value={formatCount(totals.waiting + totals.prioritized)}
          sub={`across ${formatCount(data.total)} queue${data.total === 1 ? '' : 's'}`}
        />
        <Stat
          label="Failed"
          value={formatCount(totals.failed)}
          sub={!tp ? 'kept in Redis' : failed30 ? `${formatCount(failed30)} in the last 30 min` : 'none in 30 min'}
        />
        <Stat
          label="Throughput"
          value={
            tp ? (
              <>
                {formatCount(Math.round(finished / tp.completed.length))}
                <span className="unit">/min</span>
              </>
            ) : (
              '—'
            )
          }
          sub={tp ? 'average, last 30 min' : 'enable worker metrics'}
        />
        <Stat
          label="Workers"
          value={overall.workers === null ? '—' : formatCount(overall.workers)}
          sub={
            overall.workers === null
              ? 'CLIENT LIST not allowed'
              : overall.queuesWithoutWorkers
                ? `${formatCount(overall.queuesWithoutWorkers)} queue${overall.queuesWithoutWorkers === 1 ? ' has' : 's have'} jobs but no workers`
                : 'all queues with jobs have one'
          }
        />
      </div>
      <div className="chart-head">
        <span>Jobs per minute, last 30 min</span>
        <span className="legend">
          <span>
            <i className="completed" />
            Completed
          </span>
          <span>
            <i className="failed" />
            Failed
          </span>
        </span>
      </div>
      <div className="chart-body">
        {tp ? (
          <StepChart series={tp} />
        ) : (
          <p className="caption">No throughput data. BullMQ records it when workers run with the metrics option.</p>
        )}
      </div>
    </section>
  )
}

/** The overview before its first answer, at its loaded size, so the table below never moves. */
function OverviewSkeleton() {
  return (
    <section className="card overview" aria-busy="true" aria-label="Overview">
      <div className="stats">
        {['Waiting', 'Failed', 'Throughput', 'Workers'].map((label, i) => (
          <Stat
            key={label}
            label={label}
            value={<Skeleton width={[56, 64, 48, 32][i]} height={22} />}
            sub={<Skeleton width={`${[60, 70, 55, 75][i]}%`} />}
          />
        ))}
      </div>
      <div className="chart-head">
        <span>Jobs per minute, last 30 min</span>
      </div>
      <div className="chart-body chart-skel" />
    </section>
  )
}

function Stat({ label, value, sub }: { label: string; value: ReactNode; sub: ReactNode }) {
  return (
    <div className="stat">
      <span className="stat-label">{label}</span>
      <span className="stat-value">{value}</span>
      <span className="stat-sub">{sub}</span>
    </div>
  )
}

/**
 * Keeps the rows where they are while the pointer is over the table or a row has focus, so a
 * 3-second refresh never moves the row you are about to click. Rows take their new numbers in
 * place; new rows are appended to their group, and rows that left stay until the pointer does.
 * Takes the flat list as one group. A new `orderKey` (a sort, filter, page or group the user
 * picked) shows in full as soon as `ready` says the groups answer it, pointer or not: the sort
 * header the user just clicked is in the table and keeps focus.
 */
function useStableOrder<G extends { key: string | null; open: boolean; rows: QueueSummary[] }>(
  groups: G[] | undefined,
  orderKey: string,
  ready: boolean
): G[] {
  const hovering = useRef(false)
  const shown = useRef<G[]>([])
  const lastKey = useRef(orderKey)
  const pending = useRef(false)
  useEffect(() => {
    const enter = (e: MouseEvent) => {
      hovering.current = !!document.querySelector('.qtable')?.contains(e.target as Node)
    }
    window.addEventListener('mouseover', enter)
    return () => window.removeEventListener('mouseover', enter)
  }, [])
  if (!groups) return []
  if (lastKey.current !== orderKey) {
    lastKey.current = orderKey
    pending.current = true
  }
  const userChanged = pending.current && ready
  if (userChanged) pending.current = false
  const frozen = hovering.current || !!document.querySelector('.qtable')?.contains(document.activeElement)
  if (!frozen || userChanged || shown.current.length === 0) {
    shown.current = groups
    return groups
  }
  const byKey = new Map(groups.map((g) => [g.key, g]))
  const latest = new Map(groups.flatMap((g) => g.rows).map((q) => [q.name, q]))
  // Each queue shows once, also when it moved to another group or the list changed shape.
  const placed = new Set<string>()
  const place = (rows: QueueSummary[]) => rows.filter((q) => !placed.has(q.name) && placed.add(q.name))
  const next = shown.current.map((was) => {
    const now = byKey.get(was.key)
    if (now && now.open !== was.open) return { ...now, rows: place(now.rows) }
    return { ...(now ?? was), rows: place(was.rows.map((q) => latest.get(q.name) ?? q)) }
  })
  for (const g of next) {
    const now = byKey.get(g.key)
    if (now) g.rows.push(...place(now.rows))
  }
  const shownKeys = new Set(shown.current.map((g) => g.key))
  shown.current = [...next, ...groups.filter((g) => !shownKeys.has(g.key)).map((g) => ({ ...g, rows: place(g.rows) }))]
  return shown.current
}
