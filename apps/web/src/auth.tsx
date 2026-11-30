// Who is signed in, and what their role allows. AuthGate shows the sign-in page until there is
// a user; any API call that answers 401 (session expired or revoked) sends the user back to it.
import { Check, CircleAlert, Eye, EyeOff, KeyRound, Link2, LogOut } from 'lucide-react'
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { atLeast, type MeResponse, type Provider, type Role } from '@bullship/shared'
import { api, formatAgo, usePolled } from './api.ts'
import { Dialog, Field, InputBox } from './Dialog.tsx'
import { GitHubMark, GoogleMark, PROVIDER_NAMES, providerError, ResetPasswordPage, SignInPage } from './SignInPage.tsx'

const json = (body: unknown) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

export const SIGNED_OUT = 'bullship:signed-out'

const Me = createContext<MeResponse>({ auth: false, setup: false, user: null })

export function AuthGate({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<MeResponse>()
  const [error, setError] = useState<string>()
  const [hash, setHash] = useState(location.hash)
  useEffect(() => {
    const onHash = () => setHash(location.hash)
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])
  const load = () =>
    api<MeResponse>('/me').then(
      (m) => (setMe(m), setError(undefined)),
      (e: Error) => setError(e.message)
    )
  useEffect(() => {
    const reload = () => void load()
    reload()
    window.addEventListener(SIGNED_OUT, reload)
    return () => window.removeEventListener(SIGNED_OUT, reload)
  }, [])
  const resetToken = /^#\/reset-password\?(.*)$/.exec(hash)?.[1]
  if (resetToken !== undefined) {
    const token = new URLSearchParams(resetToken).get('token') ?? ''
    return <ResetPasswordPage token={token} onDone={() => ((location.hash = '#/'), void load())} />
  }
  if (error && !me) return <div className="error">{error}</div>
  if (!me) return null
  if (me.auth && !me.user)
    return <SignInPage setup={me.setup} reset={me.reset} providers={me.providers} onSignedIn={() => void load()} />
  return <Me.Provider value={me}>{children}</Me.Provider>
}

export const useMe = () => useContext(Me)

/** Reads /me again, after the signed-in person changes their own name or email. */
export const reloadMe = () => window.dispatchEvent(new Event(SIGNED_OUT))

/** Why the signed-in user cannot do something that needs `min`, or false when they can. Pass it as an Action's disabledReason. */
export function useDenied(min: Role): string | false {
  const { auth, user } = useMe()
  // With sign-in off, user is everyone: an admin, or a viewer with BULLSHIP_AUTH=viewer.
  if (atLeast(user?.role, min)) return false
  return auth ? `Needs the ${min} role` : 'Read only: everyone here is a viewer'
}

export async function signOut() {
  await api('/auth/sign-out', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
  window.dispatchEvent(new Event(SIGNED_OUT))
}

/** The signed-in person at the bottom of the sidebar, with their role and Sign out. */
export function UserMenu() {
  const { auth, user, providers = [] } = useMe()
  const [open, setOpen] = useState(false)
  // Asked only while the menu is open: someone who joined with Google or GitHub has no password yet.
  const { data: account } = usePolled<{ hasPassword: boolean }>(open ? '/account' : null)
  const [changing, setChanging] = useState(false)
  // Back from connecting Google or GitHub (?connected=… or ?connect=1&error=…): the dialog says how it went.
  const [methods, setMethods] = useState<{ note?: string; bad?: boolean } | undefined>(() => {
    const params = new URLSearchParams(location.search)
    const connected = params.get('connected') as Provider | null
    const failed = params.has('connect') ? providerError(location.search) : undefined
    if (!connected && !failed) return undefined
    history.replaceState(null, '', location.pathname + location.hash)
    return failed ? { note: failed, bad: true } : { note: `${PROVIDER_NAMES[connected!] ?? 'It'} is connected.` }
  })
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false)
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false)
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])
  // BULLSHIP_AUTH=viewer, such as a public demo: say so where the signed-in person would be.
  if (!auth && user?.role === 'viewer')
    return (
      <div className="user read-only" title="Everyone here is a viewer: look at anything, change nothing">
        <Eye size={14} aria-hidden="true" />
        <span className="truncate">Read only</span>
      </div>
    )
  if (!auth || !user) return null
  return (
    <div className="user" ref={ref}>
      <button
        type="button"
        className="user-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <Avatar name={user.name || user.email} />
        <span className="truncate">{user.name || user.email}</span>
      </button>
      {open && (
        <div className="menu user-menu" role="menu" aria-label="Account">
          <div className="menu-label">
            <div className="truncate">{user.email}</div>
            <div className="caption">{user.role.charAt(0).toUpperCase() + user.role.slice(1)}</div>
          </div>
          <div className="sep" role="separator" />
          <button type="button" role="menuitem" autoFocus onClick={() => (setOpen(false), setChanging(true))}>
            <KeyRound size={14} aria-hidden="true" />
            {account?.hasPassword === false ? 'Set a password…' : 'Change password…'}
          </button>
          {providers.length > 0 && (
            <button type="button" role="menuitem" onClick={() => (setOpen(false), setMethods({}))}>
              <Link2 size={14} aria-hidden="true" />
              {providers.map((p) => PROVIDER_NAMES[p]).join(' and ')}…
            </button>
          )}
          <button type="button" role="menuitem" onClick={() => void signOut()}>
            <LogOut size={14} aria-hidden="true" />
            Sign out
          </button>
        </div>
      )}
      {changing && <ChangePasswordDialog onClose={() => setChanging(false)} onChanged={() => setChanging(false)} />}
      {methods && <SignInMethodsDialog providers={providers} {...methods} onClose={() => setMethods(undefined)} />}
    </div>
  )
}

