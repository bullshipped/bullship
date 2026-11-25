// Who is signed in, and what their role allows. AuthGate shows the sign-in page until there is
// a user; any API call that answers 401 (session expired or revoked) sends the user back to it.
import { LogOut } from 'lucide-react'
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { atLeast, type MeResponse, type Role } from '@bullship/shared'
import { api } from './api.ts'
import { SignInPage } from './SignInPage.tsx'

export const SIGNED_OUT = 'bullship:signed-out'

const Me = createContext<MeResponse>({ auth: false, setup: false, user: null })

export function AuthGate({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<MeResponse>()
  const [error, setError] = useState<string>()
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
  if (error && !me) return <div className="error">{error}</div>
  if (!me) return null
  if (me.auth && !me.user) return <SignInPage setup={me.setup} onSignedIn={() => void load()} />
  return <Me.Provider value={me}>{children}</Me.Provider>
}

export const useMe = () => useContext(Me)

/** Why the signed-in user cannot do something that needs `min`, or false when they can. Pass it as an Action's disabledReason. */
export function useDenied(min: Role): string | false {
  const { auth, user } = useMe()
  return !auth || atLeast(user?.role, min) ? false : `Needs the ${min} role`
}

export async function signOut() {
  await api('/auth/sign-out', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
  window.dispatchEvent(new Event(SIGNED_OUT))
}

/** The signed-in person at the bottom of the sidebar, with their role and Sign out. */
export function UserMenu() {
  const { auth, user } = useMe()
  const [open, setOpen] = useState(false)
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
  if (!auth || !user) return null
  return (
    <div className="user" ref={ref}>
      <button type="button" className="user-btn" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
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
          <button type="button" role="menuitem" onClick={() => void signOut()} autoFocus>
            <LogOut size={14} aria-hidden="true" />
            Sign out
          </button>
        </div>
      )}
    </div>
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
