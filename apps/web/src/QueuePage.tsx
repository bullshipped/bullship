// One queue: the health overview, then section tabs (?view=jobs|errors|workers|history|schedulers|settings).
import { Pause, Pin, Play, Plus, RotateCcw } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { ErrorTabResponse, QueueDetail, QueueErrorsResponse } from '@bullship/shared'
import { verdictOf } from '@bullship/shared'
import { bulkOf, formatCount, post, usePolled } from './api.ts'
import { Action, Frame, LoadError, NotFound, QueueName, useConfirm, useHold, visibleName } from './components.tsx'
import { ErrorsTab } from './ErrorsTab.tsx'
import { HistoryTab } from './HistoryTab.tsx'
import { AddJobDialog } from './JobDialogs.tsx'
import { JobsTab } from './JobsTab.tsx'
import { usePins } from './pins.ts'
import { tzOffset } from './prefs.ts'
import { QueueHealth, QueueHealthSkeleton, recentErrorsPath } from './QueueHealth.tsx'
import { SchedulersTab } from './SchedulersTab.tsx'
import { SettingsTab } from './SettingsTab.tsx'
import { WorkersTab } from './WorkersTab.tsx'
import { go, homeHref, queueHref, withParams } from './router.ts'
import { useDenied } from './auth.tsx'

const enc = encodeURIComponent
const VIEWS = ['jobs', 'errors', 'workers', 'history', 'schedulers', 'settings'] as const
const VIEW_LABEL: Record<(typeof VIEWS)[number], string> = {
  jobs: 'Jobs',
  errors: 'Errors',
  workers: 'Workers',
  history: 'History',
  schedulers: 'Schedulers',
  settings: 'Settings',
}
type View = (typeof VIEWS)[number]

