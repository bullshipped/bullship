// The Connections page: every Redis server Bullship reads, a list on the left and the selected one
// (?c=) on the right, with its health from a PING every 10 s and INFO. Admins add (?add=1), edit
// (?edit=<id>) and remove saved connections; env connections are read only.
import { Check, ChevronDown, Ellipsis, RotateCcw, Server, Trash2, TriangleAlert, X, CircleMinus } from 'lucide-react'
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  GROUP_SEPS,
  GROUP_SEP_NAME,
  type ConnectionHealth,
  type ConnectionInfo,
  type ConnectionsResponse,
  type ConnectionStatus,
  type ConnectionTest,
  type AlertsResponse,
  type GroupingSettings,
  type GroupSep,
  type RedisFacts,
} from '@bullship/shared'
import { api, formatAgo, formatCount, usePolled } from './api.ts'
import { Dot, Frame, PageSkeleton } from './components.tsx'
import { Dialog, Field, InputBox, useTabTrap } from './Dialog.tsx'
import { connectionsHref, go, homeHref, settingsHref, withParams } from './router.ts'

const enc = encodeURIComponent

const call = <T,>(path: string, method: string, body?: unknown) =>
  api<T>(path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })

const TONE: Record<ConnectionStatus, 'success' | 'warning' | 'danger' | 'idle'> = {
  connected: 'success',
  attention: 'warning',
  unreachable: 'danger',
  checking: 'idle',
}
const LABEL: Record<ConnectionStatus, string> = {
  connected: 'Connected',
  attention: 'Needs attention',
  unreachable: 'Unreachable',
  checking: 'Checking',
}

