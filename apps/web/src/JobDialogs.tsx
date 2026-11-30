// Add a job to a queue, and change a waiting or delayed job's priority or delay. Both use the
// shared dialog; the submit button stays disabled until the form is valid.
import { Check, ChevronDown } from 'lucide-react'
import { useState } from 'react'
import { parseExact, type JobDetail } from '@bullship/shared'
import { api, usePolled } from './api.ts'
import { visibleName } from './components.tsx'
import { Dialog, Field, InputBox } from './Dialog.tsx'
import { wall } from './prefs.ts'
import { go, jobHref } from './router.ts'

const PRIORITY_MAX = 2 ** 21 - 1
const UNITS = { s: 1_000, min: 60_000, h: 3_600_000 } as const
type Unit = keyof typeof UNITS

const send = <T,>(path: string, method: string, body: unknown) =>
  api<T>(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

/** '' is left out; otherwise a whole number in range, or an error message. */
function wholeOr(text: string, min: number, max: number): number | undefined | string {
  if (!text.trim()) return undefined
  const n = Number(text)
  return Number.isInteger(n) && n >= min && n <= max ? n : `A whole number from ${min} to ${formatMax(max)}`
}
const formatMax = (n: number) => n.toLocaleString('en-US')

/** A delay typed as an amount and a unit, in ms; '' is left out. */
function delayOr(text: string, unit: Unit): number | undefined | string {
  if (!text.trim()) return undefined
  const n = Number(text)
  return Number.isFinite(n) && n >= 0 ? Math.round(n * UNITS[unit]) : 'A number of 0 or more'
}

function DelayInput({
  value,
  unit,
  bad,
  onValue,
  onUnit,
  placeholder,
}: {
  value: string
  unit: Unit
  bad: boolean
  onValue: (v: string) => void
  onUnit: (u: Unit) => void
  placeholder: string
}) {
  return (
    <InputBox bad={bad}>
      <input inputMode="decimal" value={value} placeholder={placeholder} onChange={(e) => onValue(e.target.value)} />
      <select className="dl-unit" aria-label="Unit" value={unit} onChange={(e) => onUnit(e.target.value as Unit)}>
        <option value="s">seconds</option>
        <option value="min">minutes</option>
        <option value="h">hours</option>
      </select>
    </InputBox>
  )
}

/** 14:22:05, with the day in front when it isn't today. */
function at(ms: number) {
  const d = wall(ms)
  const time = d.toLocaleTimeString('en-GB', { hour12: false })
  return d.toDateString() === wall(Date.now()).toDateString()
    ? time
    : `${d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }).replace(',', '')} ${time}`
}

const runsAtHint = (ms: number | undefined) =>
  ms ? `Runs at ${at(Date.now() + ms)}` : 'Runs as soon as a worker is free'

export function AddJobDialog({
  conn,
  queue,
  base,
  onClose,
}: {
  conn: string
  queue: string
  base: string
  onClose: () => void
}) {
  const { data: names } = usePolled<Array<{ name: string; count: number }>>(`${base}/job-names?tab=all`)
  const [name, setName] = useState('')
  const [data, setData] = useState('{}')
  const [delay, setDelay] = useState('')
  const [unit, setUnit] = useState<Unit>('s')
  const [priority, setPriority] = useState('')
  const [attempts, setAttempts] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [added, setAdded] = useState<string>()

  let parsed: unknown
  let dataError: string | undefined
  try {
    parsed = parseExact(data || '{}')
  } catch (e) {
    dataError = e instanceof SyntaxError ? `Not valid JSON: ${e.message}` : (e as Error).message
  }
  const d = delayOr(delay, unit)
  const p = wholeOr(priority, 0, PRIORITY_MAX)
  const a = wholeOr(attempts, 1, 1_000_000)
  const valid = !!name.trim() && !dataError && typeof d !== 'string' && typeof p !== 'string' && typeof a !== 'string'

  const submit = async () => {
    if (!valid) return
    setBusy(true)
    setError(undefined)
    try {
      const { id } = await send<{ id: string }>(`${base}/jobs`, 'POST', {
        name: name.trim(),
        data: parsed,
        delay: d,
        priority: p,
        attempts: a,
      })
      setAdded(id)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  if (added)
    return (
      <Dialog
        title="Job added"
        onClose={onClose}
        onSubmit={() => go(jobHref(conn, queue, added))}
        foot={
          <>
            <span className="spacer" />
            <button type="button" onClick={() => setAdded(undefined)}>
              Add another
            </button>
            <button type="submit" className="primary" autoFocus>
              Open job
            </button>
          </>
        }
      >
        <div className="dl-done">
          <span className="dl-done-icon">
            <Check size={20} aria-hidden="true" />
          </span>
          <b>
            <span className="mono">{name.trim()}</span> <span className="faint">#{added}</span> is in{' '}
            <span className="mono">{visibleName(queue)}</span>
          </b>
          <p>
            {typeof d === 'number' && d > 0
              ? `It is delayed and ${runsAtHint(d).toLowerCase()}.`
              : 'A worker picks it up as soon as one is free.'}
          </p>
        </div>
      </Dialog>
    )

  return (
    <Dialog
      title="Add job"
      sub={
        <>
          Adds one job to <code>{visibleName(queue)}</code>. Options left blank use your app's defaults for the queue.
        </>
      }
      wide
      onClose={onClose}
      onSubmit={() => void submit()}
      foot={
        <>
          {error && <span className="dl-status danger-text">{error}</span>}
          <span className="spacer" />
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={!valid || busy}>
            Add job
          </button>
        </>
      }
    >
      <Field label="Name" hint="Workers often pick what to do by the job name.">
        <InputBox mono>
          <input
            value={name}
            autoFocus
            list="add-job-names"
            placeholder={names?.[0]?.name ?? 'send-email'}
            onChange={(e) => setName(e.target.value)}
            spellCheck={false}
          />
          <datalist id="add-job-names">
            {names?.map((n) => (
              <option key={n.name} value={n.name} />
            ))}
          </datalist>
          {!!names?.length && <ChevronDown size={14} className="dl-suggest" aria-hidden="true" />}
        </InputBox>
      </Field>
      <Field label="Data" note="JSON" error={dataError}>
        <textarea
          className={dataError ? 'dl-code bad' : 'dl-code'}
          value={data}
          rows={Math.min(14, Math.max(4, data.split('\n').length + 1))}
          spellCheck={false}
          onChange={(e) => setData(e.target.value)}
        />
      </Field>
      <div className="dl-three">
        <Field
          label="Delay"
          error={typeof d === 'string' ? d : undefined}
          hint={typeof d === 'number' && d > 0 ? runsAtHint(d) : 'Runs right away'}
        >
          <DelayInput
            value={delay}
            unit={unit}
            bad={typeof d === 'string'}
            onValue={setDelay}
            onUnit={setUnit}
            placeholder="0"
          />
        </Field>
        <Field label="Priority" error={typeof p === 'string' ? p : undefined} hint="1 first; 0 is none">
          <InputBox bad={typeof p === 'string'}>
            <input inputMode="numeric" value={priority} placeholder="0" onChange={(e) => setPriority(e.target.value)} />
          </InputBox>
        </Field>
        <Field label="Attempts" error={typeof a === 'string' ? a : undefined} hint="Queue default">
          <InputBox bad={typeof a === 'string'}>
            <input inputMode="numeric" value={attempts} placeholder="1" onChange={(e) => setAttempts(e.target.value)} />
          </InputBox>
        </Field>
      </div>
    </Dialog>
  )
}

/** States whose priority still decides anything; only delayed jobs have a delay to change. */
export const UNSTARTED = new Set(['waiting', 'prioritized', 'paused', 'delayed', 'waiting-children'])

export function ChangeJobDialog({
  job,
  base,
  onClose,
  onDone,
}: {
  job: JobDetail
  base: string
  onClose: () => void
  onDone: (note: string) => void
}) {
  const delayed = job.state === 'delayed'
  const [priority, setPriority] = useState(String(job.priority))
  const [delay, setDelay] = useState('')
  const [unit, setUnit] = useState<Unit>('min')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  const p = wholeOr(priority, 0, PRIORITY_MAX)
  const d = delayOr(delay, unit)
  const pChanged = typeof p === 'number' && p !== job.priority
  const valid = typeof p !== 'string' && typeof d !== 'string' && (pChanged || typeof d === 'number')

  const submit = async () => {
    if (!valid) return
    setBusy(true)
    setError(undefined)
    try {
      await send(base, 'PATCH', { priority: pChanged ? p : undefined, delay: d })
      onDone(
        [
          pChanged && `Priority set to ${p}.`,
          typeof d === 'number' && (d ? `${runsAtHint(d)}.` : 'Delay removed; it runs next.'),
        ]
          .filter(Boolean)
          .join(' ')
      )
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
    }
  }

  return (
    <Dialog
      title={delayed ? 'Change delay or priority' : 'Change priority'}
      sub={
        <>
          For <code>{job.name}</code> #{job.id}, {delayed ? 'delayed' : job.state}.
        </>
      }
      onClose={onClose}
      onSubmit={() => void submit()}
      foot={
        <>
          {error && <span className="dl-status danger-text">{error}</span>}
          <span className="spacer" />
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={!valid || busy}>
            Save
          </button>
        </>
      }
    >
      {delayed && (
        <Field
          label="Run in"
          note={job.runsAt ? `now ${at(job.runsAt)}` : undefined}
          error={typeof d === 'string' ? d : undefined}
          hint={typeof d === 'number' ? runsAtHint(d) : 'Counts from now. 0 runs it next, like Promote.'}
        >
          <DelayInput
            value={delay}
            unit={unit}
            bad={typeof d === 'string'}
            onValue={setDelay}
            onUnit={setUnit}
            placeholder="Unchanged"
          />
        </Field>
      )}
      <Field
        label="Priority"
        note={`now ${job.priority}`}
        error={typeof p === 'string' ? p : undefined}
        hint="1 runs first, higher numbers later. 0 is no priority: BullMQ runs those before any prioritized job."
      >
        <InputBox bad={typeof p === 'string'}>
          <input
            inputMode="numeric"
            value={priority}
            autoFocus={!delayed}
            onChange={(e) => setPriority(e.target.value)}
          />
        </InputBox>
      </Field>
    </Dialog>
  )
}
