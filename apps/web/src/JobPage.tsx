// Job detail, "One page" layout: header, attempt pills, the selected attempt's error, logs,
// then data and options side by side. The selected attempt lives in the URL (?attempt=N).
import { Copy, RotateCcw } from 'lucide-react'
import { Fragment, useEffect, useState, type ReactNode } from 'react'
import type { JobAttempt, JobDetail, JobLogsResponse, TextField } from '@bullship/shared'
import { JOB_TABS } from '@bullship/shared'
import { formatBytes, formatCount, formatTime, post, usePolled } from './api.ts'
import { useDenied } from './auth.tsx'
import { Action, Dot, Frame, Pager, Skeleton } from './components.tsx'
import { go, homeHref, isTyping, jobHref, queueHref, withParams } from './router.ts'

const enc = encodeURIComponent
const LOG_PAGE = 100

const TONE: Record<JobAttempt['outcome'], 'danger' | 'success' | 'info' | undefined> = {
  failed: 'danger',
  completed: 'success',
  active: 'info',
  pending: undefined,
}

export function pretty(field: TextField): string {
  if (field.truncated) return field.value
  try {
    return JSON.stringify(JSON.parse(field.value), null, 2)
  } catch {
    return field.value
  }
}

const JSON_TOKEN = /("(?:\\.|[^"\\])*")(\s*:)?|(-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b|\btrue\b|\bfalse\b|\bnull\b)/g

/** Colors keys, strings and numbers in pretty-printed JSON. Anything else is left plain. */
export function Json({ text }: { text: string }) {
  const out: ReactNode[] = []
  let last = 0
  for (const m of text.matchAll(JSON_TOKEN)) {
    if (m.index > last) out.push(text.slice(last, m.index))
    if (m[1])
      out.push(
        <span key={m.index} className={m[2] ? 'j-key' : 'j-str'}>
          {m[1]}
        </span>,
        m[2] ?? ''
      )
    else
      out.push(
        <span key={m.index} className="j-num">
          {m[3]}
        </span>
      )
    last = m.index + m[0].length
  }
  out.push(text.slice(last))
  return (
    <>
      {out.map((p, i) => (
        <Fragment key={i}>{p}</Fragment>
      ))}
    </>
  )
}

function duration(ms: number) {
  return ms < 1000 ? `${Math.max(0, ms)} ms` : `${(ms / 1000).toFixed(2)} s`
}

function clock(ms?: number) {
  return ms ? new Date(ms).toLocaleTimeString() : undefined
}

function statusLine(job: JobDetail): { tone?: string; text: string } {
  const of = job.maxAttempts ? ` of ${job.maxAttempts}` : ''
  const last = job.attempts[job.attempts.length - 1]
  switch (job.state) {
    case 'failed':
      return {
        tone: 'danger',
        text: `Failed after ${job.attemptsMade}${of} attempt${job.attemptsMade === 1 ? '' : 's'}`,
      }
    case 'completed':
      return { tone: 'success', text: `Completed on attempt ${last?.n ?? 1}${of}` }
    case 'active':
      return { tone: 'info', text: `Running attempt ${last?.n ?? 1}${of}${job.progress ? `, ${job.progress}` : ''}` }
    case 'delayed':
      return { text: `Delayed${job.attemptsMade ? `, retrying as attempt ${job.attemptsMade + 1}${of}` : ''}` }
    case 'unknown':
      return { text: 'Not in any state list (it may be moving between states)' }
    default:
      return {
        text:
          job.state === 'waiting'
            ? 'Waiting for a worker'
            : `${job.state[0].toUpperCase()}${job.state.slice(1)}, not started`,
      }
  }
}

/** A stack trace with the error line first and library frames (node_modules) dimmed. */
function Trace({ field }: { field: TextField }) {
  const [head, ...frames] = field.value.split('\n')
  return (
    <pre className="codebox trace">
      <span className="trace-head">{head}</span>
      {frames.map((line, i) => (
        <span
          key={i}
          className={line.includes('node_modules') || line.includes('node:internal') ? 'frame' : 'frame app'}
        >
          {'\n'}
          {line}
        </span>
      ))}
      {field.truncated && <span className="caption">{`\n… ${formatBytes(field.bytes)} in total`}</span>}
    </pre>
  )
}

