// The queue page's Schedulers tab: BullMQ job schedulers (upsertJobScheduler), read from their
// keys in Redis. Rows show the schedule in words, the next 24 hours, and the last 10 runs, which
// are the scheduler's jobs (ids "repeat:<scheduler id>:<millis>"). A row opens into a sheet with
// the template the scheduler adds and each recent run.
import { ChevronRight, Copy, Play, Trash2 } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import type { HealthTone, SchedulerRow, SchedulerRun, SchedulersResponse } from '@bullship/shared'
import { api, formatCount, post, usePolled } from './api.ts'
import { useDenied } from './auth.tsx'
import { Dot, KV, PageSkeleton, RowMenu, visibleName } from './components.tsx'
import { hhmm } from './jobFilters.ts'
import { jobHref, queueHref } from './router.ts'
import { wall } from './prefs.ts'

type Ask = (o: {
  title: string
  body: ReactNode
  confirmLabel: string
  typeToConfirm?: string
  danger?: boolean
}) => Promise<boolean>

const enc = encodeURIComponent
const MIN = 60_000
const HOUR = 3_600_000
const DAY = 86_400_000
const WEEKDAYS = ['Sundays', 'Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays']

const dayMonth = (ms: number) => wall(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })
const weekday = (ms: number) => wall(ms).toLocaleDateString('en-GB', { weekday: 'short' })
const startOfDay = (ms: number) => wall(ms).setHours(0, 0, 0, 0)

