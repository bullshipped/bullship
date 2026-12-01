// Settings, in sections: General (this server and your display preferences), Members (admins),
// Redaction, Alert destinations, Queue grouping for the current connection, and Your account. Each section is
// a card of rows: the label and help on the left, the control on the right.
import {
  Bell,
  EyeOff,
  Check,
  History,
  KeyRound,
  Pencil,
  Plus,
  Send,
  Server,
  Settings,
  Trash2,
  User,
  Users,
  Layers,
} from 'lucide-react'
import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import {
  assignGroups,
  GROUP_SEPS,
  GROUP_SEP_NAME,
  groupKey,
  type Destination,
  type DestinationKind,
  type GeneralSettings,
  type GroupingSettings,
  type Provider,
} from '@bullship/shared'
import { api, formatAgo, formatCount, usePolled } from './api.ts'
import { browserOf, ChangePasswordDialog, CONNECT_FROM, reloadMe, useDenied, useMe, useSessions } from './auth.tsx'
import { GitHubMark, GoogleMark, PROVIDER_NAMES, providerError } from './SignInPage.tsx'
import { UsersSection } from './UsersSection.tsx'
import { ActivitySection } from './ActivitySection.tsx'
import { RedactionSection } from './RedactionSection.tsx'
import { TokensSection } from './TokensSection.tsx'
import { DEST_ICON } from './AlertsPage.tsx'
import { DestinationDialog } from './DestinationDialog.tsx'
import { Frame, RowMenu, useConfirm, useFlash, useHold } from './components.tsx'
import { homeHref, settingsHref } from './router.ts'
import { localZone, setTheme, setTimes, usePrefs, wall } from './prefs.ts'

const enc = encodeURIComponent
const CHIPS = 14
const call = <T,>(path: string, method: string, body?: unknown) =>
  api<T>(path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })

export function SettingsPage({
  conn,
  connName,
  section,
  locked,
}: {
  conn: string
  connName: string
  section: string
  locked?: string
}) {
  const { auth, user } = useMe()
  const admin = auth && user?.role === 'admin'
  const { data: people } = usePolled<{ users: unknown[] }>(admin ? USERS_PATH : null, 10_000)
  const { data: dests } = usePolled<Destination[]>('/destinations', 10_000)
  const groups: Array<{ label: string; items: Array<{ id: string; label: string; icon: ReactNode; count?: number }> }> =
    [
      {
        label: 'Bullship',
        items: [
          { id: 'general', label: 'General', icon: <Settings size={14} aria-hidden="true" /> },
          ...(admin
            ? [
                {
                  id: 'members',
                  label: 'Members',
                  icon: <Users size={14} aria-hidden="true" />,
                  count: people?.users.length,
                },
                { id: 'activity', label: 'Activity', icon: <History size={14} aria-hidden="true" /> },
              ]
            : []),
          { id: 'redaction', label: 'Redaction', icon: <EyeOff size={14} aria-hidden="true" /> },
          {
            id: 'destinations',
            label: 'Alert destinations',
            icon: <Bell size={14} aria-hidden="true" />,
            count: dests?.length,
          },
        ],
      },
      {
        label: `Connection · ${connName}`,
        items: [{ id: 'grouping', label: 'Queue grouping', icon: <Layers size={14} aria-hidden="true" /> }],
      },
      ...(auth
        ? [
            {
              label: 'You',
              items: [
                { id: 'account', label: 'Your account', icon: <User size={14} aria-hidden="true" /> },
                { id: 'tokens', label: 'API tokens', icon: <KeyRound size={14} aria-hidden="true" /> },
              ],
            },
          ]
        : []),
    ]
  const ids = groups.flatMap((g) => g.items.map((i) => i.id))
  const current = ids.includes(section) ? section : 'general'

  return (
    <Frame
      crumbs={[
        <a key="c" href={homeHref(conn)}>
          {connName}
        </a>,
        <span key="s" className="here">
          Settings
        </span>,
      ]}
    >
      <div className="page st-page">
        <header className="gs-head">
          <h1>Settings</h1>
          <span className="muted">
            For this Bullship and the <b>{connName}</b> connection
          </span>
        </header>
        <div className="st-grid">
          <nav className="st-nav" aria-label="Settings sections">
            {groups.map((g) => (
              <div key={g.label} className="st-group">
                <div className="st-group-label">{g.label}</div>
                {g.items.map((s) => (
                  <a key={s.id} href={settingsHref(conn, s.id)} aria-current={s.id === current ? 'page' : undefined}>
                    {s.icon}
                    <span>{s.label}</span>
                    {s.count !== undefined && <span className="st-count">{s.count}</span>}
                  </a>
                ))}
              </div>
            ))}
          </nav>
          <div className="st-main">
            {current === 'members' ? (
              <UsersSection />
            ) : current === 'activity' ? (
              <ActivitySection />
            ) : current === 'redaction' ? (
              <RedactionSection />
            ) : current === 'destinations' ? (
              <DestinationsSection />
            ) : current === 'grouping' ? (
              <GroupingSection conn={conn} connName={connName} locked={locked} />
            ) : current === 'tokens' ? (
              <TokensSection />
            ) : current === 'account' ? (
              <AccountSection />
            ) : (
              <GeneralSection />
            )}
          </div>
        </div>
      </div>
    </Frame>
  )
}

