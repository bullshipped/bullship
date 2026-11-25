// Settings: queue grouping, saved per connection on the server, and Users for admins. Other
// sections are added when they are built, not shown as dead links.
import { useEffect, useState, type ReactNode } from 'react'
import { assignGroups, GROUP_SEPS, groupKey, type GroupingSettings } from '@bullship/shared'
import { api, formatCount, usePolled } from './api.ts'
import { useMe } from './auth.tsx'
import { UsersSection } from './UsersSection.tsx'
import { DestinationsSection } from './AlertsPage.tsx'
import { Frame } from './components.tsx'
import { homeHref, settingsHref } from './router.ts'

const enc = encodeURIComponent
const SECTIONS = [
  { id: 'grouping', label: 'Queue grouping' },
  { id: 'alerts', label: 'Alert destinations' },
]
const CHIPS = 14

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
  const sections = auth && user?.role === 'admin' ? [...SECTIONS, { id: 'users', label: 'Users' }] : SECTIONS
  const current = sections.find((s) => s.id === section) ?? sections[0]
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
      <div className="page settings">
        <h1>Settings</h1>
        <div className="settings-grid">
          <nav className="subnav" aria-label="Settings sections">
            {sections.map((s) => (
              <a key={s.id} href={settingsHref(conn, s.id)} aria-current={s.id === current.id ? 'page' : undefined}>
                {s.label}
              </a>
            ))}
          </nav>
          {current.id === 'users' ? (
            <UsersSection />
          ) : current.id === 'alerts' ? (
            <DestinationsSection />
          ) : (
            <GroupingSection conn={conn} connName={connName} locked={locked} />
          )}
        </div>
      </div>
    </Frame>
  )
}

/** Grouping is part of the connection's config; `locked` says why it can't be changed here. */
function GroupingSection({ conn, connName, locked }: { conn: string; connName: string; locked?: string }) {
  const { data: saved, reload } = usePolled<GroupingSettings>(`/c/${enc(conn)}/settings/grouping`)
  const { data: names } = usePolled<{ names: string[]; truncated: boolean }>(`/c/${enc(conn)}/queue-names`)
  const [draft, setDraft] = useState<GroupingSettings>()
  const [toast, setToast] = useState<ReactNode>()
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (saved && !draft) setDraft(saved)
  }, [saved])
  useEffect(() => {
    if (!toast) return
    const t = setTimeout(() => setToast(undefined), 4000)
    return () => clearTimeout(t)
  }, [toast])

  const g = draft ?? saved
  const changed = !!g && !!saved && (g.on !== saved.on || g.sep !== saved.sep || g.depth !== saved.depth)
  const set = (patch: Partial<GroupingSettings>) => setDraft((d) => (d ?? saved) && { ...(d ?? saved)!, ...patch })
  const save = async () => {
    if (!g) return
    setBusy(true)
    setError(undefined)
    try {
      const res = await api<GroupingSettings>(`/c/${enc(conn)}/settings/grouping`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(g),
      })
      setDraft(res)
      reload()
      setToast(
        res.on ? (
          <>
            Saved. The Queues page now groups at <span className="mono">{res.sep}</span>.
          </>
        ) : (
          'Saved. The Queues page now shows one flat list.'
        )
      )
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="card settings-card" aria-labelledby="grouping-title">
      <div className="settings-body">
        <h2 id="grouping-title">Queue grouping</h2>
        <p className="settings-lede">
          The Queues page groups queues by the start of their name, so <span className="mono">billing.acme</span> and{' '}
          <span className="mono">billing.globex</span> sit under <span className="mono">billing</span>. This applies to
          the <b>{connName}</b> connection.
        </p>
        <div className="setting">
          <div>
            <div className="setting-label" id="grp-on">
              Group queues
            </div>
            <div className="setting-help">Off shows one flat list.</div>
          </div>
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
        </div>
        <div className={g && !g.on ? 'setting off' : 'setting'}>
          <div>
            <div className="setting-label" id="grp-sep">
              Split names at
            </div>
            <div className="setting-help">The character between the group and the rest of the name.</div>
          </div>
          <div className="seg mono" role="group" aria-labelledby="grp-sep">
            {GROUP_SEPS.map((sep) => (
              <button
                key={sep}
                type="button"
                aria-pressed={g?.sep === sep}
                aria-label={SEP_NAME[sep]}
                disabled={!g?.on || !!locked}
                onClick={() => set({ sep })}
              >
                {sep}
              </button>
            ))}
          </div>
        </div>
        <div className={g && !g.on ? 'setting off' : 'setting'}>
          <div>
            <div className="setting-label" id="grp-depth">
              Group by
            </div>
            <div className="setting-help">
              Two parts turns <span className="mono">eu.billing.acme</span> into{' '}
              <span className="mono">eu.billing</span>.
            </div>
          </div>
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
              First two parts
            </button>
          </div>
        </div>
        {g && names && <Preview g={g} names={names.names} />}
      </div>
      <footer className="settings-foot">
        <span className="caption">
          {error ? (
            <span className="danger-text">{error}</span>
          ) : (
            (locked ?? 'Queues that don\u2019t contain the separator, and groups of one, go in Other.')
          )}
        </span>
        {!locked && (
          <button type="button" className="primary" disabled={!changed || busy} onClick={save}>
            Save
          </button>
        )}
      </footer>
      {toast && (
        <div className="toast" role="status">
          {toast}
        </div>
      )}
    </section>
  )
}

const SEP_NAME: Record<string, string> = { '.': 'Dot', ':': 'Colon', '-': 'Hyphen', _: 'Underscore', '/': 'Slash' }

/** What the Queues page would show with these settings, from the same grouping code the server uses. */
function Preview({ g, names }: { g: GroupingSettings; names: string[] }) {
  if (!g.on) {
    return (
      <div className="preview">
        <div className="preview-top">
          <span>
            <b>Grouping off.</b> {formatCount(names.length)} queues in one flat list.
          </span>
        </div>
      </div>
    )
  }
  const { sizes } = assignGroups(names, g)
  const groups = [...sizes].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  const grouped = groups.reduce((n, [, c]) => n + c, 0)
  const other = names.length - grouped
  const example =
    names.find((n) => groupKey(n, g) !== null && sizes.has(groupKey(n, g)!)) ??
    (g.depth === 2 ? 'eu.billing.acme' : 'billing.acme').replaceAll('.', g.sep)
  const exampleKey = groupKey(example, g)
  return (
    <div className="preview">
      <div className="preview-top">
        <span>
          {groups.length ? (
            <>
              <b>
                {formatCount(groups.length)} group{groups.length === 1 ? '' : 's'}
              </b>{' '}
              from {formatCount(names.length)} queues{other ? `, ${formatCount(other)} in Other` : ''}
            </>
          ) : (
            <>
              <b>No groups.</b> No queue name contains <span className="mono">{g.sep}</span>
              {g.depth === 2 ? ' twice' : ''}
            </>
          )}
        </span>
        <span className="caption">
          Example:{' '}
          <span className="mono">
            {exampleKey ? (
              <>
                <mark>{exampleKey}</mark>
                {example.slice(exampleKey.length)}
              </>
            ) : (
              example
            )}
          </span>
        </span>
      </div>
      {(groups.length > 0 || other > 0) && (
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
        </div>
      )}
    </div>
  )
}
