import { ChevronsUpDown, Layers, Moon, Ship, Sun } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { ConnectionInfo, QueueListResponse } from '../../src/shared/types.ts'
import { formatCount, usePolled } from './api.ts'
import { CommandPalette } from './CommandPalette.tsx'
import { Dot } from './components.tsx'
import { HomePage } from './HomePage.tsx'
import { JobPage } from './JobPage.tsx'
import { QueuePage } from './QueuePage.tsx'
import { homeHref, queueHref, useRoute } from './router.ts'

const enc = encodeURIComponent

export function App() {
  const route = useRoute()
  const { data: connections, error } = usePolled<ConnectionInfo[]>('/connections', 10_000)
  const conn = route.conn ?? connections?.[0]?.id
  const current = connections?.find((c) => c.id === conn)

  return (
    <div className="shell">
      <Sidebar conn={conn} current={current} connections={connections ?? []} queueView={route.view !== 'job'} />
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

function Sidebar({ conn, current, connections, queueView }: { conn?: string; current?: ConnectionInfo; connections: ConnectionInfo[]; queueView: boolean }) {
  // The least healthy queues, for the "Needs attention" list; the server caches this list.
  const { data } = usePolled<QueueListResponse>(conn ? `/c/${enc(conn)}/queues?sort=health&dir=asc&pageSize=8` : null, 10_000)
  const attention = data?.queues.filter((q) => q.health.tone === 'danger' || q.health.tone === 'warning') ?? []
  const online = current && !current.lastError
  return (
    <nav className="sidebar" aria-label="Main">
      <a className="brand" href={conn ? homeHref(conn) : '#/'}>
        <Ship size={18} aria-hidden="true" />
        Bullship
      </a>
      <label className="conn-card" title={current?.lastError ?? `Redis at ${current?.host ?? ''}, prefix ${current?.prefix ?? ''}`}>
        <Dot tone={!current ? 'idle' : online ? 'success' : 'danger'} />
        <span className="conn-text">
          <span className="truncate">{current?.name ?? 'Connecting…'}</span>
          <code className="truncate">{current?.lastError ? 'Unreachable' : current?.host}</code>
        </span>
        {connections.length > 1 && (
          <>
            <ChevronsUpDown size={14} aria-hidden="true" className="muted" />
            <select aria-label="Connection" value={conn} onChange={(e) => (location.hash = homeHref(e.target.value))}>
              {connections.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </>
        )}
      </label>
      <a className="nav-item" href={conn ? homeHref(conn) : '#/'} aria-current={queueView ? 'page' : undefined}>
        <Layers size={16} aria-hidden="true" />
        Queues
        <span className="count">{data ? formatCount(data.total) : ''}</span>
      </a>
      {attention.length > 0 && conn && (
        <>
          <h2 className="nav-label">Needs attention</h2>
          {attention.map((q) => (
            <a key={q.name} className="nav-item queue" href={queueHref(conn, q.name)} title={q.health.label}>
              <Dot tone={q.health.tone} />
              <span className="truncate">{q.name}</span>
            </a>
          ))}
        </>
      )}
      <span className="spacer" />
      <ThemeToggle />
    </nav>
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
      className="ghost theme"
      aria-label={`Switch to ${next} theme`}
      title={`Switch to ${next} theme`}
      onClick={() => {
        document.documentElement.dataset.theme = next
        localStorage.setItem('bullship-theme', next)
        setTheme(next)
      }}
    >
      {theme === 'dark' ? <Sun size={16} aria-hidden="true" /> : <Moon size={16} aria-hidden="true" />}
      {theme === 'dark' ? 'Light theme' : 'Dark theme'}
    </button>
  )
}