export const USERS_PATH = '/auth/admin/list-users?limit=200&sortBy=createdAt&sortDirection=asc'

export function SectionHead({ title, tag, children }: { title: string; tag?: string; children?: ReactNode }) {
  return (
    <header className="st-head">
      <h2>
        {title}
        {tag && <span className="st-tag">{tag}</span>}
      </h2>
      {children && <p>{children}</p>}
    </header>
  )
}

export function Row({
  label,
  help,
  off,
  children,
}: {
  label: ReactNode
  help?: ReactNode
  off?: boolean
  children?: ReactNode
}) {
  return (
    <div className={off ? 'st-row off' : 'st-row'}>
      <div>
        <div className="st-label">{label}</div>
        {help && <div className="st-help">{help}</div>}
      </div>
      <div className="st-ctl">{children}</div>
    </div>
  )
}

function EnvTag({ name }: { name: string }) {
  return (
    <span className="st-env" title="Set in the environment; change it there and restart">
      <Server size={12} aria-hidden="true" />
      {name}
    </span>
  )
}

export function Saved({ note }: { note?: string }) {
  if (!note) return null
  return (
    <span className="st-saved" role="status">
      <Check size={14} aria-hidden="true" />
      {note}
    </span>
  )
}

function Seg<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string
  value: T
  options: Array<[T, string]>
  onChange: (v: T) => void
}) {
  return (
    <div className="seg" role="group" aria-label={label}>
      {options.map(([v, text]) => (
        <button key={v} type="button" aria-pressed={value === v} onClick={() => onChange(v)}>
          {text}
        </button>
      ))}
    </div>
  )
}

function GeneralSection() {
  const { theme, times } = usePrefs()
  const { data: s } = usePolled<GeneralSettings>('/settings')
  const hold = useHold(!!s)
  return (
    <section className="st-section" aria-label="General" hidden={hold}>
      <SectionHead title="General">
        How this Bullship server is set up. Values from environment variables are read-only here.
      </SectionHead>
      <div className="st-rows">
        <Row label="Theme" help="Just for you, on this browser.">
          <Seg
            label="Theme"
            value={theme}
            onChange={setTheme}
            options={[
              ['system', 'System'],
              ['light', 'Light'],
              ['dark', 'Dark'],
            ]}
          />
        </Row>
        <Row label="Times" help="How job and event times show across the app, on this browser.">
          <Seg
            label="Times"
            value={times}
            onChange={setTimes}
            options={[
              ['local', `Local (${localZone()})`],
              ['utc', 'UTC'],
            ]}
          />
        </Row>
        <Row label="Base URL" help="Used in links Bullship sends to Slack and PagerDuty.">
          {s &&
            (s.url ? (
              <span>
                <span className="mono">{s.url}</span>
                {s.source === 'visit' && <span className="muted"> · from the last visit</span>}
              </span>
            ) : (
              <span className="cn-amber">Not set: alerts go out without a link</span>
            ))}
          <EnvTag name="BULLSHIP_URL" />
        </Row>
        <Row label="Encryption" help="Saved Redis URLs and destination keys are encrypted at rest.">
          {s &&
            (s.encrypted ? (
              <span className="st-ok">
                <Check size={14} aria-hidden="true" />
                On
              </span>
            ) : (
              <span className="cn-amber">Off: saved URLs are stored unencrypted</span>
            ))}
          <EnvTag name="BULLSHIP_SECRET_KEY" />
        </Row>
        <Row label="Connections in the app" help="Whether admins can add and remove connections here.">
          {s && <span className="muted">{s.connectionsEditable ? 'Allowed' : 'Locked'}</span>}
          <EnvTag name="BULLSHIP_CONNECTIONS_EDITABLE" />
        </Row>
        <Row label="Data" help="Users, alert rules and history, and saved connections. Back this folder up.">
          {s && <span className="mono">{s.dataDir}</span>}
          <EnvTag name="BULLSHIP_DATA_DIR" />
        </Row>
      </div>
      {s && (
        <div className="st-bar">
          <span>
            Bullship <b>{s.version}</b> · BullMQ <b>{s.bullmqVersion}</b> client
          </span>
        </div>
      )}
    </section>
  )
}

