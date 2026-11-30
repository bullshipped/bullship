// The Schedulers page: every job scheduler on the connection in one table, with the same summary
// strip, rows and opened sheet as a queue's Schedulers tab. Chips filter by queue (?sq=) and the
// Sort select orders the rows (?ssort=).
import { ChevronDown } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { QueueListResponse, SchedulerRow, SchedulersResponse } from '@bullship/shared'
import { verdictOf } from '@bullship/shared'
import { formatCount, usePolled } from './api.ts'
import { Dot, Frame, PageSkeleton, useConfirm, visibleName } from './components.tsx'
import { go, homeHref, schedulersHref, withParams } from './router.ts'
import { SchedulerList, Summary, moreText } from './SchedulersTab.tsx'

const enc = encodeURIComponent
export const schedulersPath = (conn: string) => `/c/${enc(conn)}/schedulers`

type Sort = 'next' | 'failed' | 'name' | 'queue'
const SORT_LABEL: Record<Sort, string> = {
  next: 'Next run',
  failed: 'Last run failed first',
  name: 'Name',
  queue: 'Queue',
}

const byNext = (a: SchedulerRow, b: SchedulerRow) => (a.next ?? Infinity) - (b.next ?? Infinity)
const byName = (a: SchedulerRow, b: SchedulerRow) => a.id.localeCompare(b.id)
const failedLast = (s: SchedulerRow) => (s.runs[0]?.failed ? 0 : 1)

function sorted(rows: SchedulerRow[], sort: Sort) {
  const out = [...rows]
  if (sort === 'name') out.sort(byName)
  else if (sort === 'queue') out.sort((a, b) => (a.queue ?? '').localeCompare(b.queue ?? '') || byNext(a, b))
  else if (sort === 'failed') out.sort((a, b) => failedLast(a) - failedLast(b) || byNext(a, b))
  else out.sort(byNext)
  return out
}

export function SchedulersPage({
  conn,
  connName,
  params,
}: {
  conn: string
  connName: string
  params: URLSearchParams
}) {
  const { data, error, reload } = usePolled<SchedulersResponse>(schedulersPath(conn), 10_000)
  const rows = data?.schedulers ?? []
  const queues = [...new Set(rows.map((s) => s.queue!))].sort()
  // Health dots, the same colours as the sidebar, for the queues that have schedulers.
  const { data: health } = usePolled<QueueListResponse>(
    queues.length ? `/c/${enc(conn)}/queues?list=flat&pageSize=100&names=${enc(queues.map(enc).join(','))}` : null,
    10_000
  )
  const tones = Object.fromEntries((health?.queues ?? []).map((q) => [q.name, verdictOf(q).tone]))
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(t)
  }, [])
  const [dialog, ask] = useConfirm()
  const [note, setNote] = useState<string>()

  const sq = params.get('sq') ?? undefined
  const sort = (Object.keys(SORT_LABEL) as Sort[]).includes(params.get('ssort') as Sort)
    ? (params.get('ssort') as Sort)
    : 'next'
  const set = (changes: Record<string, string | undefined>) =>
    go(schedulersHref(conn, withParams(params, changes)), true)
  const shown = sorted(sq ? rows.filter((s) => s.queue === sq) : rows, sort)

  return (
    <Frame
      crumbs={[
        <a key="c" href={homeHref(conn)}>
          {connName}
        </a>,
        <span key="s" className="here">
          Schedulers
        </span>,
      ]}
    >
      <div className="page queue gs">
        <header className="gs-head">
          <h1>Schedulers</h1>
          <span className="muted">
            Every repeating job on <b>{connName}</b>
          </span>
        </header>
        {error && !data && <div className="error">{error}</div>}
        {!data ? (
          !error && (
            <PageSkeleton
              stats={['Schedulers', 'Next run', 'Last runs', 'Ending soon']}
              bar
              columns={['Scheduler', 'Schedule', 'Next 24 hours', 'Next run', 'Last 10 runs', 'Last run', '']}
            />
          )
        ) : !rows.length ? (
          <div className="card wk-empty">
            <span className="dot" />
            <div>
              <b>No job schedulers on this connection yet.</b>
              <p className="muted">
                Schedulers are defined in code with <code>upsertJobScheduler</code>, and appear here once one runs.
              </p>
            </div>
          </div>
        ) : (
          <div className="schedulers">
            <Summary rows={rows} total={data.total} now={now} queues={queues.length} />
            <div className="gs-bar">
              <div className="gs-chips" role="group" aria-label="Queue">
                <button type="button" aria-pressed={!sq} onClick={() => set({ sq: undefined })}>
                  All queues <span className="n">{formatCount(rows.length)}</span>
                </button>
                {queues.map((q) => (
                  <button key={q} type="button" aria-pressed={sq === q} onClick={() => set({ sq: q })}>
                    <Dot tone={tones[q] ?? 'idle'} />
                    <span className="mono">{visibleName(q)}</span>
                    <span className="n">{rows.filter((s) => s.queue === q).length}</span>
                  </button>
                ))}
              </div>
              <label className="sort-select">
                <span className="muted">Sort</span>
                <select
                  value={sort}
                  onChange={(e) => set({ ssort: e.target.value === 'next' ? undefined : e.target.value })}
                  aria-label="Sort schedulers"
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
            <SchedulerList
              conn={conn}
              rows={shown}
              from={data.now}
              now={now}
              tones={tones}
              ask={ask}
              setNote={setNote}
              reload={reload}
            />
            <p className="wk-foot">
              {moreText(rows.length, data.total)} Every job scheduler (<code>upsertJobScheduler</code>) on this
              connection. Click a row to see the job it adds; the queue link opens that queue's Schedulers tab.
            </p>
          </div>
        )}
      </div>
      {dialog}
    </Frame>
  )
}
