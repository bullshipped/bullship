// The queue page's health overview: a verdict (pill, headline, one "why" sentence), then a
// stat strip and the stepped jobs-per-minute chart for this queue. Every sentence is built
// from data the server returns; when a fact is missing, its clause is left out.
import type { ReactNode } from 'react'
import type { QueueDetail, QueueErrorsResponse } from '@bullship/shared'
import { formatCount } from './api.ts'
import { Skeleton, StepChart, visibleName } from './components.tsx'
import { verdictOf, type QueueVerdict } from '@bullship/shared'
import { wall } from './prefs.ts'

const MIN = 60_000
/** A failure rate at or above this is shown in red, and marks a minute as failing. */
const FAILING_RATE = 0.05

const hhmm = (ms: number) => wall(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
const plural = (n: number, word: string) => `${formatCount(n)} ${word}${n === 1 ? '' : 's'}`
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0)
const Mono = ({ children }: { children: ReactNode }) => <span className="mono">{children}</span>

export interface Verdict extends QueueVerdict {
  headline: string
  why?: ReactNode
}

/** The verdict word (shared with the home table), plus a headline and a "why" built from the queue's data. */
export function verdict(q: QueueDetail, errors: QueueErrorsResponse | undefined): Verdict {
  const v = verdictOf(q)
  const waiting = q.counts.waiting + q.counts.prioritized
  const now = q.generatedAt
  const failed = q.recent?.failed ?? 0
  const total = q.recent ? q.recent.completed + q.recent.failed : 0
  // Only quote an error when the 30-minute grouping has one; otherwise say less rather than guess.
  const top = errors?.groups[0]
  const withError = top ? (
    <>
      {' '}
      {errors!.groups.length > 1 ? 'mostly with' : 'with'}{' '}
      <Mono>{top.signature.replace(/<(email|uuid|n|id|key)>/g, '…')}</Mono>
    </>
  ) : null

  switch (v.word) {
    case 'Paused':
      return {
        ...v,
        headline: 'Taking no new jobs',
        why: `Workers finish ${plural(q.counts.active, 'active job')} and take no new ones. ${plural(waiting, 'job')} waiting.`,
      }
    case 'Stalled': {
      const rate = q.backlog.addedPerMin
      const lastAdded = q.backlog.lastAddedAt
      // Over the last 5 minutes; with none arriving, say since when instead of a rate.
      const growth = rate
        ? ` and the backlog grows by about ${formatCount(Math.max(1, Math.round(rate)))} a minute`
        : rate === 0 && lastAdded
          ? `, and none has been added since ${hhmm(lastAdded)}`
          : ''
      return {
        ...v,
        // Bullship sees connected workers, not when the last one left, so it dates the stall by the last finished job.
        headline: q.backlog.lastFinishedAt
          ? `Nothing finished for ${formatCount(Math.max(1, Math.round((now - q.backlog.lastFinishedAt) / MIN)))} min`
          : 'No workers have connected',
        why: `Nothing is processing. ${plural(waiting, 'job')} ${waiting === 1 ? 'is' : 'are'} waiting${growth}.`,
      }
    }
    case 'Failing':
      return {
        ...v,
        headline: failingSince(q),
        why: (
          <>
            {formatCount(failed)} of the last {plural(total, 'job')} failed{withError}.
            {(q.workers ?? 0) > 0 && ' Workers are up.'}
          </>
        ),
      }
    case 'Degraded':
      return q.recent
        ? {
            ...v,
            headline: `${formatCount(failed)} failed in the last 30 min`,
            why: <>A few jobs fail{withError}. Everything else is processing normally.</>,
          }
        : {
            ...v,
            headline: `${plural(q.counts.failed, 'failed job')} kept`,
            why: 'Workers on this queue record no metrics, so Bullship cannot tell when they failed.',
          }
    case 'Idle':
      return {
        ...v,
        headline: q.backlog.nextScheduledAt ? `Idle until ${hhmm(q.backlog.nextScheduledAt)}` : 'Nothing to process',
      }
    case 'Healthy':
      return q.recent
        ? {
            ...v,
            headline: 'Processing normally',
            why: `Processing ${plural(Math.round(total / 30), 'job')} a minute with no failures in the last 30 minutes.${q.workers ? ` ${plural(q.workers, 'worker')} online.` : ''}`,
          }
        : {
            ...v,
            headline: 'No throughput data',
            why: 'Workers on this queue record no metrics. Start them with the metrics option to see failures and throughput over time.',
          }
  }
}

