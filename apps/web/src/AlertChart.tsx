// The last 24 hours of an alert rule's reading against its threshold. "full" is the opened rule's
// and the editor's chart, with an axis and a hover readout; "spark" is the 140×28 table cell.
// Over-threshold stretches are tinted red and only those stretches of the line turn red.
import { useId, useState, type PointerEvent } from 'react'
import {
  ALERT_METRICS,
  ALERT_POINTS,
  ALERT_STEP_MS,
  holds,
  seriesFor,
  type AlertMetric,
  type AlertOperator,
  type AlertSeries,
} from '@bullship/shared'
import { wall } from './prefs.ts'

const W = 960
const pad = (n: number) => String(n).padStart(2, '0')
export const hm = (ms: number) => `${pad(wall(ms).getHours())}:${pad(wall(ms).getMinutes())}`

/** A reading split into its number and the rest: ["343", " in last 5 min"], ["81%", " of maxmemory"]. */
export function readingParts(metric: AlertMetric, value: number, windowMs: number): [string, string] {
  const n = value.toLocaleString('en-US')
  const def = ALERT_METRICS[metric]
  if (def.kind === 'count') return [n, ` in last ${windowMs >= 3_600_000 ? 'hour' : `${windowMs / 60_000} min`}`]
  if (metric === 'memory') return [`${n}%`, ' of maxmemory']
  if (metric === 'oldest') return [`${n} s`, ' waited']
  if (metric === 'scheduler') return [n, ' failed last run']
  return [n, ` ${def.unit}`]
}
export const readingText = (metric: AlertMetric, value: number, windowMs: number) =>
  readingParts(metric, value, windowMs).join('')

export function AlertChart({
  series,
  op,
  threshold,
  metric,
  windowMs,
  height,
  variant = 'full',
  now = Date.now(),
}: {
  series: AlertSeries
  op: AlertOperator
  threshold: number
  metric: AlertMetric
  windowMs: number
  height: number
  variant?: 'full' | 'spark'
  now?: number
}) {
  const clip = useId()
  const [hover, setHover] = useState<number>()
  const values = seriesFor(series, op)
  const full = variant === 'full'
  const hasThreshold = ALERT_METRICS[metric].threshold
  const top = Math.max(1, threshold, ...values.map((v) => v ?? 0)) * 1.15
  const padTop = full ? 8 : 2
  const x = (i: number) => (i / (ALERT_POINTS - 1)) * W
  const y = (v: number) => padTop + (1 - v / top) * (height - padTop - (full ? 2 : 1))
  const over = (v: number | null) => v !== null && holds(op, v, threshold)

  // Contiguous runs of readings, so gaps (no reading) break the line.
  const runs: Array<Array<[number, number]>> = []
  values.forEach((v, i) => {
    if (v === null) return
    const last = runs[runs.length - 1]
    if (last && last[last.length - 1][0] === i - 1) last.push([i, v])
    else runs.push([[i, v]])
  })
  const line = runs
    .map((r) => r.map(([i, v], k) => `${k ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(''))
    .join('')
  const area = runs
    .map(
      (r) =>
        `M${x(r[0][0]).toFixed(1)},${height}` +
        r.map(([i, v]) => `L${x(i).toFixed(1)},${y(v).toFixed(1)}`).join('') +
        `L${x(r[r.length - 1][0]).toFixed(1)},${height}Z`
    )
    .join('')
  // Over-threshold stretches, half a step wider on each side so a single reading shows.
  const bands: Array<[number, number]> = []
  const half = W / (ALERT_POINTS - 1) / 2
  values.forEach((v, i) => {
    if (!over(v)) return
    const last = bands[bands.length - 1]
    if (last && Math.abs(last[1] - (x(i - 1) + half)) < 0.01) last[1] = x(i) + half
    else bands.push([Math.max(0, x(i) - half), Math.min(W, x(i) + half)])
  })

  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    const box = e.currentTarget.getBoundingClientRect()
    setHover(
      Math.max(0, Math.min(ALERT_POINTS - 1, Math.round(((e.clientX - box.left) / box.width) * (ALERT_POINTS - 1))))
    )
  }
  const hv = hover !== undefined ? values[hover] : undefined

  return (
    <div className={full ? 'ac' : 'ac spark'}>
      <div
        className="ac-plot"
        style={{ height }}
        onPointerMove={full ? onMove : undefined}
        onPointerLeave={() => setHover(undefined)}
      >
        <svg viewBox={`0 0 ${W} ${height}`} preserveAspectRatio="none" width="100%" height={height} aria-hidden="true">
          <defs>
            <clipPath id={clip}>
              {bands.map(([a, b]) => (
                <rect key={a} x={a} y={0} width={b - a} height={height} />
              ))}
            </clipPath>
          </defs>
          {full &&
            [1, 2, 3].map((k) => (
              <line key={k} className="ac-grid" x1={(W * k) / 4} x2={(W * k) / 4} y1={0} y2={height} />
            ))}
          {bands.map(([a, b]) => (
            <rect key={a} className="ac-band" x={a} y={0} width={b - a} height={height} />
          ))}
          {full && <path className="ac-area" d={area} />}
          <path className="ac-line" d={line} />
          <path className="ac-line over" d={line} clipPath={`url(#${clip})`} />
          {hasThreshold && <line className="ac-th" x1={0} x2={W} y1={y(threshold)} y2={y(threshold)} />}
          {hover !== undefined && <line className="ac-cursor" x1={x(hover)} x2={x(hover)} y1={0} y2={height} />}
        </svg>
        {full && hasThreshold && (
          <span className="ac-th-label" style={{ top: y(threshold) }}>
            threshold {threshold.toLocaleString('en-US')}
            {metric === 'memory' ? '%' : ''}
          </span>
        )}
        {full && hover !== undefined && (
          <div
            className="ac-tip"
            style={{ left: `${(hover / (ALERT_POINTS - 1)) * 100}%` }}
            data-flip={hover > ALERT_POINTS * 0.7 || undefined}
          >
            <div className="muted">{hm(series.start + hover * ALERT_STEP_MS)}</div>
            {hv === null || hv === undefined ? (
              <div className="muted">No reading</div>
            ) : (
              <>
                <div className={over(hv) ? 'danger-text' : undefined}>{readingText(metric, hv, windowMs)}</div>
                {over(hv) && <div className="danger-text">over threshold</div>}
              </>
            )}
          </div>
        )}
      </div>
      {full && (
        <div className="ac-axis">
          {[0, 1, 2, 3, 4].map((k) => {
            const t = series.start + (k / 4) * (now - series.start)
            return <span key={k}>{k === 0 ? `${hm(t)} yesterday` : k === 4 ? 'now' : hm(t)}</span>
          })}
        </div>
      )}
    </div>
  )
}