const KIND_LABEL: Record<DestinationKind, string> = {
  slack: 'Slack',
  pagerduty: 'PagerDuty',
  email: 'Email',
  webhook: 'Webhook',
}
const PLACEHOLDER: Record<DestinationKind, { target: string; label?: string }> = {
  slack: { target: 'https://hooks.slack.com/services/…', label: '#ops-alerts' },
  pagerduty: { target: 'Integration key (Events API v2)', label: 'Name (optional)' },
  email: { target: 'oncall@example.com', label: 'Name (optional)' },
  webhook: { target: 'https://ops.example.com/hooks/bullship', label: 'Name (optional)' },
}

/** Where alert rules send, on every connection. Admins add, edit, test and remove them. */
function DestinationsSection() {
  const { data, reload } = usePolled<Destination[]>('/destinations')
  const { data: general } = usePolled<GeneralSettings>('/settings')
  const hold = useHold(!!data && !!general)
  const denied = useDenied('admin')
  const [editing, setEditing] = useState<string>()
  const [adding, setAdding] = useState(false)
  const [error, setError] = useState<string>()
  const [dialog, ask] = useConfirm()
  const remove = async (d: Destination) => {
    const ok = await ask({
      title: `Remove ${d.label}?`,
      body: <p>Rules that send here stop sending to it. Rules with no other destination send nowhere.</p>,
      confirmLabel: 'Remove',
      danger: true,
    })
    if (!ok) return
    await call(`/destinations/${enc(d.id)}`, 'DELETE').catch((e: Error) => setError(e.message))
    reload()
  }
  const done = () => {
    setEditing(undefined)
    reload()
  }

  return (
    <section className="st-section" aria-label="Alert destinations" hidden={hold}>
      <SectionHead title="Alert destinations">
        Where alert rules send, on every connection. URLs and keys stay on Bullship's server
        {general?.encrypted ? ', encrypted with BULLSHIP_SECRET_KEY' : ''}.
      </SectionHead>
      {error && (
        <div className="error" role="alert">
          {error}
        </div>
      )}
      <div className="st-rows">
        {data?.map((d) =>
          editing === d.id ? (
            <DestinationForm key={d.id} dest={d} onCancel={() => setEditing(undefined)} onDone={done} />
          ) : (
            <DestinationRow
              key={d.id}
              d={d}
              admin={!denied}
              onEdit={() => setEditing(d.id)}
              onRemove={() => void remove(d)}
            />
          )
        )}
        {data && !data.length && (
          <div className="st-row">
            <div className="st-help">None yet. Add one so alert rules have somewhere to send.</div>
          </div>
        )}
      </div>
      <div className="st-bar">
        <span>Slack, PagerDuty and webhooks. Email needs an SMTP server, which Bullship doesn't support yet.</span>
        {denied ? (
          <span className="faint">Only admins add destinations.</span>
        ) : (
          <button type="button" className="primary" onClick={() => setAdding(true)}>
            <Plus size={14} aria-hidden="true" />
            Add destination
          </button>
        )}
      </div>
      {adding && (
        <DestinationDialog
          onClose={() => setAdding(false)}
          onAdded={() => {
            setAdding(false)
            reload()
          }}
        />
      )}
      {dialog}
    </section>
  )
}