function firstLine(f?: TextField) {
  return f?.value.split('\n')[0]
}

function Outcome({ job, attempt }: { job: JobDetail; attempt: JobAttempt }) {
  if (attempt.outcome === 'failed') {
    const sameAs = job.attempts.filter(
      (a) => a.n !== attempt.n && a.outcome === 'failed' && a.trace && firstLine(a.trace) === firstLine(attempt.trace)
    )
    return (
      <>
        {attempt.trace ? (
          <Trace field={attempt.trace} />
        ) : attempt.reason ? (
          <pre className="codebox trace">
            <span className="trace-head">{attempt.reason.value}</span>
          </pre>
        ) : (
          <p className="caption">
            BullMQ kept no stack trace for this attempt. Traces past the job's stackTraceLimit are dropped.
          </p>
        )}
        {sameAs.length > 0 && (
          <p className="caption">
            {sameAs.length === 1 ? `Attempt ${sameAs[0].n}` : `Attempts ${sameAs.map((a) => a.n).join(', ')}`} failed
            with the same error.
          </p>
        )}
      </>
    )
  }
  if (attempt.outcome === 'completed') {
    return job.returnvalue ? (
      <pre className="codebox">
        <Json text={pretty(job.returnvalue)} />
      </pre>
    ) : (
      <p className="caption">Completed with no return value.</p>
    )
  }
  if (attempt.outcome === 'active') {
    const pct = Number(job.progress)
    return Number.isFinite(pct) && pct >= 0 && pct <= 100 ? (
      <>
        <div className="bar">
          <i style={{ width: `${pct}%` }} />
        </div>
        <span className="caption">{pct}%, reported by job.updateProgress</span>
      </>
    ) : (
      <p className="caption">{job.progress ? `Progress: ${job.progress}` : 'Running. No progress reported.'}</p>
    )
  }
  return <p className="caption">Not started yet.</p>
}

function CopyButton({ text, label = 'Copy', small = true }: { text: string; label?: string; small?: boolean }) {
  const [done, setDone] = useState(false)
  return (
    <button
      type="button"
      className={small ? 'sm' : undefined}
      onClick={() => {
        navigator.clipboard?.writeText(text).then(
          () => {
            setDone(true)
            setTimeout(() => setDone(false), 1500)
          },
          () => {}
        )
      }}
    >
      <Copy size={small ? 12 : 14} aria-hidden="true" />
      {done ? 'Copied' : label}
    </button>
  )
}

function FieldBlock({ title, field }: { title: string; field: TextField }) {
  return (
    <section className="sec">
      <div className="sec-head">
        <h2>
          {title} <span className="caption">{formatBytes(field.bytes)}</span>
        </h2>
        <CopyButton text={field.value} />
      </div>
      {field.truncated && (
        <p className="caption">
          Showing the first {formatBytes(field.value.length)} of {formatBytes(field.bytes)}.
        </p>
      )}
      <pre className="codebox">{field.truncated ? field.value : <Json text={pretty(field)} />}</pre>
    </section>
  )
}

