// Recommendations: changes worth making, each with the numbers behind it. Bullship applies none of
// them. The page lists every finding as an open card; a queue's page shows its own as a one-line
// strip that opens the same cards; the sidebar counts the open ones.
import { Check, Circle, Lightbulb } from 'lucide-react'
import { useState } from 'react'
import {
  RECOMMENDATION_RULES,
  SNOOZE_DAYS,
  type Evidence,
  type Recommendation,
  type RecommendationsResponse,
} from '@bullship/shared'
import { api, formatAgo, formatCount, usePolled } from './api.ts'
import { useDenied } from './auth.tsx'
import { Frame, RowMenu, Skeleton, useHold, type MenuItem } from './components.tsx'
import { connectionsHref, go, homeHref, queueHref, recommendationsHref, withParams } from './router.ts'
import { wall } from './prefs.ts'

const enc = encodeURIComponent

export const recommendationsPath = (conn: string, queue?: string) =>
  `/c/${enc(conn)}/recommendations${queue ? `?queue=${enc(queue)}` : ''}`
export const recommendationsSummaryPath = (conn: string) => `/c/${enc(conn)}/recommendations?summary=1`

/** The checks run at most every 5 minutes; polling more often only rereads the shared result. */
const POLL_MS = 60_000

const WHERE: Record<Recommendation['where'], string> = {
  code: 'In your worker code',
  settings: "In the queue's Settings tab",
  redis: 'In your Redis config',
}

type List = 'open' | 'snoozed' | 'dismissed'
const LIST_LABEL: Record<List, string> = { open: 'Open', snoozed: 'Snoozed', dismissed: 'Dismissed' }
const listOf = (r: Recommendation): List => r.state?.state ?? 'open'

const day = (ms: number) => wall(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })

function evidenceHref(conn: string, r: Recommendation, e: Evidence): string | undefined {
  const link = e.link
  if (!link) return undefined
  if (link.view === 'connections') return connectionsHref(conn, { c: conn })
  if (!r.queue) return undefined
  return queueHref(conn, r.queue, { view: link.view === 'jobs' ? undefined : link.view, ...link.params })
}

const VIEW_NAME: Record<NonNullable<Evidence['link']>['view'], string> = {
  history: 'History',
  errors: 'Errors',
  workers: 'Workers',
  schedulers: 'Schedulers',
  settings: 'Settings',
  jobs: 'Jobs',
  connections: 'Connections',
}

