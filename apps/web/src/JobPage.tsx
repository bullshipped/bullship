// Job detail, "Inspector" layout: a header with the result, a timestamp card (when it was added,
// started and finished, then each attempt on a lifecycle bar), tabs for the error, trace, logs,
// data and options, and a properties rail on the right. Everything comes from the job hash, its
// logs, and the queue's event stream for earlier attempts' times while the stream still has them;
// the trace from spans the server received, when it receives them.
import { Check, Clock, Copy, Pencil, RotateCcw, Trash2, Zap } from 'lucide-react'
import { Fragment, useEffect, useState, type ReactNode } from 'react'
import type { JobAttempt, JobDetail, JobLogsResponse, TextField } from '@bullship/shared'
import { JOB_TABS, parseExact } from '@bullship/shared'
import { api, formatBytes, formatCount, post, usePolled } from './api.ts'
import { useDenied } from './auth.tsx'
import {
  Elapsed,
  Frame,
  KV,
  NotFound,
  Pager,
  QueueName,
  RowMenu,
  Skeleton,
  useConfirm,
  visibleName,
} from './components.tsx'
import { ChangeJobDialog, UNSTARTED } from './JobDialogs.tsx'
import { spanDur, TraceTab } from './TraceTab.tsx'
import { go, homeHref, isTyping, jobHref, queueHref, settingsHref, withParams } from './router.ts'
import { wall } from './prefs.ts'

const enc = encodeURIComponent
const LOG_PAGE = 200

export function pretty(field: TextField): string {
  if (field.truncated) return field.value
  try {
    return JSON.stringify(parseExact(field.value), null, 2)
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

/** 264 ms, 6.94 s, 12.3 s, 4 min 12 s, 2 h 5 min. */
function dur(ms: number) {
  ms = Math.max(0, ms)
  if (ms < 1000) return `${Math.round(ms)} ms`
  if (ms < 10_000) return `${(ms / 1000).toFixed(2)} s`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`
  const s = Math.round(ms / 1000)
  if (s < 3600) return `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ''}`
  const m = Math.round(s / 60)
  if (m < 1440) return `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`
  return `${Math.floor(m / 1440)} d ${Math.floor((m % 1440) / 60)} h`
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0')
/** 14:21:02.840 */
function clock(ms: number) {
  const d = wall(ms)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`
}
const day = (ms: number) =>
  wall(ms).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }).replace(',', '')

type Tone = 'danger' | 'success' | 'info' | 'warning' | undefined

function statusOf(job: JobDetail): { tone: Tone; text: string; short: string } {
  const of = job.maxAttempts ? ` of ${job.maxAttempts}` : ''
  const last = job.attempts[job.attempts.length - 1]
  switch (job.state) {
    case 'failed':
      return {
        tone: 'danger',
        short: 'Failed',
        text: `Failed after ${job.attemptsMade}${of} attempt${job.attemptsMade === 1 && !of ? '' : 's'}`,
      }
    case 'completed':
      return { tone: 'success', short: 'Completed', text: `Completed on attempt ${last?.n ?? 1}${of}` }
    case 'active':
      if (job.lockExpired) return { tone: 'warning', short: 'Stalled', text: `Stalled on attempt ${last?.n ?? 1}${of}` }
      return { tone: 'info', short: 'Running', text: `Running attempt ${last?.n ?? 1}${of}` }
    case 'delayed':
      return {
        tone: undefined,
        short: 'Delayed',
        text: job.attemptsMade ? `Delayed, then attempt ${job.attemptsMade + 1}${of}` : 'Delayed',
      }
    case 'unknown':
      return { tone: undefined, short: 'Unknown', text: 'Not in any state list' }
    default:
      return {
        tone: undefined,
        short: job.state[0].toUpperCase() + job.state.slice(1),
        text: job.state === 'waiting' ? 'Waiting for a worker' : `${job.state[0].toUpperCase()}${job.state.slice(1)}`,
      }
  }
}

