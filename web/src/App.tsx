import { Check, ChevronDown, Database, Layers, Moon, Plus, Search, Sun } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { ConnectionInfo, QueueListResponse } from '../../src/shared/types.ts'
import { formatCount, usePolled } from './api.ts'
import { CommandPalette } from './CommandPalette.tsx'
import { Dot, openPalette } from './components.tsx'
import { HomePage } from './HomePage.tsx'
import { JobPage } from './JobPage.tsx'
import { QueuePage } from './QueuePage.tsx'
import { homeHref, queueHref, useRoute, type Route } from './router.ts'

const enc = encodeURIComponent

export function App() {
  const route = useRoute()
  const { data: connections, error } = usePolled<ConnectionInfo[]>('/connections', 10_000)
  const conn = route.conn ?? connections?.[0]?.id
  const current = connections?.find((c) => c.id === conn)

  return (
    <div className="shell">
      <Sidebar conn={conn} current={current} connections={connections ?? []} route={route} />
      <main>
        {error && <div className="error">{error}</div>}
        {!conn ? null : route.view === 'job' ? (
          <JobPage conn={conn} connName={current?.name ?? conn} queue={route.queue} id={route.id} params={route.params} />
        ) : route.view === 'queue' ? (
          <QueuePage key={route.queue} conn={conn} connName={current?.name ?? conn} queue={route.queue} params={route.params} />
        ) : (
          <HomePage conn={conn} connName={current?.name ?? conn} host={current?.host} params={route.params} />
        )}
      </main>
      <CommandPalette conn={conn} currentQueue={route.view === 'home' ? (route.params.get('sel') ?? undefined) : route.queue} />
    </div>
  )
}

/** Sidebar order: failing, degraded, healthy, then idle or paused; ties keep the server's order. */
const SIDEBAR_RANK: Record<string, number> = { danger: 0, warning: 1, success: 2, paused: 3 }

function Sidebar({ conn, current, connections, route }: { conn?: string; current?: ConnectionInfo; connections: ConnectionInfo[]; route: Route }) {
  // Every queue (up to the API's page cap), least healthy first; the server caches the list.
  const { data } = usePolled<QueueListResponse>(conn ? `/c/${enc(conn)}/queues?sort=health&dir=asc&pageSize=100` : null, 10_000)
  const queues = [...(data?.queues ?? [])].sort((a, b) => SIDEBAR_RANK[a.health.tone] - SIDEBAR_RANK[b.health.tone])
  const openQueue = route.view === 'home' ? undefined : route.queue
  return (
    <nav className="sidebar" aria-label="Main">
      <div className="side-top">
        <ConnectionSwitcher conn={conn} current={current} connections={connections} />
        <button type="button" className="icon-btn tip" aria-label="Search" aria-keyshortcuts="Meta+K Control+K" data-tip="Search ⌘K" onClick={openPalette}>
          <Search size={15} aria-hidden="true" />
        </button>
      </div>
      <div className="nav">
        <a href={conn ? homeHref(conn) : '#/'} aria-current={route.view === 'home' ? 'page' : undefined}>
          <Layers size={15} aria-hidden="true" />
          Queues
          <span className="count">{data ? formatCount(data.total) : ''}</span>
        </a>
      </div>
      {conn && data && (
        <div className="nav queue-list">
          <h2 className="nav-label">
            Queues
            {data.overall.attention > 0 && <span>{formatCount(data.overall.attention)} need{data.overall.attention === 1 ? 's' : ''} attention</span>}
          </h2>
          {queues.map((q) => (
            <a key={q.name} className="queue" href={queueHref(conn, q.name)} title={q.health.label} aria-current={q.name === openQueue ? 'page' : undefined}>
              <Dot tone={q.health.tone} />
              <span className="truncate">{q.name}</span>
              {q.counts.failed > 0 && <span className="count alert">{formatCount(q.counts.failed)}</span>}
            </a>
          ))}
          {data.total > queues.length && (
            <button type="button" className="more" onClick={openPalette}>
              {formatCount(data.total - queues.length)} more, search with ⌘K
            </button>
          )}
        </div>
      )}
      <footer className="side-foot">
        <ThemeToggle />
      </footer>
    </nav>
  )
}

