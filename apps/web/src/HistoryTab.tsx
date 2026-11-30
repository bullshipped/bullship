// The queue page's History tab: throughput, wait time, run time and the waiting backlog over 1 h to
// 30 days, from the readings Bullship's server keeps in history.db. Each range is compared with
// the one just before it. Steps Bullship wasn't reading during are gaps, not zeros.
import { useState, type ReactNode } from 'react'
import { HISTORY_RANGES, type HistoryRange, type Percentiles, type QueueHistory } from '@bullship/shared'
import { formatCount, usePolled } from './api.ts'
import { PageSkeleton } from './components.tsx'
import { wall } from './prefs.ts'

const MIN = 60_000
const HOUR = 3_600_000
const DAY = 24 * HOUR

/** Milliseconds as "840 ms", "4.1 s", "2.3 min", "1.4 h". */
export function ms(v: number): string {
  if (v < 1) return 'under 1 ms'
  if (v < 1000) return `${Math.round(v)} ms`
  if (v < 60_000) return `${(v / 1000).toFixed(v < 10_000 ? 1 : 0)} s`
  if (v < HOUR) return `${(v / MIN).toFixed(v < 10 * MIN ? 1 : 0)} min`
  return `${(v / HOUR).toFixed(1)} h`
}

export const perMin = (v: number) => (v >= 10 ? formatCount(Math.round(v)) : v.toFixed(1).replace(/\.0$/, ''))

/** Jobs both ranges need before a p95 change is shown, as on the Metrics page, so 3 slow jobs never read as +900%. */
const MIN_COMPARE = 20

/** p95 against the previous range, as "+46%"; red once it is 25% worse. Lower is better for every metric here. */
function Change({ now, before, label }: { now: Percentiles; before: Percentiles | null; label: string }) {
  if (!before?.p95 || now.n < MIN_COMPARE || before.n < MIN_COMPARE) return null
  const d = now.p95 / before.p95 - 1
  if (Math.abs(d) < 0.05) return <> · about the same as {label}</>
  const text = `${d > 0 ? '+' : '−'}${Math.round(Math.abs(d) * 100)}% on ${label}`
  return d >= 0.25 ? (
    <>
      {' · '}
      <span className="bad">{text}</span>
    </>
  ) : (
    <> · {text}</>
  )
}

/** Where to put time labels for a range, and how to write them. */
function ticks(h: ChartFrame): Array<{ i: number; label: string }> {
  const every = { '1h': 15 * MIN, '24h': 4 * HOUR, '7d': DAY, '30d': 7 * DAY, '90d': 14 * DAY }[h.range]
  const out: Array<{ i: number; label: string }> = []
  const n = Math.round((h.end - h.start) / h.stepMs)
  for (let i = 0; i < n; i++) {
    const t = h.start + i * h.stepMs
    const w = wall(t)
    // The step holding each boundary in the time the user reads (local or UTC), so a day label
    // lands on midnight even when the zone is off the step grid.
    const sinceMidnight = (w.getHours() * 60 + w.getMinutes()) * MIN
    const on =
      every >= DAY ? sinceMidnight < h.stepMs && (every === DAY || w.getDay() === 1) : sinceMidnight % every < h.stepMs
    if (!on) continue
    out.push({
      i,
      label:
        every >= 7 * DAY
          ? w.toLocaleDateString([], { day: 'numeric', month: 'short' })
          : every === DAY
            ? w.toLocaleDateString([], { weekday: 'short' })
            : w.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }),
    })
  }
  return out
}

function stepLabel(h: ChartFrame, i: number): string {
  const a = wall(h.start + i * h.stepMs)
  const b = wall(h.start + (i + 1) * h.stepMs)
  const time = (d: Date) => d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  if (h.stepMs >= DAY) return a.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })
  const day = a.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })
  return h.stepMs < HOUR && h.range === '1h' ? time(a) : `${day} ${time(a)}–${time(b)}`
}

interface Line {
  values: Array<number | null>
  kind: 'area' | 'line' | 'dashed' | 'failed'
}