export function QueuePage({
  conn,
  connName,
  queue,
  params,
}: {
  conn: string
  connName: string
  queue: string
  params: URLSearchParams
}) {
  const view: View = (VIEWS as readonly string[]).includes(params.get('view') ?? '')
    ? (params.get('view') as View)
    : 'jobs'
  const set = (changes: Record<string, string | number | undefined | null>, replace = true) =>
    go(queueHref(conn, queue, withParams(params, changes)), replace)

  const base = `/c/${enc(conn)}/queues/${enc(queue)}`
  const { data: detail, error, status: httpStatus, updatedAt, reload } = usePolled<QueueDetail>(base, 3_000)
  // The Errors tab count: open error types in the last 24 hours.
  const { data: errorTab } = usePolled<ErrorTabResponse>(`${base}/error-groups?window=24h&tz=${tzOffset()}`, 15_000)
  const openErrors = errorTab?.groups.filter((g) => g.status === 'open').length
  // The verdict quotes the top error of the last 30 minutes, when there was one.
  const errorsPath = detail ? recentErrorsPath(detail, base) : null
  const { data: errors } = usePolled<QueueErrorsResponse>(errorsPath, 10_000)
  // The verdict and the section tabs' counts come from all three, so the page waits for them.
  const hold = useHold((!!detail && !!errorTab && (!errorsPath || !!errors)) || !!error)
  const [pins, togglePin] = usePins(conn)
  const pinned = pins.includes(queue)
  const [confirmDialog, ask] = useConfirm()
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<string>()
  const [adding, setAdding] = useState(false)
  // On a phone the section tabs scroll sideways: keep the open one in view, and fade the right
  // edge while tabs are hidden past it.
  const tabsRef = useRef<HTMLElement>(null)
  useEffect(() => {
    const nav = tabsRef.current
    if (!nav) return
    // Scrolls only the strip; scrollIntoView would also move the page to it.
    const tab = nav.querySelector('[aria-selected="true"]')
    if (tab) {
      const left = tab.getBoundingClientRect().left - nav.getBoundingClientRect().left + nav.scrollLeft
      const right = left + tab.getBoundingClientRect().width
      if (right > nav.scrollLeft + nav.clientWidth) nav.scrollLeft = right - nav.clientWidth
      else if (left < nav.scrollLeft) nav.scrollLeft = left
    }
    const mark = () => nav.toggleAttribute('data-more', nav.scrollLeft + nav.clientWidth < nav.scrollWidth - 1)
    mark()
    const resize = new ResizeObserver(mark)
    resize.observe(nav)
    nav.addEventListener('scroll', mark, { passive: true })
    return () => {
      resize.disconnect()
      nav.removeEventListener('scroll', mark)
    }
  }, [view])

  const togglePause = async () => {
    setBusy(true)
    try {
      await post(`${base}/${detail?.isPaused ? 'resume' : 'pause'}`)
      reload()
    } finally {
      setBusy(false)
    }
  }

  const failedCount = detail?.counts.failed ?? 0
  const retryFailed = async () => {
    const bulk = bulkOf(failedCount)
    const ok = await ask({
      title: `Retry ${bulk.count} failed jobs?`,
      body: (
        <p>
          Moves failed jobs in <code>{visibleName(queue)}</code> back to waiting.{bulk.note}
        </p>
      ),
      confirmLabel: `Retry ${bulk.count} jobs`,
    })
    if (!ok) return
    setBusy(true)
    try {
      await post(`${base}/bulk/retry?state=failed`)
      setNote(`Moved ${bulk.count} jobs from failed back to waiting.`)
      reload()
    } catch (e) {
      setNote((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const denied = useDenied('operator')
  const actions = (
    <div className="actions">
      <button
        type="button"
        className="icon-btn pin tip"
        aria-pressed={pinned}
        aria-label={pinned ? 'Unpin' : 'Pin to sidebar'}
        data-tip={pinned ? 'Unpin' : 'Pin to sidebar'}
        onClick={() => togglePin(queue)}
      >
        <Pin size={14} fill={pinned ? 'currentColor' : 'none'} aria-hidden="true" />
      </button>
      {failedCount > 0 && (
        <Action variant="primary" busy={busy} onClick={retryFailed} disabledReason={denied} quiet>
          <RotateCcw size={14} aria-hidden="true" />
          Retry {formatCount(failedCount)} failed
        </Action>
      )}
      <Action onClick={() => setAdding(true)} disabledReason={denied} quiet>
        <Plus size={14} aria-hidden="true" />
        Add job
      </Action>
      <Action busy={busy} onClick={togglePause} disabledReason={denied} quiet>
        {detail?.isPaused ? <Play size={14} aria-hidden="true" /> : <Pause size={14} aria-hidden="true" />}
        {detail?.isPaused ? 'Resume' : 'Pause'}
      </Action>
    </div>
  )

  // Also when the queue was there a moment ago: an obliterated queue's last jobs, counts and actions are gone.
  if (httpStatus === 404)
    return (
      <Frame
        crumbs={[
          <a key="c" href={homeHref(conn)}>
            {connName}
          </a>,
          <code key="q" className="here">
            <QueueName name={queue} title={queue} />
          </code>,
        ]}
      >
        <NotFound
          title={
            <>
              No queue named <span className="mono">{visibleName(queue)}</span> on {connName}
            </>
          }
          back={
            <a className="btn" href={homeHref(conn)}>
              Back to queues
            </a>
          }
        >
          Bullship finds queues by their meta key in Redis. The queue may have been obliterated, or it lives under
          another key prefix or connection.
        </NotFound>
      </Frame>
    )

  return (
    <Frame
      crumbs={[
        <a key="c" href={homeHref(conn, { sel: queue })}>
          {connName}
        </a>,
        <code key="q" className="here">
          <QueueName name={queue} title={queue} />
        </code>,
      ]}
    >
      <div className={`page queue${httpStatus === 503 ? ' stale' : ''}`} hidden={hold}>
        {confirmDialog}
        {adding && <AddJobDialog conn={conn} queue={queue} base={base} onClose={() => (setAdding(false), reload())} />}
        {detail ? (
          <QueueHealth
            q={detail}
            errors={errors}
            actions={actions}
            notice={<LoadError error={error} status={httpStatus} since={updatedAt} />}
          />
        ) : (
          <QueueHealthSkeleton
            name={queue}
            actions={actions}
            notice={<LoadError error={error} status={httpStatus} since={updatedAt} />}
          />
        )}
        {note && (
          <p className="caption" role="status">
            {note}
          </p>
        )}

        <nav ref={tabsRef} className="sections" role="tablist" aria-label="Queue sections">
          {VIEWS.map((v) => {
            const count =
              v === 'workers'
                ? detail?.workerList.length
                : v === 'errors'
                  ? openErrors
                  : v === 'schedulers'
                    ? detail?.schedulerCount
                    : undefined
            const red = v === 'errors' && !!openErrors && detail && verdictOf(detail).word === 'Failing'
            return (
              <a
                key={v}
                role="tab"
                aria-selected={v === view}
                href={queueHref(conn, queue, v === 'jobs' ? {} : { view: v })}
              >
                {VIEW_LABEL[v]}
                {count !== undefined && <span className={red ? 'badge danger' : 'badge'}>{formatCount(count)}</span>}
              </a>
            )
          })}
        </nav>

        {view === 'jobs' ? (
          <JobsTab
            conn={conn}
            queue={queue}
            base={base}
            params={params}
            detail={detail}
            set={set}
            reloadDetail={reload}
            ask={ask}
            setNote={setNote}
          />
        ) : view === 'errors' ? (
          <ErrorsTab conn={conn} queue={queue} base={base} params={params} set={set} ask={ask} setNote={setNote} />
        ) : view === 'workers' ? (
          <WorkersTab conn={conn} queue={queue} base={base} />
        ) : view === 'history' ? (
          <HistoryTab base={base} params={params} set={set} />
        ) : view === 'schedulers' ? (
          <SchedulersTab conn={conn} queue={queue} base={base} ask={ask} setNote={setNote} />
        ) : (
          <SettingsTab conn={conn} queue={queue} base={base} ask={ask} setNote={setNote} reloadDetail={reload} />
        )}
      </div>
    </Frame>
  )
}