function bytes(n: number) {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`
  if (n >= 1024 ** 2) return `${Math.round(n / 1024 ** 2)} MB`
  return `${Math.max(1, Math.round(n / 1024))} KB`
}
function uptime(s: number) {
  if (s >= 2 * 86_400) return `${Math.floor(s / 86_400)} days`
  if (s >= 3_600) return `${Math.floor(s / 3_600)} h`
  return `${Math.max(1, Math.floor(s / 60))} min`
}
const ms = (n: number) => (n < 10 ? n.toFixed(1) : String(Math.round(n)))
const pct = (f: RedisFacts) =>
  f.maxMemory && f.usedMemory !== undefined ? (f.usedMemory / f.maxMemory) * 100 : undefined
/** Hides the password in a URL as soon as it's typed. */
const maskTyped = (url: string) =>
  url.replace(/^(rediss?:\/\/[^:@/]*:)([^@]+)@/i, (_, head: string) => `${head}••••••••@`)

/** The problems a connection has, as short phrases for the summary strip. */
function problemText(h: ConnectionHealth) {
  if (h.status === 'unreachable') return 'unreachable'
  return h.problems
    .map((p) => (p === 'cluster' ? 'Redis Cluster' : p === 'eviction' ? 'eviction policy' : 'old Redis'))
    .join(', ')
}

export function ConnectionsPage({
  conn,
  connName,
  params,
}: {
  conn: string
  connName: string
  params: URLSearchParams
}) {
  const { data: list, reload: reloadList } = usePolled<ConnectionsResponse>('/connections', 10_000)
  const { data: healthList, reload: reloadHealth } = usePolled<ConnectionHealth[]>('/connections/info', 10_000)
  const [removing, setRemoving] = useState<ConnectionInfo>()
  const set = (changes: Record<string, string | undefined>, replace = true) =>
    go(connectionsHref(conn, withParams(params, changes)), replace)

  const connections = list?.connections ?? []
  const health = new Map((healthList ?? []).map((h) => [h.id, h]))
  const statusOf = (id: string): ConnectionStatus => health.get(id)?.status ?? 'checking'
  const selectedId = connections.some((c) => c.id === params.get('c')) ? params.get('c')! : conn
  const selected = connections.find((c) => c.id === selectedId)
  const editable = !!list?.editable
  const adding = params.get('add') === '1'
  const editing = connections.find((c) => c.id === params.get('edit') && c.source === 'saved')

  const env = connections.filter((c) => c.source === 'env').length
  const healthy = connections.filter((c) => statusOf(c.id) === 'connected').length
  const problems = connections.filter((c) => {
    const s = statusOf(c.id)
    return s === 'attention' || s === 'unreachable'
  })
  const totalQueues = (healthList ?? []).reduce((sum, h) => sum + (h.status !== 'unreachable' ? (h.queues ?? 0) : 0), 0)
  const slowest = (healthList ?? [])
    .filter((h) => h.status !== 'unreachable' && h.rttMs !== undefined)
    .sort((a, b) => b.rttMs! - a.rttMs!)[0]
  const reload = () => {
    reloadList()
    reloadHealth()
  }

  return (
    <Frame
      crumbs={[
        <a key="c" href={homeHref(conn)}>
          {connName}
        </a>,
        <span key="x" className="here">
          Connections
        </span>,
      ]}
    >
      <div className="page queue gs">
        <header className="gs-head">
          <h1>Connections</h1>
          <span className="muted">The Redis servers Bullship reads BullMQ queues from</span>
        </header>
        {!list ? (
          <PageSkeleton stats={['Connections', 'Healthy', 'Queues', 'Slowest round trip']} />
        ) : (
          <div className="schedulers">
            <div className="card stats wk-stats">
              <div className="stat">
                <span className="stat-label">Connections</span>
                <span className="stat-value">{formatCount(connections.length)}</span>
                <span className="stat-sub">
                  {env} from env · {connections.length - env} added in Bullship
                </span>
              </div>
              <div className="stat">
                <span className="stat-label">Healthy</span>
                <span className="stat-value">
                  {healthy} <small>of {connections.length}</small>
                </span>
                <span className="stat-sub one-line">
                  {problems.length
                    ? problems.map((c, i) => {
                        const h = health.get(c.id)!
                        return (
                          <span key={c.id}>
                            {i > 0 && ' · '}
                            <span className={h.status === 'unreachable' ? 'danger-text' : 'cn-amber'}>
                              {c.name}
                            </span>{' '}
                            {problemText(h)}
                          </span>
                        )
                      })
                    : healthList
                      ? 'every connection answers'
                      : 'checking…'}
                </span>
              </div>
              <div className="stat">
                <span className="stat-label">Queues</span>
                <span className="stat-value">{formatCount(totalQueues)}</span>
                <span className="stat-sub">across every connection</span>
              </div>
              <div className="stat">
                <span className="stat-label">Slowest round trip</span>
                <span className="stat-value">
                  {slowest ? (
                    <>
                      {ms(slowest.rttMs!)} <small>ms</small>
                    </>
                  ) : (
                    '—'
                  )}
                </span>
                <span className="stat-sub one-line">
                  {slowest
                    ? (connections.find((c) => c.id === slowest.id)?.name ?? slowest.id)
                    : 'no connection answers'}
                </span>
              </div>
            </div>

            <div className="cn-body">
              <div className="cn-side">
                <div className="cn-list" role="listbox" aria-label="Connections">
                  {connections.map((c) => {
                    const h = health.get(c.id)
                    return (
                      <button
                        key={c.id}
                        type="button"
                        role="option"
                        aria-selected={c.id === selectedId}
                        className="cn-item"
                        onClick={() => set({ c: c.id === conn ? undefined : c.id })}
                      >
                        <Dot tone={TONE[statusOf(c.id)]} />
                        <span className="cn-name">
                          <span className="truncate">{c.name}</span>
                          {c.id === conn && <span className="cn-tag">Current</span>}
                        </span>
                        <span className="faint">
                          {h?.queues !== undefined ? `${formatCount(h.queues)} queue${h.queues === 1 ? '' : 's'}` : ''}
                        </span>
                        <span />
                        <span className="mono cn-host truncate">{c.host}</span>
                      </button>
                    )
                  })}
                </div>
                {editable && (
                  <button type="button" className="cn-add" onClick={() => set({ add: '1' }, false)}>
                    + Add connection
                  </button>
                )}
              </div>

              {selected && (
                <Detail
                  key={selected.id}
                  c={selected}
                  h={health.get(selected.id)}
                  current={selected.id === conn}
                  editable={editable && selected.source === 'saved'}
                  onTested={reloadHealth}
                  onEdit={() => set({ edit: selected.id }, false)}
                  onRemove={() => setRemoving(selected)}
                />
              )}
            </div>
            <p className="wk-foot">
              Status comes from a PING every 10 s; server facts from INFO. Queues are found by scanning{' '}
              <code>&lt;prefix&gt;:*:meta</code>.
            </p>
          </div>
        )}
      </div>
      {(adding || editing) && list && (
        <ConnectionDrawer
          key={editing?.id ?? 'add'}
          editing={editing}
          encrypted={list.encrypted}
          onClose={() => set({ add: undefined, edit: undefined })}
          onSaved={(c) => {
            reload()
            set({ add: undefined, edit: undefined, c: c.id === conn ? undefined : c.id })
          }}
        />
      )}
      {removing && (
        <RemoveConnectionDialog
          c={removing}
          onClose={() => setRemoving(undefined)}
          onRemoved={() => {
            setRemoving(undefined)
            const next = connections.find((c) => c.id !== removing.id)
            // None left: the app falls back to onboarding once it reloads its connection list.
            if (!next) return location.assign('#/')
            reload()
            if (removing.id === conn) go(connectionsHref(next.id))
            else set({ c: undefined })
          }}
        />
      )}
    </Frame>
  )
}

function KV({ children }: { children: ReactNode }) {
  return <dl className="al-kv cn-kv">{children}</dl>
}

function Card({ title, right, children }: { title: string; right?: ReactNode; children: ReactNode }) {
  return (
    <div className="al-card">
      <div className="al-card-head">
        <b>{title}</b>
        {right && <span>{right}</span>}
      </div>
      {children}
    </div>
  )
}

function Memory({ f }: { f: RedisFacts }) {
  if (f.usedMemory === undefined) return <>—</>
  const p = pct(f)
  if (p === undefined) return <>{bytes(f.usedMemory)} · no maxmemory</>
  return (
    <div className="cn-mem">
      <span className="cn-meter" data-high={p > 75 || undefined}>
        <i style={{ width: `${Math.min(100, p)}%` }} />
      </span>
      <span className="sc-sub">
        {bytes(f.usedMemory)} of {bytes(f.maxMemory!)} · {Math.round(p)}%
      </span>
    </div>
  )
}

function Detail({
  c,
  h,
  current,
  editable,
  onTested,
  onEdit,
  onRemove,
}: {
  c: ConnectionInfo
  h?: ConnectionHealth
  current: boolean
  editable: boolean
  onTested: () => void
  onEdit: () => void
  onRemove: () => void
}) {
  const [testing, setTesting] = useState(false)
  const [tested, setTested] = useState<string>()
  const [menu, setMenu] = useState(false)
  const status = h?.status ?? 'checking'
  const f = h?.facts ?? {}
  const test = async () => {
    setTesting(true)
    setTested(undefined)
    try {
      const r = await api<ConnectionHealth>(`/connections/${enc(c.id)}/info?fresh=1`)
      setTested(r.status === 'unreachable' ? 'Still unreachable' : `Answered in ${ms(r.rttMs ?? 0)} ms`)
      onTested()
    } catch (e) {
      setTested((e as Error).message)
    } finally {
      setTesting(false)
    }
  }
  const grouping = c.grouping.auto
    ? 'Automatic, from queue names'
    : c.grouping.on
      ? `Split on “${c.grouping.sep}”, ${c.grouping.depth} level${c.grouping.depth === 1 ? '' : 's'}`
      : 'Off'

  return (
    <section className="cn-pane" aria-label={c.name}>
      <div className="cn-title">
        <Dot tone={TONE[status]} />
        <h2>{c.name}</h2>
        <span className="pill" data-tone={TONE[status] === 'idle' ? undefined : TONE[status]}>
          {LABEL[status]}
        </span>
        <div className="cn-actions">
          {tested && (
            <span className="faint cn-tested" role="status">
              {tested}
            </span>
          )}
          {!current && (
            <button type="button" className="primary" onClick={() => go(homeHref(c.id))}>
              Open
            </button>
          )}
          <button type="button" disabled={testing} onClick={() => void test()}>
            <RotateCcw size={14} aria-hidden="true" />
            Test
          </button>
          {c.source === 'env' ? (
            <span className="faint cn-env">
              Set by <code>{c.envVar ?? 'BULLSHIP_REDIS_URL_<NAME>'}</code>
            </span>
          ) : (
            editable && (
              <>
                <button type="button" onClick={onEdit}>
                  Edit
                </button>
                <div className="emenu-wrap">
                  <button
                    type="button"
                    className="row-more"
                    aria-label="More actions"
                    aria-haspopup="menu"
                    aria-expanded={menu}
                    onClick={() => setMenu(!menu)}
                    onBlur={() => setTimeout(() => setMenu(false), 150)}
                  >
                    <Ellipsis size={16} aria-hidden="true" />
                  </button>
                  {menu && (
                    <div className="menu emenu ji-menu" role="menu">
                      <button
                        type="button"
                        role="menuitem"
                        className="danger-text"
                        onClick={() => {
                          setMenu(false)
                          onRemove()
                        }}
                      >
                        <Trash2 size={14} aria-hidden="true" />
                        Remove connection
                      </button>
                    </div>
                  )}
                </div>
              </>
            )
          )}
        </div>
      </div>
      <div className="mono cn-addr">
        {c.address} · prefix {c.prefix}
      </div>

      {status === 'unreachable' ? (
        <div className="fl-callout" data-tone="danger">
          <TriangleAlert size={18} aria-hidden="true" />
          <div>
            <p>
              <b>Can't reach Redis.</b> <code>{h?.lastError ?? 'No answer'}</code>. Retrying in the background;{' '}
              {h?.lastSeen ? `last connected ${formatAgo(h.lastSeen)}.` : 'not connected since Bullship started.'}
            </p>
          </div>
        </div>
      ) : (
        <>
          {h?.problems.includes('cluster') && (
            <div className="fl-callout">
              <TriangleAlert size={18} aria-hidden="true" />
              <div>
                <p>
                  <b>Redis Cluster isn't supported yet.</b> Bullship reads only the node in this URL and doesn't follow
                  the cluster to other nodes, so queues stored on other nodes are missing here and the counts are
                  incomplete.
                </p>
              </div>
            </div>
          )}
          {h?.problems.includes('eviction') && (
            <div className="fl-callout">
              <TriangleAlert size={18} aria-hidden="true" />
              <div>
                <p>
                  <b>
                    Eviction policy is <code>{f.policy}</code>.
                  </b>{' '}
                  BullMQ needs <code>noeviction</code>; under memory pressure Redis may delete job keys and queues will
                  lose jobs. Run <code>CONFIG SET maxmemory-policy noeviction</code>.
                </p>
              </div>
            </div>
          )}
          {h?.problems.includes('version') && (
            <div className="fl-callout">
              <TriangleAlert size={18} aria-hidden="true" />
              <div>
                <p>
                  <b>Redis {f.version} is older than 6.2.</b> BullMQ needs 5.0 and recommends 6.2 or later; some
                  commands it uses are slower or missing before that.
                </p>
              </div>
            </div>
          )}
        </>
      )}

      {status === 'unreachable' ? (
        <div className="cn-cards">
          <Card title="Connection">
            <KV>
              <dt>Host</dt>
              <dd className="mono">{c.host}</dd>
              <dt>Key prefix</dt>
              <dd className="mono">{c.prefix}</dd>
              <dt>Error</dt>
              <dd className="mono danger-text">{h?.lastError ?? '—'}</dd>
              <dt>Last seen</dt>
              <dd>
                {h?.lastSeen ? formatAgo(h.lastSeen) : 'Not since Bullship started'}
                {h?.queues !== undefined && ` · ${formatCount(h.queues)} queues then`}
              </dd>
            </KV>
          </Card>
        </div>
      ) : (
        <div className="cn-cards">
          <Card title="Redis server" right="from INFO">
            <KV>
              <dt>Version</dt>
              <dd>
                {f.version ?? '—'}
                {f.mode && <span className="muted"> · {f.mode}</span>}
              </dd>
              <dt>Memory</dt>
              <dd>
                <Memory f={f} />
              </dd>
              <dt>Eviction</dt>
              <dd>
                {f.policy ? (
                  f.policy === 'noeviction' ? (
                    <>
                      <span className="mono">noeviction</span> <span className="cn-ok">✓</span>
                    </>
                  ) : (
                    <span className="mono cn-amber">{f.policy}</span>
                  )
                ) : (
                  '—'
                )}
              </dd>
              <dt>Uptime</dt>
              <dd>{f.uptimeSeconds !== undefined ? uptime(f.uptimeSeconds) : '—'}</dd>
            </KV>
          </Card>
          <Card title="Traffic" right="now">
            <KV>
              <dt>Clients</dt>
              <dd>{f.clients !== undefined ? `${formatCount(f.clients)} connected` : '—'}</dd>
              <dt>Commands</dt>
              <dd>{f.opsPerSec !== undefined ? `${formatCount(f.opsPerSec)} / s` : '—'}</dd>
              <dt>Round trip</dt>
              <dd>
                {h?.rttMs !== undefined ? (
                  <>
                    {ms(h.rttMs)} ms <span className="muted">from Bullship</span>
                  </>
                ) : (
                  '—'
                )}
              </dd>
              <dt>Workers</dt>
              <dd>
                {h?.workers
                  ? `${formatCount(h.workers.total)} across ${formatCount(h.workers.queues)} queue${h.workers.queues === 1 ? '' : 's'}`
                  : h?.workers === null
                    ? '— (CLIENT LIST is blocked)'
                    : '—'}
              </dd>
            </KV>
          </Card>
          <Card
            title="Bullship"
            right={
              c.source === 'env' ? (
                <span className="cn-src">
                  <Server size={12} aria-hidden="true" />
                  env
                </span>
              ) : (
                <span className="cn-src">{c.addedBy ? `Added by ${c.addedBy}` : 'Added in Bullship'}</span>
              )
            }
          >
            <KV>
              <dt>Host</dt>
              <dd className="mono">{c.address}</dd>
              <dt>Key prefix</dt>
              <dd className="mono">{c.prefix}</dd>
              <dt>Queues found</dt>
              <dd>
                {h?.queues !== undefined ? formatCount(h.queues) : '—'}
                {!!h?.attention && <span className="danger-text"> · {formatCount(h.attention)} need attention</span>}
              </dd>
              <dt>Grouping</dt>
              <dd>
                {grouping} · <a href={settingsHref(c.id, 'grouping')}>Settings</a>
              </dd>
            </KV>
          </Card>
        </div>
      )}
    </section>
  )
}

/** The add and edit drawer. The URL and prefix are tested 600 ms after they stop changing, and
 * saving waits for a test that passed with exactly what will be saved. */
function ConnectionDrawer({
  editing,
  encrypted,
  onClose,
  onSaved,
}: {
  editing?: ConnectionInfo
  encrypted: boolean
  onClose: () => void
  onSaved: (c: ConnectionInfo) => void
}) {
  const [name, setName] = useState(editing?.name ?? '')
  const [url, setUrl] = useState(editing?.masked ?? '')
  const [prefix, setPrefix] = useState(editing?.prefix ?? 'bull')
  const [grouping, setGrouping] = useState<GroupingSettings>(editing?.grouping ?? { on: true, sep: '.', depth: 1 })
  const [urlFocused, setUrlFocused] = useState(false)
  const [test, setTest] = useState<ConnectionTest & { for: string }>()
  const [testing, setTesting] = useState(false)
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [now, setNow] = useState(Date.now())
  const seq = useRef(0)
  const first = useRef<HTMLInputElement>(null)
  const drawer = useRef<HTMLFormElement>(null)
  useTabTrap(drawer)
  useEffect(() => first.current?.focus(), [])
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  const key = `${url.trim()}\u0000${prefix.trim() || 'bull'}`
  const runTest = async () => {
    if (!url.trim()) return
    const n = ++seq.current
    setTesting(true)
    try {
      const r = await call<ConnectionTest>('/connections/test', 'POST', {
        url: url.trim(),
        prefix: prefix.trim() || 'bull',
        ...(editing && { id: editing.id }),
      })
      if (n === seq.current) setTest({ ...r, for: key })
    } catch (e) {
      if (n === seq.current)
        setTest({
          ok: false,
          error: (e as Error).message,
          facts: {},
          problems: [],
          queues: 0,
          names: [],
          truncated: false,
          prefix,
          testedAt: Date.now(),
          for: key,
        })
    } finally {
      if (n === seq.current) setTesting(false)
    }
  }
  useEffect(() => {
    if (!url.trim()) return
    const t = setTimeout(() => void runTest(), 600)
    return () => clearTimeout(t)
  }, [key])

  const passed = !!test?.ok && test.for === key
  const valid = !!name.trim() && name.trim().length <= 40 && passed
  const save = async (e?: FormEvent) => {
    e?.preventDefault()
    if (!valid || busy) return
    setBusy(true)
    setError(undefined)
    const body = { name: name.trim(), url: url.trim(), prefix: prefix.trim() || 'bull', grouping }
    try {
      const saved = editing
        ? await call<ConnectionInfo>(`/connections/${enc(editing.id)}`, 'PUT', body)
        : await call<ConnectionInfo>('/connections', 'POST', body)
      onSaved(saved)
    } catch (err) {
      setError((err as Error).message)
      setBusy(false)
    }
  }

  const f = test?.facts ?? {}
  const p = pct(f)
  const sepValue = grouping.on ? grouping.sep : 'off'

  return createPortal(
    <>
      <div className="ed-scrim" onClick={onClose} />
      <form
        ref={drawer}
        className="ed-drawer cn-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="cn-title"
        onSubmit={save}
      >
        <header className="ed-head">
          <h2 id="cn-title">{editing ? 'Edit connection' : 'Add connection'}</h2>
          <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
            <X size={16} aria-hidden="true" />
          </button>
        </header>
        <div className="ed-body cn-form">
          <label className="cn-field">
            <span className="cn-label">Name</span>
            <span className="ed-field">
              <input
                ref={first}
                value={name}
                maxLength={40}
                onChange={(e) => setName(e.target.value)}
                placeholder="eu-west"
              />
            </span>
            <span className="cn-hint">Shown in the switcher and in links. Up to 40 characters.</span>
          </label>
          <label className="cn-field">
            <span className="cn-label">Redis URL</span>
            <span className="ed-field">
              <input
                className="mono"
                value={urlFocused ? url : maskTyped(url)}
                onFocus={() => setUrlFocused(true)}
                onBlur={() => setUrlFocused(false)}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="rediss://default:password@host:6380"
                autoComplete="off"
                spellCheck={false}
              />
            </span>
            <span className="cn-hint">
              Put the password in the URL. Use <code>rediss://</code> for TLS.{' '}
              {encrypted
                ? 'Stored encrypted with BULLSHIP_SECRET_KEY.'
                : 'Stored unencrypted, because BULLSHIP_SECRET_KEY is not set.'}
            </span>
          </label>
          <div className="cn-pair">
            <label className="cn-field">
              <span className="cn-label">Key prefix</span>
              <span className="ed-field">
                <input
                  className="mono"
                  value={prefix}
                  onChange={(e) => setPrefix(e.target.value)}
                  placeholder="bull"
                  spellCheck={false}
                />
              </span>
              <span className="cn-hint">
                The <code>prefix</code> option your Queues use.
              </span>
            </label>
            <div className="cn-field">
              <span className="cn-label">Group queues by</span>
              <span className="ed-field">
                <span className="ed-sel cn-sep">
                  <select
                    value={sepValue}
                    aria-label="Separator"
                    onChange={(e) =>
                      setGrouping(
                        e.target.value === 'off'
                          ? { ...grouping, on: false }
                          : { ...grouping, on: true, sep: e.target.value as GroupSep }
                      )
                    }
                  >
                    {GROUP_SEPS.map((s) => (
                      <option key={s} value={s}>
                        {GROUP_SEP_NAME[s]} ({s})
                      </option>
                    ))}
                    <option value="off">Off</option>
                  </select>
                  <ChevronDown size={14} aria-hidden="true" />
                </span>
                {grouping.on && (
                  <span className="ed-sel cn-depth">
                    <select
                      value={grouping.depth}
                      aria-label="Levels"
                      onChange={(e) => setGrouping({ ...grouping, depth: Number(e.target.value) as 1 | 2 })}
                    >
                      <option value={1}>1 level</option>
                      <option value={2}>2 levels</option>
                    </select>
                    <ChevronDown size={14} aria-hidden="true" />
                  </span>
                )}
              </span>
              <span className="cn-hint">Can be changed later in Settings.</span>
            </div>
          </div>

          {(test || testing) && (
            <div className="ed-preview cn-test" aria-busy={testing}>
              <div className="al-card-head">
                {!test || testing ? (
                  <span>
                    <Dot tone="idle" /> Testing…
                  </span>
                ) : test.ok ? (
                  <span>
                    <Dot tone="success" /> <b>Connected</b> · found {formatCount(test.queues)} queue
                    {test.queues === 1 ? '' : 's'} under <code>{test.prefix}:</code>
                  </span>
                ) : (
                  <span>
                    <Dot tone="danger" /> <b>Not connected</b>
                  </span>
                )}
                {test && !testing && <span>tested {Math.max(0, Math.round((now - test.testedAt) / 1000))} s ago</span>}
              </div>
              {test &&
                (test.ok ? (
                  <ul className="cn-checks">
                    <CheckRow ok label="Reached Redis" value={`${ms(test.rttMs ?? 0)} ms`} />
                    {test.problems.includes('cluster') && (
                      <CheckRow
                        ok={false}
                        label="Redis Cluster isn't supported yet"
                        value="only this node's queues are found"
                      />
                    )}
                    <CheckRow
                      ok={f.version ? !test.problems.includes('version') : undefined}
                      label={
                        <>
                          Redis {f.version ?? '—'} <span className="muted">(BullMQ needs 5.0, recommends 6.2)</span>
                        </>
                      }
                      value={f.mode}
                    />
                    <CheckRow
                      ok={f.policy ? f.policy === 'noeviction' : undefined}
                      label={
                        <>
                          Eviction policy <span className="mono">{f.policy ?? '—'}</span>
                        </>
                      }
                    />
                    <CheckRow
                      ok={f.usedMemory === undefined ? undefined : p === undefined || p <= 75}
                      label={
                        f.usedMemory === undefined
                          ? 'Memory —'
                          : p === undefined
                            ? `Memory ${bytes(f.usedMemory)} · no maxmemory`
                            : `Memory ${Math.round(p)}% of maxmemory`
                      }
                      value={p !== undefined ? `${bytes(f.usedMemory!)} of ${bytes(f.maxMemory!)}` : undefined}
                    />
                  </ul>
                ) : (
                  <ul className="cn-checks">
                    <li className="bad">
                      <X size={14} aria-hidden="true" />
                      <span>Could not reach Redis</span>
                      <span className="mono">{test.error}</span>
                    </li>
                  </ul>
                ))}
              {test?.ok && test.names.length > 0 && (
                <div className="cn-tags">
                  {test.names.map((n) => (
                    <span key={n} className="mono">
                      {n}
                    </span>
                  ))}
                  {test.queues > test.names.length && (
                    <span className="cn-more-tag">
                      +{formatCount(test.queues - test.names.length)}
                      {test.truncated ? '+' : ''} more
                    </span>
                  )}
                </div>
              )}
            </div>
          )}
          {error && (
            <div className="error" role="alert">
              {error}
            </div>
          )}
        </div>
        <footer className="ed-foot">
          <span className="faint cn-foot-note">Tested before saving</span>
          <span className="spacer" />
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="button" disabled={!url.trim() || testing} onClick={() => void runTest()}>
            <RotateCcw size={14} aria-hidden="true" />
            Test again
          </button>
          <button type="submit" className="primary" disabled={!valid || busy}>
            {editing ? 'Save' : 'Add connection'}
          </button>
        </footer>
      </form>
    </>,
    document.body
  )
}

function CheckRow({ ok, label, value }: { ok?: boolean; label: ReactNode; value?: string }) {
  return (
    <li className={ok === false ? 'warn' : undefined}>
      {ok === undefined ? (
        <CircleMinus size={14} aria-hidden="true" className="faint" />
      ) : ok ? (
        <Check size={14} aria-hidden="true" />
      ) : (
        <TriangleAlert size={14} aria-hidden="true" />
      )}
      <span>{label}</span>
      <span className="muted">{value}</span>
    </li>
  )
}

/** Removing a saved connection: what stays in Redis, what Bullship deletes, and the typed name to confirm. */
function RemoveConnectionDialog({
  c,
  onClose,
  onRemoved,
}: {
  c: ConnectionInfo
  onClose: () => void
  onRemoved: () => void
}) {
  const { data } = usePolled<AlertsResponse>(`/c/${enc(c.id)}/alerts`)
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const rules = data?.rules ?? []
  const remove = async () => {
    if (typed !== c.name) return
    setBusy(true)
    setError(undefined)
    try {
      await call(`/connections/${enc(c.id)}`, 'DELETE')
      onRemoved()
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
    }
  }
  return (
    <Dialog
      title={`Remove ${c.name}?`}
      sub={
        <>
          Bullship stops watching <code>{c.host}</code>. Redis itself is not touched.
        </>
      }
      icon={
        <span className="dl-danger">
          <Trash2 size={16} aria-hidden="true" />
        </span>
      }
      onClose={onClose}
      onSubmit={() => void remove()}
      foot={
        <>
          {error && <span className="dl-status danger-text">{error}</span>}
          <span className="spacer" />
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="dl-remove" disabled={typed !== c.name || busy}>
            Remove connection
          </button>
        </>
      }
    >
      <ul className="dl-list">
        <li>
          <Check size={14} className="dl-yes" aria-hidden="true" />
          <span>Queues, jobs and schedulers stay in Redis. Your apps and workers keep running.</span>
        </li>
        {rules.length > 0 && (
          <li>
            <X size={14} className="dl-no" aria-hidden="true" />
            <span>
              <b>
                {rules.length} alert rule{rules.length === 1 ? '' : 's'}
              </b>{' '}
              {rules.length === 1 ? 'that watches' : 'that watch'} {c.name}'s queues {rules.length === 1 ? 'is' : 'are'}{' '}
              deleted:{' '}
              {rules.slice(0, 4).map((r, i) => (
                <span key={r.id}>
                  {i > 0 && ', '}
                  <code>{r.name}</code>
                </span>
              ))}
              {rules.length > 4 ? ` and ${rules.length - 4} more` : ''}.
            </span>
          </li>
        )}
        <li>
          <X size={14} className="dl-no" aria-hidden="true" />
          <span>
            Its grouping settings and saved URL are deleted. Links to {c.name} stop working. You can add it again later
            with the same URL.
          </span>
        </li>
      </ul>
      <Field
        label={
          <>
            Type <code>{c.name}</code> to confirm
          </>
        }
      >
        <InputBox mono bad={typed !== '' && !c.name.startsWith(typed)}>
          <input
            value={typed}
            placeholder={c.name}
            spellCheck={false}
            autoComplete="off"
            autoFocus
            aria-label="Connection name"
            onChange={(e) => setTyped(e.target.value)}
          />
        </InputBox>
      </Field>
    </Dialog>
  )
}
