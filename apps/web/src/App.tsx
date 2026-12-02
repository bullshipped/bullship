import {
  Activity,
  Bell,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Database,
  Layers,
  Moon,
  Plus,
  Search,
  Settings,
  Sun,
  Workflow,
} from 'lucide-react'
import { useEffect, useRef, useState, type FocusEvent, type PointerEvent } from 'react'
import type { ConnectionInfo, ConnectionsResponse, QueueListResponse, QueueSummary } from '@bullship/shared'
import { formatCount, prefetch, usePolled, useReach } from './api.ts'
import { useDenied, UserMenu } from './auth.tsx'
import { CommandPalette } from './CommandPalette.tsx'
import { AddConnectionForm } from './ConnectionDialogs.tsx'
import { ConnectionsPage } from './ConnectionsPage.tsx'
import { sortQueues, verdictOf } from '@bullship/shared'
import { Dot, openPalette, QueueName, ServerBanner, visibleName } from './components.tsx'
import { fleetSize, HomePage, homePaths, localPath, noteFleetSize } from './HomePage.tsx'
import { JobPage } from './JobPage.tsx'
import { QueuePage } from './QueuePage.tsx'
import { AlertsPage, alertsPath } from './AlertsPage.tsx'
import { FlowsPage, flowsPath } from './FlowsPage.tsx'
import { MetricsPage } from './MetricsPage.tsx'
import { SchedulersPage, schedulersPath } from './SchedulersPage.tsx'
import { usePins } from './pins.ts'
import {
  alertsHref,
  connectionsHref,
  flowsHref,
  homeHref,
  metricsHref,
  queueHref,
  schedulersHref,
  settingsHref,
  useRoute,
  type Route,
} from './router.ts'
import { Logo } from './Logo.tsx'
import { SettingsPage } from './SettingsPage.tsx'
import { setTheme, usePrefs } from './prefs.ts'

const enc = encodeURIComponent

export function App() {
  // Every time on screen follows Settings › Times, so a change re-renders the whole app.
  usePrefs()
  const route = useRoute()
  const { data: connectionList, error, reload } = usePolled<ConnectionsResponse>('/connections', 10_000)
  const connections = connectionList?.connections
  // A link to a connection that was removed falls back to the first one.
  const known = !connections || connections.some((c) => c.id === route.conn)
  const conn = (known ? route.conn : undefined) ?? connections?.[0]?.id
  const current = connections?.find((c) => c.id === conn)
  const notAdmin = useDenied('admin')
  const reach = useReach()
  const editable = connectionList?.editable ?? false

  // A fresh instance opens on onboarding, without the sidebar, until it has a connection.
  if (connections && connections.length === 0) {
    return (
      <Onboarding
        editable={editable}
        notAdmin={!!notAdmin}
        onAdded={(c) => {
          reload()
          location.hash = homeHref(c.id)
        }}
      />
    )
  }

  return (
    <div className={`shell${reach.down ? ' offline' : ''}`}>
      <Sidebar conn={conn} current={current} connections={connections ?? []} route={route} editable={editable} />
      <main>
        <ServerBanner />
        {error && <div className="error">{error}</div>}
        {!conn ? null : route.view === 'job' ? (
          <JobPage
            key={`${route.queue}\n${route.id}`}
            conn={conn}
            connName={current?.name ?? conn}
            queue={route.queue}
            id={route.id}
            params={route.params}
          />
        ) : route.view === 'settings' ? (
          <SettingsPage
            key={conn}
            conn={conn}
            connName={current?.name ?? conn}
            section={route.section}
            locked={
              current?.source === 'env'
                ? 'This connection comes from environment variables, so its grouping does too: set BULLSHIP_REDIS_URL_<NAME>_GROUP_SEP and _GROUP_DEPTH (BULLSHIP_GROUP_SEP for REDIS_URL).'
                : notAdmin
                  ? 'Only admins can change grouping.'
                  : connectionList && !connectionList.editable
                    ? 'Connections are locked to environment variables (BULLSHIP_CONNECTIONS_EDITABLE=false).'
                    : undefined
            }
          />
        ) : route.view === 'connections' ? (
          <ConnectionsPage conn={conn} connName={current?.name ?? conn} params={route.params} />
        ) : route.view === 'alerts' ? (
          <AlertsPage conn={conn} connName={current?.name ?? conn} params={route.params} />
        ) : route.view === 'flows' ? (
          <FlowsPage conn={conn} connName={current?.name ?? conn} params={route.params} />
        ) : route.view === 'metrics' ? (
          <MetricsPage conn={conn} connName={current?.name ?? conn} params={route.params} />
        ) : route.view === 'schedulers' ? (
          <SchedulersPage conn={conn} connName={current?.name ?? conn} params={route.params} />
        ) : route.view === 'queue' ? (
          <QueuePage
            key={route.queue}
            conn={conn}
            connName={current?.name ?? conn}
            queue={route.queue}
            params={route.params}
          />
        ) : (
          <HomePage conn={conn} connName={current?.name ?? conn} host={current?.host} params={route.params} />
        )}
      </main>
      <CommandPalette
        conn={conn}
        currentQueue={
          route.view === 'home'
            ? (route.params.get('sel') ?? undefined)
            : route.view === 'settings' ||
                route.view === 'schedulers' ||
                route.view === 'flows' ||
                route.view === 'metrics' ||
                route.view === 'alerts' ||
                route.view === 'connections'
              ? undefined
              : route.queue
        }
      />
    </div>
  )
}

