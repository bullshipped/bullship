// The job page's Trace tab: the OpenTelemetry spans Bullship received for this job (see
// traces.ts on the server), as a waterfall on one time axis. The request that added the job is at
// the top, then the job's add span and one span per attempt, each with the calls it made. The
// failing (or else the slowest) call of the latest attempt is selected, and its attributes are
// listed below. Rows keep one height, and the tab knows its row count before the spans load, so
// nothing moves when they arrive.
import { type KeyboardEvent } from 'react'
import { REDACTED, type JobDetail, type JobTraceResponse, type TraceSpan } from '@bullship/shared'
import { formatCount, usePolled } from './api.ts'
import { Skeleton } from './components.tsx'

const enc = encodeURIComponent
/** Rows the waterfall shows before it scrolls. */
const ROWS_SHOWN = 16

/** 0.42 ms, 4.2 ms, 264 ms, 6.94 s, 12.3 s, 4 min 12 s. */
export function spanDur(ms: number) {
  ms = Math.max(0, ms)
  if (ms < 1) return `${ms.toFixed(2)} ms`
  if (ms < 10) return `${ms.toFixed(1)} ms`
  if (ms < 1000) return `${Math.round(ms)} ms`
  if (ms < 10_000) return `${(ms / 1000).toFixed(2)} s`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`
  const s = Math.round(ms / 1000)
  if (s < 3600) return `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ''}`
  const m = Math.round(s / 60)
  return `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`
}

const KIND = ['', 'internal', 'server', 'client', 'producer', 'consumer']
const short = (id: string) => `${id.slice(0, 8)}…`

export function TraceTab({
  conn,
  queue,
  job,
  selected,
  select,
}: {
  conn: string
  queue: string
  job: JobDetail
  selected?: string
  select: (id: string) => void
}) {
  const summary = job.trace!
  // The count changes as spans arrive, so it keys the request: the tab reloads only then.
  const path = summary.spans
    ? `/c/${enc(conn)}/queues/${enc(queue)}/jobs/${enc(job.id)}/trace?n=${summary.spans}`
    : null
  const { data, error } = usePolled<JobTraceResponse>(path)

  if (!summary.spans && summary.unsure)
    return (
      <p className="ji-empty">
        A job with the same queue and id on another connection ran at the same moment, so its spans can't be told apart
        from this job's, and none are shown.
      </p>
    )
  if (!summary.spans) return <NoSpans traceId={summary.traceId} />
  if (error) return <p className="ji-empty">{error}</p>
  // The same rows, axis and summary line as the waterfall, so the spans land in place.
  const rows = Math.min(summary.spans, ROWS_SHOWN)
  if (!data)
    return (
      <div className="tr-wrap">
        <div className="tr-sum">
          <Skeleton width={260} height={16} />
        </div>
        <div className="tr-axis" />
        <div className="tr-rows" style={{ height: rowsHeight(rows) }}>
          {Array.from({ length: rows }, (_, i) => (
            <div key={i} className="tr-skel">
              <Skeleton width={`${30 + ((i * 37) % 40)}%`} height={10} />
            </div>
          ))}
        </div>
      </div>
    )
  return <Waterfall data={data} selected={selected ?? summary.culprit?.id} select={select} />
}

const rowsHeight = (rows: number) => rows * 28 + 2

function NoSpans({ traceId }: { traceId?: string }) {
  const endpoint = `${location.origin}/otlp`
  return (
    <div className="tr-none">
      <p className="ji-empty">
        {traceId ? (
          <>
            This job was added in trace <code>{short(traceId)}</code>, but none of its spans have arrived.
          </>
        ) : (
          'No spans have arrived for this job.'
        )}
      </p>
      <p className="ji-note">
        Your app's OpenTelemetry exporter sends them to <code>{endpoint}</code> with <code>BULLSHIP_TRACES_TOKEN</code>,
        and <code>bullmq-otel</code> adds BullMQ's spans. Setup is in{' '}
        <a href="https://bullship.app/docs/traces/" target="_blank" rel="noreferrer">
          Traces
        </a>
        .
      </p>
    </div>
  )
}

function Waterfall({
  data,
  selected,
  select,
}: {
  data: JobTraceResponse
  selected?: string
  select: (id: string) => void
}) {
  const { spans } = data
  const t0 = Math.min(...spans.map((s) => s.start))
  const t1 = Math.max(...spans.map((s) => s.start + s.duration))
  const total = Math.max(t1 - t0, 0.001)
  const pct = (ms: number) => `${((ms / total) * 100).toFixed(3)}%`
  const current = spans.find((s) => s.id === selected) ?? spans.find((s) => s.job === 'process') ?? spans[0]
  const services = new Set(spans.map((s) => s.service)).size
  const attempts = spans.filter((s) => s.job === 'process').sort((a, b) => a.start - b.start)
  const add = spans.find((s) => s.job === 'add')
  // Each attempt waited from the add (the first) or the previous attempt's end (a retry).
  const waitFrom = new Map(
    attempts.map((a, i) => [
      a.id,
      i ? attempts[i - 1].start + attempts[i - 1].duration : add && add.start + add.duration,
    ])
  )

  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    e.preventDefault()
    const i = spans.indexOf(current)
    const next = spans[Math.max(0, Math.min(spans.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))]
    select(next.id)
    document.getElementById(`span-${next.id}`)?.focus()
  }

  return (
    <div className="tr-wrap">
      <div className="tr-sum">
        <span>
          {data.traceIds.length === 1 ? (
            <>
              Trace <code>{short(data.traceIds[0])}</code>
            </>
          ) : (
            `${data.traceIds.length} traces`
          )}
        </span>
        <span>
          {formatCount(spans.length)} spans from {services} service{services === 1 ? '' : 's'}
        </span>
        <span>{spanDur(total)}</span>
        {data.hidden > 0 && <span className="faint">{formatCount(data.hidden)} more spans not shown</span>}
        {!!data.unsure && (
          <span className="faint">
            {formatCount(data.unsure)} {data.unsure === 1 ? 'trace' : 'traces'} left out: a job with this id on another
            connection ran at the same moment
          </span>
        )}
        {data.dropped > 0 && (
          <span className="faint">
            {formatCount(data.dropped)} later spans not kept: past 2,000 a trace keeps only BullMQ's
          </span>
        )}
      </div>
      <div className="tr-axis" aria-hidden="true">
        <span />
        <span className="tr-ticks">
          {[0, 0.25, 0.5, 0.75, 1].map((f) => (
            <i key={f} style={{ left: `${f * 100}%` }}>
              {f === 0 ? '0' : spanDur(total * f)}
            </i>
          ))}
        </span>
        <span />
      </div>
      <div
        className="tr-rows"
        role="listbox"
        aria-label="Spans"
        style={{ maxHeight: rowsHeight(ROWS_SHOWN) }}
        onKeyDown={onKey}
      >
        {spans.map((s) => {
          const wait = waitFrom.get(s.id)
          return (
            <button
              key={s.id}
              id={`span-${s.id}`}
              type="button"
              role="option"
              aria-selected={s.id === current.id}
              tabIndex={s.id === current.id ? 0 : -1}
              className="tr-row"
              data-error={s.error || undefined}
              data-job={s.job}
              onClick={() => select(s.id)}
            >
              <span className="tr-name" style={{ paddingLeft: s.depth * 14 }}>
                <span className="tr-n" title={s.name}>
                  {s.name}
                </span>
                {s.job === 'process' && <span className="tr-tag">Attempt {attempts.indexOf(s) + 1}</span>}
                {s.job === 'add' && <span className="tr-tag">Added</span>}
                <span className="tr-svc">{s.service}</span>
              </span>
              <span className="tr-track">
                {wait !== undefined && s.start > wait && (
                  <i className="tr-wait" style={{ left: pct(wait - t0), width: pct(s.start - wait) }} />
                )}
                <i className="tr-bar" style={{ left: pct(s.start - t0), width: pct(s.duration) }} />
              </span>
              <span className="tr-dur">{spanDur(s.duration)}</span>
            </button>
          )
        })}
      </div>
      <SpanDetail span={current} t0={t0} />
    </div>
  )
}

function SpanDetail({ span, t0 }: { span: TraceSpan; t0: number }) {
  return (
    <div className="tr-detail">
      <div className="tr-detail-head">
        <span className="tr-detail-name">{span.name}</span>
        <span className="faint">
          {[span.service, KIND[span.kind], spanDur(span.duration), `at +${spanDur(span.start - t0)}`]
            .filter(Boolean)
            .join(' · ')}
        </span>
      </div>
      {span.error && <p className="ji-msg">{span.message || 'Failed'}</p>}
      {span.attributes.length ? <Attrs attrs={span.attributes} /> : <p className="faint kv-none">No attributes</p>}
      {span.events.map((e, i) => (
        <div key={i} className="tr-event">
          <span className="ji-label">
            {e.name} <span className="faint">at +{spanDur(e.at - t0)}</span>
          </span>
          {e.attributes.length > 0 && <Attrs attrs={e.attributes} />}
        </div>
      ))}
    </div>
  )
}

function Attrs({ attrs }: { attrs: Array<[string, string]> }) {
  return (
    <div className="kv tr-attrs">
      {attrs.map(([k, v], i) => (
        <div key={`${k}-${i}`}>
          <span className="k">{k}</span>
          {v === REDACTED ? (
            <span className="v">
              <span className="redacted" title="Hidden by Settings › Redaction">
                {REDACTED}
              </span>
            </span>
          ) : (
            <span className={k === 'exception.stacktrace' ? 'v tr-stack' : 'v'}>{v}</span>
          )}
        </div>
      ))}
    </div>
  )
}
