// Add connection and Manage connections. Both check the server's answer: adding pings the Redis
// first, and the URL (which can hold a password) is never sent back, only host:port.
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { ConnectionInfo } from '@bullship/shared'
import { api } from './api.ts'
import { Dot, useConfirm } from './components.tsx'

const enc = encodeURIComponent

function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  return createPortal(
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        className="dialog conn-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onKeyDown={(e) => e.key === 'Escape' && onClose()}
      >
        <h2>{title}</h2>
        {children}
      </div>
    </div>,
    document.body
  )
}

export function AddConnectionDialog({
  onClose,
  onAdded,
}: {
  onClose: () => void
  onAdded: (c: ConnectionInfo) => void
}) {
  return (
    <Dialog title="Add connection" onClose={onClose}>
      <AddConnectionForm onAdded={onAdded} onCancel={onClose} />
    </Dialog>
  )
}

/** The add form, shared by the dialog and the onboarding page. */
export function AddConnectionForm({
  onAdded,
  onCancel,
  submitLabel = 'Add connection',
}: {
  onAdded: (c: ConnectionInfo) => void
  onCancel?: () => void
  submitLabel?: string
}) {
  const [name, setName] = useState('')
  const [url, setUrl] = useState('')
  const [prefix, setPrefix] = useState('')
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const first = useRef<HTMLInputElement>(null)
  useEffect(() => first.current?.focus(), [])

  const submit = async () => {
    setBusy(true)
    setError(undefined)
    try {
      const added = await api<ConnectionInfo>('/connections', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, url, prefix: prefix || undefined }),
      })
      onAdded(added)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <form
      className="conn-form"
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
    >
      <label className="field">
        <span className="caption">Name</span>
        <input
          ref={first}
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Production"
          maxLength={40}
          autoComplete="off"
        />
      </label>
      <label className="field">
        <span className="caption">Redis URL</span>
        <input
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="redis://:password@host:6379"
          autoComplete="off"
          spellCheck={false}
          className="mono"
        />
      </label>
      <label className="field">
        <span className="caption">Key prefix</span>
        <input
          value={prefix}
          onChange={(e) => setPrefix(e.target.value)}
          placeholder="bull"
          autoComplete="off"
          spellCheck={false}
          className="mono"
        />
      </label>
      <p className="caption">
        Bullship checks that the Redis answers before saving. The URL stays on the server; only its host is shown.
      </p>
      {error && (
        <div className="error" role="alert">
          {error}
        </div>
      )}
      <div className="dialog-actions">
        {onCancel && (
          <button type="button" onClick={onCancel}>
            Cancel
          </button>
        )}
        <button type="submit" className="primary" disabled={busy || !name.trim() || !url.trim()}>
          {busy ? 'Checking…' : submitLabel}
        </button>
      </div>
    </form>
  )
}

export function ManageConnectionsDialog({
  connections,
  editable,
  onClose,
  onAdd,
  onRemoved,
}: {
  connections: ConnectionInfo[]
  editable: boolean
  onClose: () => void
  onAdd: () => void
  onRemoved: (id: string) => void
}) {
  const [confirmEl, ask] = useConfirm()
  const [error, setError] = useState<string>()
  const remove = async (c: ConnectionInfo) => {
    const ok = await ask({
      title: `Remove ${c.name}?`,
      body: <p>Bullship stops watching {c.host}. Nothing in that Redis changes; you can add it again later.</p>,
      confirmLabel: 'Remove',
      danger: true,
    })
    if (!ok) return
    try {
      await api(`/connections/${enc(c.id)}`, { method: 'DELETE' })
      onRemoved(c.id)
    } catch (e) {
      setError((e as Error).message)
    }
  }
  return (
    <>
      <Dialog title="Connections" onClose={onClose}>
        <ul className="conn-rows">
          {connections.map((c) => (
            <li key={c.id}>
              <Dot tone={c.lastError ? 'idle' : 'success'} />
              <span className="conn-text">
                <span className="truncate">{c.name}</span>
                <span className="caption truncate mono">
                  {c.host} · {c.prefix}
                </span>
              </span>
              {c.source === 'env' ? (
                <span className="caption" title="Set by an environment variable; change it there">
                  from environment
                </span>
              ) : (
                <button type="button" className="sm" disabled={!editable} onClick={() => remove(c)}>
                  Remove
                </button>
              )}
            </li>
          ))}
          {connections.length === 0 && <li className="caption">No connections yet.</li>}
        </ul>
        {!editable && (
          <p className="caption">
            Connections are locked to environment variables (BULLSHIP_CONNECTIONS_EDITABLE=false).
          </p>
        )}
        {error && (
          <div className="error" role="alert">
            {error}
          </div>
        )}
        <div className="dialog-actions">
          <button type="button" onClick={onClose}>
            Close
          </button>
          {editable && (
            <button type="button" className="primary" onClick={onAdd}>
              Add connection…
            </button>
          )}
        </div>
      </Dialog>
      {confirmEl}
    </>
  )
}