const LIB = /node_modules|node:internal|\(node:|^\s*at (async )?(new )?Promise/

interface Frame {
  fn: string
  file: string
  lib: boolean
}

/** One V8 stack line ("    at fn (file:1:2)" or "    at file:1:2") as a function and a file. */
function parseFrame(line: string): Frame | undefined {
  const m = /^\s*at (?:async )?(?:(.+?) \((.+)\)|(.+))$/.exec(line)
  if (!m) return undefined
  const raw = (m[2] ?? m[3]).replace(/^file:\/\//, '')
  const lib = LIB.test(line)
  const nm = raw.lastIndexOf('node_modules/')
  const src = raw.search(/\/(src|lib|app|dist)\//)
  const file = nm >= 0 ? raw.slice(nm) : src >= 0 ? raw.slice(src + 1) : raw
  return { fn: m[1] ?? '<anonymous>', file, lib }
}

/** The error message with its class ("SMTPError:") in red. */
function ErrorMessage({ text }: { text: string }) {
  const cls = /^\w*Error:/.exec(text)?.[0]
  return (
    <p className="ji-msg">
      {cls && <span className="err-class">{cls}</span>}
      {cls ? text.slice(cls.length) : text}
    </p>
  )
}

function splitTrace(text: string) {
  const lines = text.split('\n')
  const at = lines.findIndex((l) => /^\s*at /.test(l))
  // A stack starts "Error: <message>"; when the message names its own class, drop the extra "Error: ".
  const head = (at < 0 ? lines : lines.slice(0, at))
    .join('\n')
    .trim()
    .replace(/^Error: (?=\w*Error:)/, '')
  const frames = at < 0 ? [] : lines.slice(at).flatMap((l) => parseFrame(l) ?? [])
  return { head, frames }
}

function CopyButton({ text, label = 'Copy', ghost = false }: { text: string; label?: string; ghost?: boolean }) {
  const [done, setDone] = useState(false)
  return (
    <button
      type="button"
      className={ghost ? 'ghost' : undefined}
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
      {done ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
      {done ? 'Copied' : label}
    </button>
  )
}

/** The Added → Started → Finished strip, then each attempt on one time axis. */
function Timeline({ job, now }: { job: JobDetail; now: number }) {
  const ran = job.attempts.filter((a) => a.outcome !== 'pending')
  const first = ran[0]
  const firstStart = first?.startedAt
  const started = firstStart ?? job.processedOn
  const end = job.state === 'failed' || job.state === 'completed' ? job.finishedOn : undefined
  const tone: Tone =
    job.state === 'failed' ? 'danger' : job.state === 'completed' ? 'success' : job.lockExpired ? 'warning' : 'info'
  const running = job.state === 'active'
  const n = ran.length

  return (
    <section className="ji-card">
      <div className="ji-strip">
        <div className="ji-cell">
          <span className="ji-label">
            <i className="ji-dot hollow" />
            Added
          </span>
          {/* A job hash written by hand or damaged can lack its timestamp: don't show 1 Jan 1970. */}
          <b className="ji-time">{job.timestamp ? clock(job.timestamp) : 'Unknown'}</b>
          <span className="ji-sub">
            {job.timestamp ? day(job.timestamp) : 'no timestamp'}
            {job.parent ? ' · by parent' : ''}
          </span>
        </div>
        <Gap
          label={
            started && job.timestamp
              ? `waited ${dur(started - job.timestamp)}`
              : job.state === 'delayed'
                ? 'delayed'
                : 'waiting'
          }
        />
        <div className="ji-cell">
          <span className="ji-label">
            <i className="ji-dot" data-tone="info" />
            Started
          </span>
          {started ? (
            <>
              <b className="ji-time">{clock(started)}</b>
              <span className="ji-sub">
                {firstStart && n > 1 && job.processedOn
                  ? `latest attempt ${clock(job.processedOn)}`
                  : firstStart && job.worker
                    ? `on ${job.worker}`
                    : ' '}
              </span>
            </>
          ) : (
            <>
              <b className="ji-time not-yet">Not yet</b>
              <span className="ji-sub">
                {job.state === 'delayed'
                  ? `runs at ${clock(job.runsAt ?? job.timestamp + job.delay).slice(0, 8)}`
                  : ' '}
              </span>
            </>
          )}
        </div>
        <Gap
          label={
            started && end ? (
              `took ${dur(end - started)}${n > 1 ? ` · ${n} attempts` : ''}`
            ) : started && job.lockExpired ? (
              'stalled'
            ) : started && running ? (
              <>
                running <Elapsed since={started} />
                {n > 1 ? ` · ${n} attempts` : ''}
              </>
            ) : (
              ''
            )
          }
        />
        <div className="ji-cell end">
          <span className="ji-label">
            <i
              className={`ji-dot${running && !job.lockExpired ? ' pulse' : ''}`}
              data-tone={end || running ? tone : undefined}
            />
            {job.state === 'failed' ? 'Failed' : 'Finished'}
          </span>
          {end ? (
            <>
              <b className="ji-time" data-tone={job.state === 'failed' ? 'danger' : undefined}>
                {clock(end)}
              </b>
              <span className="ji-sub">{dur(end - job.timestamp)} after it was added</span>
            </>
          ) : (
            <>
              <b className="ji-time not-yet">Not yet</b>
              <span className="ji-sub">
                {running && job.processedOn ? (
                  job.lockExpired ? (
                    <>
                      started <Elapsed since={job.processedOn} /> ago, no worker
                    </>
                  ) : (
                    <>
                      running for <Elapsed since={job.processedOn} />
                    </>
                  )
                ) : (
                  ' '
                )}
              </span>
            </>
          )}
        </div>
      </div>
      <Lifecycle job={job} now={now} />
    </section>
  )
}

function Gap({ label }: { label: ReactNode }) {
  return (
    <div className="ji-gap">
      <span>{label}</span>
      <i />
    </div>
  )
}

/**
 * A 14px track from when the job was added to when it finished (or now). Waiting is dotted, each
 * attempt a solid segment coloured by its result, and the time between attempts (backoff) hatched.
 * Attempts whose times the event stream no longer has are left out, with a line saying why.
 */
function Lifecycle({ job, now }: { job: JobDetail; now: number }) {
  const timed = job.attempts.filter((a): a is JobAttempt & { startedAt: number } => !!a.startedAt)
  if (!timed.length) return null
  const t0 = job.timestamp
  const t1 = Math.max(job.finishedOn ?? now, ...timed.map((a) => a.finishedAt ?? now))
  const span = Math.max(1, t1 - t0)
  const pct = (t: number) => `${(((t - t0) / span) * 100).toFixed(3)}%`
  const w = (a: number, b: number) => `${(((b - a) / span) * 100).toFixed(3)}%`
  const missing = timed[0].n > 1
  const untimed = timed[0].n === 2 ? 'attempt 1' : `attempts 1–${timed[0].n - 1}`
  return (
    <div className="ji-life">
      <div className="ji-life-labels">
        {timed.map((a) => {
          const right = (a.startedAt - t0) / span > 0.7
          return (
            <span
              key={a.n}
              style={right ? { right: `calc(100% - ${pct(a.finishedAt ?? now)})` } : { left: pct(a.startedAt) }}
            >
              Attempt {a.n}
              <em> · {a.finishedAt ? dur(a.finishedAt - a.startedAt) : job.lockExpired ? 'stalled' : 'running'}</em>
            </span>
          )
        })}
      </div>
      <div className="ji-track">
        <i
          className="ji-wait"
          style={{ left: 0, width: w(t0, timed[0].startedAt) }}
          data-tip={missing ? `No times for ${untimed}` : `Waiting · ${dur(timed[0].startedAt - t0)}`}
        />
        {timed.map((a, i) => {
          const end = a.finishedAt ?? now
          const next = timed[i + 1]
          return (
            <Fragment key={a.n}>
              <i
                className={`ji-seg${a.outcome === 'active' && !job.lockExpired ? ' pulse' : ''}`}
                data-tone={
                  a.outcome === 'failed'
                    ? 'danger'
                    : a.outcome === 'completed'
                      ? 'success'
                      : job.lockExpired
                        ? 'warning'
                        : 'info'
                }
                style={{ left: pct(a.startedAt), width: w(a.startedAt, end) }}
                data-tip={`${clock(a.startedAt)} → ${a.finishedAt ? clock(a.finishedAt) : 'now'} · ${dur(end - a.startedAt)}`}
              />
              {next && a.finishedAt && (
                <i
                  className="ji-backoff"
                  style={{ left: pct(a.finishedAt), width: w(a.finishedAt, next.startedAt) }}
                  data-tip={`Backoff · ${dur(next.startedAt - a.finishedAt)}`}
                />
              )}
            </Fragment>
          )
        })}
        {job.state === 'delayed' && timed.at(-1)?.finishedAt && (
          <i
            className="ji-backoff"
            style={{ left: pct(timed.at(-1)!.finishedAt!), right: 0 }}
            data-tip="Backoff, then the next attempt"
          />
        )}
      </div>
      <div className="ji-life-gaps">
        {timed.map((a, i) => {
          const next = timed[i + 1]
          if (!next || !a.finishedAt) return null
          return (
            <span key={a.n} style={{ left: pct((a.finishedAt + next.startedAt) / 2) }}>
              backoff {dur(next.startedAt - a.finishedAt)}
            </span>
          )
        })}
      </div>
      {missing && <MissingAttempts untimed={untimed} stream={job.eventStream} />}
    </div>
  )
}

/** Why the earliest attempts have no times: BullMQ trimmed their events, or they are further back than Bullship reads. */
function MissingAttempts({ untimed, stream }: { untimed: string; stream: JobDetail['eventStream'] }) {
  const which = untimed[0].toUpperCase() + untimed.slice(1)
  if (stream?.cutShort)
    return (
      <p className="ji-note ji-life-note">
        {which} ran further back in the queue's event stream than Bullship reads for one job.
      </p>
    )
  return (
    <p className="ji-note ji-life-note">
      {which} ran before the oldest event this queue's event stream still keeps
      {stream?.since ? ` (${day(stream.since)} ${clock(stream.since).slice(0, 8)})` : ''}. BullMQ keeps the newest{' '}
      {stream?.maxLen ? formatCount(stream.maxLen) : 'few thousand'} events; a larger <code>streams.events.maxLen</code>{' '}
      on your app's <code>Queue</code> keeps more.
    </p>
  )
}

function ErrorView({
  job,
  selected,
  setSelected,
  openSpan,
}: {
  job: JobDetail
  selected?: number
  setSelected: (n: number) => void
  openSpan: (id: string) => void
}) {
  const failed = job.attempts.filter((a) => a.outcome === 'failed')
  const attempt = failed.find((a) => a.n === selected) ?? failed[failed.length - 1]
  if (!attempt) return <p className="ji-empty">No attempt has failed.</p>
  const text = attempt.trace?.value ?? attempt.reason?.value
  const { head, frames } = splitTrace(text ?? '')
  const mine = frames.find((f) => !f.lib)
  const heads = failed.map((a) => splitTrace(a.trace?.value ?? a.reason?.value ?? '').head)
  const same = failed.length > 1 && heads.every((h) => h && h === heads[0])
  const culprit = job.trace?.culprit
  return (
    <div className="ji-error">
      <div className="ji-error-head">
        <div>
          <ErrorMessage text={head || attempt.reason?.value || 'Failed'} />
          {mine && (
            <p className="ji-thrown">
              Thrown in <code>{mine.fn}</code> · {mine.file.replace(/:\d+$/, '')}
            </p>
          )}
        </div>
        {failed.length > 1 && (
          <div className="seg" role="group" aria-label="Attempt">
            {failed.map((a) => (
              <button key={a.n} type="button" aria-pressed={a.n === attempt.n} onClick={() => setSelected(a.n)}>
                Attempt {a.n}
              </button>
            ))}
          </div>
        )}
      </div>
      {culprit && attempt === failed.at(-1) && (
        <p className="ji-cause">
          <span className="ji-dot" data-tone={culprit.error ? 'danger' : undefined} />
          <span>
            {culprit.error ? 'In the trace, ' : 'In the trace, the slowest call was '}
            <code>{culprit.name}</code> on {culprit.service}
            {culprit.error ? ` failed after ${spanDur(culprit.duration)}` : `, ${spanDur(culprit.duration)}`}
            {culprit.error && culprit.message && !head.endsWith(culprit.message) ? `: ${culprit.message}` : ''}.{' '}
            <button type="button" className="link-btn" onClick={() => openSpan(culprit.id)}>
              View in trace
            </button>
          </span>
        </p>
      )}
      {frames.length > 0 ? (
        <div className="ji-frames">
          {frames.map((f, i) => (
            <div key={i} className={f.lib ? 'lib' : 'mine'}>
              <span className="fn">{f.fn}</span>
              <span className="file">{f.file}</span>
            </div>
          ))}
        </div>
      ) : (
        !text && (
          <p className="ji-empty">
            BullMQ kept no stack trace for this attempt. Traces past the job's stackTraceLimit are dropped.
          </p>
        )
      )}
      {attempt.trace?.truncated && (
        <p className="ji-note">Showing part of the trace; it is {formatBytes(attempt.trace.bytes)} in total.</p>
      )}
      {same && (
        <p className="ji-note">
          <Check size={14} aria-hidden="true" /> All {failed.length} failed attempts threw the same error.
        </p>
      )}
    </div>
  )
}

const LOG_LINE =
  /^\[?(\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)?)\]?\s+(?:\[?(trace|debug|info|warn|warning|error|fatal)\]?:?\s+)?([\s\S]*)$/i
const LEVEL_ONLY = /^\[?(trace|debug|info|warn|warning|error|fatal)\]?:?\s+([\s\S]*)$/i

/**
 * job.log() stores plain strings. When a line starts with an ISO time (and maybe a level), the
 * time and level get their own columns and a divider marks where each attempt began.
 */
function Logs({ job, logs }: { job: JobDetail; logs: string[] }) {
  const starts = job.attempts
    .filter((a) => a.startedAt)
    .map((a) => ({ n: a.n, at: a.startedAt!, failed: a.outcome === 'failed' }))
  let prev: number | undefined
  const rows: ReactNode[] = []
  logs.forEach((line, i) => {
    const m = LOG_LINE.exec(line)
    const at = m ? Date.parse(m[1]) : NaN
    const lv = m ? undefined : LEVEL_ONLY.exec(line)
    const level = (m?.[2] ?? lv?.[1])?.toLowerCase()
    const msg = m ? m[3] : lv ? lv[2] : line
    if (!Number.isNaN(at) && starts.length) {
      const idx = starts.findLastIndex((s) => s.at <= at + 50)
      if (prev !== undefined && idx > prev && idx >= 0)
        rows.push(
          <div key={`d${i}`} className="ji-log-div">
            <span>
              {starts[idx - 1]?.failed ? `backoff, then attempt ${starts[idx].n}` : `attempt ${starts[idx].n}`}
            </span>
          </div>
        )
      prev = idx
    }
    rows.push(
      <div key={i} className="ji-log">
        <span className="t">{Number.isNaN(at) ? '' : clock(at)}</span>
        <span className="lv" data-level={level}>
          {level ?? ''}
        </span>
        <span className="m">{msg}</span>
      </div>
    )
  })
  return <div className="ji-logs">{rows}</div>
}

function DataView({
  field,
  editBlocked,
  onSave,
}: {
  field: TextField
  editBlocked: string | false
  onSave: (v: unknown) => Promise<void>
}) {
  const [draft, setDraft] = useState<string>()
  const [err, setErr] = useState<string>()
  if (draft !== undefined)
    return (
      <div className="ji-edit">
        <textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          spellCheck={false}
          rows={Math.min(24, draft.split('\n').length + 1)}
          autoFocus
        />
        {err && <p className="ji-note danger">{err}</p>}
        <div className="ji-edit-actions">
          <button type="button" onClick={() => setDraft(undefined)}>
            Cancel
          </button>
          <button
            type="button"
            className="primary"
            onClick={() => {
              let value: unknown
              try {
                value = parseExact(draft)
              } catch (e) {
                setErr(e instanceof SyntaxError ? `Not valid JSON: ${e.message}` : (e as Error).message)
                return
              }
              onSave(value).then(
                () => setDraft(undefined),
                (e: Error) => setErr(e.message)
              )
            }}
          >
            Save data
          </button>
        </div>
      </div>
    )
  return (
    <>
      <FieldKV field={field} empty="No data" />
      {editBlocked === false && !field.truncated && (
        <EditHint
          onEdit={() => {
            setErr(undefined)
            setDraft(pretty(field))
          }}
        />
      )}
    </>
  )
}

/** The Edit button lives in the tab bar; this registers it through a portal-free callback. */
function EditHint({ onEdit }: { onEdit: () => void }) {
  useEffect(() => {
    window.addEventListener('bullship:edit-data', onEdit)
    return () => window.removeEventListener('bullship:edit-data', onEdit)
  }, [onEdit])
  return null
}

function FieldKV({ field, empty }: { field: TextField; empty: string }) {
  if (field.truncated)
    return (
      <>
        <p className="ji-note">
          Showing the first {formatBytes(field.value.length)} of {formatBytes(field.bytes)}.
        </p>
        <pre className="ji-raw">{field.value}</pre>
      </>
    )
  let value: unknown = field.value
  try {
    value = parseExact(field.value)
  } catch {}
  return <KV value={value} empty={empty} />
}

function Progress({ job }: { job: JobDetail }) {
  const pct = Number(job.progress)
  const numeric = job.progress !== undefined && Number.isFinite(pct) && pct >= 0 && pct <= 100
  return (
    <div className="ji-progress">
      {numeric ? (
        <div className="ji-bar">
          <div>
            <i style={{ width: `${pct}%` }} />
          </div>
          <b>{pct}%</b>
        </div>
      ) : job.progress ? (
        <FieldKV
          field={{
            value: job.progress,
            bytes: job.progressBytes ?? job.progress.length,
            truncated: !!job.progressBytes,
          }}
          empty="No progress"
        />
      ) : (
        <p className="ji-empty">No progress reported yet.</p>
      )}
      <p className="ji-note">
        From <code>job.updateProgress</code>.
        {job.lockExpired ? (
          <>
            {' '}
            No worker holds this job's lock any more: {job.worker ? <code>{job.worker}</code> : 'its worker'} stopped
            renewing it, most likely because it crashed or was shut down. BullMQ moves the job back to waiting (or fails
            it after <code>maxStalledCount</code> stalls) when a worker of this queue next checks for stalled jobs;
            until one runs, it stays here.
          </>
        ) : (
          job.worker && (
            <>
              {' '}
              Running on <code>{job.worker}</code>, which renews the job's lock while it works.
            </>
          )
        )}
      </p>
    </div>
  )
}

type Tab = 'error' | 'return' | 'progress' | 'trace' | 'logs' | 'data' | 'options'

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
  const { data: job, error, status: httpStatus, reload } = usePolled<JobDetail>(base, 5_000)
  const [logStart, setLogStart] = useState(0)
  const { data: logs } = usePolled<JobLogsResponse>(`${base}/logs?start=${logStart}&pageSize=${LOG_PAGE}`, 5_000)
  const [note, setNote] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [now, setNow] = useState(Date.now())
  const [dialog, ask] = useConfirm()
  const [changing, setChanging] = useState(false)
  const denied = useDenied('operator')

  const running = job?.state === 'active'
  useEffect(() => {
    if (!running) return
    const t = setInterval(() => setNow(Date.now()), 250)
    return () => clearInterval(t)
  }, [running])

  const setParam = (changes: Record<string, string | number | undefined>) =>
    go(`${jobHref(conn, queue, id)}${toQuery(withParams(params, changes))}`, true)

  const hasFailure = !!job?.attempts.some((a) => a.outcome === 'failed')
  const firstTab: Tab | undefined = !job
    ? undefined
    : job.state === 'completed'
      ? 'return'
      : job.state === 'active'
        ? 'progress'
        : hasFailure
          ? 'error'
          : undefined
  const tabs: Array<[Tab, string]> = [
    ...(firstTab
      ? [
          [firstTab, firstTab === 'error' ? 'Error' : firstTab === 'return' ? 'Return value' : 'Progress'] as [
            Tab,
            string,
          ],
        ]
      : []),
    ...(job?.trace ? [['trace', 'Trace'] as [Tab, string]] : []),
    ['logs', 'Logs'],
    ['data', 'Data'],
    ['options', 'Options'],
  ]
  const wanted = params.get('tab') as Tab | null
  const tab: Tab = tabs.some(([t]) => t === wanted) ? wanted! : (tabs[0]?.[0] ?? 'logs')
  const selected = Number(params.get('attempt')) || undefined

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isTyping(e) || e.metaKey || e.ctrlKey || document.querySelector('.overlay')) return
      if (e.key === 'Escape') go(queueHref(conn, queue))
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [conn, queue])

  const act = async (action: 'retry' | 'promote' | 'remove') => {
    setBusy(true)
    try {
      await post(`${base}/${action}`)
      if (action === 'remove') go(queueHref(conn, queue))
      else {
        setNote(
          action === 'retry'
            ? `Moved to waiting. Attempt ${(job?.attemptsMade ?? 0) + 1} runs when a worker picks it up.`
            : 'Promoted to waiting.'
        )
        reload()
      }
    } catch (e) {
      setNote((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const duplicate = async () => {
    setBusy(true)
    try {
      const { id: newId } = await post<{ id: string }>(`${base}/duplicate`)
      go(jobHref(conn, queue, newId))
    } catch (e) {
      setNote((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const remove = async () => {
    if (
      await ask({
        title: `Delete job #${id}?`,
        body: (
          <p>
            Its data and logs are deleted from <code>{visibleName(queue)}</code>.
            {job?.children === 1 &&
              ' Its child job is not deleted: it stays in its queue, and still runs if it hasn’t yet.'}
            {!!job?.children &&
              job.children > 1 &&
              ` Its ${formatCount(job.children)} child jobs are not deleted: they stay in their queues, and any that haven’t run still run.`}
            {job?.parent && (
              <>
                {' '}
                If its parent #{job.parent.id} in <code>{visibleName(job.parent.queue)}</code> still waits for it, the
                parent stops waiting and runs once its other children finish.
              </>
            )}
          </p>
        ),
        confirmLabel: 'Delete job',
        danger: true,
      })
    )
      await act('remove')
  }

  const saveData = async (data: unknown) => {
    await api(`${base}/data`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ data }),
    })
    reload()
  }

  const status = job && statusOf(job)
  const failedAttempts = job?.attempts.filter((a) => a.outcome === 'failed') ?? []
  const errAttempt = failedAttempts.find((a) => a.n === selected) ?? failedAttempts.at(-1)
  const copyText = !job
    ? ''
    : tab === 'error'
      ? (errAttempt?.trace?.value ?? errAttempt?.reason?.value ?? '')
      : tab === 'return'
        ? pretty(job.returnvalue ?? { value: '', bytes: 0, truncated: false })
        : tab === 'progress'
          ? (job.progress ?? '')
          : tab === 'logs'
            ? (logs?.logs.join('\n') ?? '')
            : tab === 'data'
              ? pretty(job.data)
              : tab === 'trace'
                ? ''
                : pretty(job.opts)
  const hidden = job?.redacted && 'Some of this data is hidden by Settings › Redaction'
  const editDenied =
    denied ||
    hidden ||
    (running && 'A worker is running this job') ||
    (job?.data.truncated && 'This data is too large to edit here')

  if (httpStatus === 404)
    return (
      <Frame
        crumbs={[
          <a key="c" href={homeHref(conn, { sel: queue })}>
            {connName}
          </a>,
          <a key="q" className="mono" href={queueHref(conn, queue)}>
            <QueueName name={queue} title={queue} />
          </a>,
          <span key="id" className="mono here">
            #{id}
          </span>,
        ]}
      >
        <NotFound
          title={
            <>
              Job <span className="mono">#{id}</span> isn't in <span className="mono">{visibleName(queue)}</span>
            </>
          }
          back={
            <a className="btn" href={queueHref(conn, queue)}>
              Back to {visibleName(queue)}
            </a>
          }
        >
          It may have been removed, or BullMQ dropped it under the queue's removeOnComplete or removeOnFail setting.
        </NotFound>
      </Frame>
    )

  return (
    <Frame
      crumbs={[
        <a key="c" href={homeHref(conn, { sel: queue })}>
          {connName}
        </a>,
        <a key="q" className="mono" href={queueHref(conn, queue)}>
          <QueueName name={queue} title={queue} />
        </a>,
        ...(job && job.state !== 'unknown'
          ? [
              <a key="s" href={queueHref(conn, queue, { tab: job.state in JOB_TABS ? job.state : undefined })}>
                {job.state === 'active' ? 'Running' : job.state[0].toUpperCase() + job.state.slice(1)}
              </a>,
            ]
          : []),
        <span key="id" className="mono here">
          #{id}
        </span>,
      ]}
    >
      <div className="ji">
        <div className="ji-main">
          {error && <div className="error">{error}</div>}
          <header className="ji-head">
            <div className="ji-title">
              <h1>
                <span className="mono">{job?.name ?? <Skeleton width={160} />}</span>{' '}
                <span className="faint">#{id}</span>
              </h1>
              {status ? (
                <span className="ji-pill" data-tone={status.tone}>
                  <i />
                  {status.text}
                </span>
              ) : (
                <Skeleton width={200} />
              )}
            </div>
            {job && (
              <div className="ji-actions">
                {job.state === 'failed' && (
                  <button
                    type="button"
                    className="primary"
                    disabled={busy || !!denied}
                    title={denied || undefined}
                    onClick={() => void act('retry')}
                  >
                    <RotateCcw size={14} aria-hidden="true" />
                    Retry
                  </button>
                )}
                {!running && (
                  <button
                    type="button"
                    disabled={busy || !!denied || !!hidden}
                    title={denied || hidden || 'Add a new job with the same name, data and options'}
                    onClick={() => void duplicate()}
                  >
                    <Copy size={14} aria-hidden="true" />
                    Duplicate
                  </button>
                )}
                <CopyButton text={id} label="Copy ID" />
                <RowMenu
                  items={[
                    ...(UNSTARTED.has(job.state)
                      ? [
                          {
                            label: job.state === 'delayed' ? 'Change delay or priority…' : 'Change priority…',
                            icon: <Clock size={14} aria-hidden="true" />,
                            onClick: () => setChanging(true),
                            disabled: denied,
                          },
                        ]
                      : []),
                    ...(job.state === 'delayed'
                      ? [
                          {
                            label: 'Promote now',
                            icon: <Zap size={14} aria-hidden="true" />,
                            onClick: () => void act('promote'),
                            disabled: denied,
                          },
                        ]
                      : []),
                    {
                      label: 'Delete job',
                      icon: <Trash2 size={14} aria-hidden="true" />,
                      danger: true,
                      onClick: () => void remove(),
                      disabled: denied || (running && 'Active jobs are locked by a worker'),
                    },
                  ]}
                />
              </div>
            )}
          </header>
          {note && (
            <p className="ji-note" role="status">
              {note}
            </p>
          )}
          {job?.deferredFailure && job.state !== 'failed' && job.state !== 'completed' && (
            <p className="ji-note danger" role="status">
              {job.deferredFailure.child ? (
                <>
                  Child{' '}
                  <a
                    className="mono"
                    href={jobHref(conn, job.deferredFailure.child.queue, job.deferredFailure.child.id)}
                  >
                    {job.deferredFailure.child.queue} #{job.deferredFailure.child.id}
                  </a>{' '}
                  failed with failParentOnFailure
                </>
              ) : (
                <span className="mono">{job.deferredFailure.text}</span>
              )}
              , so BullMQ fails this job as soon as a worker takes it. Retrying the child doesn't undo that.
            </p>
          )}

          {job && (
            <>
              <Timeline job={job} now={running ? now : (job.finishedOn ?? Date.now())} />

              <section className="ji-card ji-tabs-card">
                <div className="ji-tabs" role="tablist">
                  {tabs.map(([t, label]) => (
                    <button
                      key={t}
                      type="button"
                      role="tab"
                      aria-selected={t === tab}
                      onClick={() => setParam({ tab: t === tabs[0][0] ? undefined : t })}
                    >
                      {label}
                      {t === 'logs' && <span className="n">{formatCount(logs?.total ?? job.logCount)}</span>}
                      {t === 'trace' && job.trace && <span className="n">{formatCount(job.trace.spans)}</span>}
                    </button>
                  ))}
                  <span className="ji-tabs-end">
                    {tab === 'data' && !job.data.truncated && (
                      <button
                        type="button"
                        className="ghost"
                        disabled={!!editDenied}
                        title={editDenied || undefined}
                        onClick={() => window.dispatchEvent(new Event('bullship:edit-data'))}
                      >
                        <Pencil size={14} aria-hidden="true" />
                        Edit
                      </button>
                    )}
                    {copyText && <CopyButton text={copyText} ghost />}
                  </span>
                </div>
                <div className="ji-tab-body">
                  {tab === 'error' && (
                    <ErrorView
                      job={job}
                      selected={selected}
                      setSelected={(n) => setParam({ attempt: n })}
                      openSpan={(span) => setParam({ tab: 'trace', span, attempt: undefined })}
                    />
                  )}
                  {tab === 'trace' && (
                    <TraceTab
                      conn={conn}
                      queue={queue}
                      job={job}
                      selected={params.get('span') ?? undefined}
                      select={(span) => setParam({ span })}
                    />
                  )}
                  {tab === 'return' &&
                    (job.returnvalue ? (
                      <FieldKV field={job.returnvalue} empty="No return value" />
                    ) : (
                      <p className="ji-empty">Completed with no return value.</p>
                    ))}
                  {tab === 'progress' && <Progress job={job} />}
                  {tab === 'logs' &&
                    (logs?.logs.length ? (
                      <>
                        <Logs job={job} logs={logs.logs} />
                        {logs.total > LOG_PAGE && (
                          <Pager
                            page={Math.floor(logStart / LOG_PAGE) + 1}
                            pages={Math.ceil(logs.total / LOG_PAGE)}
                            setPage={(p) => setLogStart((p - 1) * LOG_PAGE)}
                          />
                        )}
                      </>
                    ) : (
                      <p className="ji-empty">
                        No logs. Workers write them with <code>job.log()</code>.
                      </p>
                    ))}
                  {tab === 'data' && job.redacted && (
                    <p className="ji-note">
                      Some fields are hidden by <a href={settingsHref(conn, 'redaction')}>Settings › Redaction</a>, so
                      this job can't be edited or duplicated here.
                    </p>
                  )}
                  {tab === 'data' && <DataView field={job.data} editBlocked={editDenied || false} onSave={saveData} />}
                  {tab === 'options' && <FieldKV field={job.opts} empty="BullMQ's defaults" />}
                </div>
              </section>
            </>
          )}
        </div>

        {job && status && (
          <aside className="ji-rail">
            <h2>Properties</h2>
            <dl>
              <dt>Status</dt>
              <dd>
                <span className="ji-pill sm" data-tone={status.tone}>
                  <i />
                  {status.short}
                </span>
              </dd>
              <dt>Queue</dt>
              <dd>
                <a className="mono" href={queueHref(conn, queue)}>
                  {visibleName(queue)}
                </a>
              </dd>
              <dt>Job ID</dt>
              <dd className="mono-num">{id}</dd>
              <dt>Attempts</dt>
              <dd>
                {job.attempts.filter((a) => a.outcome !== 'pending').length}
                {job.maxAttempts ? ` of ${job.maxAttempts}` : ''}
              </dd>
              <dt>Backoff</dt>
              <dd className={job.backoff ? undefined : 'faint'}>{job.backoff ?? 'none'}</dd>
              <dt>Priority</dt>
              <dd>{job.priority}</dd>
              {job.delay > 0 && (
                <>
                  <dt>Delay</dt>
                  <dd>{dur(job.delay)}</dd>
                </>
              )}
              {job.worker && (
                <>
                  <dt>Worker</dt>
                  <dd className="mono">{job.worker}</dd>
                </>
              )}
              {job.parent && (
                <>
                  <dt>Parent</dt>
                  <dd>
                    <a className="mono" href={jobHref(conn, job.parent.queue, job.parent.id)}>
                      {visibleName(job.parent.queue)} #{job.parent.id}
                    </a>
                  </dd>
                </>
              )}
              {job.kept && (
                <>
                  <dt>Kept</dt>
                  <dd>
                    {job.kept.completed} done · {job.kept.failed} failed
                  </dd>
                </>
              )}
            </dl>
          </aside>
        )}
      </div>
      {dialog}
      {changing && job && (
        <ChangeJobDialog
          job={job}
          base={base}
          onClose={() => setChanging(false)}
          onDone={(text) => {
            setChanging(false)
            setNote(text)
            reload()
          }}
        />
      )}
    </Frame>
  )
}

function toQuery(params: Record<string, string>) {
  const qs = new URLSearchParams(params).toString()
  return qs ? `?${qs}` : ''
}
