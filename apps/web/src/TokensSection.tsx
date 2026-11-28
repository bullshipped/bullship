// Settings › API tokens: tokens for scripts, CI and MCP clients. Everyone makes their own, at
// most their own role; admins also see everyone's and make service tokens for this Bullship.
// The secret shows once, with the MCP config to paste into Claude, Cursor or Codex.
import { Check, Copy, KeyRound, Trash2 } from 'lucide-react'
import { useState } from 'react'
import {
  atLeast,
  TOKEN_EXPIRY_DAYS,
  TOKEN_ROLES,
  type ApiTokenInfo,
  type ApiTokensResponse,
  type CreatedApiToken,
  type GeneralSettings,
  type TokenRole,
} from '@bullship/shared'
import { api, formatAgo, usePolled } from './api.ts'
import { useMe } from './auth.tsx'
import { RowMenu, useConfirm, useFlash, useHold } from './components.tsx'
import { Dialog, Field, InputBox } from './Dialog.tsx'
import { Saved, SectionHead } from './SettingsPage.tsx'
import { wall } from './prefs.ts'

const ROLE_HELP: Record<TokenRole, string> = {
  viewer: 'Reads queues, jobs, errors, workers and alerts.',
  operator: 'Also retries and promotes jobs, and pauses and resumes queues.',
}
const label = (r: string) => r.charAt(0).toUpperCase() + r.slice(1)
const days = (d: number | null) => (d === null ? 'Never' : d === 365 ? '1 year' : `${d} days`)
const shortDay = (ms: number) =>
  wall(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })

export function TokensSection() {
  const { user } = useMe()
  const admin = atLeast(user?.role, 'admin')
  const { data, reload } = usePolled<ApiTokensResponse>('/tokens', 30_000)
  const hold = useHold(!!data)
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState<string>()
  const [note, flash] = useFlash(4000)
  const [dialog, ask] = useConfirm()
  const tokens = data?.tokens ?? []

  const revoke = async (t: ApiTokenInfo) => {
    const ok = await ask({
      title: `Revoke ${t.name}?`,
      body: <p>Anything using it stops working at once. This can't be undone; make a new token instead.</p>,
      confirmLabel: 'Revoke',
      danger: true,
    })
    if (!ok) return
    setError(undefined)
    try {
      await api(`/tokens/${encodeURIComponent(t.id)}`, { method: 'DELETE' })
      flash(`Revoked ${t.name}`)
      reload()
    } catch (e) {
      setError((e as Error).message)
    }
  }

  return (
    <section className="st-section" aria-label="API tokens" hidden={hold}>
      <SectionHead title="API tokens">
        For scripts, CI and AI agents. Send one as <span className="mono">Authorization: Bearer bsk_…</span> to the HTTP
        API, or connect an MCP client to <span className="mono">/api/mcp</span>. A token acts as{' '}
        {admin ? 'its owner' : 'you'}, never with more than {admin ? 'their' : 'your'} role, and every change it makes
        shows in Activity.
      </SectionHead>
      {data && !data.enabled ? (
        <div className="st-rows">
          <div className="st-row">
            <div className="st-help">
              Sign-in is off (<span className="mono">BULLSHIP_AUTH=false</span>), so the API and MCP need no token.
            </div>
          </div>
        </div>
      ) : (
        <>
          <div className="st-tablebar">
            <span className="muted">
              {data ? `${tokens.length} token${tokens.length === 1 ? '' : 's'}${admin ? ' · everyone’s' : ''}` : ''}
            </span>
            <span className="st-ctl">
              <Saved note={note} />
              <button type="button" className="primary" onClick={() => setCreating(true)}>
                Create token
              </button>
            </span>
          </div>
          {error && (
            <div className="error" role="alert">
              {error}
            </div>
          )}
          <div className="st-table" role="table" aria-label="API tokens">
            <div className="st-tr st-th st-tok" role="row">
              <span role="columnheader">Token</span>
              <span role="columnheader">Role</span>
              <span role="columnheader">Expires</span>
              <span role="columnheader">Last used</span>
              <span role="columnheader" aria-label="Actions" />
            </div>
            {tokens.map((t) => {
              const expired = t.expiresAt !== null && t.expiresAt <= Date.now()
              const soon = !expired && t.expiresAt !== null && t.expiresAt - Date.now() < 7 * 86_400_000
              return (
                <div className="st-tr st-tok" role="row" key={t.id}>
                  <span role="cell" className="st-tok-name">
                    <span className="st-tile" aria-hidden="true">
                      <KeyRound size={14} />
                    </span>
                    <span className="who-text">
                      <span className="st-label truncate">{t.name}</span>
                      <span className="st-td-muted st-tok-sub truncate">
                        <span className="mono">{t.start}…</span> ·{' '}
                        {t.owner ? (t.owner.id === user?.id ? 'yours' : t.owner.name) : 'service token'} · made{' '}
                        {shortDay(t.createdAt)}
                      </span>
                    </span>
                  </span>
                  <span role="cell" title={t.canDelete ? 'This token can delete' : undefined}>
                    <span className="who-text">
                      <span>{label(t.role)}</span>
                      {t.canDelete && <span className="st-td-muted st-tok-sub">can delete</span>}
                    </span>
                  </span>
                  <span
                    role="cell"
                    className={expired ? 'danger-text' : soon ? 'cn-amber' : 'st-td-muted'}
                    title={t.expiresAt ? wall(t.expiresAt).toLocaleString() : undefined}
                  >
                    {t.expiresAt === null ? 'Never' : expired ? 'Expired' : shortDay(t.expiresAt)}
                  </span>
                  <span role="cell" className={t.lastUsedAt ? 'st-td-muted' : 'faint'}>
                    {t.lastUsedAt
                      ? Date.now() - t.lastUsedAt < 60_000
                        ? 'now'
                        : formatAgo(t.lastUsedAt)
                      : 'never used'}
                  </span>
                  <span role="cell" className="row-end">
                    <RowMenu
                      label={`More for ${t.name}`}
                      items={[
                        {
                          label: 'Revoke',
                          icon: <Trash2 size={14} aria-hidden="true" />,
                          danger: true,
                          onClick: () => void revoke(t),
                        },
                      ]}
                    />
                  </span>
                </div>
              )
            })}
            {data && !tokens.length && (
              <div className="st-tr st-tok" role="row">
                <span role="cell" className="st-td-muted">
                  No tokens yet. Create one to connect Claude, Cursor or a script.
                </span>
              </div>
            )}
          </div>
          <div className="st-bar">
            <span>
              Bullship keeps only a hash of each token. Only tokens with Can delete on remove jobs, and over MCP only
              failed ones, after confirming the count; admin work stays with people signed in.
            </span>
          </div>
        </>
      )}
      {creating && (
        <CreateTokenDialog
          admin={admin}
          max={user?.role === 'viewer' ? 'viewer' : 'operator'}
          onClose={() => setCreating(false)}
          onCreated={reload}
        />
      )}
      {dialog}
    </section>
  )
}

