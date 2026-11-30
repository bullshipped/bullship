// The queue page's Workers tab: who is connected (BullMQ's getWorkers, Redis CLIENT LIST) and what
// each one ran (every job's processedBy, which BullMQ writes only for workers with a name option).
// Concurrency isn't stored in Redis, so the tab shows jobs in progress instead of slots.
import { useState } from 'react'
import type { WorkerTabResponse, WorkerTabRow } from '@bullship/shared'
import { formatCount, usePolled } from './api.ts'
import { Elapsed, PageSkeleton } from './components.tsx'
import { hhmm } from './jobFilters.ts'
import { jobHref } from './router.ts'
import { wall } from './prefs.ts'

type Block = WorkerTabRow['blocks'][number]

/** Seconds as "40 s", "14 min", "2 h", "3 d". */
function dur(s: number) {
  if (s < 60) return `${Math.max(0, Math.round(s))} s`
  if (s < 3600) return `${Math.floor(s / 60)} min`
  if (s < 86400) return `${Math.floor(s / 3600)} h`
  return `${Math.floor(s / 86400)} d`
}
/** The worker's host from its Redis client address; loopback (::1, 127.x) means the same machine as Redis. */
const host = (addr: string) => {
  const h = addr.replace(/:\d+$/, '').replace(/^\[|\]$/g, '')
  return h === '::1' || h.startsWith('127.') || h === '::ffff:127.0.0.1' ? 'localhost' : h
}
const runs = (w: WorkerTabRow) => (w.completed ?? 0) + (w.failed ?? 0)
const pct = (w: WorkerTabRow) => (runs(w) ? ((w.failed ?? 0) / runs(w)) * 100 : 0)
/** Rows need this many runs before their failure rates are compared. */
const MIN_RUNS = 10
const SHOWN_CHIPS = 2