/** "14:30", "Tomorrow 06:00", "Mon 09:00", or "30 Nov 09:00". */
function when(ms: number, now: number) {
  const days = Math.round((startOfDay(ms) - startOfDay(now)) / DAY)
  if (days === 0) return hhmm(ms)
  if (days === 1) return `Tomorrow ${hhmm(ms)}`
  if (days === -1) return `Yesterday ${hhmm(ms)}`
  if (Math.abs(days) < 7) return `${weekday(ms)} ${hhmm(ms)}`
  return `${dayMonth(ms)} ${hhmm(ms)}`
}
/** "5 s", "8 min", "15 h 38 min", "5 d". */
function span(ms: number) {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`
  if (ms < MIN - 500) return `${Math.round(ms / 1000)} s`
  const m = Math.max(1, Math.round(ms / MIN))
  if (m < 60) return `${m} min`
  if (m < 1440) return m % 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m / 60} h`
  return `${Math.round(m / 1440)} d`
}
const dur = (ms: number) => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1).replace(/\.0$/, '')} s`)

function everyText(ms: number) {
  for (const [n, unit] of [
    [DAY, 'day'],
    [HOUR, 'hour'],
    [MIN, 'minute'],
    [1000, 'second'],
  ] as const) {
    if (ms % n === 0) return ms === n ? `Every ${unit}` : `Every ${ms / n} ${unit}s`
  }
  return `Every ${ms} ms`
}

/** The common cron shapes in words; null for anything else. */
function cronText(pattern: string): string | null {
  const f = pattern.trim().split(/\s+/)
  if (f.length === 6 && f[0] === '0') f.shift()
  if (f.length !== 5) return null
  const [mi, h, dom, mon, dow] = f
  const num = (s: string) => /^\d+$/.test(s)
  const at = `${h.padStart(2, '0')}:${mi.padStart(2, '0')}`
  if (dom === '*' && mon === '*' && dow === '*') {
    if (mi === '*' && h === '*') return 'Every minute'
    const everyMin = /^\*\/(\d+)$/.exec(mi)
    if (everyMin && h === '*') return `Every ${everyMin[1]} minutes`
    if (num(mi) && h === '*') return `Hourly at :${mi.padStart(2, '0')}`
    const everyHour = /^\*\/(\d+)$/.exec(h)
    if (everyHour && num(mi)) return `Every ${everyHour[1]} hours`
    if (num(mi) && num(h)) return `Daily at ${at}`
  }
  if (num(mi) && num(h) && dom === '*' && mon === '*') {
    if (num(dow)) return `${WEEKDAYS[Number(dow) % 7]} at ${at}`
    if (dow === '1-5') return `Weekdays at ${at}`
  }
  if (num(mi) && num(h) && num(dom) && mon === '*' && dow === '*') return `Monthly on day ${dom} at ${at}`
  return null
}

const repeats = (s: SchedulerRow) =>
  s.every ? everyText(s.every) : (s.pattern && cronText(s.pattern)) || 'Custom schedule'
const patternText = (s: SchedulerRow) => (s.pattern ? s.pattern : `every ${s.every ?? 0} ms`)
function limitText(s: SchedulerRow) {
  const parts = []
  if (s.limit) parts.push(`${s.iterationCount ?? 0} of ${s.limit}`)
  if (s.endDate) parts.push(`ends ${dayMonth(s.endDate)}`)
  return parts.join(', ')
}
/** Milliseconds between runs, from `every`, the upcoming runs, or the last runs. */
function interval(s: SchedulerRow) {
  if (s.every) return s.every
  if (s.upcoming.length >= 2) return s.upcoming[1] - s.upcoming[0]
  const at = s.runs.map(scheduledAt)
  return at.length >= 2 ? Math.abs(at[0] - at[1]) : DAY
}
/** The time the run was scheduled for, from its id "repeat:<scheduler>:<millis>". */
const scheduledAt = (r: SchedulerRun) => Number(r.id.slice(r.id.lastIndexOf(':') + 1)) || r.at
/** "SMTPError · 421 4.7.0 Too many…": the error class, then the rest (the cell ellipsises it). */
function shortReason(reason = '') {
  const i = reason.indexOf(':')
  return i > 0 ? `${reason.slice(0, i)} · ${reason.slice(i + 1).trim()}` : reason
}
function nextPill(s: SchedulerRow) {
  return s.next ? `next ${weekday(s.next)} ${dayMonth(s.next)} ${hhmm(s.next)}` : s.ended ? 'ended' : 'no more runs'
}
/** Why an ended scheduler adds no more jobs. */
function endedText(s: SchedulerRow, now: number) {
  if (s.limit && (s.iterationCount ?? 0) >= s.limit) return `ran ${formatCount(s.limit)} of ${formatCount(s.limit)}`
  if (s.endDate && s.endDate <= now) return `end date ${when(s.endDate, now)}`
  return 'its next job is gone'
}
const runCount = (n: number) => `${formatCount(n)} ${n === 1 ? 'run' : 'runs'}`
/** Says so when the server listed only the schedulers that run soonest. */
export function moreText(listed: number, total: number) {
  return total > listed
    ? `Showing the ${formatCount(listed)} of ${formatCount(total)} schedulers that run soonest.`
    : ''
}

function useNow(ms: number) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms)
    return () => clearInterval(t)
  }, [ms])
  return now
}

export function SchedulersTab(props: {
  conn: string
  queue: string
  base: string
  ask: Ask
  setNote: (n: string) => void
}) {
  const { conn, queue, base } = props
  const { data, error, reload } = usePolled<SchedulersResponse>(`${base}/schedulers`, 10_000)
  const now = useNow(30_000)

  if (error && !data) return <div className="error">{error}</div>
  if (!data)
    return (
      <PageSkeleton
        stats={['Schedulers', 'Next run', 'Last runs', 'Ending soon']}
        columns={['Scheduler', 'Schedule', 'Next 24 hours', 'Next run', 'Last 10 runs', 'Last run', '']}
        rows={3}
      />
    )
  const rows = data.schedulers
  if (!rows.length) {
    return (
      <div className="card wk-empty">
        <span className="dot" />
        <div>
          <b>No job schedulers.</b>
          <p className="muted">
            Schedulers are defined in code with <code>upsertJobScheduler</code>, and appear here once one runs on this
            queue.
          </p>
        </div>
      </div>
    )
  }

  return (
    <div className="schedulers">
      <Summary rows={data.schedulers} total={data.total} now={now} />
      <SchedulerList
        conn={conn}
        queue={queue}
        rows={data.schedulers}
        from={data.now}
        now={now}
        ask={props.ask}
        setNote={props.setNote}
        reload={reload}
      />
      <p className="wk-foot">
        {moreText(rows.length, data.total)} Schedulers are defined in code with <code>upsertJobScheduler</code>. Run now
        adds one job from the template without changing the schedule. Remove is in the ⋯ menu. Click a row to see the
        job it adds. Last runs come from the newest {formatCount(data.scanned)} finished jobs.
      </p>
    </div>
  )
}

/**
 * The scheduler table, shared by a queue's Schedulers tab and the connection-wide Schedulers page.
 * Rows from the page carry their queue, shown under the id with the queue's health dot.
 */
export function SchedulerList(props: {
  conn: string
  /** The queue tab's queue; rows from the Schedulers page carry their own. */
  queue?: string
  rows: SchedulerRow[]
  from: number
  now: number
  tones?: Record<string, HealthTone | undefined>
  ask: Ask
  setNote: (n: string) => void
  reload: () => void
}) {
  const { conn, rows, now } = props
  const data = { now: props.from }
  const [open, setOpen] = useState<Set<string>>(new Set())
  const denied = useDenied('operator')
  const queueOf = (s: SchedulerRow) => s.queue ?? props.queue ?? ''
  const baseOf = (s: SchedulerRow) => `/c/${enc(conn)}/queues/${enc(queueOf(s))}`
  const keyOf = (s: SchedulerRow) => `${queueOf(s)}\u0000${s.id}`
  const runNow = async (s: SchedulerRow) => {
    try {
      const { jobId } = await post<{ jobId?: string }>(`${baseOf(s)}/schedulers/${enc(s.id)}/run`)
      props.setNote(`Added job #${jobId ?? '?'} from ${s.id}. The schedule is unchanged.`)
      props.reload()
    } catch (e) {
      props.setNote((e as Error).message)
    }
  }
  const remove = async (s: SchedulerRow) => {
    const ok = await props.ask({
      title: `Remove ${s.id}?`,
      body: (
        <p>
          Stops the schedule and removes its next delayed job. Jobs it already added stay. If the code still calls{' '}
          <code>upsertJobScheduler</code>, it comes back the next time that code runs.
        </p>
      ),
      confirmLabel: 'Remove',
      danger: true,
    })
    if (!ok) return
    try {
      await api(`${baseOf(s)}/schedulers/${enc(s.id)}`, { method: 'DELETE' })
      props.setNote(`Removed ${s.id}.`)
      props.reload()
    } catch (e) {
      props.setNote((e as Error).message)
    }
  }
  const toggle = (id: string) =>
    setOpen((o) => {
      const next = new Set(o)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  return (
    <table className="table sched-table">
      <colgroup>
        <col style={{ width: '18%' }} />
        <col style={{ width: '19%' }} />
        <col style={{ width: '15%' }} />
        <col style={{ width: '12%' }} />
        <col style={{ width: '9%' }} />
        <col style={{ width: '17%' }} />
        <col style={{ width: '13%' }} />
      </colgroup>
      <thead>
        <tr>
          <th>Scheduler</th>
          <th>Schedule</th>
          <th>
            Next 24 hours
            <div className="sc-axis">
              <span>now</span>
              <span>{hhmm(data.now + DAY / 2)}</span>
              <span>tmrw {hhmm(data.now + DAY)}</span>
            </div>
          </th>
          <th>Next run</th>
          <th>Last 10 runs</th>
          <th>Last run</th>
          <th>
            <span className="sr-only">Actions</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.flatMap((s) => {
          const isOpen = open.has(keyOf(s))
          const limit = limitText(s)
          const last = s.runs[0]
          const row = (
            <tr
              key={keyOf(s)}
              className={isOpen ? 'sc-row open' : 'sc-row'}
              aria-expanded={isOpen}
              onClick={() => toggle(keyOf(s))}
            >
              <td>
                <div className="sc-id">
                  <ChevronRight size={14} className="sc-chev" aria-hidden="true" />
                  <div>
                    <div className="mono one-line" title={s.id}>
                      {s.id}
                    </div>
                    {s.queue ? (
                      <a
                        className="sc-sub sc-queue one-line"
                        href={queueHref(conn, s.queue, { view: 'schedulers' })}
                        onClick={(e) => e.stopPropagation()}
                      >
                        <Dot tone={props.tones?.[s.queue] ?? 'idle'} />
                        <span className="mono">{visibleName(s.queue)}</span>
                      </a>
                    ) : (
                      <div className="sc-sub one-line">
                        adds <span className="mono">{s.name}</span>
                      </div>
                    )}
                  </div>
                </div>
              </td>
              <td>
                <div className="one-line" title={limit ? `${repeats(s)} · ${limit}` : undefined}>
                  {repeats(s)}
                  {limit && <span className="muted"> · {limit}</span>}
                </div>
                <div className="sc-sub mono one-line" title={`${patternText(s)}${s.tz ? ` · ${s.tz}` : ''}`}>
                  {patternText(s)}
                  {s.tz ? ` · ${s.tz}` : ''}
                </div>
              </td>
              <td>
                <MiniDay s={s} from={data.now} now={now} />
              </td>
              <td>
                {s.next ? (
                  <>
                    <div>{s.next <= now ? 'due now' : `in ${span(s.next - now)}`}</div>
                    <div className="sc-sub">{when(s.next, now)}</div>
                  </>
                ) : s.ended ? (
                  <>
                    <div className="faint">Ended</div>
                    <div className="sc-sub">{endedText(s, now)}</div>
                  </>
                ) : (
                  <span className="faint">No more runs</span>
                )}
              </td>
              <td>
                <RunTicks runs={s.runs} now={now} />
              </td>
              <td>
                {!last ? (
                  <span className="faint">None found</span>
                ) : last.failed ? (
                  <div title={last.reason}>
                    <span className="danger-text">Failed</span> <span className="muted">{when(last.at, now)}</span>
                    <div className="sc-sub one-line">{shortReason(last.reason)}</div>
                  </div>
                ) : (
                  <div>
                    Completed <span className="muted">{when(last.at, now)}</span>
                    <div className="sc-sub">{last.duration !== undefined ? `in ${dur(last.duration)}` : ''}</div>
                  </div>
                )}
              </td>
              <td onClick={(e) => e.stopPropagation()}>
                <div className="sc-actions">
                  <button
                    type="button"
                    className="sm"
                    disabled={!!denied}
                    title={denied || 'Add one job from the template now, without changing the schedule'}
                    onClick={() => void runNow(s)}
                  >
                    <Play size={14} aria-hidden="true" />
                    Run now
                  </button>
                  <RowMenu
                    items={[
                      {
                        label: 'Remove scheduler',
                        icon: <Trash2 size={14} aria-hidden="true" />,
                        danger: true,
                        disabled: denied,
                        onClick: () => void remove(s),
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
            <tr key={`${keyOf(s)}-detail`} className="sc-detail">
              <td colSpan={7}>
                <Sheet s={s} conn={conn} queue={queueOf(s)} from={data.now} now={now} />
              </td>
            </tr>,
          ]
        })}
      </tbody>
    </table>
  )
}

/** The four-cell strip. `queues` is set on the Schedulers page, where rows span queues. */
export function Summary({
  rows,
  total,
  now,
  queues,
}: {
  rows: SchedulerRow[]
  total: number
  now: number
  queues?: number
}) {
  const perDay = rows.reduce((n, s) => n + s.upcomingCount, 0)
  const next = rows.filter((s) => s.next).sort((a, b) => a.next! - b.next!)[0]
  const ran = rows.filter((s) => s.runs.length)
  const failed = ran.filter((s) => s.runs[0].failed)
  const ending = rows
    .filter((s) => !s.ended && (s.limit || s.endDate))
    .sort((a, b) => (a.endDate ?? Infinity) - (b.endDate ?? Infinity))
  const end = ending[0]
  return (
    <div className="card stats wk-stats">
      <div className="stat">
        <span className="stat-label">Schedulers</span>
        <span className="stat-value">{formatCount(total)}</span>
        <span className="stat-sub">
          {queues !== undefined && `on ${formatCount(queues)} queue${queues === 1 ? '' : 's'} · `}
          {total > rows.length && `${formatCount(rows.length)} listed add `}about {formatCount(perDay)}{' '}
          {perDay === 1 ? 'job' : 'jobs'} a day
        </span>
      </div>
      <div className="stat">
        <span className="stat-label">Next run</span>
        <span className="stat-value">{next ? (next.next! <= now ? 'now' : span(next.next! - now)) : '—'}</span>
        <span className="stat-sub">
          {next ? (
            <>
              <span className="mono">{next.id}</span> at {when(next.next!, now)}
            </>
          ) : (
            'nothing scheduled'
          )}
        </span>
      </div>
      <div className="stat">
        <span className="stat-label">Last runs</span>
        {!ran.length ? (
          <>
            <span className="stat-value">—</span>
            <span className="stat-sub">no runs among the newest finished jobs</span>
          </>
        ) : failed.length ? (
          <>
            <span className="stat-value danger">{failed.length} failed</span>
            <span className="stat-sub">
              {failed.map((f, i) => (
                <span key={`${f.queue ?? ''}:${f.id}`}>
                  {i > 0 && ', '}
                  <span className="mono">{f.id}</span> at {when(f.runs[0].at, now)}
                </span>
              ))}
            </span>
          </>
        ) : (
          <>
            <span className="stat-value">All OK</span>
            <span className="stat-sub">the last run of each completed</span>
          </>
        )}
      </div>
      <div className="stat">
        <span className="stat-label">Ending soon</span>
        <span className="stat-value">{ending.length ? formatCount(ending.length) : 'None'}</span>
        <span className="stat-sub">
          {end ? (
            <>
              <span className="mono">{end.id}</span>{' '}
              {end.endDate ? `ends ${dayMonth(end.endDate)}` : `has run ${end.iterationCount ?? 0} of ${end.limit}`}
            </>
          ) : (
            'no scheduler has a limit or end date'
          )}
        </span>
      </div>
    </div>
  )
}

/** The row's next 24 hours: ticks, a band for hourly or faster, or a pill when nothing runs. */
function MiniDay({ s, from, now }: { s: SchedulerRow; from: number; now: number }) {
  if (!s.upcomingCount)
    return (
      <span className="sc-later">
        {nextPill(s)}
        {s.next && <ChevronRight size={12} aria-hidden="true" />}
      </span>
    )
  const every = interval(s)
  if (every <= HOUR) {
    return (
      <div className="sc-mini band">
        {/* A few ticks at each end stand for the run train; the label says how many. */}
        <span className="ends" aria-hidden="true">
          <i className="next" />
          <i />
          <i />
        </span>
        <span className="lbl">
          every {span(every)} · {runCount(s.upcomingCount)}
        </span>
        <span className="ends" aria-hidden="true">
          <i />
          <i />
        </span>
      </div>
    )
  }
  return (
    <div className="sc-mini">
      {s.upcoming.map((t, i) => (
        <i
          key={t}
          className={i === 0 ? 'next' : undefined}
          style={{ left: `${((t - from) / DAY) * 100}%` }}
          title={when(t, now)}
        />
      ))}
    </div>
  )
}

/** Up to 10 runs, oldest on the left; empty slots stay grey. */
function RunTicks({ runs, now }: { runs: SchedulerRun[]; now: number }) {
  const slots = [
    ...Array(10 - Math.min(10, runs.length)).fill(null),
    ...[...runs].reverse(),
  ] as Array<SchedulerRun | null>
  return (
    <div className="sc-ticks">
      {slots.map((r, i) =>
        r ? (
          <i
            key={r.id}
            className={r.failed ? 'fail' : 'ok'}
            title={`${r.failed ? 'Failed' : 'Completed'} ${when(r.at, now)}${r.failed && r.reason ? ` · ${r.reason}` : ''}`}
          />
        ) : (
          <i key={i} />
        )
      )}
    </div>
  )
}

function Sheet({
  s,
  conn,
  queue,
  from,
  now,
}: {
  s: SchedulerRow
  conn: string
  queue: string
  from: number
  now: number
}) {
  const done = s.runs.filter((r) => !r.failed)
  const failed = s.runs.length - done.length
  const times = s.runs.flatMap((r) => (r.duration !== undefined ? [r.duration] : []))
  const daily = interval(s) >= 23 * HOUR
  return (
    <div className="sc-sheet">
      <section className="sc-facts">
        <Fact label="Repeats">{repeats(s)}</Fact>
        <Fact label="Pattern">
          <span className="mono">{patternText(s)}</span>
        </Fact>
        <Fact label="Timezone">{s.tz ?? <span className="faint">the worker's local time</span>}</Fact>
        <Fact label="Next run">
          {s.next ? (
            <>
              {when(s.next, now)}{' '}
              <span className="muted">· {s.next <= now ? 'due now' : `in ${span(s.next - now)}`}</span>
            </>
          ) : (
            <span className="faint">{s.ended ? `none, ended: ${endedText(s, now)}` : 'none'}</span>
          )}
        </Fact>
        <Fact label="Limit">
          {s.limit ? `${s.iterationCount ?? 0} of ${s.limit} runs` : <span className="faint">none</span>}
        </Fact>
        {s.endDate && <Fact label="Ends">{when(s.endDate, now)}</Fact>}
      </section>

      <section>
        <div className="sc-h">Next 24 hours</div>
        <DayTrack s={s} from={from} now={now} />
      </section>

      <section className="sc-two">
        <div>
          <div className="sc-h2">
            <span>
              Adds <span className="mono">{s.name}</span> with
            </span>
            <button
              type="button"
              className="sm ghost"
              onClick={() => void navigator.clipboard?.writeText(JSON.stringify(s.data, null, 2))}
            >
              <Copy size={14} aria-hidden="true" />
              Copy
            </button>
          </div>
          {s.data === null ? (
            <p className="faint sc-none">Larger than 256 KB, so not shown.</p>
          ) : (
            <KV value={s.data} empty="No data" />
          )}
        </div>
        <div>
          <div className="sc-h2">
            <span>Options</span>
          </div>
          <KV value={s.opts} empty="BullMQ's defaults" />
        </div>
      </section>

      <section>
        <div className="sc-h2">
          <span className="sc-runs-head">
            {s.runs.length ? `Last ${s.runs.length} run${s.runs.length === 1 ? '' : 's'}` : 'Last runs'}
            {s.runs.length > 0 && (
              <>
                {' · '}
                <b>{done.length}</b> completed
                {failed > 0 && (
                  <>
                    {' · '}
                    <b className="danger">{failed}</b> <span className="danger-text">failed</span>
                  </>
                )}
                {times.length > 0 && (
                  <>
                    {' · '}avg <b>{dur(Math.round(times.reduce((a, b) => a + b, 0) / times.length))}</b> · max{' '}
                    <b>{dur(Math.max(...times))}</b>
                  </>
                )}
              </>
            )}
          </span>
          <a className="btn sm sc-all" href={queueHref(conn, queue, { q: `repeat:${s.id}:` })}>
            All runs
            <ChevronRight size={14} aria-hidden="true" />
          </a>
        </div>
        {s.runs.length ? (
          <div className="sc-runchips">
            {s.runs.map((r) => (
              <a
                key={r.id}
                className={r.failed ? 'sc-runchip fail' : 'sc-runchip'}
                href={jobHref(conn, queue, r.id)}
                title={`${r.failed ? 'Failed' : 'Completed'} ${wall(r.at).toLocaleString('en-GB')}${r.reason ? `\n${r.reason}` : ''}`}
              >
                <span className="dot" data-tone={r.failed ? 'danger' : 'success'} />
                <span>{daily ? dayMonth(scheduledAt(r)) : hhmm(scheduledAt(r))}</span>
                <span className="faint">{r.failed ? 'failed' : r.duration !== undefined ? dur(r.duration) : ''}</span>
              </a>
            ))}
          </div>
        ) : (
          <p className="faint sc-none">
            No runs among the newest finished jobs. Jobs removed on completion don't leave a run to show.
          </p>
        )}
      </section>
    </div>
  )
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <span className="sc-fact">
      <span>{label}</span>
      <span>{children}</span>
    </span>
  )
}

/** The full-width 24-hour track: a gridline every 2 h, labels every 6 h, one tick per run. */
function DayTrack({ s, from, now }: { s: SchedulerRow; from: number; now: number }) {
  const pos = (t: number) => `${((t - from) / DAY) * 100}%`
  const grid: number[] = []
  const labels: number[] = []
  // Hours on the wall clock the times setting picks: d runs in wall time, t is the real moment.
  const d = wall(from)
  const shift = d.getTime() - from
  d.setMinutes(0, 0, 0)
  for (d.setHours(d.getHours() + 1); d.getTime() - shift < from + DAY; d.setHours(d.getHours() + 1)) {
    const t = d.getTime() - shift
    if (d.getHours() % 2 === 0) grid.push(t)
    // Leave room for "now" and "tmrw" at the ends.
    if (d.getHours() % 6 === 0 && t - from > DAY * 0.06 && from + DAY - t > DAY * 0.08) labels.push(t)
  }
  const next = s.upcoming[0]
  const dense = s.upcomingCount > s.upcoming.length || interval(s) < 10 * MIN
  return (
    <>
      <div className="sc-track">
        {grid.map((t) => (
          <span key={t} className="grid" style={{ left: pos(t) }} />
        ))}
        {dense ? (
          // Too many runs to draw one by one (the server lists the first 300): a striped band to the end.
          <span className="band" style={{ left: pos(next), right: 0 }}>
            <span>
              every {span(interval(s))} · {runCount(s.upcomingCount)}
            </span>
          </span>
        ) : (
          s.upcoming.map((t) => (
            <span key={t} className={t === next ? 'tick next' : 'tick'} style={{ left: pos(t) }} title={when(t, now)} />
          ))
        )}
        {dense && <span className="tick next" style={{ left: pos(next) }} title={when(next, now)} />}
        {next !== undefined && (
          <span className="tick-label" style={{ left: pos(next) }}>
            {hhmm(next)}
          </span>
        )}
        {!s.upcomingCount && (
          <span className="sc-later">
            {nextPill(s)}
            {s.next && <ChevronRight size={12} aria-hidden="true" />}
          </span>
        )}
      </div>
      <div className="sc-track-axis">
        <span style={{ left: 0 }}>now</span>
        {labels.map((t) => (
          <span key={t} style={{ left: pos(t) }}>
            {hhmm(t)}
          </span>
        ))}
        <span style={{ left: '100%' }}>tmrw {hhmm(from + DAY)}</span>
      </div>
    </>
  )
}