function Onboarding({
  editable,
  notAdmin,
  onAdded,
}: {
  editable: boolean
  notAdmin: boolean
  onAdded: (c: ConnectionInfo) => void
}) {
  return (
    <div className="onboarding">
      <div className="onboarding-card">
        <div className="onboarding-brand">
          <Logo size={20} />
          Bullship
        </div>
        <h1>Connect your first Redis</h1>
        <p className="muted">
          Bullship shows the BullMQ queues in a Redis. Point it at the one your apps use; you can add more later.
        </p>
        {editable ? (
          <AddConnectionForm onAdded={onAdded} submitLabel="Connect" />
        ) : notAdmin ? (
          <p className="muted">No connections yet. Ask a Bullship admin to add one.</p>
        ) : (
          <p className="muted">
            Set <code>REDIS_URL</code> or <code>BULLSHIP_REDIS_URL_&lt;NAME&gt;</code> and restart Bullship.
          </p>
        )}
      </div>
    </div>
  )
}

/** Above this many queues the sidebar lists only the ones needing attention, plus pins. */
const SIDEBAR_ALL = 20
const SIDEBAR_ATTENTION = 6

function Sidebar({
  conn,
  current,
  connections,
  route,
  editable,
}: {
  conn?: string
  current?: ConnectionInfo
  connections: ConnectionInfo[]
  route: Route
  editable: boolean
}) {
  const base = conn ? `/c/${enc(conn)}/queues?list=flat&sort=health&dir=asc` : null
  // Up to 20 queues, worst first: all of them when that is every queue. A fleet known to be that
  // small polls the home page's list of every queue instead and sorts it here, so on the home
  // page both share one request.
  const [, noteFleet] = useState(0)
  const fleet = conn ? fleetSize.get(conn) : undefined
  const small = fleet !== undefined && fleet <= SIDEBAR_ALL
  const {
    data: polled,
    dataPath,
    status: listStatus,
  } = usePolled<QueueListResponse>(conn ? (small ? localPath(conn) : `${base}&pageSize=${SIDEBAR_ALL}`) : null, 10_000)
  const data = polled && small ? { ...polled, queues: sortQueues(polled.queues, 'health', 'asc') } : polled
  useEffect(() => {
    if (conn && polled && dataPath && noteFleetSize(conn, polled.total, dataPath)) noteFleet((n) => n + 1)
  }, [conn, polled, dataPath])
  const { data: alerts } = usePolled<{ firing: number }>(conn ? `/c/${enc(conn)}/alerts?summary=1` : null, 15_000)
  const many = !!data && data.total > SIDEBAR_ALL
  // Once the sidebar has its queues, warm the pages it links to, so they open with their data.
  const total = data?.total
  useEffect(() => {
    if (!conn || total === undefined) return
    const t = setTimeout(() => {
      for (const path of [
        schedulersPath(conn),
        flowsPath(conn),
        alertsPath(conn),
        '/connections/info',
        '/settings',
        '/destinations',
        ...homePaths(conn, total),
      ])
        prefetch(path)
    }, 500)
    return () => clearTimeout(t)
  }, [conn, total])
  const { data: attention } = usePolled<QueueListResponse>(
    many && base ? `${base}&filter=attention&pageSize=${SIDEBAR_ATTENTION}` : null,
    10_000
  )
  const [pins] = usePins(conn)
  const { data: pinned } = usePolled<QueueListResponse>(
    many && base && pins.length
      ? `/c/${enc(conn!)}/queues?list=flat&pageSize=100&names=${enc(pins.map(enc).join(','))}`
      : null,
    10_000
  )
  const { rail } = usePrefs()
  const openQueue = route.view === 'queue' || route.view === 'job' ? route.queue : undefined
  const row = (q: QueueSummary) => (
    <a
      key={q.name}
      className="queue"
      href={queueHref(conn!, q.name)}
      // Collapsed, the rail's tooltip shows the name and health instead of the browser's title.
      title={rail ? undefined : `${visibleName(q.name)}\n${q.health.label}`}
      data-tip={visibleName(q.name)}
      data-tip-sub={q.health.label}
      aria-current={q.name === openQueue ? 'page' : undefined}
    >
      <Dot tone={verdictOf(q).tone ?? 'idle'} />
      <QueueName name={q.name} />
      {q.counts.failed > 0 && <span className="count alert">{formatCount(q.counts.failed)}</span>}
    </a>
  )
  // Pinned queues in the order they were pinned; a pin whose queue is gone is skipped.
  const pinnedRows = pinned ? pins.flatMap((n) => pinned.queues.find((q) => q.name === n) ?? []) : []
  const tips = useRailTip(rail)
  return (
    <nav className="sidebar" aria-label="Main" {...tips.handlers}>
      <div className="side-top">
        <a className="logo" href={conn ? homeHref(conn) : '#/'} aria-label="Bullship home">
          <Logo />
        </a>
        <span className="logo-sep" aria-hidden="true">
          /
        </span>
        <ConnectionSwitcher conn={conn} current={current} connections={connections} editable={editable} />
        <button
          type="button"
          className="icon-btn tip"
          aria-label="Search"
          aria-keyshortcuts="Meta+K Control+K"
          data-tip="Search ⌘K"
          onClick={openPalette}
        >
          <Search size={14} aria-hidden="true" />
        </button>
      </div>
      <div className="nav">
        <a href={conn ? homeHref(conn) : '#/'} aria-current={route.view === 'home' ? 'page' : undefined}>
          <Layers size={14} aria-hidden="true" />
          Queues
          {/* From the list the sidebar already polls, so paused queues show even when none is listed below. */}
          {!!data?.filterCounts.paused && (
            <span className="count side-paused" title={`${formatCount(data.filterCounts.paused)} paused`}>
              <Dot tone="paused" />
              {formatCount(data.filterCounts.paused)}
              <span className="sr-only"> paused</span>
            </span>
          )}
          <span className="count">{data ? formatCount(data.total) : ''}</span>
        </a>
        {conn && (
          <a href={metricsHref(conn)} aria-current={route.view === 'metrics' ? 'page' : undefined}>
            <Activity size={14} aria-hidden="true" />
            Metrics
          </a>
        )}
        {conn && (
          <a href={schedulersHref(conn)} aria-current={route.view === 'schedulers' ? 'page' : undefined}>
            <Clock size={14} aria-hidden="true" />
            Schedulers
          </a>
        )}
        {conn && (
          <a href={flowsHref(conn)} aria-current={route.view === 'flows' ? 'page' : undefined}>
            <Workflow size={14} aria-hidden="true" />
            Flows
          </a>
        )}
        {conn && (
          <a href={alertsHref(conn)} aria-current={route.view === 'alerts' ? 'page' : undefined}>
            <Bell size={14} aria-hidden="true" />
            Alerts
            {!!alerts?.firing && <span className="count danger-text">{formatCount(alerts.firing)}</span>}
          </a>
        )}
      </div>
      {conn && data && !many && (
        <div className="nav queue-list">
          <h2 className="nav-label">
            Queues
            {data.overall.attention > 0 && (
              <span>
                {formatCount(data.overall.attention)} need{data.overall.attention === 1 ? 's' : ''} attention
              </span>
            )}
          </h2>
          {data.queues.map(row)}
        </div>
      )}
      {conn && many && (
        <div className={`queue-list${listStatus === 503 ? ' stale' : ''}`}>
          {attention && attention.total > 0 && (
            <div className="nav">
              <h2 className="nav-label">
                Needs attention<span>{formatCount(attention.total)}</span>
              </h2>
              {attention.queues.map(row)}
              {attention.total > attention.queues.length && (
                <a className="more-link" href={homeHref(conn, { show: 'attention' })}>
                  <ChevronRight size={14} aria-hidden="true" />
                  {formatCount(attention.total - attention.queues.length)} more
                </a>
              )}
            </div>
          )}
          {pinnedRows.length > 0 && (
            <div className="nav">
              <h2 className="nav-label">Pinned</h2>
              {pinnedRows.map(row)}
            </div>
          )}
        </div>
      )}
      <footer className="side-foot">
        <UserMenu />
        {conn && (
          <a
            className="icon-btn tip"
            href={settingsHref(conn)}
            aria-label="Settings"
            data-tip="Settings"
            aria-current={route.view === 'settings' ? 'page' : undefined}
          >
            <Settings size={14} aria-hidden="true" />
          </a>
        )}
        <ThemeToggle />
      </footer>
      {tips.tip}
    </nav>
  )
}