/** "Failing since 14:15": the first minute of the current run of minutes failing at 5% or more. */
function failingSince(q: QueueDetail) {
  const s = q.spark
  if (!s) return `${formatCount(q.recent!.failed)} failed in the last 30 min`
  const n = s.completed.length
  let start: number | null = null
  for (let i = n - 1; i >= 0; i--) {
    const t = s.completed[i] + s.failed[i]
    if (t === 0) continue // a minute with no finished jobs neither starts nor ends the run
    if (s.failed[i] / t >= FAILING_RATE) start = i
    else break
  }
  if (start === null) return `${formatCount(q.recent!.failed)} failed in the last 30 min`
  if (start === 0) return 'Failing for over 30 min'
  return `Failing since ${hhmm(minuteAt(q, start))}`
}

/** Start time of the spark's i-th minute; its last value is the last full minute. */
const minuteAt = (q: QueueDetail, i: number) =>
  (Math.floor(q.generatedAt / MIN) - (q.spark!.completed.length - i)) * MIN

function throughput(q: QueueDetail): { value: ReactNode; sub: string } {
  if (!q.spark) return { value: '—', sub: 'no metrics recorded' }
  const n = q.spark.completed.length
  // The last 5 full minutes.
  const recent5 = sum(q.spark.completed.slice(n - 5)) + sum(q.spark.failed.slice(n - 5))
  const perMin = Math.round(recent5 / 5)
  const value = (
    <>
      {formatCount(perMin)}
      <small>/min</small>
    </>
  )
  if (perMin === 0 && q.backlog.lastFinishedAt) return { value, sub: `stopped at ${hhmm(q.backlog.lastFinishedAt)}` }
  if (q.hourAgo === null) return { value, sub: 'average, last 5 min' }
  if (q.hourAgo === 0) return { value, sub: recent5 === 0 ? 'none 1 h ago either' : 'none 1 h ago' }
  const change = (recent5 - q.hourAgo) / q.hourAgo
  if (Math.abs(change) < 0.1) return { value, sub: 'steady vs 1 h ago' }
  return { value, sub: `${change < 0 ? 'down' : 'up'} ${Math.round(Math.abs(change) * 100)}% vs 1 h ago` }
}

/** What the verdict's "why" quotes errors from, when the queue had failures in the last 30 minutes. */
export const recentErrorsPath = (q: QueueDetail, base: string) =>
  (q.recent?.failed ?? 0) > 0 ? `${base}/errors?minutes=30` : null