export function WorkersTab({ conn, queue, base }: { conn: string; queue: string; base: string }) {
  const { data, error } = usePolled<WorkerTabResponse>(`${base}/workers`, 3_000)
  const [open, setOpen] = useState<Set<string>>(new Set())
  const [tip, setTip] = useState<{ x: number; y: number; block: Block } | null>(null)

  if (error && !data) return <div className="error">{error}</div>
  if (!data)
    return (
      <PageSkeleton
        stats={['Connected', 'Working now', 'Processed, last hour', 'Failures by worker']}
        columns={['Worker', 'Working on', 'Last hour', 'Failed', 'Last 30 min', 'Up', 'Last seen']}
        rows={4}
      />
    )
  if (!data.canList || data.workers.length === 0) return <NoWorkers data={data} />

  const { workers } = data
  const connections = workers.reduce((n, w) => n + w.addrs.length, 0)
  const ages = workers.map((w) => w.age)
  const busy = workers.filter((w) => w.active.length > 0)
  const mostOnOne = Math.max(0, ...workers.map((w) => w.active.length))
  const counted = workers.filter((w) => w.completed !== null)
  const minutes = Math.max(1, (data.now - data.since) / 60_000)
  const partial = data.since > data.now - 3_600_000 + 60_000
  const compared = counted.filter((w) => runs(w) >= MIN_RUNS)
  const rates = compared.map(pct)
  const lo = Math.round(Math.min(...rates))
  const hi = Math.round(Math.max(...rates))
  const even = hi - lo < 8

  return (
    <div className="workers">
      <div className="card stats wk-stats">
        <div className="stat">
          <span className="stat-label">Connected</span>
          <span className="stat-value">{formatCount(connections)}</span>
          <span className="stat-sub">
            {connections === 1
              ? `up ${dur(ages[0])}`
              : `longest ${dur(Math.max(...ages))}, newest ${dur(Math.min(...ages))}`}
          </span>
        </div>
        <div className="stat">
          <span className="stat-label">Working now</span>
          <span className="stat-value">
            {formatCount(data.activeTotal)}
            <small>{data.activeTotal === 1 ? 'job' : 'jobs'}</small>
          </span>
          <span className="stat-sub">
            {data.unmatchedActive > 0
              ? "unnamed workers, so jobs can't be matched to one"
              : `on ${busy.length} of ${workers.length} worker${workers.length === 1 ? '' : 's'}${workers.length > 1 ? ` · most on one: ${mostOnOne}` : ''}`}
          </span>
        </div>
        <div className="stat">
          <span className="stat-label">Processed, last hour</span>
          <span className="stat-value">{formatCount(data.processed)}</span>
          <span className="stat-sub">
            {formatCount(Math.round(data.processed / minutes))}/min
            {partial ? ` · Redis only holds runs since ${hhmm(data.since)}` : ' across all workers'}
          </span>
        </div>
        <div className="stat">
          <span className="stat-label">Failures by worker</span>
          {compared.length < 2 ? (
            <>
              <span className="stat-value">—</span>
              <span className="stat-sub">Needs 2 workers with {MIN_RUNS}+ runs to compare</span>
            </>
          ) : even ? (
            <>
              <span className="stat-value">Even</span>
              <span className="stat-sub">
                {lo === hi ? `${lo}%` : `${lo}–${hi}%`} on every worker, so it isn't one bad host
              </span>
            </>
          ) : (
            <>
              <span className="stat-value danger">Uneven</span>
              <span className="stat-sub">One worker fails far more than the others</span>
            </>
          )}
        </div>
      </div>

      <table className="table workers-table">
        <thead>
          <tr>
            <th>Worker</th>
            <th className="wk-on">Working on</th>
            <th className="num">Last hour</th>
            <th className="num">Failed</th>
            <th>Last 30 min</th>
            <th className="num">Up</th>
            <th className="num">Last seen</th>
          </tr>
        </thead>
        <tbody>
          {workers.map((w) => {
            const expanded = open.has(w.name)
            const chips = expanded ? w.active : w.active.slice(0, SHOWN_CHIPS)
            const more = w.active.length - SHOWN_CHIPS
            const toggle = () =>
              setOpen((s) => {
                const next = new Set(s)
                if (next.has(w.name)) next.delete(w.name)
                else next.add(w.name)
                return next
              })
            const hosts = [...new Set(w.addrs.map(host))]
            return (
              <tr key={w.name}>
                <td>
                  <div className="wk-name">
                    <span className="dot" data-tone="success" />
                    <div>
                      <div className="mono">{w.name}</div>
                      <div className="mono wk-host">
                        {w.addrs.length > 1 ? `${w.addrs.length} connections · ${hosts.join(', ')}` : hosts[0]}
                      </div>
                    </div>
                  </div>
                </td>
                <td className="wk-on">
                  {w.active.length ? (
                    <div className="wk-jobs">
                      <span className="wk-count">{w.active.length}</span>
                      {chips.map((j) => (
                        <a key={j.id} className="wk-chip" href={jobHref(conn, queue, j.id)}>
                          <span className="wk-pulse" aria-hidden="true" />
                          <span className="mono">#{j.id}</span>
                          <span className="muted">{j.name}</span>
                          <span className="faint">
                            <Elapsed since={j.startedAt} />
                          </span>
                        </a>
                      ))}
                      {more > 0 && (
                        <button type="button" className="wk-more" aria-expanded={expanded} onClick={toggle}>
                          {expanded ? 'Show less' : `+${more} more`}
                        </button>
                      )}
                    </div>
                  ) : (
                    <span className="faint">
                      {w.completed === null && data.unmatchedActive ? 'Unknown (unnamed)' : 'Idle'}
                    </span>
                  )}
                </td>
                <td className="num">{w.completed === null ? '—' : formatCount(runs(w))}</td>
                <td className={`num${pct(w) > 15 ? ' danger' : ''}`}>
                  {w.completed === null || !runs(w) ? '—' : `${Math.round(pct(w))}%`}
                </td>
                <td>
                  <div
                    className="wk-strip"
                    aria-label={`${formatCount(w.blocks.reduce((n, b) => n + b.completed + b.failed, 0))} runs in the last 30 min`}
                  >
                    {w.blocks.map((b) => (
                      // One tick per 20 s slot, with a gap so runs read as separate ticks. A slot with
                      // both outcomes is split by share: red for failed at the bottom, green above.
                      <span
                        key={b.slot}
                        style={{ left: `${(b.slot / data.slots) * 100}%`, width: `${100 / data.slots}%` }}
                        onMouseEnter={(e) => {
                          const r = e.currentTarget.getBoundingClientRect()
                          setTip({ x: r.left + r.width / 2, y: r.top, block: b })
                        }}
                        onMouseLeave={() => setTip(null)}
                      >
                        {b.completed > 0 && <i className="ok" style={{ flexGrow: b.completed }} />}
                        {b.failed > 0 && <i className="fail" style={{ flexGrow: b.failed }} />}
                      </span>
                    ))}
                  </div>
                </td>
                <td className="num">{dur(w.age)}</td>
                <td className="num">{w.idle < 1 ? '< 1 s ago' : `${dur(w.idle)} ago`}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
      {tip && <BlockTip tip={tip} data={data} />}

      <Uncounted data={data} />
      <p className="wk-foot">
        From BullMQ's worker list (<code>getWorkers</code>, Redis <code>CLIENT LIST</code>) and each job's{' '}
        <code>processedBy</code>. Name workers with the <code>name</code> option to see them here instead of connection
        ids.
      </p>
    </div>
  )
}

function BlockTip({ tip, data }: { tip: { x: number; y: number; block: Block }; data: WorkerTabResponse }) {
  const b = tip.block
  const total = b.completed + b.failed
  const start = data.stripFrom + b.slot * data.slotMs
  const t = (ms: number) =>
    wall(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
  return (
    <span className="ebar-tip wk-tip" role="tooltip" style={{ left: tip.x, top: tip.y }}>
      <b>
        {total} run{total === 1 ? '' : 's'}
        {b.failed ? ` · ${b.failed} failed` : ''}
      </b>
      <span>
        {t(start)} – {t(Math.min(start + data.slotMs, data.now))}
      </span>
      {b.jobs.map((j) => (
        <span key={j.id} className={j.failed ? 'wk-tip-fail' : undefined}>
          #{j.id} {j.name}
          {j.failed ? ' · failed' : ''}
        </span>
      ))}
      {total > b.jobs.length && <span className="wk-tip-more">and {total - b.jobs.length} more</span>}
    </span>
  )
}

/** BullMQ names a worker's Redis connection after its name option, which Redis refuses when it has a space. */
const spaced = (name: string) => /\s/.test(name)
const SHOWN_UNCOUNTED = 4

/** Who ran the hour's runs that no row counts, so "Processed, last hour" adds up and a missing worker is explained. */
function Uncounted({ data }: { data: WorkerTabResponse }) {
  if (!data.uncounted.length) return null
  const unnamedRows = data.workers.filter((w) => !w.named).length
  const more = data.uncounted.slice(SHOWN_UNCOUNTED).reduce((n, u) => n + u.runs, 0)
  const n = (runs: number) => `${formatCount(runs)} run${runs === 1 ? '' : 's'}`
  return (
    <ul className="wk-uncounted" aria-label="Runs not in the table">
      {data.uncounted.slice(0, SHOWN_UNCOUNTED).map(({ name, runs }) => (
        <li key={name}>
          {!name ? (
            unnamedRows > 1 ? (
              `${n(runs)} by unnamed workers, which can't be told apart.`
            ) : (
              `${n(runs)} by unnamed workers that are no longer connected.`
            )
          ) : spaced(name) ? (
            <>
              {n(runs)} by <code>{name}</code>, which isn't listed even while it runs: Redis refuses a connection name
              with a space, so BullMQ connects it without one. Use a name without spaces to see it here.
            </>
          ) : (
            <>
              {n(runs)} by <code>{name}</code>, which is no longer connected.
            </>
          )}
        </li>
      ))}
      {more > 0 && <li>{n(more)} by other workers that aren't in the table.</li>}
    </ul>
  )
}

function NoWorkers({ data }: { data: WorkerTabResponse }) {
  return (
    <div className="card wk-empty">
      <span className="dot" data-tone="danger" />
      <div>
        <b>{data.canList ? 'No workers connected.' : "Can't list workers."}</b>
        <p className="muted">
          {!data.canList
            ? 'This Redis refuses CLIENT LIST, which BullMQ’s getWorkers needs.'
            : data.last
              ? `The last job finished at ${hhmm(data.last.at)}${data.last.name ? `, on ${data.last.name}` : ''}. Jobs wait until a worker connects.`
              : 'No job has finished on this queue yet. Jobs wait until a worker connects.'}
        </p>
        {data.canList && <Uncounted data={{ ...data, uncounted: data.uncounted.filter((u) => spaced(u.name)) }} />}
      </div>
    </div>
  )
}