/** Connection name with a menu of every connection. Stays visible with one connection, since the menu will hold Add connection. */
function ConnectionSwitcher({ conn, current, connections }: { conn?: string; current?: ConnectionInfo; connections: ConnectionInfo[] }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false)
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      setOpen(false)
      ref.current?.querySelector<HTMLElement>('.conn-sw')?.focus()
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    ref.current?.querySelector<HTMLElement>('.menu [role="menuitemradio"]')?.focus()
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])
  return (
    <div className="conn" ref={ref}>
      <button type="button" className="conn-sw" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)} title={current?.lastError}>
        <Dot tone={connected(current) ? 'success' : 'idle'} />
        <span className="truncate">{current?.name ?? 'Connecting…'}</span>
        <ChevronDown size={13} aria-hidden="true" />
      </button>
      {open && (
        <div className="menu conn-menu" role="menu" aria-label="Connections">
          <span className="menu-label">Connections</span>
          {connections.map((c) => (
            <ConnectionItem key={c.id} c={c} current={c.id === conn} onPick={() => {
              setOpen(false)
              if (c.id !== conn) location.hash = homeHref(c.id)
            }} />
          ))}
          <div className="sep" role="separator" />
          <button type="button" role="menuitem" disabled title={CONFIG_HINT}>
            <Plus size={14} aria-hidden="true" />
            Add connection…
          </button>
          <button type="button" role="menuitem" disabled title={CONFIG_HINT}>
            <Database size={14} aria-hidden="true" />
            Manage connections
          </button>
          <span className="menu-hint">{CONFIG_HINT}</span>
        </div>
      )}
    </div>
  )
}

const CONFIG_HINT = 'Connections come from BULLSHIP_REDIS_URL_<NAME> for now.'
const connected = (c?: ConnectionInfo) => !!c && !c.lastError

/** One connection with its queue summary, read only while the menu is open. */
function ConnectionItem({ c, current, onPick }: { c: ConnectionInfo; current: boolean; onPick: () => void }) {
  const { data } = usePolled<QueueListResponse>(connected(c) ? `/c/${enc(c.id)}/queues?pageSize=1` : null)
  const summary = !connected(c)
    ? 'not connected'
    : !data
      ? '\u00a0'
      : `${formatCount(data.total)} queue${data.total === 1 ? '' : 's'}, ${data.overall.attention ? `${formatCount(data.overall.attention)} need${data.overall.attention === 1 ? 's' : ''} attention` : 'all healthy'}`
  return (
    <button type="button" role="menuitemradio" aria-checked={current} className="conn-item" onClick={onPick}>
      <Dot tone={connected(c) ? 'success' : 'idle'} />
      <span className="conn-text">
        <span className="truncate">{c.name}</span>
        <span className="caption truncate">{summary}</span>
      </span>
      {current && <Check size={14} aria-hidden="true" />}
    </button>
  )
}

/** Light follows the system until the user picks; the pick is kept in localStorage. */
function ThemeToggle() {
  const effective = () =>
    (document.documentElement.dataset.theme as 'light' | 'dark' | undefined) ?? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
  const [theme, setTheme] = useState(effective)
  useEffect(() => {
    const media = matchMedia('(prefers-color-scheme: dark)')
    const sync = () => setTheme(effective())
    media.addEventListener('change', sync)
    return () => media.removeEventListener('change', sync)
  }, [])
  const next = theme === 'dark' ? 'light' : 'dark'
  return (
    <button
      type="button"
      className="icon-btn"
      aria-label={`Switch to ${next} theme`}
      title={`Switch to ${next} theme`}
      onClick={() => {
        document.documentElement.dataset.theme = next
        localStorage.setItem('bullship-theme', next)
        setTheme(next)
      }}
    >
      {theme === 'dark' ? <Sun size={15} aria-hidden="true" /> : <Moon size={15} aria-hidden="true" />}
    </button>
  )
}