function CreateTokenDialog({
  admin,
  max,
  onClose,
  onCreated,
}: {
  admin: boolean
  max: TokenRole
  onClose: () => void
  onCreated: () => void
}) {
  const { data: general } = usePolled<GeneralSettings>('/settings')
  const [name, setName] = useState('')
  const [role, setRole] = useState<TokenRole>('viewer')
  const [expiry, setExpiry] = useState<number | null>(90)
  const [service, setService] = useState(false)
  const [canDelete, setCanDelete] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [made, setMade] = useState<CreatedApiToken>()
  const [copied, flashCopied] = useFlash(2000)
  const valid = name.trim() !== '' && name.trim().length <= 60
  const copy = (text: string, what: string) => void navigator.clipboard?.writeText(text).then(() => flashCopied(what))

  const submit = async () => {
    if (!valid) return
    setBusy(true)
    setError(undefined)
    try {
      const r = await api<CreatedApiToken>('/tokens', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: name.trim(),
          role,
          days: expiry,
          ...(service && { service: true }),
          ...(role === 'operator' && canDelete && { canDelete: true }),
        }),
      })
      setMade(r)
      onCreated()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  if (made) {
    const origin = (general?.url ?? location.origin).replace(/\/$/, '')
    const config = JSON.stringify(
      {
        mcpServers: {
          bullship: { type: 'http', url: `${origin}/api/mcp`, headers: { Authorization: `Bearer ${made.token}` } },
        },
      },
      null,
      2
    )
    const cli = `claude mcp add --transport http bullship ${origin}/api/mcp --header "Authorization: Bearer ${made.token}"`
    return (
      <Dialog
        title="Token created"
        wide
        onClose={onClose}
        onSubmit={onClose}
        foot={
          <>
            <span className="dl-status muted">This token isn't shown again.</span>
            <span className="spacer" />
            <button type="submit" className="primary" autoFocus>
              Done
            </button>
          </>
        }
      >
        <div className="dl-done">
          <span className="dl-done-icon">
            <Check size={20} aria-hidden="true" />
          </span>
          <b>
            {made.info.name} is {made.info.role === 'viewer' ? 'a' : 'an'} {label(made.info.role)} token
          </b>
          <p>
            Copy it now. Bullship keeps only a hash, so if you lose it, revoke it and make another.{' '}
            {made.info.expiresAt ? `It stops working on ${shortDay(made.info.expiresAt)}.` : 'It never expires.'}
          </p>
        </div>
        <Field label="Token">
          <InputBox mono>
            <input value={made.token} readOnly spellCheck={false} onFocus={(e) => e.currentTarget.select()} />
            <Saved note={copied === 'token' ? 'Copied' : undefined} />
            <button
              type="button"
              className="dl-icon"
              aria-label="Copy token"
              title="Copy token"
              onClick={() => copy(made.token, 'token')}
            >
              <Copy size={14} aria-hidden="true" />
            </button>
          </InputBox>
        </Field>
        <div className="dl-creds">
          <div className="dl-preview-head">
            <span>MCP config for Claude, Cursor or Codex</span>
            <span className="mono">mcp.json</span>
          </div>
          <pre className="dl-json st-tok-config">{config}</pre>
          <div className="dl-creds-foot">
            <span>Paste into your client's MCP settings.</span>
            <span className="st-ctl">
              <Saved note={copied === 'config' ? 'Copied' : undefined} />
              <button type="button" onClick={() => copy(config, 'config')}>
                <Copy size={14} aria-hidden="true" />
                Copy config
              </button>
            </span>
          </div>
        </div>
        <div className="dl-creds">
          <div className="dl-preview-head">
            <span>Or with Claude Code</span>
            <span className="st-ctl">
              <Saved note={copied === 'cli' ? 'Copied' : undefined} />
              <button
                type="button"
                className="dl-icon"
                aria-label="Copy command"
                title="Copy command"
                onClick={() => copy(cli, 'cli')}
              >
                <Copy size={14} aria-hidden="true" />
              </button>
            </span>
          </div>
          <pre className="dl-json st-tok-config">{cli}</pre>
        </div>
      </Dialog>
    )
  }

  return (
    <Dialog
      title="Create API token"
      sub="For a script, CI job or AI agent. You see the token once, after creating it."
      onClose={onClose}
      onSubmit={() => void submit()}
      foot={
        <>
          {error && <span className="dl-status danger-text">{error}</span>}
          <span className="spacer" />
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={!valid || busy}>
            Create token
          </button>
        </>
      }
    >
      <Field label="Name" hint="What uses it, so you know what breaks when you revoke it.">
        <InputBox>
          <input
            value={name}
            autoFocus
            maxLength={60}
            placeholder="Claude on my laptop"
            onChange={(e) => setName(e.target.value)}
          />
        </InputBox>
      </Field>
      <div className="dl-field">
        <span className="dl-label" id="tok-role">
          Role
        </span>
        <div className="dl-roles" role="radiogroup" aria-labelledby="tok-role">
          {TOKEN_ROLES.map((r) => {
            const off = r === 'operator' && max === 'viewer' && !service
            return (
              <button
                key={r}
                type="button"
                role="radio"
                aria-checked={role === r}
                className="dl-role"
                disabled={off}
                title={off ? 'You are a viewer, so your tokens are too' : undefined}
                onClick={() => setRole(r)}
              >
                <i aria-hidden="true" />
                <span>
                  <b>{label(r)}</b>
                  <small>{off ? 'You are a viewer, so your tokens are too.' : ROLE_HELP[r]}</small>
                </span>
              </button>
            )
          })}
        </div>
      </div>
      {role === 'operator' && (
        <label className="dl-check">
          <input type="checkbox" checked={canDelete} onChange={(e) => setCanDelete(e.target.checked)} />
          <span>
            Can delete
            <small>
              Remove jobs and schedulers, and clean, drain or obliterate queues, over the API and MCP. Off, it can still
              retry, promote, change and pause.
            </small>
          </span>
        </label>
      )}
      <div className="dl-field">
        <span className="dl-label" id="tok-exp">
          Expires
        </span>
        <div className="seg" role="group" aria-labelledby="tok-exp">
          {TOKEN_EXPIRY_DAYS.map((d) => (
            <button key={String(d)} type="button" aria-pressed={expiry === d} onClick={() => setExpiry(d)}>
              {days(d)}
            </button>
          ))}
        </div>
      </div>
      {admin && (
        <label className="dl-check">
          <input type="checkbox" checked={service} onChange={(e) => setService(e.target.checked)} />
          <span>
            Service token
            <small>Belongs to this Bullship, not to you, so it keeps working if you leave. Only admins see it.</small>
          </span>
        </label>
      )}
    </Dialog>
  )
}