export function QueueHealth({
  q,
  errors,
  actions,
  notice,
}: {
  q: QueueDetail
  /** The answer from recentErrorsPath. */
  errors?: QueueErrorsResponse
  actions: ReactNode
  /** Shown under the title, such as a banner saying Redis is unreachable. */
  notice?: ReactNode
}) {
  const v = verdict(q, errors)
  const waiting = q.counts.waiting + q.counts.prioritized
  const stalled = !q.isPaused && q.workers === 0 && waiting > 0
  const failed = q.recent?.failed ?? 0
  const finished = q.recent ? q.recent.completed + failed : 0
  const rate = finished ? failed / finished : 0
  const tp = throughput(q)
  const oldest = q.backlog.oldestWaitingAt

  return (
    <section className="qh" aria-label="Queue health">
      <div className="qh-head">
        <div className="qh-title">
          <h1 className="mono">{visibleName(q.name)}</h1>
          <div className="qh-status">
            <span className="pill" data-tone={v.tone ?? 'idle'}>
              {v.word}
            </span>
            <span className="qh-headline">{v.headline}</span>
          </div>
        </div>
        {actions}
      </div>
      {notice}
      {v.why && <p className="qh-why">{v.why}</p>}
      <div className="card">
        <div className="stats">
          <div className="stat">
            <span className="stat-label">Waiting</span>
            <span className="stat-value">{formatCount(waiting)}</span>
            <span className="stat-sub">
              {waiting === 0
                ? 'none waiting'
                : !oldest
                  ? 'age unknown'
                  : stalled
                    ? `waiting since ${hhmm(oldest)}`
                    : `oldest ${formatCount(Math.max(0, Math.round((q.generatedAt - oldest) / MIN)))} min`}
            </span>
          </div>
          <div className="stat">
            <span className="stat-label">Throughput</span>
            <span className="stat-value">{tp.value}</span>
            <span className="stat-sub">{tp.sub}</span>
          </div>
          <div className="stat">
            <span className="stat-label">Failure rate</span>
            <span className={`stat-value${rate >= FAILING_RATE ? ' bad' : ''}`}>
              {q.recent ? (
                <>
                  {rate < 0.1 ? (rate * 100).toFixed(1).replace(/\.0$/, '') : Math.round(rate * 100)}
                  <small>%</small>
                </>
              ) : (
                '—'
              )}
            </span>
            <span className="stat-sub">
              {q.recent ? `${formatCount(failed)} of ${plural(finished, 'job')}, 30 min` : 'no metrics recorded'}
            </span>
          </div>
          <div className="stat">
            <span className="stat-label">Workers</span>
            <span className={`stat-value${q.workers === 0 && waiting > 0 ? ' bad' : ''}`}>
              {q.workers === null ? '—' : formatCount(q.workers)}
            </span>
            <span className="stat-sub">
              {q.workers === null
                ? 'CLIENT LIST not allowed'
                : q.workers === 0
                  ? waiting > 0
                    ? 'expected at least 1'
                    : 'none connected'
                  : 'all connected'}
            </span>
          </div>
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
        {q.spark ? (
          <>
            <div className="chart-body qh-chart">
              <StepChart series={q.spark} height={96} />
            </div>
            <div className="qh-axis">
              <span>{hhmm(minuteAt(q, 0))}</span>
              <span>{hhmm(minuteAt(q, Math.floor(q.spark.completed.length / 2)))}</span>
              <span>now</span>
            </div>
          </>
        ) : (
          <p className="caption chart-body">
            No throughput recorded yet. BullMQ records it when workers finish jobs with the metrics option on.
          </p>
        )}
      </div>
    </section>
  )
}

/** The overview at its final size while the queue's numbers load, so nothing below it moves. */
export function QueueHealthSkeleton({
  name,
  actions,
  notice,
}: {
  name: string
  actions: ReactNode
  notice?: ReactNode
}) {
  return (
    <section className="qh" aria-label="Queue health" aria-busy="true">
      <div className="qh-head">
        <div className="qh-title">
          <h1 className="mono">{visibleName(name)}</h1>
          <div className="qh-status">
            <Skeleton width={64} />
            <Skeleton width={180} />
          </div>
        </div>
        {actions}
      </div>
      {notice}
      <p className="qh-why">
        <Skeleton width={420} />
      </p>
      <div className="card">
        <div className="stats">
          {['Waiting', 'Throughput', 'Failure rate', 'Workers'].map((label) => (
            <div key={label} className="stat">
              <span className="stat-label">{label}</span>
              {/* The no-break spaces give each line the height its text will have. */}
              <span className="stat-value">
                <Skeleton width={48} />
                &nbsp;
              </span>
              <span className="stat-sub">
                <Skeleton width={96} />
                &nbsp;
              </span>
            </div>
          ))}
        </div>
        <div className="chart-head">
          <span>Jobs per minute, last 30 min</span>
        </div>
        <div className="chart-body qh-chart" style={{ height: 104 }} />
        <div className="qh-axis">
          <span>&nbsp;</span>
        </div>
      </div>
    </section>
  )
}