/** One finding, open: evidence, the change and its effect, a snippet, and what it rests on. */
export function RecommendationCard({
  conn,
  r,
  onChange,
  showQueue = true,
}: {
  conn: string
  r: Recommendation
  onChange: (note: string) => void
  showQueue?: boolean
}) {
  const denied = useDenied('operator')
  const set = async (action: 'dismiss' | 'snooze' | 'restore', days?: number) => {
    try {
      await api(`/c/${enc(conn)}/recommendations/${enc(r.id)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action, days }),
      })
      onChange(
        action === 'restore'
          ? 'Restored.'
          : action === 'dismiss'
            ? 'Dismissed for everyone on this connection.'
            : `Snoozed for ${days} day${days === 1 ? '' : 's'}.`
      )
    } catch (e) {
      onChange((e as Error).message)
    }
  }
  const items: MenuItem[] = r.state
    ? [{ label: 'Restore', disabled: denied, onClick: () => void set('restore') }]
    : [
        ...SNOOZE_DAYS.map((d) => ({
          label: `Snooze ${d} day${d === 1 ? '' : 's'}`,
          disabled: denied,
          onClick: () => void set('snooze', d),
        })),
        { label: 'Dismiss', disabled: denied, onClick: () => void set('dismiss') },
      ]
  return (
    <article className="card rec" aria-label={r.title}>
      <header className="rec-head">
        <div className="rec-title-wrap">
          <h3 className="rec-title">{r.title}</h3>
          <div className="rec-where">
            {showQueue &&
              (r.queue ? (
                <a className="mono" href={queueHref(conn, r.queue)}>
                  {r.queue}
                </a>
              ) : (
                <span>Connection</span>
              ))}
            {showQueue && <span aria-hidden="true">·</span>}
            <span>{RECOMMENDATION_RULES[r.rule]}</span>
            <span aria-hidden="true">·</span>
            <span>Found {formatAgo(r.since)}</span>
            {r.state && (
              <>
                <span aria-hidden="true">·</span>
                <span>
                  {r.state.state === 'snoozed'
                    ? `Snoozed by ${r.state.by} until ${day(r.state.until!)}`
                    : `Dismissed by ${r.state.by} ${formatAgo(r.state.at)}`}
                </span>
              </>
            )}
          </div>
        </div>
        <RowMenu label={r.state ? 'Restore' : 'Snooze or dismiss'} items={items} />
      </header>
      <div className="rec-ev">
        {r.evidence.map((e, i) => {
          const to = evidenceHref(conn, r, e)
          return (
            <div key={i}>
              <span className="rec-v">
                {e.value}
                {e.unit && <small> {e.unit}</small>}
              </span>
              <span className="rec-l">{e.label}</span>
              {to && e.link && <a href={to}>{VIEW_NAME[e.link.view]} →</a>}
            </div>
          )
        })}
      </div>
      <div className="rec-change">
        <div>
          <div className="rec-k">
            Suggested change <span className="rec-kind">{WHERE[r.where]}</span>
          </div>
          <p>{r.change}</p>
        </div>
        <div>
          <div className="rec-k">Expected effect</div>
          <p>{r.effect}</p>
        </div>
        {r.snippet ? (
          <pre className="rec-snip">{r.snippet}</pre>
        ) : (
          r.where === 'settings' &&
          r.queue && (
            <a className="btn rec-open" href={queueHref(conn, r.queue, { view: 'settings' })}>
              Open the Settings tab
            </a>
          )
        )}
      </div>
      <p className="rec-basis">{r.basis}</p>
    </article>
  )
}

/** What the empty page says: every check and whether it ran, or when it can. */
function Checks({ data }: { data: RecommendationsResponse }) {
  const learning = data.rules.some((x) => x.status === 'waiting')
  return (
    <div className="card rec-empty">
      <span className="rec-empty-ic" aria-hidden="true">
        {learning ? <Circle size={18} /> : <Check size={18} />}
      </span>
      <b>{learning ? 'Nothing to change yet, and still learning' : 'Nothing to change right now'}</b>
      <p className="muted">
        {learning
          ? `Some checks compare wait and run times over time, so they wait for more metrics history. The rest ran ${formatAgo(data.checkedAt)} on ${formatCount(data.queues)} queues.`
          : `Bullship checked ${formatCount(data.queues)} queues ${formatAgo(data.checkedAt)}, from the history and settings it already reads. It never changes anything itself.`}
      </p>
      <ul className="rec-checks">
        {data.rules.map((x) => (
          <li key={x.rule} className={x.status === 'ran' ? undefined : 'wait'}>
            {x.status === 'ran' ? <Check size={14} aria-hidden="true" /> : <Circle size={12} aria-hidden="true" />}
            <span>{RECOMMENDATION_RULES[x.rule]}</span>
            {x.status !== 'ran' && (
              <span className="faint">
                {x.status === 'off'
                  ? 'needs metrics history'
                  : x.readyAt
                    ? `${formatAgo(x.readyAt)}`.replace(/^in /, 'runs in ')
                    : 'waiting for history'}
              </span>
            )}
          </li>
        ))}
      </ul>
    </div>
  )
}

function CardsSkeleton() {
  return (
    <div className="rec-list" aria-busy="true" aria-label="Loading">
      {[0, 1].map((i) => (
        <div key={i} className="card rec">
          <div className="rec-head">
            <div className="rec-title-wrap">
              <Skeleton width="55%" height={14} />
              <Skeleton width="30%" />
            </div>
          </div>
          <div className="rec-ev">
            {[0, 1, 2].map((j) => (
              <div key={j}>
                <Skeleton width={60} height={22} />
                <Skeleton width="80%" />
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}

export function RecommendationsPage({
  conn,
  connName,
  params,
}: {
  conn: string
  connName: string
  params: URLSearchParams
}) {
  const { data, error, status, reload } = usePolled<RecommendationsResponse>(recommendationsPath(conn), POLL_MS)
  const [note, setNote] = useState<string>()
  const hold = useHold(!!data || !!error)
  const list = (['snoozed', 'dismissed'] as List[]).find((l) => l === params.get('rl')) ?? 'open'
  const all = data?.recommendations ?? []
  const count = (l: List) => all.filter((r) => listOf(r) === l).length
  const shown = all.filter((r) => listOf(r) === list)
  const changed = (n: string) => {
    setNote(n)
    reload()
  }
  return (
    <Frame
      crumbs={[
        <a key="c" href={homeHref(conn)}>
          {connName}
        </a>,
        <span key="r" className="here">
          Recommendations
        </span>,
      ]}
    >
      <div className="page queue gs" hidden={hold}>
        <header className="gs-head">
          <h1>Recommendations</h1>
          <span className="muted">Changes worth making, from what Bullship already sees. It applies none of them.</span>
        </header>
        {error && status === 404 ? (
          <div className="card wk-empty">
            <span className="dot" />
            <div>
              <b>Recommendations are off on this server.</b>
              <p className="muted">BULLSHIP_RECOMMENDATIONS=false turns them off. Remove it to turn them on.</p>
            </div>
          </div>
        ) : (
          <>
            {error && <div className="error">{error}</div>}
            <div className="gs-bar">
              <div className="gs-chips" role="group" aria-label="Show">
                {(['open', 'snoozed', 'dismissed'] as List[]).map((l) => (
                  <button
                    key={l}
                    type="button"
                    aria-pressed={list === l}
                    onClick={() =>
                      go(recommendationsHref(conn, withParams(params, { rl: l === 'open' ? undefined : l })), true)
                    }
                  >
                    {LIST_LABEL[l]} <span className="n">{data ? formatCount(count(l)) : '–'}</span>
                  </button>
                ))}
              </div>
              <span className="muted">{data ? `Checked ${formatAgo(data.checkedAt)}` : '\u00a0'}</span>
            </div>
            {note && (
              <p className="caption" role="status">
                {note}
              </p>
            )}
            {!data ? (
              !error && <CardsSkeleton />
            ) : shown.length ? (
              <div className="rec-list">
                {shown.map((r) => (
                  <RecommendationCard key={r.id} conn={conn} r={r} onChange={changed} />
                ))}
              </div>
            ) : list === 'open' ? (
              <Checks data={data} />
            ) : (
              <div className="card wk-empty">
                <span className="dot" />
                <div>
                  <b>Nothing {list} on this connection.</b>
                  <p className="muted">
                    {list === 'snoozed'
                      ? 'A snoozed recommendation comes back by itself when its snooze ends, if it still holds.'
                      : 'A dismissed recommendation stays here until someone restores it.'}
                  </p>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </Frame>
  )
}

/**
 * The queue page's strip: one line per page load naming the queue's open findings, which opens
 * their cards. Nothing at all when there are none, so a healthy queue's page is unchanged.
 */
export function QueueRecommendations({
  conn,
  queue,
  data,
  reload,
}: {
  conn: string
  queue: string
  data?: RecommendationsResponse
  reload: () => void
}) {
  const [open, setOpen] = useState(false)
  const [note, setNote] = useState<string>()
  const mine = (data?.recommendations ?? []).filter((r) => r.queue === queue && !r.state)
  if (!mine.length) return note ? <p className="caption">{note}</p> : null
  return (
    <section className="rec-strip-wrap" aria-label="Recommendations for this queue">
      <div className="rec-strip">
        <Lightbulb size={14} aria-hidden="true" />
        <span className="rec-strip-t">
          <b>{mine.length === 1 ? 'Recommendation:' : `${mine.length} recommendations:`}</b> {mine[0].title}
          {mine.length > 1 && <span className="muted"> and {mine.length - 1} more</span>}
        </span>
        <a className="muted" href={recommendationsHref(conn)}>
          All
        </a>
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? 'Hide' : 'Show'}
        </button>
      </div>
      {open &&
        mine.map((r) => (
          <RecommendationCard
            key={r.id}
            conn={conn}
            r={r}
            showQueue={false}
            onChange={(n) => {
              setNote(n)
              reload()
            }}
          />
        ))}
    </section>
  )
}