/**
 * Connect or disconnect Google and GitHub, so they sign this person in. Connecting is the only way
 * a Google or GitHub account joins a Bullship account: never by a matching email.
 */
function SignInMethodsDialog({
  providers,
  note,
  bad,
  onClose,
}: {
  providers: Provider[]
  note?: string
  bad?: boolean
  onClose: () => void
}) {
  const { data: accounts, reload } = usePolled<Array<{ providerId: string }>>('/auth/list-accounts')
  const [busy, setBusy] = useState<Provider>()
  const [status, setStatus] = useState<{ note?: string; bad?: boolean }>({ note, bad })
  const post = (path: string, body: object) =>
    api<{ url?: string }>(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  const act = async (p: Provider, connected: boolean) => {
    setBusy(p)
    setStatus({})
    try {
      if (connected) {
        await post('/auth/unlink-account', { providerId: p })
        setStatus({ note: `${PROVIDER_NAMES[p]} is disconnected.` })
        reload()
        setBusy(undefined)
      } else location.assign((await post('/auth/link-social', { provider: p })).url!)
    } catch (err) {
      setStatus({ note: (err as Error).message, bad: true })
      setBusy(undefined)
    }
  }
  return (
    <Dialog
      title="Google and GitHub"
      sub="Connect an account to sign in to Bullship with it, as you."
      onClose={onClose}
      foot={
        <>
          <span className="spacer" />
          <button type="button" className="primary" onClick={onClose}>
            Done
          </button>
        </>
      }
    >
      <ul className="methods">
        {providers.map((p) => {
          const connected = !!accounts?.some((a) => a.providerId === p)
          return (
            <li key={p}>
              <span className="method-mark">{p === 'google' ? <GoogleMark /> : <GitHubMark />}</span>
              <span className="method-name">
                {PROVIDER_NAMES[p]}
                <span className="caption">{!accounts ? '\u00a0' : connected ? 'Connected' : 'Not connected'}</span>
              </span>
              <button
                type="button"
                className="sm"
                disabled={!accounts || !!busy}
                onClick={() => void act(p, connected)}
              >
                {busy === p ? (connected ? 'Disconnecting…' : 'Opening…') : connected ? 'Disconnect' : 'Connect'}
              </button>
            </li>
          )
        })}
      </ul>
      {status.note && (
        <p
          className={status.bad ? 'form-error methods-note' : 'caption methods-note'}
          role={status.bad ? 'alert' : 'status'}
        >
          {status.bad ? <CircleAlert size={14} aria-hidden="true" /> : <Check size={14} aria-hidden="true" />}
          {status.note}
        </p>
      )}
    </Dialog>
  )
}

export function Avatar({ name, size }: { name: string; size?: 'lg' }) {
  return (
    <span className={size ? `avatar ${size}` : 'avatar'} aria-hidden="true">
      {initials(name)}
    </span>
  )
}

const initials = (name: string) =>
  name
    .split(/[\s@.]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('')

/** "Safari on iPhone", from a User-Agent string; good enough to tell sessions apart. */
export function browserOf(ua?: string | null): string {
  if (!ua) return 'An unknown browser'
  const pick = (pairs: Array<[RegExp, string]>, none: string) => pairs.find(([re]) => re.test(ua))?.[1] ?? none
  const browser = pick(
    [
      [/Edg\//, 'Edge'],
      [/Firefox\//, 'Firefox'],
      [/Chrome\//, 'Chrome'],
      [/Safari\//, 'Safari'],
      [/curl\//, 'curl'],
    ],
    'A browser'
  )
  const os = pick(
    [
      [/iPhone/, 'iPhone'],
      [/iPad/, 'iPad'],
      [/Android/, 'Android'],
      [/Mac OS X|Macintosh/, 'Mac'],
      [/Windows/, 'Windows'],
      [/Linux/, 'Linux'],
    ],
    ''
  )
  return os ? `${browser} on ${os}` : browser
}

export interface SessionRow {
  id: string
  userAgent?: string | null
  updatedAt: string
}

/** This browser's session and the person's others, newest first. */
export function useSessions() {
  const { data: sessions, reload } = usePolled<SessionRow[]>('/auth/list-sessions')
  const { data: here } = usePolled<{ session: { id: string } } | null>('/auth/get-session')
  const others = (sessions ?? [])
    .filter((s) => s.id !== here?.session.id)
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
  return { loaded: !!sessions, others, reload }
}

/** 0 to 4 filled segments and their label, from length and whether it has more than letters. */
export function strength(pw: string): { n: number; label: string; tone: 'red' | 'amber' | 'green' } {
  if (pw.length < 8) return { n: pw ? 1 : 0, label: pw ? 'Too short' : '', tone: 'red' }
  if (pw.length < 12) return { n: 2, label: 'Okay', tone: 'amber' }
  if (pw.length >= 14 && /[^a-zA-Z]/.test(pw)) return { n: 4, label: 'Strong', tone: 'green' }
  return { n: 3, label: 'Good', tone: 'green' }
}

/**
 * Changes the signed-in person's own password, and by default signs out their other sessions. Someone
 * who joined with Google or GitHub has none, so for them it sets a first one, without a current one.
 * API tokens keep working either way: they are revoked one by one in Settings › API tokens.
 */
export function ChangePasswordDialog({ onClose, onChanged }: { onClose: () => void; onChanged: () => void }) {
  const { user } = useMe()
  const { others } = useSessions()
  const { data: account } = usePolled<{ hasPassword: boolean }>('/account')
  const setting = account?.hasPassword === false
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [repeat, setRepeat] = useState('')
  const [show, setShow] = useState(false)
  const [revoke, setRevoke] = useState(true)
  const [busy, setBusy] = useState(false)
  const [wrong, setWrong] = useState<string>()
  const [error, setError] = useState<string>()
  const s = strength(next)
  const matches = repeat !== '' && repeat === next
  const mismatch = repeat !== '' && repeat !== next
  const valid = (setting || current !== '') && next.length >= 8 && matches
  const submit = async () => {
    if (!valid) return
    setBusy(true)
    setWrong(undefined)
    setError(undefined)
    try {
      if (setting) await api('/auth/set-password', json({ newPassword: next }))
      else
        await api('/auth/change-password', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ currentPassword: current, newPassword: next, revokeOtherSessions: revoke }),
        })
      onChanged()
    } catch (err) {
      const m = (err as Error).message
      if (/invalid password|incorrect/i.test(m)) setWrong('That isn\u2019t your current password.')
      else setError(m)
      setBusy(false)
    }
  }
  // Shown once it's known which of the two it is, so the form doesn't change under the cursor.
  if (!account) return null
  return (
    <Dialog
      title={setting ? 'Set a password' : 'Change password'}
      sub={
        setting
          ? `So you can also sign in as ${user?.email ?? 'you'} with a password. Your API tokens keep working.`
          : `For ${user?.email ?? 'you'}. Your API tokens keep working.`
      }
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
            {busy ? 'Saving…' : setting ? 'Set password' : 'Change password'}
          </button>
        </>
      }
    >
      {!setting && (
        <Field label="Current password" error={wrong}>
          <InputBox bad={!!wrong}>
            <input
              type="password"
              autoComplete="current-password"
              autoFocus
              value={current}
              onChange={(e) => (setCurrent(e.target.value), setWrong(undefined))}
            />
          </InputBox>
        </Field>
      )}
      <div className="dl-field">
        <div className="dl-label-row">
          <label className="dl-label" htmlFor="pw-new">
            New password
          </label>
          <span className="dl-strength-label" data-tone={s.tone} aria-hidden="true">
            {s.label}
          </span>
        </div>
        <InputBox>
          <input
            id="pw-new"
            type={show ? 'text' : 'password'}
            autoComplete="new-password"
            value={next}
            onChange={(e) => setNext(e.target.value)}
          />
          <button
            type="button"
            className="dl-icon"
            aria-label={show ? 'Hide password' : 'Show password'}
            onClick={() => setShow(!show)}
          >
            {show ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
          </button>
        </InputBox>
        <div className="dl-strength" data-tone={s.tone} aria-label={s.label ? `Strength: ${s.label}` : undefined}>
          {[1, 2, 3, 4].map((i) => (
            <i key={i} data-on={i <= s.n || undefined} />
          ))}
        </div>
      </div>
      <Field label="Repeat new password" error={mismatch ? 'The two passwords don\u2019t match.' : undefined}>
        <InputBox bad={mismatch}>
          <input
            type={show ? 'text' : 'password'}
            autoComplete="new-password"
            value={repeat}
            onChange={(e) => setRepeat(e.target.value)}
          />
          {matches && <Check size={14} className="dl-tick" aria-label="Matches" />}
        </InputBox>
      </Field>
      {!setting && (
        <label className="dl-check">
          <input type="checkbox" checked={revoke} onChange={(e) => setRevoke(e.target.checked)} />
          <span>
            Sign out my other sessions
            <small>
              {others.length
                ? `${others
                    .slice(0, 2)
                    .map((o) => `${browserOf(o.userAgent)}, last active ${formatAgo(Date.parse(o.updatedAt))}`)
                    .join('; ')}${others.length > 2 ? `; and ${others.length - 2} more` : ''}.`
                : 'You aren\u2019t signed in anywhere else.'}
            </small>
          </span>
        </label>
      )}
    </Dialog>
  )
}
