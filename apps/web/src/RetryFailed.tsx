// Retry a queue's failed jobs: a confirm that offers every failed job when there are more than one
// call moves, then the progress and the final count. Every "Retry failed" button opens this.
import { RotateCcw } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { api, formatCount, MAX_BULK } from './api.ts'
import { visibleName } from './components.tsx'
import { Dialog } from './Dialog.tsx'

interface RetryAnswer {
  moved: number
  remaining: number
  before: number
}

type Phase =
  | { at: 'confirm' }
  | { at: 'running'; moved: number; total: number; stopping: boolean }
  | { at: 'done'; moved: number; remaining: number; all: boolean; stopped: boolean; error?: string }

/**
 * Returns the dialog to render and a function that opens it for `count` failed jobs. `onChange`
 * runs after jobs moved, with a sentence for the page's note, so the page reloads its counts.
 */
export function useRetryFailed(
  base: string,
  queue: string,
  onChange: (note: string) => void
): [ReactNode, (count: number) => void] {
  const [count, setCount] = useState<number | null>(null)
  const dialog = count !== null && (
    <RetryFailedDialog base={base} queue={queue} count={count} onChange={onChange} onClose={() => setCount(null)} />
  )
  return [dialog, setCount]
}

function RetryFailedDialog(props: {
  base: string
  queue: string
  count: number
  onChange: (note: string) => void
  onClose: () => void
}) {
  const { count } = props
  const many = count > MAX_BULK
  const [all, setAll] = useState(false)
  const [phase, setPhase] = useState<Phase>({ at: 'confirm' })
  const stop = useRef(false)
  const closed = useRef(false)
  useEffect(
    () => () => {
      // Closing the dialog, or leaving the page, stops after the step in flight.
      closed.current = true
      stop.current = true
    },
    []
  )

  const run = async () => {
    const everything = many && all
    let moved = 0
    let remaining = 0
    let before: number | undefined
    let error: string | undefined
    setPhase({ at: 'running', moved: 0, total: everything ? count : Math.min(count, MAX_BULK), stopping: false })
    try {
      // Each call moves up to 1,000 (or, with all, as many as the server moves in about a second);
      // the next one starts once it answers, so only one is ever in flight.
      do {
        const res: RetryAnswer = await api(`${props.base}/bulk/retry?state=failed`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(everything ? { all: true, before } : {}),
        })
        moved += res.moved
        remaining = res.remaining
        before = res.before
        if (!closed.current)
          setPhase((p) => ({
            at: 'running',
            moved,
            total: everything ? moved + remaining : moved,
            stopping: p.at === 'running' && p.stopping,
          }))
        // A call that moved nothing would move nothing again.
        if (!res.moved) break
      } while (everything && remaining > 0 && !stop.current)
    } catch (e) {
      error = (e as Error).message
    }
    if (moved) props.onChange(`Moved ${formatCount(moved)} failed jobs back to waiting.`)
    if (!closed.current) setPhase({ at: 'done', moved, remaining, all: everything, stopped: stop.current, error })
  }

  const name = <code>{visibleName(props.queue)}</code>

  if (phase.at === 'confirm') {
    const n = formatCount(count)
    const label = many && all ? `Retry all ${n}` : `Retry ${formatCount(Math.min(count, MAX_BULK))} jobs`
    return (
      <Dialog
        title={`Retry ${many ? (all ? `all ${n}` : formatCount(MAX_BULK)) : n} failed jobs?`}
        icon={
          <span className="rf-icon">
            <RotateCcw size={16} aria-hidden="true" />
          </span>
        }
        onClose={props.onClose}
        onSubmit={() => void run()}
        foot={
          <>
            <span className="spacer" />
            <button type="button" onClick={props.onClose}>
              Cancel
            </button>
            <button type="submit" className="primary" autoFocus>
              {label}
            </button>
          </>
        }
      >
        <p className="rf-text">
          Moves failed jobs in {name} back to waiting, oldest first. Jobs that partly ran before failing run again.
        </p>
        {many && (
          <label className="dl-check">
            <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />
            <span>
              Retry all {n}, not just the first {formatCount(MAX_BULK)}
              <small>
                In steps of {formatCount(MAX_BULK)} with a pause between, so Redis keeps answering your workers. Jobs
                that fail after you start aren't included. You can stop at any point.
              </small>
            </span>
          </label>
        )}
      </Dialog>
    )
  }

  if (phase.at === 'running') {
    const share = phase.total ? Math.min(1, phase.moved / phase.total) : 0
    return (
      <Dialog
        title="Retrying failed jobs…"
        icon={
          <span className="rf-icon">
            <RotateCcw size={16} className="rf-spin" aria-hidden="true" />
          </span>
        }
        onClose={() => {
          stop.current = true
          setPhase({ ...phase, stopping: true })
        }}
        foot={
          <>
            <span className="dl-status muted">
              {phase.stopping ? 'Stopping after this step…' : 'Keep this open; closing it stops after this step.'}
            </span>
            <button
              type="button"
              disabled={phase.stopping}
              onClick={() => {
                stop.current = true
                setPhase({ ...phase, stopping: true })
              }}
            >
              Stop
            </button>
          </>
        }
      >
        <div className="rf-progress">
          <div
            className="rf-bar"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={phase.total}
            aria-valuenow={phase.moved}
            aria-label="Jobs retried"
          >
            <i style={{ width: `${share * 100}%` }} />
          </div>
          <p className="rf-count">
            <strong>{formatCount(phase.moved)}</strong> of {formatCount(phase.total)} moved back to waiting
            <span>{Math.floor(share * 100)}%</span>
          </p>
        </div>
      </Dialog>
    )
  }

  const { moved, remaining, error } = phase
  const left = remaining > 0 && (
    <>
      {' '}
      {formatCount(remaining)} {phase.all || phase.stopped ? 'are' : 'more are'} still failed
      {phase.all || phase.stopped ? '' : '; retry again with “Retry all” to move them'}.
    </>
  )
  return (
    <Dialog
      title={
        error
          ? 'Retry stopped'
          : phase.stopped
            ? `Stopped after ${formatCount(moved)} jobs`
            : `Retried ${formatCount(moved)} jobs`
      }
      onClose={props.onClose}
      onSubmit={props.onClose}
      foot={
        <>
          <span className="spacer" />
          <button type="submit" className="primary" autoFocus>
            Done
          </button>
        </>
      }
    >
      <p className="rf-text" role="status">
        Moved {formatCount(moved)} failed job{moved === 1 ? '' : 's'} in {name} back to waiting.{left}
      </p>
      {error && <p className="rf-error">{error}</p>}
    </Dialog>
  )
}