export function JobPage({
  conn,
  connName,
  queue,
  id,
  params,
}: {
  conn: string
  connName: string
  queue: string
  id: string
  params: URLSearchParams
}) {
  const base = `/c/${enc(conn)}/queues/${enc(queue)}/jobs/${enc(id)}`
  const { data: job, error, reload } = usePolled<JobDetail>(base, 5_000)
  const [logStart, setLogStart] = useState(0)
  const { data: logs } = usePolled<JobLogsResponse>(`${base}/logs?start=${logStart}&pageSize=${LOG_PAGE}`, 5_000)
  const [note, setNote] = useState<string>()
  const [confirmRemove, setConfirmRemove] = useState(false)
  const [busy, setBusy] = useState(false)
  const denied = useDenied('operator')

  const requested = Number(params.get('attempt')) || undefined
  const selected = job
    ? (job.attempts.find((a) => a.n === requested) ?? job.attempts[job.attempts.length - 1])
    : undefined
  const selectAttempt = (n: number) =>
    go(`${jobHref(conn, queue, id)}${toQuery(withParams(params, { attempt: n }))}`, true)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isTyping(e) || e.metaKey || e.ctrlKey || document.querySelector('.overlay')) return
      if (e.key === 'Escape') {
        if (confirmRemove) setConfirmRemove(false)
        else go(queueHref(conn, queue))
      } else if (
        (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'h' || e.key === 'l') &&
        job &&
        selected
      ) {
        const i = job.attempts.indexOf(selected)
        const next = job.attempts[i + (e.key === 'ArrowRight' || e.key === 'l' ? 1 : -1)]
        if (next) selectAttempt(next.n)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [conn, queue, job, selected, confirmRemove, params])

  const act = async (action: 'retry' | 'promote' | 'remove') => {
    setBusy(true)
    try {
      await post(`${base}/${action}`)
      if (action === 'remove') go(queueHref(conn, queue))
      else {
        setNote(
          action === 'retry'
            ? `Moved to waiting. Attempt ${(job?.attemptsMade ?? 0) + 1} runs when a worker picks it up.`
            : `Promoted job ${id} to waiting.`
        )
        go(jobHref(conn, queue, id), true)
        reload()
      }
    } catch (e) {
      setNote((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const finished = job?.state === 'failed' || job?.state === 'completed'
  const status = job && statusLine(job)
  return (
    <Frame
      crumbs={[
        <a key="c" href={homeHref(conn, { sel: queue })}>
          {connName}
        </a>,
        <a key="q" className="mono" href={queueHref(conn, queue)}>
          {queue}
        </a>,
        ...(job && job.state !== 'unknown'
          ? [
              <a key="s" href={queueHref(conn, queue, { tab: job.state in JOB_TABS ? job.state : undefined })}>
                {job.state[0].toUpperCase() + job.state.slice(1)}
              </a>,
            ]
          : []),
        <span key="id" className="mono here">
          #{id}
        </span>,
      ]}
    >
      <div className="page job">
        {error && <div className="error">{error}</div>}

        <header className="job-head">
          <div className="stack tight">
            <h1 className="job-title">
              <span className="mono">{job?.name ?? <Skeleton width={160} />}</span> <span className="faint">#{id}</span>
            </h1>
            {status ? (
              <span className="status" data-tone={status.tone}>
                <span className="dot" />
                {status.text}
              </span>
            ) : (
              <Skeleton width={200} />
            )}
            {job && (
              <p className="meta">
                <span>
                  Queue{' '}
                  <a className="mono" href={queueHref(conn, queue)}>
                    {queue}
                  </a>
                </span>
                <span title={formatTime(job.timestamp)}>
                  Added <b>{clock(job.timestamp)}</b>
                </span>
                {job.parent && (
                  <span>
                    Parent{' '}
                    <a className="mono" href={jobHref(conn, job.parent.queue, job.parent.id)}>
                      {job.parent.queue} #{job.parent.id}
                    </a>
                  </span>
                )}
                <span>
                  Priority <b>{job.priority}</b>
                </span>
                {job.delay > 0 && (
                  <span>
                    Delay <b>{formatCount(job.delay)} ms</b>
                  </span>
                )}
              </p>
            )}
          </div>
          {job && (
            <div className="actions">
              <Action
                variant="primary"
                busy={busy}
                onClick={() => act('retry')}
                disabledReason={denied || (!finished && 'Only failed or completed jobs can be retried')}
              >
                <RotateCcw size={14} aria-hidden="true" />
                Retry
              </Action>
              {job.state === 'delayed' && (
                <Action busy={busy} onClick={() => act('promote')} disabledReason={denied} quiet>
                  Promote
                </Action>
              )}
              <CopyButton text={id} label="Copy ID" small={false} />
              <Action
                busy={busy}
                onClick={() => setConfirmRemove(true)}
                disabledReason={denied || (job.state === 'active' && 'Active jobs are locked by a worker')}
                quiet={!!denied}
              >
                Remove
              </Action>
            </div>
          )}
        </header>
        {confirmRemove && (
          <div className="confirm" role="alert">
            <span>
              Remove job #{id} from <code>{queue}</code>? Its data and logs are deleted.
            </span>
            <span className="actions">
              <button className="danger solid" disabled={busy} onClick={() => act('remove')} autoFocus>
                Remove job
              </button>
              <button onClick={() => setConfirmRemove(false)}>Cancel</button>
            </span>
          </div>
        )}
        {note && (
          <p className="caption" role="status">
            {note}
          </p>
        )}

        {job && selected && (
          <>
            <section className="sec">
              <h2>Attempts {job.backoff && <span className="caption">{job.backoff}</span>}</h2>
              <div className="attempts" role="tablist" aria-label="Attempts">
                {job.attempts.map((a, i) => {
                  const prev = job.attempts[i - 1]
                  const gap = prev?.finishedAt && a.startedAt ? a.startedAt - prev.finishedAt : undefined
                  return (
                    <Fragment key={a.n}>
                      {i > 0 && (
                        <span className="gap" title={gap !== undefined ? 'Wait between attempts (backoff)' : undefined}>
                          {gap !== undefined ? duration(gap) : ''}
                        </span>
                      )}
                      <button
                        role="tab"
                        className="attempt"
                        aria-selected={a.n === selected.n}
                        onClick={() => selectAttempt(a.n)}
                      >
                        <span className="attempt-name">
                          <Dot tone={TONE[a.outcome]} />
                          Attempt {a.n}
                        </span>
                        <span
                          className="caption"
                          title={
                            a.startedAt || a.outcome === 'pending'
                              ? undefined
                              : 'BullMQ keeps times only for the latest attempt. Earlier ones come from the queue\u2019s event stream, which BullMQ trims to about 10,000 events, so this attempt\u2019s have been dropped.'
                          }
                        >
                          {a.startedAt
                            ? clock(a.startedAt)
                            : a.outcome === 'pending'
                              ? 'not started'
                              : 'time no longer kept'}
                          {a.startedAt && a.finishedAt
                            ? `, ${duration(a.finishedAt - a.startedAt)}`
                            : a.outcome === 'active'
                              ? ', running'
                              : ''}
                        </span>
                      </button>
                    </Fragment>
                  )
                })}
              </div>
            </section>

            <section className="sec">
              <div className="sec-head">
                <h2>
                  {selected.outcome === 'failed'
                    ? 'Error'
                    : selected.outcome === 'completed'
                      ? 'Return value'
                      : 'Progress'}{' '}
                  <span className="caption">attempt {selected.n}</span>
                </h2>
                {selected.outcome === 'failed' && (selected.trace || selected.reason) && (
                  <CopyButton text={(selected.trace ?? selected.reason)!.value} />
                )}
              </div>
              <Outcome job={job} attempt={selected} />
            </section>

            <section className="sec">
              <h2>
                Logs <span className="caption">{formatCount(logs?.total ?? job.logCount)}, all attempts</span>
              </h2>
              {logs?.logs.length ? (
                <pre className="codebox logs">{logs.logs.join('\n')}</pre>
              ) : (
                <p className="caption">No logs. Workers write logs with job.log().</p>
              )}
              {logs && logs.total > LOG_PAGE && (
                <Pager
                  page={Math.floor(logStart / LOG_PAGE) + 1}
                  pages={Math.ceil(logs.total / LOG_PAGE)}
                  setPage={(p) => setLogStart((p - 1) * LOG_PAGE)}
                />
              )}
            </section>

            <div className="two">
              <FieldBlock title="Data" field={job.data} />
              <FieldBlock title="Options" field={job.opts} />
            </div>
          </>
        )}
      </div>
    </Frame>
  )
}

function toQuery(params: Record<string, string>) {
  const qs = new URLSearchParams(params).toString()
  return qs ? `?${qs}` : ''
}
