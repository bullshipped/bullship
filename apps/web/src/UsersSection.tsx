// Settings › Users, for admins: everyone who can sign in, their roles, and adding people.
// There is no email, so an admin sets each new person's first password and tells them.
import { ChevronDown, KeyRound, Plus, UserPlus } from 'lucide-react'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { createPortal } from 'react-dom'
import { ROLES, type Role } from '@bullship/shared'
import { api, formatAgo, usePolled } from './api.ts'
import { Avatar, useMe } from './auth.tsx'
import { useConfirm } from './components.tsx'
import { PasswordInput } from './SignInPage.tsx'

interface AdminUser {
  id: string
  name: string
  email: string
  role: Role
  createdAt: string
}

const ROLE_HELP: Record<Role, string> = {
  viewer: 'Sees queues, jobs and logs',
  operator: 'Also retries, promotes and removes jobs, and pauses queues',
  admin: 'Also manages connections, settings and people',
}
const label = (r: Role) => r.charAt(0).toUpperCase() + r.slice(1)
const post = (path: string, body: unknown) =>
  api(`/auth/admin/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

export function UsersSection() {
  const { user: me } = useMe()
  const { data, reload } = usePolled<{ users: AdminUser[]; total: number }>(
    '/auth/admin/list-users?limit=200&sortBy=createdAt&sortDirection=asc'
  )
  const [error, setError] = useState<string>()
  const [adding, setAdding] = useState(false)
  const [resetting, setResetting] = useState<AdminUser>()
  const [toast, setToast] = useState<string>()
  const [dialog, ask] = useConfirm()
  useEffect(() => {
    if (!toast) return
    const t = setTimeout(() => setToast(undefined), 4000)
    return () => clearTimeout(t)
  }, [toast])

  const run = async (fn: () => Promise<unknown>, done?: string) => {
    setError(undefined)
    try {
      await fn()
      reload()
      if (done) setToast(done)
      return true
    } catch (e) {
      setError((e as Error).message)
      return false
    }
  }
  const remove = async (u: AdminUser) => {
    const ok = await ask({
      title: `Remove ${u.name || u.email}?`,
      body: <p>They are signed out everywhere and can no longer sign in.</p>,
      confirmLabel: 'Remove',
      danger: true,
    })
    if (ok) await run(() => post('remove-user', { userId: u.id }), `Removed ${u.name || u.email}.`)
  }
  const admins = data?.users.filter((u) => u.role === 'admin').length ?? 0

  return (
    <section className="card settings-card" aria-labelledby="users-title">
      <div className="settings-body">
        <div className="users-head">
          <div>
            <h2 id="users-title">Users</h2>
            <p className="settings-lede">
              Everyone who can sign in to this Bullship. A role applies to every connection.
            </p>
          </div>
          <button type="button" onClick={() => setAdding(true)}>
            <Plus size={14} aria-hidden="true" />
            Add person
          </button>
        </div>
        {error && (
          <div className="error" role="alert">
            {error}
          </div>
        )}
        <div className="people" role="table" aria-label="Users">
          <div className="person people-head" role="row">
            <span role="columnheader">Person</span>
            <span role="columnheader">Role</span>
            <span role="columnheader">Added</span>
            <span role="columnheader" aria-label="Actions" />
          </div>
          {data?.users.map((u) => {
            const self = u.id === me?.id
            const lastAdmin = u.role === 'admin' && admins === 1
            return (
              <div className="person" role="row" key={u.id}>
                <span className="who" role="cell">
                  <Avatar name={u.name || u.email} size="lg" />
                  <span className="who-text">
                    <span className="who-name truncate">
                      {u.name || u.email}
                      {self && <span className="pill">You</span>}
                    </span>
                    <span className="who-email truncate">{u.email}</span>
                  </span>
                </span>
                <span role="cell" className="role-select">
                  <select
                    aria-label={`Role of ${u.name || u.email}`}
                    value={u.role}
                    disabled={lastAdmin}
                    title={lastAdmin ? 'Bullship needs at least one admin' : ROLE_HELP[u.role]}
                    onChange={(e) =>
                      void run(
                        () => post('set-role', { userId: u.id, role: e.target.value }),
                        `${u.name || u.email} is now ${e.target.value === 'admin' || e.target.value === 'operator' ? 'an' : 'a'} ${e.target.value}.`
                      )
                    }
                  >
                    {ROLES.map((r) => (
                      <option key={r} value={r}>
                        {label(r)}
                      </option>
                    ))}
                  </select>
                  <ChevronDown size={14} aria-hidden="true" />
                </span>
                <span role="cell" className="added" title={new Date(u.createdAt).toLocaleString()}>
                  {formatAgo(Date.parse(u.createdAt))}
                </span>
                <span role="cell" className="row-end">
                  {!self && (
                    <button type="button" className="ghost sm" onClick={() => setResetting(u)}>
                      Reset password
                    </button>
                  )}
                  <button
                    type="button"
                    className="ghost sm danger-ghost"
                    disabled={self || lastAdmin}
                    title={
                      self ? 'You cannot remove yourself' : lastAdmin ? 'Bullship needs at least one admin' : undefined
                    }
                    onClick={() => void remove(u)}
                  >
                    Remove
                  </button>
                </span>
              </div>
            )
          })}
        </div>
        <div className="roles-legend">
          {ROLES.map((r) => (
            <div key={r}>
              <b>{label(r)}</b>
              <span>{ROLE_HELP[r]}</span>
            </div>
          ))}
        </div>
      </div>
      {adding && (
        <AddPersonDialog
          onClose={() => setAdding(false)}
          onAdd={(body) => run(() => post('create-user', body), `Added ${body.name}. Give them their password.`)}
        />
      )}
      {resetting && (
        <ResetPasswordDialog
          user={resetting}
          onClose={() => setResetting(undefined)}
          onReset={(newPassword) =>
            run(
              () => post('set-user-password', { userId: resetting.id, newPassword }),
              `Password reset for ${resetting.name || resetting.email}. Give them the new one.`
            )
          }
        />
      )}
      {dialog}
      {toast && (
        <div className="toast" role="status">
          {toast}
        </div>
      )}
    </section>
  )
}

function AddPersonDialog({
  onClose,
  onAdd,
}: {
  onClose: () => void
  onAdd: (body: Record<string, string>) => Promise<boolean>
}) {
  const [busy, setBusy] = useState(false)
  const first = useRef<HTMLInputElement>(null)
  useEffect(() => first.current?.focus(), [])
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    setBusy(true)
    const ok = await onAdd(Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>)
    setBusy(false)
    if (ok) onClose()
  }
  return createPortal(
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <form
        className="dialog add-person"
        role="dialog"
        aria-modal="true"
        aria-labelledby="add-person-title"
        onKeyDown={(e) => e.key === 'Escape' && onClose()}
        onSubmit={(e) => void submit(e)}
      >
        <h2 id="add-person-title">
          <UserPlus size={16} aria-hidden="true" style={{ verticalAlign: '-2px', marginRight: 8 }} />
          Add a person
        </h2>
        <p className="dialog-lede">Bullship sends no email. Tell them their password yourself.</p>
        <label className="field">
          <span className="field-label">Name</span>
          <input ref={first} name="name" required placeholder="Ada Lovelace" />
        </label>
        <label className="field">
          <span className="field-label">Email</span>
          <input name="email" type="email" required placeholder="ada@company.com" />
        </label>
        <label className="field">
          <span className="field-label">First password</span>
          <input name="password" type="text" minLength={8} required autoComplete="off" spellCheck={false} />
          <span className="field-help">At least 8 characters.</span>
        </label>
        <fieldset className="role-pick">
          <span className="field-label">Role</span>
          {ROLES.map((r) => (
            <label key={r} className="role-opt">
              <input type="radio" name="role" value={r} defaultChecked={r === 'viewer'} />
              <span>
                <b>{label(r)}</b>
                <small>{ROLE_HELP[r]}</small>
              </span>
            </label>
          ))}
        </fieldset>
        <div className="dialog-actions">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={busy}>
            Add person
          </button>
        </div>
      </form>
    </div>,
    document.body
  )
}

/** An admin sets a new password for someone; the server signs them out everywhere. */
function ResetPasswordDialog({
  user,
  onClose,
  onReset,
}: {
  user: AdminUser
  onClose: () => void
  onReset: (password: string) => Promise<boolean>
}) {
  const [busy, setBusy] = useState(false)
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    setBusy(true)
    const ok = await onReset(new FormData(e.currentTarget).get('newPassword') as string)
    setBusy(false)
    if (ok) onClose()
  }
  const who = user.name || user.email
  return createPortal(
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <form
        className="dialog pw-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="reset-title"
        onKeyDown={(e) => e.key === 'Escape' && onClose()}
        onSubmit={(e) => void submit(e)}
      >
        <h2 id="reset-title">
          <KeyRound size={16} aria-hidden="true" style={{ verticalAlign: '-2px', marginRight: 8 }} />
          Reset password for {who}
        </h2>
        <p className="dialog-lede">
          {who} is signed out everywhere and signs in with this password. Bullship sends no email, so tell them
          yourself.
        </p>
        <label className="field">
          <span className="field-label">New password</span>
          <PasswordInput name="newPassword" autoComplete="new-password" minLength={8} autoFocus />
          <span className="field-help">At least 8 characters.</span>
        </label>
        <div className="dialog-actions">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={busy}>
            {busy ? 'Resetting…' : 'Reset password'}
          </button>
        </div>
      </form>
    </div>,
    document.body
  )
}
