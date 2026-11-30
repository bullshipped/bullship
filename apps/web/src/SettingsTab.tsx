// The queue page's Settings tab: only what BullMQ keeps in Redis for the queue. Global
// concurrency and rate limit live in its meta hash and apply to workers at once; Bullship
// records what it wrote (value, who, when) in its own hash, so a value the app's code set later
// shows as "Set by your code". Job defaults and worker concurrency live in the app's code, so
// they aren't shown.
import { AlertTriangle, Copy, Lock } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import type { LimitRecord, QueueSettings } from '@bullship/shared'
import { api, bulkOf, formatAgo, formatCount, post, usePolled } from './api.ts'
import { useDenied, useMe } from './auth.tsx'
import { Skeleton, visibleName } from './components.tsx'
import { go, homeHref } from './router.ts'

type Ask = (o: {
  title: string
  body: ReactNode
  confirmLabel: string
  typeToConfirm?: string
  danger?: boolean
}) => Promise<boolean>

const WINDOWS: Array<[number, string]> = [
  [1000, 'per second'],
  [60_000, 'per minute'],
  [3_600_000, 'per hour'],
]
const AGES: Array<[number, string]> = [
  [3_600_000, '1 hour'],
  [86_400_000, '1 day'],
  [7 * 86_400_000, '7 days'],
  [30 * 86_400_000, '30 days'],
]

const ago = (ms: number) => formatAgo(Math.min(ms, Date.now()))

function Meter({ used, of, children }: { used: number; of: number; children: ReactNode }) {
  return (
    <div className="st-meter-line">
      <span className="st-meter" aria-hidden="true">
        <i style={{ width: `${Math.min(100, of ? (used / of) * 100 : 0)}%` }} />
      </span>
      {children}
    </div>
  )
}

/** Where the current value came from: Bullship (with who and when), or the app's code. */
function Source({
  record,
  matches,
  fn,
  extra,
}: {
  record?: LimitRecord
  matches: boolean
  fn: string
  extra?: ReactNode
}) {
  if (record && matches) {
    return (
      <p className="st-source">
        Set from Bullship by {record.by} · {ago(record.at)}.{extra}
      </p>
    )
  }
  return (
    <p className="st-source code">
      <AlertTriangle size={14} aria-hidden="true" />
      <span>
        Set by your code. A change here lasts until your app calls <code>{fn}</code> again, usually on its next start.
        {extra}
      </span>
    </p>
  )
}

function Row({
  title,
  desc,
  children,
  control,
}: {
  title: string
  desc: ReactNode
  children?: ReactNode
  control: ReactNode
}) {
  return (
    <div className="st-row">
      <div className="st-left">
        <div className="st-title">{title}</div>
        <p className="st-desc">{desc}</p>
        {children}
      </div>
      <div className="st-control">{control}</div>
    </div>
  )
}

/** What a destructive row deletes and what it leaves, under its description. */
function Removes({ gone, keep }: { gone: string; keep: string }) {
  return (
    <p className="st-removes">
      <span>
        Removes <b>{gone}</b>
      </span>
      <span>Keeps {keep}</span>
    </p>
  )
}

