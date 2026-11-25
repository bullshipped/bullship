// The add form the onboarding page shows before any connection exists. It pings the Redis before
// saving, and the URL (which can hold a password) is never sent back, only host:port. Once there is
// a connection, the Connections page adds, edits and removes them.
import { useEffect, useRef, useState } from 'react'
import type { ConnectionInfo } from '@bullship/shared'
import { api } from './api.ts'

/** The add form on the onboarding page. */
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
