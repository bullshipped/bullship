// Settings › Activity, for admins: every change someone made (job actions, queue actions, limits,
// alert rules, connections, people), newest first. Kept on Bullship's server for 90 days.
import { useState } from 'react'
import type { ActivityEntry, ActivityResponse } from '@bullship/shared'
import { api, formatAgo, usePolled } from './api.ts'
import { wall } from './prefs.ts'
import { useHold, visibleName } from './components.tsx'
import { SectionHead } from './SettingsPage.tsx'

export function ActivitySection() {
  const { data, error } = usePolled<ActivityResponse>('/activity', 15_000)
  const hold = useHold(!!data || !!error)
  const [older, setOlder] = useState<ActivityEntry[]>([])
  const [more, setMore] = useState<boolean>()
  const [loadError, setLoadError] = useState<string>()
  const entries = [...(data?.entries ?? []), ...older.filter((o) => !data?.entries.some((e) => e.id === o.id))]
  const hasMore = more ?? data?.more
  const loadMore = async () => {
    const last = entries.at(-1)
    if (!last) return
    try {
      const res = await api<ActivityResponse>(`/activity?before=${last.id}`)
      setOlder((o) => [...o, ...res.entries])
      setMore(res.more)
    } catch (e) {
      setLoadError((e as Error).message)
    }
  }

  return (
    <section className="st-section" aria-label="Activity" hidden={hold}>
      <SectionHead title="Activity">
        Every change made in Bullship, by whom and when: job and queue actions, limits, alert rules, connections and
        people. Kept for 90 days.
      </SectionHead>
      {(error || loadError) && (
        <div className="error" role="alert">
          {error ?? loadError}
        </div>
      )}
      <div className="st-table" role="table" aria-label="Activity">
        <div className="st-tr st-th st-act" role="row">
          <span role="columnheader">When</span>
          <span role="columnheader">Who</span>
          <span role="columnheader">What</span>
          <span role="columnheader">Where</span>
        </div>
        {entries.map((e) => (
          <div className="st-tr st-act" role="row" key={e.id}>
            <span role="cell" className="st-td-muted" title={wall(e.at).toLocaleString()}>
              {Date.now() - e.at < 60_000 ? 'now' : formatAgo(e.at)}
            </span>
            <span role="cell" className="truncate" title={e.email}>
              {e.who}
              {e.email && e.email !== e.who && <span className="st-td-muted"> · {e.email}</span>}
            </span>
            <span role="cell" className="truncate" title={e.detail}>
              <b>{e.action.charAt(0).toUpperCase() + e.action.slice(1)}</b>
              {e.detail && <span className="st-td-muted"> · {e.detail}</span>}
            </span>
            <span role="cell" className="mono st-td-muted truncate">
              {[e.conn, e.queue && visibleName(e.queue)].filter(Boolean).join(' / ') || '—'}
            </span>
          </div>
        ))}
        {data && !entries.length && (
          <div className="st-tr st-act" role="row">
            <span role="cell" className="st-td-muted">
              Nothing yet. Changes appear here as people make them.
            </span>
          </div>
        )}
      </div>
      {hasMore && (
        <div className="st-tablebar">
          <span />
          <button type="button" onClick={() => void loadMore()}>
            Show older
          </button>
        </div>
      )}
    </section>
  )
}