/** A stepped chart like the queue overview's, with gaps where there is no reading and a shared hover. */
export function HistoryChart({
  h,
  lines,
  format,
  hover,
  setHover,
  readout,
  label,
  height = 96,
}: {
  h: ChartFrame
  lines: Line[]
  format: (v: number) => string
  hover: number | null
  setHover: (i: number | null) => void
  readout: (i: number) => ReactNode
  label: string
  height?: number
}) {
  const W = 1000
  const n = lines[0].values.length
  // One outlier (a backlog drained after an outage) would flatten every other step, so the scale
  // stops at 3× the 95th percentile of the steps; higher steps are clipped and the label says so.
  const all = lines.flatMap((l) => l.values.filter((v): v is number => v !== null)).sort((a, b) => a - b)
  const highest = all.at(-1) ?? 0
  const cap = (all[Math.floor(all.length * 0.95)] ?? 0) * 3
  const clipped = cap > 0 && highest > cap
  const top = clipped ? cap : highest
  const max = top > 0 ? top * 1.15 : 1
  const x = (i: number) => (i * W) / n
  const y = (v: number) => height - (Math.min(v, top) / max) * (height - 4)
  // One path per run of readings; a null ends the run, so a gap draws nothing.
  const runs = (vs: Array<number | null>) => {
    const out: Array<{ from: number; to: number }> = []
    let from = -1
    vs.forEach((v, i) => {
      if (v !== null && from < 0) from = i
      if ((v === null || i === vs.length - 1) && from >= 0) {
        out.push({ from, to: v === null ? i : i + 1 })
        from = -1
      }
    })
    return out
  }
  const step = (vs: Array<number | null>, from: number, to: number) =>
    `M${x(from)} ${y(vs[from]!)}` +
    vs
      .slice(from + 1, to)
      .map((v, k) => ` H${x(from + k + 1)} V${y(v!)}`)
      .join('') +
    ` H${x(to)}`
  // Steps before Bullship first read this connection stay blank, with one label; later gaps are shaded.
  const first = h.since ? Math.max(0, Math.floor((h.since - h.start) / h.stepMs)) : n
  const gaps = runs(h.completedPerMin.map((v, i) => (v === null && i >= first ? 1 : null)))
  return (
    <div
      className="step-chart hist-chart"
      onMouseLeave={() => setHover(null)}
      onMouseMove={(e) => {
        const r = e.currentTarget.getBoundingClientRect()
        setHover(Math.min(n - 1, Math.max(0, Math.floor(((e.clientX - r.left) / r.width) * n))))
      }}
    >
      {/* An empty chart (no step has a value) has no scale to label. */}
      {all.length > 0 && (
        <span className="hist-max" title={clipped ? `Highest step: ${format(highest)}` : undefined}>
          {format(top)}
          {clipped && '+'}
        </span>
      )}
      {first / n > 0.25 && (
        <span className="hist-before" style={{ width: `${(first / n) * 100}%` }}>
          {h.since ? 'Before Bullship started recording' : 'Recording starts now'}
        </span>
      )}
      {gaps
        .filter((g) => (g.to - g.from) / n > 0.15)
        .map((g) => (
          <span
            key={g.from}
            className="hist-before"
            style={{ left: `${(g.from / n) * 100}%`, width: `${((g.to - g.from) / n) * 100}%` }}
          >
            Bullship wasn't reading
          </span>
        ))}
      <svg
        width="100%"
        height={height}
        viewBox={`0 0 ${W} ${height}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={label}
      >
        {[0.25, 0.5, 0.75].map((f) => (
          <line
            key={f}
            className="grid"
            x1={0}
            x2={W}
            y1={height * f}
            y2={height * f}
            vectorEffect="non-scaling-stroke"
          />
        ))}
        {gaps.map((g) => (
          <rect key={g.from} className="gap" x={x(g.from)} y={0} width={x(g.to) - x(g.from)} height={height} />
        ))}
        {lines.map((l, li) =>
          runs(l.values).map((r) => {
            const d = step(l.values, r.from, r.to)
            const fill = l.kind === 'area' || l.kind === 'failed'
            return (
              <g key={`${li}-${r.from}`}>
                {fill && (
                  <path
                    className={l.kind === 'failed' ? 'failed-area' : 'completed-area'}
                    d={`${d} V${height} H${x(r.from)} Z`}
                  />
                )}
                <path
                  className={l.kind === 'failed' ? 'failed-line' : l.kind === 'dashed' ? 'p50-line' : 'completed-line'}
                  d={d}
                  vectorEffect="non-scaling-stroke"
                />
              </g>
            )
          })
        )}
        {hover !== null && (
          <line
            className="cursor"
            x1={x(hover + 0.5)}
            x2={x(hover + 0.5)}
            y1={0}
            y2={height}
            vectorEffect="non-scaling-stroke"
          />
        )}
      </svg>
      <div className="hist-axis" aria-hidden="true">
        {ticks(h).map((t) => (
          <span key={t.i} style={{ left: `${(t.i / n) * 100}%` }}>
            {t.label}
          </span>
        ))}
      </div>
      {hover !== null && (
        <span className="readout" style={{ left: `clamp(120px, ${((hover + 0.5) / n) * 100}%, calc(100% - 120px))` }}>
          <span className="muted">{stepLabel(h, hover)}</span> {readout(hover)}
        </span>
      )}
    </div>
  )
}

/** What a history chart needs from either the queue or the connection response. */
export type ChartFrame = Pick<QueueHistory, 'range' | 'start' | 'end' | 'stepMs' | 'since' | 'completedPerMin'>

const p = (x: Percentiles | null, k: 'p50' | 'p95') => (x ? x[k] : null)

export function HistoryTab({
  base,
  params,
  set,
}: {
  base: string
  params: URLSearchParams
  set: (changes: Record<string, string | undefined>) => void
}) {
  const range = (Object.keys(HISTORY_RANGES) as HistoryRange[]).includes(params.get('range') as HistoryRange)
    ? (params.get('range') as HistoryRange)
    : '24h'
  // A step is a minute at 1 h, so poll as often as the server reads; longer ranges change slowly.
  const {
    data: h,
    error,
    status,
  } = usePolled<QueueHistory>(`${base}/history?range=${range}`, range === '1h' ? 15_000 : 60_000)
  const [hover, setHover] = useState<number | null>(null)

  if (status === 404 && /history is off/i.test(error ?? ''))
    return (
      <p className="caption history-off">
        Metrics history is off on this server. Set <code>BULLSHIP_HISTORY_DAYS</code> to a number of days (1 to 90) and
        restart Bullship. It then reads each queue every 15 seconds and keeps the readings in its data directory, not in
        Redis.
      </p>
    )
  if (!h) return <PageSkeleton stats={['Jobs finished', 'Wait p95', 'Run p95', 'Oldest waiting']} rows={0} />

  const label = HISTORY_RANGES[range].label
  const prevLabel = `the ${label} before`
  const s = h.summary
  const finished = s.completed + s.failed
  const failRate = finished ? s.failed / finished : 0
  const recordingSince = h.since && h.since > h.start ? h.since : undefined
  const ranges = h.ranges.includes(range) ? h.ranges : [...h.ranges, range]
  const hoverProps = { h, hover, setHover }

  return (
    <div className="history">
      <div className="toolbar">
        <div className="seg" role="group" aria-label="Range">
          {ranges.map((r) => (
            <button
              key={r}
              type="button"
              aria-pressed={r === range}
              onClick={() => set({ range: r === '24h' ? undefined : r })}
            >
              {HISTORY_RANGES[r].label}
            </button>
          ))}
        </div>
        <span className="caption">
          {!h.since
            ? 'Bullship reads this queue every 15 seconds. The charts fill in from now.'
            : recordingSince
              ? `Recording since ${wall(recordingSince).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })}. Compared with ${prevLabel}.`
              : `Compared with ${prevLabel}.`}
        </span>
      </div>

      <div className="card">
        <div className="stats">
          <div className="stat">
            <span className="stat-label">Jobs finished</span>
            <span className="stat-value">{formatCount(finished)}</span>
            <span className="stat-sub">
              {s.failed ? (
                <span className={failRate >= 0.05 ? 'bad' : undefined}>
                  {formatCount(s.failed)} failed ({(failRate * 100).toFixed(failRate < 0.1 ? 1 : 0)}%)
                </span>
              ) : (
                'none failed'
              )}
            </span>
          </div>
          <div className="stat">
            <span className="stat-label">Wait p95</span>
            <span className="stat-value">{s.wait ? ms(s.wait.p95) : '—'}</span>
            <span className="stat-sub">
              {s.wait ? (
                <>
                  p50 {ms(s.wait.p50)}
                  {h.previous.wait && <Change now={s.wait} before={h.previous.wait} label={prevLabel} />}
                </>
              ) : finished ? (
                'every job retried; wait is timed on first attempts'
              ) : (
                'no jobs started'
              )}
            </span>
          </div>
          <div className="stat">
            <span className="stat-label">Run p95</span>
            <span className="stat-value">{s.run ? ms(s.run.p95) : '—'}</span>
            <span className="stat-sub">
              {s.run ? (
                <>
                  p50 {ms(s.run.p50)}
                  {h.previous.run && <Change now={s.run} before={h.previous.run} label={prevLabel} />}
                </>
              ) : (
                'no jobs finished'
              )}
            </span>
          </div>
          <div className="stat">
            <span className="stat-label">Oldest waiting</span>
            <span className={`stat-value${(s.oldestMaxMs ?? 0) >= 10 * MIN ? ' bad' : ''}`}>
              {s.oldestMaxMs ? ms(s.oldestMaxMs) : '—'}
            </span>
            <span className="stat-sub">
              {s.waitingMax ? `the longest wait seen; at most ${formatCount(s.waitingMax)} waiting` : 'nothing waited'}
            </span>
          </div>
        </div>

        <div className="chart-head">
          <span>Jobs per minute</span>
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
            {...hoverProps}
            label={`Jobs per minute over ${label}`}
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

        <LatencyChart {...hoverProps} title="Run time" note="a worker's last attempt, start to finish" values={h.run} />
        <LatencyChart
          {...hoverProps}
          title="Wait time"
          note="from ready to a worker starting it, first attempts"
          values={h.wait}
        />

        <div className="chart-head">
          <span>Oldest waiting job</span>
          <span className="legend">
            <span>its age, at worst in each step</span>
          </span>
        </div>
        <div className="chart-body">
          <HistoryChart
            {...hoverProps}
            label={`Age of the oldest waiting job over ${label}`}
            format={(v) => (v ? ms(v) : '0')}
            height={64}
            lines={[{ values: h.oldestMs, kind: 'line' }]}
            readout={(i) =>
              h.oldestMs[i] === null
                ? 'not recorded'
                : h.waiting[i]
                  ? `oldest ${ms(h.oldestMs[i]!)}, ${formatCount(h.waiting[i]!)} waiting`
                  : 'nothing waiting'
            }
          />
        </div>
      </div>
      {!h.exactCounts && (
        <p className="caption">
          Some counts are low: BullMQ metrics are off for this queue and it removes finished jobs within seconds, so
          Bullship could only count the jobs Redis still kept. Turn on <code>metrics</code> in the worker options for
          exact counts.
        </p>
      )}
    </div>
  )
}

function LatencyChart({
  h,
  hover,
  setHover,
  title,
  note,
  values,
}: {
  h: QueueHistory
  hover: number | null
  setHover: (i: number | null) => void
  title: string
  note: string
  values: Array<Percentiles | null>
}) {
  return (
    <>
      <div className="chart-head">
        <span>{title}</span>
        <span className="muted">{note}</span>
        <span className="legend">
          <span>
            <i className="completed" />
            p95
          </span>
          <span>
            <i className="p50" />
            p50
          </span>
        </span>
      </div>
      <div className="chart-body">
        <HistoryChart
          h={h}
          hover={hover}
          setHover={setHover}
          label={`${title} p50 and p95 over ${HISTORY_RANGES[h.range].label}`}
          format={ms}
          lines={[
            { values: values.map((v) => p(v, 'p95')), kind: 'line' },
            { values: values.map((v) => p(v, 'p50')), kind: 'dashed' },
          ]}
          readout={(i) => {
            const v = values[i]
            return v ? `p50 ${ms(v.p50)}, p95 ${ms(v.p95)}, ${formatCount(v.n)} jobs` : 'no jobs'
          }}
        />
      </div>
    </>
  )
}