type Tip = { label: string; count?: string; red?: boolean; sub?: string; top: number; left: number; instant: boolean }

/**
 * In the rail every link and button is an icon, so hovering or focusing one shows what it is, with
 * the count and health the full sidebar shows beside it. The label comes from the control itself
 * (data-tip, aria-label, or its text without its count), so a new sidebar item needs nothing here.
 * The tooltip is fixed to the viewport, since the sidebar's scroll box would clip it.
 */
function useRailTip(rail: boolean) {
  const [tip, setTip] = useState<Tip>()
  const shown = useRef(false)
  const hiddenAt = useRef(0)
  const hide = () => {
    if (shown.current) hiddenAt.current = performance.now()
    shown.current = false
    setTip(undefined)
  }
  const show = (target: EventTarget, focus: boolean) => {
    const el = (target as HTMLElement).closest<HTMLElement>('.sidebar a:not(.logo), .sidebar button')
    if (!el || (focus && !el.matches(':focus-visible')) || el.getAttribute('aria-expanded') === 'true') return hide()
    const countEl = el.querySelector('.count')
    const text = [...el.childNodes]
      .filter((n) => n !== countEl)
      .map((n) => n.textContent)
      .join('')
      .trim()
    const r = el.getBoundingClientRect()
    // Once one tooltip is showing, its neighbours show at once, as in the full sidebar's footer.
    const instant = shown.current || performance.now() - hiddenAt.current < 300
    shown.current = true
    setTip({
      label: el.dataset.tip ?? el.getAttribute('aria-label') ?? text,
      count: countEl?.textContent || undefined,
      red: !!countEl?.matches('.alert, .danger-text'),
      sub: el.dataset.tipSub,
      top: r.top + r.height / 2,
      left: r.right + 8,
      instant,
    })
  }
  useEffect(hide, [rail])
  if (!rail) return { handlers: {}, tip: null }
  return {
    handlers: {
      onPointerOver: (e: PointerEvent) => e.pointerType === 'mouse' && show(e.target, false),
      onPointerLeave: hide,
      onPointerDown: hide,
      onFocus: (e: FocusEvent) => show(e.target, true),
      onBlur: hide,
      onScrollCapture: hide,
    },
    tip: tip && (
      <div
        className={`rail-tip${tip.instant ? ' instant' : ''}`}
        role="tooltip"
        style={{ top: tip.top, left: tip.left }}
      >
        <span className="rail-tip-row">
          {tip.label}
          {tip.count && <span className={`count${tip.red ? ' danger-text' : ''}`}>{tip.count}</span>}
        </span>
        {tip.sub && <span className="caption">{tip.sub}</span>}
      </div>
    ),
  }
}