function DestinationRow({
  d,
  admin,
  onEdit,
  onRemove,
}: {
  d: Destination
  admin: boolean
  onEdit: () => void
  onRemove: () => void
}) {
  const Icon = DEST_ICON[d.kind]
  const [note, flash] = useFlash(4000)
  const [failed, setFailed] = useState<string>()
  const [busy, setBusy] = useState(false)
  const test = async () => {
    setBusy(true)
    setFailed(undefined)
    try {
      const r = await call<{ sent: string[]; failed: Array<{ error: string }> }>(
        `/destinations/${enc(d.id)}/test`,
        'POST'
      )
      if (r.failed.length) setFailed(r.failed[0]!.error)
      else flash('Sent')
    } catch (e) {
      setFailed((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="st-row st-dest">
      <span className="st-tile" title={KIND_LABEL[d.kind]}>
        <Icon size={16} aria-hidden="true" />
      </span>
      <div className="st-dest-text">
        <div className="st-label">{d.label}</div>
        <div className="mono st-dest-target truncate">{d.masked ?? KIND_LABEL[d.kind]}</div>
      </div>
      <div className="st-ctl">
        {failed && (
          <span className="danger-text st-fail" title={failed}>
            {failed}
          </span>
        )}
        <Saved note={note} />
        <span className="muted st-uses">
          {d.rules ? `Used by ${formatCount(d.rules)} rule${d.rules === 1 ? '' : 's'}` : 'Not used yet'}
        </span>
        {admin && (
          <>
            <button type="button" disabled={busy} onClick={() => void test()}>
              <Send size={14} aria-hidden="true" />
              Send test
            </button>
            <RowMenu
              label={`More for ${d.label}`}
              items={[
                { label: 'Edit', icon: <Pencil size={14} aria-hidden="true" />, onClick: onEdit },
                { label: 'Remove', icon: <Trash2 size={14} aria-hidden="true" />, danger: true, onClick: onRemove },
              ]}
            />
          </>
        )}
      </div>
    </div>
  )
}

/** Edits a destination in place: a blank target keeps the saved one, which is never sent back. */
function DestinationForm({ dest, onCancel, onDone }: { dest: Destination; onCancel: () => void; onDone: () => void }) {
  const [kind, setKind] = useState<DestinationKind>(dest?.kind ?? 'slack')
  const [label, setLabel] = useState(dest?.label ?? '')
  const [target, setTarget] = useState('')
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(undefined)
    try {
      if (dest)
        await call(`/destinations/${enc(dest.id)}`, 'PUT', {
          label: label.trim(),
          ...(target.trim() && { target: target.trim() }),
        })
      else await call('/destinations', 'POST', { kind, label: label.trim(), target: target.trim() })
      onDone()
    } catch (err) {
      setError((err as Error).message)
      setBusy(false)
    }
  }
  return (
    <form
      className="st-row st-destform"
      onSubmit={(e) => void submit(e)}
      onKeyDown={(e) => e.key === 'Escape' && onCancel()}
    >
      <div className="st-destfields">
        <select
          value={kind}
          disabled={!!dest}
          onChange={(e) => setKind(e.target.value as DestinationKind)}
          aria-label="Kind"
        >
          {(Object.keys(KIND_LABEL) as DestinationKind[]).map((k) => (
            <option key={k} value={k}>
              {KIND_LABEL[k]}
            </option>
          ))}
        </select>
        <input
          value={label}
          placeholder={PLACEHOLDER[kind].label}
          onChange={(e) => setLabel(e.target.value)}
          aria-label="Name"
        />
        <input
          className="mono grow"
          autoFocus
          value={target}
          placeholder={dest ? `${dest.masked ?? ''} (leave blank to keep)` : PLACEHOLDER[kind].target}
          onChange={(e) => setTarget(e.target.value)}
          aria-label="Target"
        />
      </div>
      <div className="st-ctl">
        {error && <span className="danger-text st-fail">{error}</span>}
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="primary" disabled={busy || (!dest && !target.trim())}>
          {dest ? 'Save' : 'Add'}
        </button>
      </div>
    </form>
  )
}

/** Grouping is part of the connection's config; `locked` says why it can't be changed here. */
function GroupingSection({ conn, connName, locked }: { conn: string; connName: string; locked?: string }) {
  const { data: saved, reload } = usePolled<GroupingSettings>(`/c/${enc(conn)}/settings/grouping`)
  const { data: names } = usePolled<{ names: string[]; truncated: boolean }>(`/c/${enc(conn)}/queue-names`)
  const hold = useHold(!!saved && !!names)
  const [draft, setDraft] = useState<GroupingSettings>()
  const [note, flash] = useFlash()
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (saved && !draft) setDraft(saved)
  }, [saved])

  const g = draft ?? saved
  const changed = !!g && !!saved && (g.on !== saved.on || g.sep !== saved.sep || g.depth !== saved.depth)
  const set = (patch: Partial<GroupingSettings>) => setDraft((d) => (d ?? saved) && { ...(d ?? saved)!, ...patch })
  const save = async () => {
    if (!g) return
    setBusy(true)
    setError(undefined)
    try {
      setDraft(await call<GroupingSettings>(`/c/${enc(conn)}/settings/grouping`, 'PUT', g))
      reload()
      flash('Saved')
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const off = !!g && !g.on

  return (
    <section className="st-section" aria-label="Queue grouping" hidden={hold}>
      <SectionHead title="Queue grouping" tag={connName}>
        The Queues page groups queues by the start of their name, so <span className="mono">billing.acme</span> and{' '}
        <span className="mono">billing.globex</span> sit under <span className="mono">billing</span>.
      </SectionHead>
      <div className="st-rows">
        <Row label={<span id="grp-on">Group queues</span>} help="Off shows one flat list.">
          <button
            type="button"
            role="switch"
            className="switch"
            aria-checked={g?.on ?? false}
            aria-labelledby="grp-on"
            disabled={!g || !!locked}
            onClick={() => set({ on: !g!.on })}
          >
            <span />
          </button>
        </Row>
        <Row
          off={off}
          label={<span id="grp-sep">Split names at</span>}
          help={
            saved?.auto && !changed
              ? 'Detected from your queue names. Pick one and save to keep it.'
              : 'The character between the group and the rest of the name.'
          }
        >
          <div className="seg mono" role="group" aria-labelledby="grp-sep">
            {GROUP_SEPS.map((sep) => (
              <button
                key={sep}
                type="button"
                aria-pressed={g?.sep === sep}
                aria-label={GROUP_SEP_NAME[sep]}
                disabled={!g?.on || !!locked}
                onClick={() => set({ sep })}
              >
                {sep}
              </button>
            ))}
          </div>
        </Row>
        <Row
          off={off}
          label={<span id="grp-depth">Group by</span>}
          help={
            <>
              Two parts turns <span className="mono">eu.billing.acme</span> into{' '}
              <span className="mono">eu.billing</span>.
            </>
          }
        >
          <div className="seg" role="group" aria-labelledby="grp-depth">
            <button
              type="button"
              aria-pressed={g?.depth === 1}
              disabled={!g?.on || !!locked}
              onClick={() => set({ depth: 1 })}
            >
              First part
            </button>
            <button
              type="button"
              aria-pressed={g?.depth === 2}
              disabled={!g?.on || !!locked}
              onClick={() => set({ depth: 2 })}
            >
              First two
            </button>
          </div>
        </Row>
        {g && names && (
          <div className="st-row full">
            <Preview g={g} names={names.names} />
          </div>
        )}
      </div>
      <div className="st-bar">
        <span>
          {error ? (
            <span className="danger-text">{error}</span>
          ) : locked ? (
            locked
          ) : (
            <>
              Only for <b>{connName}</b>. Each connection has its own grouping; env connections take it from{' '}
              <code>_GROUP_SEP</code>.
            </>
          )}
        </span>
        {!locked && (
          <span className="st-ctl">
            <Saved note={note} />
            <button type="button" className="primary" disabled={!changed || busy} onClick={() => void save()}>
              Save
            </button>
          </span>
        )}
      </div>
    </section>
  )
}

/** What the Queues page would show with these settings, from the same grouping code the server uses. */
function Preview({ g, names }: { g: GroupingSettings; names: string[] }) {
  if (!g.on) {
    return (
      <div className="st-preview">
        <div className="st-preview-top">
          <span>
            <b>Grouping off.</b> {formatCount(names.length)} queues in one flat list.
          </span>
          <span className="faint">Preview</span>
        </div>
      </div>
    )
  }
  const { sizes } = assignGroups(names, g)
  const groups = [...sizes].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  const other = names.length - groups.reduce((n, [, c]) => n + c, 0)
  return (
    <div className="st-preview">
      <div className="st-preview-top">
        <span>
          <b>
            {groups.length ? `${formatCount(groups.length)} group${groups.length === 1 ? '' : 's'}` : 'No groups yet'}
          </b>{' '}
          from {formatCount(names.length)} queues{other ? `, ${formatCount(other)} in Other` : ''}
        </span>
        <span className="faint">Preview</span>
      </div>
      <div className="chips">
        {groups.slice(0, CHIPS).map(([key, count]) => (
          <span key={key} className="chip">
            <span className="mono">{key}</span> <span className="muted">{formatCount(count)}</span>
          </span>
        ))}
        {groups.length > CHIPS && <span className="caption">and {formatCount(groups.length - CHIPS)} more</span>}
        {other > 0 && (
          <span className="chip">
            Other <span className="muted">{formatCount(other)}</span>
          </span>
        )}
        {!groups.length && (
          <span className="caption">
            No queue name contains <span className="mono">{g.sep}</span>
            {g.depth === 2 ? ' twice' : ''} with a prefix shared by two queues. Prefixes with one queue go in Other.
          </span>
        )}
        {groups.length > 0 && groups.length <= CHIPS && names.some((n) => groupKey(n, g) === null) && (
          <span className="caption">Names without the separator go in Other.</span>
        )}
      </div>
    </div>
  )
}

const shortDate = (ms: number) =>
  wall(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })

/** The signed-in person's own name, email, password and sessions, through Better Auth. */
function AccountSection() {
  const { user, providers = [] } = useMe()
  const { data: account, reload: reloadAccount } = usePolled<{
    hasPassword: boolean
    passwordChangedAt: number | null
    connected: Array<{ provider: Provider; email: string | null }>
  }>('/account')
  const hold = useHold(!!account)
  const { loaded, others, reload: reloadSessions } = useSessions()
  const [changing, setChanging] = useState(false)
  const [pwNote, flashPw] = useFlash(5000)
  const [sessNote, flashSess] = useFlash()
  const [error, setError] = useState<string>()
  // Back from Connect, which left from here: ?connected=<p>, or ?connect=1&via=<p>&error=<code>.
  const [returned] = useState(() => {
    const params = new URLSearchParams(location.search)
    const provider = (params.get('connected') ?? params.get('via')) as Provider | null
    if (!provider || !providers.includes(provider)) return undefined
    return params.has('connected') ? { provider } : { provider, error: providerError(location.search) }
  })
  useEffect(() => {
    if (location.search) history.replaceState(null, '', location.pathname + location.hash)
  }, [])
  if (!user) return null

  const sessionText = !loaded
    ? '…'
    : others.length === 0
      ? 'Only this browser is signed in.'
      : `${formatCount(others.length + 1)} browsers signed in: this one, and ${others
          .slice(0, 2)
          .map((s) => `${browserOf(s.userAgent)} ${formatAgo(Date.parse(s.updatedAt))}`)
          .join(', ')}${others.length > 2 ? ` and ${formatCount(others.length - 2)} more` : ''}.`
  const signOutOthers = async () => {
    setError(undefined)
    try {
      await call('/auth/revoke-other-sessions', 'POST', {})
      reloadSessions()
      flashSess('Signed out')
    } catch (e) {
      setError((e as Error).message)
    }
  }

  return (
    <section className="st-section" aria-label="Your account" hidden={hold}>
      <SectionHead title="Your account">
        Signed in as <b>{user.email}</b>, {user.role}.
      </SectionHead>
      {error && (
        <div className="error" role="alert">
          {error}
        </div>
      )}
      <div className="st-rows">
        <Row label="Name" help={`Shown next to your actions, like “Muted by ${user.name || 'you'}”.`}>
          <InlineField
            key={`n-${user.name}`}
            label="Name"
            initial={user.name}
            save={(name) => call('/auth/update-user', 'POST', { name })}
          />
        </Row>
        <Row label="Email" help="What you sign in with.">
          <InlineField
            key={`e-${user.email}`}
            label="Email"
            type="email"
            initial={user.email}
            save={(newEmail) => call('/auth/change-email', 'POST', { newEmail })}
          />
        </Row>
        <Row
          label="Password"
          help={
            account?.hasPassword === false
              ? 'You sign in with Google or GitHub. Set a password to sign in with it too.'
              : account?.passwordChangedAt
                ? `Last changed ${shortDate(account.passwordChangedAt)}.`
                : 'At least 8 characters.'
          }
        >
          <Saved note={pwNote} />
          <button type="button" onClick={() => setChanging(true)}>
            {account?.hasPassword === false ? 'Set a password' : 'Change password'}
          </button>
        </Row>
        {providers.map((p) => (
          <ProviderRow
            key={p}
            provider={p}
            connected={account?.connected.find((c) => c.provider === p)}
            loaded={!!account}
            returned={returned?.provider === p ? returned : undefined}
            onChange={reloadAccount}
          />
        ))}
        <Row label="Sessions" help={sessionText}>
          <Saved note={sessNote} />
          <button type="button" disabled={!others.length} onClick={() => void signOutOthers()}>
            Sign out other sessions
          </button>
        </Row>
      </div>
      {changing && (
        <ChangePasswordDialog
          onClose={() => setChanging(false)}
          onChanged={() => {
            setChanging(false)
            reloadAccount()
            reloadSessions()
            flashPw('Saved')
          }}
        />
      )}
    </section>
  )
}

/**
 * Google or GitHub: which account of theirs signs this person in, with Connect or Disconnect.
 * Connecting is the only way one joins a Bullship account, never a matching email.
 */
function ProviderRow({
  provider,
  connected,
  loaded,
  returned,
  onChange,
}: {
  provider: Provider
  connected?: { email: string | null }
  loaded: boolean
  returned?: { error?: string }
  onChange: () => void
}) {
  const name = PROVIDER_NAMES[provider]
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(returned?.error)
  const [note, flash] = useFlash(5000)
  useEffect(() => {
    if (returned && !returned.error) flash('Connected')
  }, [])
  const act = async () => {
    setBusy(true)
    setError(undefined)
    try {
      if (connected) {
        await call('/auth/unlink-account', 'POST', { providerId: provider })
        onChange()
        flash('Disconnected')
        setBusy(false)
      } else {
        const { url } = await call<{ url: string }>('/auth/link-social', 'POST', { provider })
        sessionStorage.setItem(CONNECT_FROM, location.hash)
        location.assign(url)
      }
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
    }
  }
  return (
    <Row
      label={
        <span className="st-provider">
          {provider === 'google' ? <GoogleMark /> : <GitHubMark />}
          {name}
        </span>
      }
      help={
        <>
          {!loaded
            ? '\u00a0'
            : connected
              ? connected.email
                ? `Connected as ${connected.email}. You can sign in with it.`
                : 'Connected. You can sign in with it.'
              : `Not connected. Connect your ${name} account to sign in to Bullship with it.`}
          {error && (
            <span className="danger-text" role="alert">
              <br />
              {error}
            </span>
          )}
        </>
      }
    >
      <Saved note={note} />
      <button type="button" disabled={!loaded || busy} onClick={() => void act()}>
        {busy ? (connected ? 'Disconnecting…' : 'Opening…') : connected ? 'Disconnect' : 'Connect'}
      </button>
    </Row>
  )
}

/** An input that saves on Enter or with the Save button that appears once it differs. */
function InlineField({
  label,
  initial,
  type = 'text',
  save,
}: {
  label: string
  initial: string
  type?: string
  save: (value: string) => Promise<unknown>
}) {
  const [value, setValue] = useState(initial)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [note, flash] = useFlash()
  const changed = value.trim() !== initial && value.trim() !== ''
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (!changed) return
    setBusy(true)
    setError(undefined)
    try {
      await save(value.trim())
      flash('Saved')
      reloadMe()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <form className="st-inline" onSubmit={(e) => void submit(e)}>
      {error && <span className="danger-text st-fail">{error}</span>}
      <Saved note={note} />
      {changed && (
        <button type="submit" className="primary" disabled={busy}>
          Save
        </button>
      )}
      <input type={type} aria-label={label} value={value} onChange={(e) => setValue(e.target.value)} />
    </form>
  )
}
