// Settings › Members, for admins: everyone who can sign in, their roles, and adding people.
// There is no email, so an admin sets each new person's first password and tells them.
import { Check, ChevronDown, Copy, KeyRound, RotateCcw, Trash2 } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { createPortal } from 'react-dom'
import { ROLES, type GeneralSettings, type MembersActivity, type Role } from '@bullship/shared'
import { api, formatAgo, usePolled } from './api.ts'
import { Avatar, useMe } from './auth.tsx'
import { RowMenu, useConfirm, useFlash, useHold } from './components.tsx'
import { Dialog, Field, InputBox } from './Dialog.tsx'
import { Saved, SectionHead, USERS_PATH } from './SettingsPage.tsx'
import { wall } from './prefs.ts'
import { PasswordInput } from './SignInPage.tsx'

interface AdminUser {
  id: string
  name: string
  email: string
  role: Role
  createdAt: string
}

const ROLE_HELP: Record<Role, string> = {
  viewer: 'Sees queues, jobs, logs and alerts.',
  operator: 'Also retries, promotes and removes jobs, and pauses queues.',
  admin: 'Also manages connections, settings, alert rules and people.',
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
  const { data, reload } = usePolled<{ users: AdminUser[]; total: number }>(USERS_PATH)
  const { data: activity, reload: reloadActivity } = usePolled<MembersActivity>('/members/activity', 60_000)
  const hold = useHold(!!data && !!activity)
  const [error, setError] = useState<string>()
  const [adding, setAdding] = useState(false)
  const [resetting, setResetting] = useState<AdminUser>()
  const [note, flash] = useFlash(5000)
  const [dialog, ask] = useConfirm()

  const run = async (fn: () => Promise<unknown>, done?: string) => {
    setError(undefined)
    try {
      await fn()
      reload()
      reloadActivity()
      if (done) flash(done)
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
    if (ok) await run(() => post('remove-user', { userId: u.id }), `Removed ${u.name || u.email}`)
  }
  const users = data?.users ?? []
  const admins = users.filter((u) => u.role === 'admin').length

  return (
    <section className="st-section" aria-label="Members" hidden={hold}>
      <SectionHead title="Members">
        Everyone who can sign in to this Bullship. A role applies to every connection. Bullship sends no email: when you
        add someone, tell them their first password yourself.
      </SectionHead>
      <div className="st-tablebar">
        <span className="muted">
          {data
            ? `${users.length} ${users.length === 1 ? 'person' : 'people'} · ${admins} admin${admins === 1 ? '' : 's'}`
            : ''}
        </span>
        <span className="st-ctl">
          <Saved note={note} />
          <button type="button" className="primary" onClick={() => setAdding(true)}>
            Add person
          </button>
        </span>
      </div>
      {error && (
        <div className="error" role="alert">
          {error}
        </div>
      )}
      <div className="st-table" role="table" aria-label="Members">
        <div className="st-tr st-th st-mem" role="row">
          <span role="columnheader">Person</span>
          <span role="columnheader">Role</span>
          <span role="columnheader">Added</span>
          <span role="columnheader">Last active</span>
          <span role="columnheader" aria-label="Actions" />
        </div>
        {users.map((u) => {
          const self = u.id === me?.id
          const lastAdmin = u.role === 'admin' && admins === 1
          const seen = activity?.lastActive[u.id]
          return (
            <div className="st-tr st-mem" role="row" key={u.id}>
              <span className="who" role="cell">
                <Avatar name={u.name || u.email} size="lg" />
                <span className="who-text">
                  <span className="who-name st-who-name">
                    <span className="truncate">{u.name || u.email}</span>
                    {self && <span className="st-you">You</span>}
                  </span>
                  <span className="who-email truncate">{u.email}</span>
                </span>
              </span>
              <span role="cell">
                {self ? (
                  <span className="muted" title="You can't change your own role">
                    {label(u.role)}
                  </span>
                ) : (
                  <span className="role-select">
                    <select
                      aria-label={`Role of ${u.name || u.email}`}
                      value={u.role}
                      disabled={lastAdmin}
                      title={lastAdmin ? 'Bullship needs at least one admin' : ROLE_HELP[u.role]}
                      onChange={(e) =>
                        void run(() => post('set-role', { userId: u.id, role: e.target.value }), 'Saved')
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
                )}
              </span>
              <span role="cell" className="st-td-muted" title={wall(Date.parse(u.createdAt)).toLocaleString()}>
                {activity?.firstUser === u.id ? 'Created Bullship' : shortDay(Date.parse(u.createdAt))}
              </span>
              <span role="cell" className={seen ? 'st-td-muted' : 'faint'}>
                {seen ? (Date.now() - seen < 60_000 ? 'now' : formatAgo(seen)) : 'never signed in'}
              </span>
              <span role="cell" className="row-end">
                {!self && (
                  <>
                    <button type="button" onClick={() => setResetting(u)}>
                      Reset password
                    </button>
                    <RowMenu
                      label={`More for ${u.name || u.email}`}
                      items={[
                        {
                          label: 'Remove',
                          icon: <Trash2 size={14} aria-hidden="true" />,
                          danger: true,
                          disabled: lastAdmin && 'Bullship needs at least one admin',
                          onClick: () => void remove(u),
                        },
                      ]}
                    />
                  </>
                )}
              </span>
            </div>
          )
        })}
      </div>
      <div className="st-roles">
        {ROLES.map((r) => (
          <div key={r}>
            <b>{label(r)}</b>
            <span>{ROLE_HELP[r]}</span>
          </div>
        ))}
      </div>
      {adding && (
        <AddPersonDialog
          onClose={() => setAdding(false)}
          onAdded={() => {
            reload()
            reloadActivity()
          }}
        />
      )}
      {resetting && (
        <ResetPasswordDialog
          user={resetting}
          onClose={() => setResetting(undefined)}
          onReset={(newPassword) =>
            run(
              () => post('set-user-password', { userId: resetting.id, newPassword }),
              `Password reset for ${resetting.name || resetting.email}`
            )
          }
        />
      )}
      {dialog}
    </section>
  )
}

const shortDay = (ms: number) => wall(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })

const WORDS = [
  'tide',
  'orbit',
  'plum',
  'cedar',
  'flint',
  'harbor',
  'maple',
  'comet',
  'river',
  'amber',
  'quartz',
  'lumen',
  'fjord',
  'pepper',
  'willow',
  'ember',
  'basalt',
  'nimbus',
  'otter',
  'saffron',
  'canyon',
  'delta',
  'juniper',
  'meadow',
]
/** A passphrase like tide-orbit-plum-42: easy to read out, about 46 bits. */
function passphrase(): string {
  const r = crypto.getRandomValues(new Uint32Array(4))
  return `${[0, 1, 2].map((i) => WORDS[r[i]! % WORDS.length]).join('-')}-${10 + (r[3]! % 90)}`
}

/** Adds a person with a generated first password, then shows the details to pass on, once. */
function AddPersonDialog({ onClose, onAdded }: { onClose: () => void; onAdded: () => void }) {
  const { data: general } = usePolled<GeneralSettings>('/settings')
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [role, setRole] = useState<Role>('operator')
  const [password, setPassword] = useState(passphrase)
  const [busy, setBusy] = useState(false)
  const [emailError, setEmailError] = useState<string>()
  const [error, setError] = useState<string>()
  const [done, setDone] = useState<{ name: string; email: string; role: Role; password: string }>()
  const [copied, flashCopied] = useFlash(2000)
  const valid = name.trim() !== '' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) && password.length >= 8
  const signIn = general?.url ?? location.origin
  const copy = (text: string, what: string) => void navigator.clipboard?.writeText(text).then(() => flashCopied(what))

  const submit = async () => {
    if (!valid) return
    setBusy(true)
    setEmailError(undefined)
    setError(undefined)
    try {
      await post('create-user', { name: name.trim(), email: email.trim(), password, role })
      setDone({ name: name.trim(), email: email.trim(), role, password })
      onAdded()
    } catch (e) {
      const m = (e as Error).message
      if (/email|exist/i.test(m)) setEmailError(/exist/i.test(m) ? 'Someone already signs in with this email.' : m)
      else setError(m)
    } finally {
      setBusy(false)
    }
  }
  const again = () => {
    setDone(undefined)
    setName('')
    setEmail('')
    setRole('operator')
    setPassword(passphrase())
  }

  if (done) {
    const first = done.name.split(/\s+/)[0]
    return (
      <Dialog
        title="Person added"
        onClose={onClose}
        onSubmit={onClose}
        foot={
          <>
            <span className="spacer" />
            <button type="button" onClick={again}>
              Add another
            </button>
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
            {done.name} can sign in as {done.role === 'viewer' ? 'a' : 'an'} {label(done.role)}
          </b>
          <p>
            Bullship doesn't send email. Send {first} these details yourself. {first} can then pick a new password in
            Settings › Your account.
          </p>
        </div>
        <div className="dl-creds">
          <dl>
            <dt>Sign in at</dt>
            <dd className="mono">{signIn}</dd>
            <dt>Email</dt>
            <dd className="mono">{done.email}</dd>
            <dt>Password</dt>
            <dd className="mono">{done.password}</dd>
          </dl>
          <div className="dl-creds-foot">
            <span>This password isn't shown again.</span>
            <span className="st-ctl">
              <Saved note={copied} />
              <button
                type="button"
                onClick={() => copy(`Sign in at ${signIn}\nEmail: ${done.email}\nPassword: ${done.password}`, 'Copied')}
              >
                <Copy size={14} aria-hidden="true" />
                Copy all
              </button>
            </span>
          </div>
        </div>
      </Dialog>
    )
  }

  return (
    <Dialog
      title="Add person"
      sub="They sign in with the email and first password you set here."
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
            Add person
          </button>
        </>
      }
    >
      <div className="dl-two">
        <Field label="Name">
          <InputBox>
            <input value={name} autoFocus placeholder="Ava Lind" onChange={(e) => setName(e.target.value)} />
          </InputBox>
        </Field>
        <Field label="Email" error={emailError}>
          <InputBox bad={!!emailError}>
            <input
              type="email"
              value={email}
              placeholder="ava@company.com"
              onChange={(e) => (setEmail(e.target.value), setEmailError(undefined))}
            />
          </InputBox>
        </Field>
      </div>
      <div className="dl-field">
        <span className="dl-label" id="role-label">
          Role
        </span>
        <div className="dl-roles" role="radiogroup" aria-labelledby="role-label">
          {ROLES.map((r) => (
            <button
              key={r}
              type="button"
              role="radio"
              aria-checked={role === r}
              className="dl-role"
              onClick={() => setRole(r)}
            >
              <i aria-hidden="true" />
              <span>
                <b>{label(r)}</b>
                <small>{ROLE_HELP[r]}</small>
              </span>
            </button>
          ))}
        </div>
      </div>
      <Field
        label="First password"
        hint="Generated for you. At least 8 characters. You can see it once more after adding."
        error={password && password.length < 8 ? 'At least 8 characters.' : undefined}
      >
        <InputBox mono bad={!!password && password.length < 8}>
          <input value={password} spellCheck={false} autoComplete="off" onChange={(e) => setPassword(e.target.value)} />
          <Saved note={copied} />
          <button
            type="button"
            className="dl-icon"
            aria-label="Generate another"
            title="Generate another"
            onClick={() => setPassword(passphrase())}
          >
            <RotateCcw size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="dl-icon"
            aria-label="Copy"
            title="Copy"
            onClick={() => copy(password, 'Copied')}
          >
            <Copy size={14} aria-hidden="true" />
          </button>
        </InputBox>
      </Field>
    </Dialog>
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