/** Connection name with a menu of every connection. Stays visible with one connection, since the menu will hold Add connection. */
function ConnectionSwitcher({
  conn,
  current,
  connections,
  editable,
}: {
  conn?: string
  current?: ConnectionInfo
  connections: ConnectionInfo[]
  editable: boolean
}) {
  // Where the menu opens: fixed to the viewport, since the sidebar's scroll box would clip it.
  const [anchor, setAnchor] = useState<{ top: number; left: number }>()
  const open = !!anchor
  const setOpen = (next: boolean | ((o: boolean) => boolean)) => {
    const want = typeof next === 'function' ? next(open) : next
    const r = ref.current?.getBoundingClientRect()
    setAnchor(want && r ? { top: r.bottom + 4, left: r.left } : undefined)
  }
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
      <button
        type="button"
        className="conn-sw"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        title={current?.lastError}
      >
        <Dot tone={connected(current) ? 'success' : 'idle'} />
        <span className="truncate">
          {current?.name ?? (connections.length === 0 && conn === undefined ? 'No connection' : 'Connecting…')}
        </span>
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      {open && (
        <div className="menu conn-menu" role="menu" aria-label="Connections" style={anchor}>
          <span className="menu-label">Connections</span>
          {connections.map((c) => (
            <ConnectionItem
              key={c.id}
              c={c}
              current={c.id === conn}
              onPick={() => {
                setOpen(false)
                if (c.id !== conn) location.hash = homeHref(c.id)
              }}
            />
          ))}
          <div className="sep" role="separator" />
          <button
            type="button"
            role="menuitem"
            disabled={!editable}
            title={editable ? undefined : LOCKED_HINT}
            onClick={() => {
              setOpen(false)
              if (conn) location.hash = connectionsHref(conn, { add: 1 })
            }}
          >
            <Plus size={14} aria-hidden="true" />
            Add connection…
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false)
              if (conn) location.hash = connectionsHref(conn)
            }}
          >
            <Database size={14} aria-hidden="true" />
            Manage connections
          </button>
          {!editable && <span className="menu-hint">{LOCKED_HINT}</span>}
        </div>
      )}
    </div>
  )
}

const LOCKED_HINT = 'Connections are locked to environment variables.'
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

/** A shortcut for Settings › General › Theme: flips between light and dark. */
function ThemeToggle() {
  const { theme: pref } = usePrefs()
  const [systemDark, setSystemDark] = useState(() => matchMedia('(prefers-color-scheme: dark)').matches)
  useEffect(() => {
    const media = matchMedia('(prefers-color-scheme: dark)')
    const sync = () => setSystemDark(media.matches)
    media.addEventListener('change', sync)
    return () => media.removeEventListener('change', sync)
  }, [])
  const theme = pref === 'system' ? (systemDark ? 'dark' : 'light') : pref
  const next = theme === 'dark' ? 'light' : 'dark'
  return (
    <button
      type="button"
      className="icon-btn tip"
      aria-label={`Switch to ${next} theme`}
      data-tip={`Switch to ${next} theme`}
      onClick={() => setTheme(next)}
    >
      {theme === 'dark' ? <Sun size={14} aria-hidden="true" /> : <Moon size={14} aria-hidden="true" />}
    </button>
  )
}