export function SettingsTab(props: {
  conn: string
  queue: string
  base: string
  ask: Ask
  setNote: (n: string) => void
  reloadDetail: () => void
}) {
  const { conn, queue, base, ask, setNote } = props
  const { data, error, reload } = usePolled<QueueSettings>(`${base}/settings`, 3_000)
  const denied = useDenied('operator')
  const { auth, user } = useMe()
  const [busy, setBusy] = useState(false)
  const [limitError, setLimitError] = useState<string>()

  // Drafts for the two limits; they follow Redis until the user edits them.
  const [conc, setConc] = useState('')
  const [rateMax, setRateMax] = useState('')
  const [rateWin, setRateWin] = useState(1000)
  const [editing, setEditing] = useState<{ conc?: boolean; rate?: boolean }>({})
  const concNow = data ? String(data.concurrency ?? '') : ''
  const rateNow = data?.rate ? String(data.rate.max) : ''
  const winNow = data?.rate?.duration ?? 1000
  useEffect(() => {
    if (!editing.conc) setConc(concNow)
  }, [concNow, editing.conc])
  useEffect(() => {
    if (editing.rate) return
    setRateMax(rateNow)
    setRateWin(winNow)
  }, [rateNow, winNow, editing.rate])

  if (error && !data) return <div className="error">{error}</div>
  if (!data)
    return (
      <div className="st" aria-busy="true" aria-label="Loading">
        <section>
          <h3 className="st-h">Limits</h3>
          <div className="st-card">
            {[120, 96, 104].map((w) => (
              <div key={w} className="st-row">
                <div className="st-left">
                  <Skeleton width={w} />
                  <Skeleton width="60%" />
                </div>
                <Skeleton width={36} height={20} />
              </div>
            ))}
          </div>
        </section>
      </div>
    )

  const { counts } = data
  const waiting = counts.waiting + (counts.paused ?? 0)
  const concDirty = conc.trim() !== concNow
  const rateDirty = rateMax.trim() !== rateNow || (!!rateMax.trim() && rateWin !== winNow)

  const saveLimit = async (kind: 'concurrency' | 'rate', value: string) => {
    setBusy(true)
    setLimitError(undefined)
    try {
      await api(`${base}/settings/limits`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind, value: value.trim() ? Number(value) : 0, duration: rateWin }),
      })
      setEditing((e) => ({ ...e, [kind === 'rate' ? 'rate' : 'conc']: false }))
      reload()
    } catch (e) {
      setLimitError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const run = async (label: string, fn: () => Promise<string>) => {
    setBusy(true)
    try {
      setNote(await fn())
      reload()
      props.reloadDetail()
    } catch (e) {
      setNote(`${label}: ${(e as Error).message}`)
    } finally {
      setBusy(false)
    }
  }

  const togglePause = () =>
    void run(data.isPaused ? 'Resume' : 'Pause', async () => {
      await post(`${base}/${data.isPaused ? 'resume' : 'pause'}`)
      return data.isPaused ? 'Resumed. Workers take new jobs again.' : 'Paused. Active jobs finish; new jobs wait.'
    })

  const retryAll = async () => {
    const { count: n, note } = bulkOf(counts.failed)
    if (
      !(await ask({
        title: `Retry ${n} failed jobs?`,
        body: (
          <p>
            Moves failed jobs in {visibleName(queue)} back to waiting.{note}
          </p>
        ),
        confirmLabel: `Retry ${n}`,
      }))
    )
      return
    await run('Retry', async () => {
      await post(`${base}/bulk/retry?state=failed`)
      return `Moved ${n} failed jobs back to waiting.`
    })
  }
  const promoteAll = async () => {
    const { count: n, note } = bulkOf(counts.delayed)
    if (
      !(await ask({
        title: `Promote ${n} delayed jobs?`,
        body: (
          <p>
            Runs delayed jobs in {visibleName(queue)} now instead of waiting for their delay.{note}
          </p>
        ),
        confirmLabel: `Promote ${n}`,
      }))
    )
      return
    await run('Promote', async () => {
      await post(`${base}/bulk/promote?state=delayed`)
      return `Promoted ${n} delayed jobs.`
    })
  }
  const clean = async () => {
    const pick = { state: 'completed', age: 86_400_000 }
    const ok = await ask({
      title: 'Clean finished jobs?',
      body: <CleanPicker pick={pick} counts={counts} />,
      confirmLabel: 'Delete',
      danger: true,
    })
    if (!ok) return
    await run('Clean', async () => {
      const res = await post<{ removed: number }>(`${base}/bulk/clean?state=${pick.state}&graceMs=${pick.age}`)
      return `Deleted ${formatCount(res.removed)} ${pick.state} jobs${res.removed >= 1000 ? ' (up to 1,000 at a time; clean again for more)' : ''}.`
    })
  }
  // Drain deletes every job that hasn't started: the wait and paused lists, prioritized and delayed,
  // except each scheduler's next run, which is almost always a delayed job.
  const delayed = Math.max(0, counts.delayed - data.schedulers)
  const unstarted = waiting + counts.prioritized + delayed
  const nextRuns = data.schedulers
    ? `, and ${formatCount(data.schedulers)} scheduler${data.schedulers === 1 ? '' : 's'} with ${data.schedulers === 1 ? 'its' : 'their'} next run`
    : ''
  const kept = `${formatCount(counts.active)} active, ${formatCount(counts.completed)} completed, ${formatCount(counts.failed)} failed${nextRuns}`
  const drain = async () => {
    const n = formatCount(unstarted)
    const ok = await ask({
      title: `Drain ${visibleName(queue)}?`,
      body: (
        <>
          <p>Deletes every job that hasn't started. There is no undo.</p>
          <dl className="dl-counts">
            <dt>Waiting</dt>
            <dd>{formatCount(waiting)}</dd>
            <dt>Prioritized</dt>
            <dd>{formatCount(counts.prioritized)}</dd>
            <dt>Delayed</dt>
            <dd>{formatCount(delayed)}</dd>
            <dt className="total">Deleted</dt>
            <dd className="total">{n}</dd>
            <dt className="kept">Kept</dt>
            <dd className="kept">{kept}</dd>
          </dl>
          <p className="dl-warn">
            A parent job in another queue that waits on these jobs starts without them.
            {unstarted > 50_000 &&
              ' Redis deletes them in one step and answers nobody else until it finishes, which can take a few seconds.'}
          </p>
        </>
      ),
      confirmLabel: `Delete ${n} job${unstarted === 1 ? '' : 's'}`,
      typeToConfirm: queue,
      danger: true,
    })
    if (!ok) return
    const what = [
      [waiting, 'waiting'],
      [counts.prioritized, 'prioritized'],
      [delayed, 'delayed'],
    ]
      .filter(([c]) => c)
      .map(([c, label]) => `${formatCount(c as number)} ${label}`)
      .join(', ')
    await run('Drain', async () => {
      await api(`${base}/bulk/drain?state=waiting&delayed=1`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ confirm: queue }),
      })
      return `Deleted ${n} jobs from ${visibleName(queue)}: ${what}.`
    })
  }
  const allJobs = Object.values(counts).reduce((a, b) => a + b, 0)
  const obliterate = async () => {
    const ok = await ask({
      title: `Obliterate ${visibleName(queue)}?`,
      body: (
        <>
          <p>
            Deletes the queue itself. It pauses the queue first and stops if a job is still running; wait for it to
            finish and try again. There is no undo.
          </p>
          <dl className="dl-counts">
            <dt>Jobs, in every state</dt>
            <dd>{formatCount(allJobs)}</dd>
            <dt>Schedulers, queue settings and error notes</dt>
            <dd>all</dd>
          </dl>
        </>
      ),
      confirmLabel: 'Obliterate queue',
      typeToConfirm: queue,
      danger: true,
    })
    if (!ok) return
    setBusy(true)
    try {
      await api(`${base}/obliterate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ confirm: queue }),
      })
      go(homeHref(conn))
    } catch (e) {
      setNote(`Obliterate: ${(e as Error).message}`)
      setBusy(false)
    }
  }

  const concRec = data.setFromBullship.concurrency
  const rateRec = data.setFromBullship.rate
  const winOptions = WINDOWS.some(([ms]) => ms === rateWin)
    ? WINDOWS
    : [...WINDOWS, [rateWin, `per ${rateWin / 1000} s`] as [number, string]]
  const writeOff = !!denied || busy
  const limiterNote = (
    <>
      {' '}
      Your workers' <code>limiter.duration</code> still sets the window if they have one.
    </>
  )

  return (
    <div className="st">
      <section>
        <h3 className="st-h">Limits</h3>
        <div className="st-card">
          <Row
            title="Processing"
            desc="Pause stops workers from taking new jobs. Active jobs finish. Jobs keep arriving and wait."
            control={
              <button
                type="button"
                role="switch"
                className="switch"
                aria-checked={!data.isPaused}
                aria-label="Processing"
                disabled={writeOff}
                title={denied || undefined}
                onClick={togglePause}
              >
                <span />
              </button>
            }
          >
            <p className="st-status">
              <span className="dot" data-tone={data.isPaused ? 'warning' : 'success'} />
              {data.isPaused
                ? `Paused · ${formatCount(waiting)} waiting`
                : `Processing · ${formatCount(counts.active)} active now`}
            </p>
          </Row>

          <Row
            title="Global concurrency"
            desc="The most jobs that run at the same time across every worker. Each worker's own concurrency still applies under it."
            control={
              <div className="st-inputs">
                <input
                  className="st-num"
                  inputMode="numeric"
                  aria-label="Global concurrency"
                  placeholder="none"
                  value={conc}
                  disabled={!!denied}
                  onChange={(e) => {
                    setEditing((x) => ({ ...x, conc: true }))
                    setConc(e.target.value.replace(/\D/g, ''))
                  }}
                />
                <span className="muted">jobs at once</span>
                {concDirty && (
                  <>
                    <button
                      type="button"
                      className="primary"
                      disabled={writeOff}
                      onClick={() => void saveLimit('concurrency', conc)}
                    >
                      Save
                    </button>
                    {data.concurrency !== null && (
                      <button
                        type="button"
                        className="ghost"
                        disabled={writeOff}
                        onClick={() => void saveLimit('concurrency', '')}
                      >
                        Remove limit
                      </button>
                    )}
                  </>
                )}
              </div>
            }
          >
            {data.concurrency === null ? (
              <p className="st-source">No limit · workers use their own concurrency</p>
            ) : (
              <>
                <Meter used={counts.active} of={data.concurrency}>
                  {formatCount(counts.active)} of {formatCount(data.concurrency)} in use
                </Meter>
                <Source record={concRec} matches={concRec?.value === data.concurrency} fn="setGlobalConcurrency" />
              </>
            )}
          </Row>

          <Row
            title="Global rate limit"
            desc="The most jobs that start in a time window, across every worker. Extra jobs wait until the window resets."
            control={
              <div className="st-inputs">
                <input
                  className="st-num"
                  inputMode="numeric"
                  aria-label="Global rate limit"
                  placeholder="none"
                  value={rateMax}
                  disabled={!!denied}
                  onChange={(e) => {
                    setEditing((x) => ({ ...x, rate: true }))
                    setRateMax(e.target.value.replace(/\D/g, ''))
                  }}
                />
                <span className="muted">jobs</span>
                <select
                  aria-label="Rate limit window"
                  value={rateWin}
                  disabled={!!denied}
                  onChange={(e) => {
                    setEditing((x) => ({ ...x, rate: true }))
                    setRateWin(Number(e.target.value))
                  }}
                >
                  {winOptions.map(([ms, label]) => (
                    <option key={ms} value={ms}>
                      {label}
                    </option>
                  ))}
                </select>
                {rateDirty && (
                  <>
                    <button
                      type="button"
                      className="primary"
                      disabled={writeOff}
                      onClick={() => void saveLimit('rate', rateMax)}
                    >
                      Save
                    </button>
                    {data.rate && (
                      <button
                        type="button"
                        className="ghost"
                        disabled={writeOff}
                        onClick={() => void saveLimit('rate', '')}
                      >
                        Remove limit
                      </button>
                    )}
                  </>
                )}
              </div>
            }
          >
            {!data.rate ? (
              <p className="st-source">No limit · workers use their own limiter, if they have one</p>
            ) : (
              <>
                <Meter used={data.rateUsed} of={data.rate.max}>
                  {formatCount(data.rateUsed)} of {formatCount(data.rate.max)} used
                  {data.rateTtl > 0 && <span className="faint"> · resets in {(data.rateTtl / 1000).toFixed(1)} s</span>}
                </Meter>
                <Source
                  record={rateRec}
                  matches={rateRec?.value === data.rate.max && rateRec?.duration === data.rate.duration}
                  fn="setGlobalRateLimit"
                  extra={limiterNote}
                />
              </>
            )}
          </Row>
          {limitError && <p className="error st-error">{limitError}</p>}

          <Row
            title="Event stream length"
            desc={
              <>
                How many events Redis keeps for this queue. Read only: every <code>new Queue()</code> in your app writes
                it from <code>streams.events.maxLen</code>, so a change here would not last.
              </>
            }
            control={
              <span className="st-readonly">
                {data.maxLenEvents === null ? (
                  <span className="muted">not set</span>
                ) : (
                  <>
                    <span className="mono">{formatCount(data.maxLenEvents)}</span> events · set by your code
                  </>
                )}
              </span>
            }
          >
            {data.maxLenEvents !== null && (
              <Meter used={data.events} of={data.maxLenEvents}>
                {formatCount(data.events)} of {formatCount(data.maxLenEvents)} kept
              </Meter>
            )}
          </Row>
        </div>
      </section>

      <section>
        <h3 className="st-h">Actions</h3>
        <div className="st-card">
          <Row
            title="Retry all failed"
            desc={`Move the ${formatCount(counts.failed)} failed jobs back to waiting.`}
            control={
              <button
                type="button"
                disabled={writeOff || !counts.failed}
                title={denied || undefined}
                onClick={() => void retryAll()}
              >
                Retry {formatCount(counts.failed)}…
              </button>
            }
          />
          <Row
            title="Promote all delayed"
            desc={`Run the ${formatCount(counts.delayed)} delayed jobs now instead of waiting for their delay.`}
            control={
              <button
                type="button"
                disabled={writeOff || !counts.delayed}
                title={denied || undefined}
                onClick={() => void promoteAll()}
              >
                Promote {formatCount(counts.delayed)}…
              </button>
            }
          />
        </div>
      </section>

      <section>
        <h3 className="st-h danger">Danger zone</h3>
        <div className="st-card danger">
          <Row
            title="Drain queue"
            desc="Delete every job that hasn't started. Active jobs keep running. You type the queue name to confirm."
            control={
              <button
                type="button"
                className="danger-outline"
                disabled={writeOff || !unstarted}
                title={denied || undefined}
                onClick={() => void drain()}
              >
                {unstarted ? `Drain ${formatCount(unstarted)}…` : 'Nothing to drain'}
              </button>
            }
          >
            <Removes
              gone={`${formatCount(waiting)} waiting, ${formatCount(counts.prioritized)} prioritized, ${formatCount(delayed)} delayed`}
              keep={kept}
            />
          </Row>
          <Row
            title="Clean finished jobs"
            desc="Delete completed or failed jobs older than an age you pick, up to 1,000 a run."
            control={
              <button
                type="button"
                className="danger-outline"
                disabled={writeOff || !(counts.completed + counts.failed)}
                title={denied || undefined}
                onClick={() => void clean()}
              >
                Clean…
              </button>
            }
          >
            <Removes
              gone={`at most ${formatCount(counts.completed)} completed or ${formatCount(counts.failed)} failed`}
              keep="jobs that haven't finished"
            />
          </Row>
          <Row
            title="Obliterate queue"
            desc="Delete the queue itself: every job in every state, its schedulers and its settings. You type the queue name to confirm."
            control={
              <button
                type="button"
                className="danger-outline"
                disabled={writeOff}
                title={denied || undefined}
                onClick={() => void obliterate()}
              >
                Obliterate…
              </button>
            }
          >
            <Removes gone={`all ${formatCount(allJobs)} jobs`} keep="nothing" />
          </Row>
          {denied && (
            <p className="st-lock">
              <Lock size={14} aria-hidden="true" />
              {auth
                ? `You're ${user?.role === 'viewer' ? 'a' : 'an'} ${user?.role ?? 'viewer'}. Deleting jobs needs the operator role; an admin can change it in Settings › Users.`
                : 'Read only: everyone here is a viewer, so nothing can be deleted.'}
            </p>
          )}
        </div>
      </section>

      <footer className="st-foot">
        <div>
          {data.version && (
            <span>
              BullMQ <span className="mono">{data.version}</span>
            </span>
          )}
          <span>
            Redis keys <span className="mono">{data.keyPrefix}:*</span>
            <button
              type="button"
              className="ghost icon-sm"
              aria-label="Copy the Redis key pattern"
              onClick={() => void navigator.clipboard?.writeText(`${data.keyPrefix}:*`)}
            >
              <Copy size={14} aria-hidden="true" />
            </button>
          </span>
        </div>
        <p className="muted">Job defaults and worker concurrency are set in your code, so they aren't shown here.</p>
      </footer>
    </div>
  )
}

/** The clean dialog's state and age; writes into `pick`, which the caller reads after confirming. */
function CleanPicker({ pick, counts }: { pick: { state: string; age: number }; counts: QueueSettings['counts'] }) {
  const [state, setState] = useState(pick.state)
  const [age, setAge] = useState(pick.age)
  return (
    <div className="st-clean">
      <p>Permanently deletes jobs that finished before the age you pick, up to 1,000 at a time.</p>
      <label>
        Jobs
        <select
          value={state}
          onChange={(e) => {
            pick.state = e.target.value
            setState(e.target.value)
          }}
        >
          <option value="completed">Completed ({formatCount(counts.completed)})</option>
          <option value="failed">Failed ({formatCount(counts.failed)})</option>
        </select>
      </label>
      <label>
        Older than
        <select
          value={age}
          onChange={(e) => {
            pick.age = Number(e.target.value)
            setAge(Number(e.target.value))
          }}
        >
          {AGES.map(([ms, label]) => (
            <option key={ms} value={ms}>
              {label}
            </option>
          ))}
        </select>
      </label>
    </div>
  )
}
