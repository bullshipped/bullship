// Sign-in, and on a new instance the form that creates the admin account. Geist: the Horn
// stack mark, one column, no card, the page's own background, like Vercel's login.
import { CircleAlert, Eye, EyeOff } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { api } from './api.ts'
import { Logo } from './Logo.tsx'

export function SignInPage({ setup, onSignedIn }: { setup: boolean; onSignedIn: () => void }) {
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [show, setShow] = useState(false)
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const form = Object.fromEntries(new FormData(e.currentTarget))
    setBusy(true)
    setError(undefined)
    try {
      await api(setup ? '/auth/sign-up/email' : '/auth/sign-in/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(form),
      })
      onSignedIn()
    } catch (err) {
      setError((err as Error).message)
      setBusy(false)
    }
  }
  return (
    <main className="signin">
      <form className="signin-form" onSubmit={(e) => void submit(e)} aria-describedby={error ? 'signin-error' : undefined}>
        <div className="signin-head">
          <span className="signin-mark">
            <Logo size={36} />
          </span>
          <h1>{setup ? 'Welcome to Bullship' : 'Sign in to Bullship'}</h1>
          <p className="signin-lede">
            {setup ? 'Create the admin account. You add the rest of your team afterwards, in Settings › Users.' : 'Use the email and password your admin gave you.'}
          </p>
        </div>
        <div className="signin-fields">
          {setup && (
            <label className="field">
              <span className="field-label">Name</span>
              <input name="name" autoComplete="name" placeholder="Ada Lovelace" required autoFocus />
            </label>
          )}
          <label className="field">
            <span className="field-label">Email</span>
            <input name="email" type="email" autoComplete={setup ? 'email' : 'username'} placeholder="you@company.com" required autoFocus={!setup} />
          </label>
          <label className="field">
            <span className="field-label">Password</span>
            <span className="pw">
              <input
                name="password"
                type={show ? 'text' : 'password'}
                autoComplete={setup ? 'new-password' : 'current-password'}
                minLength={setup ? 8 : undefined}
                aria-invalid={!!error || undefined}
                required
              />
              <button type="button" className="icon-btn" aria-label={show ? 'Hide password' : 'Show password'} aria-pressed={show} onClick={() => setShow((s) => !s)}>
                {show ? <EyeOff size={15} aria-hidden="true" /> : <Eye size={15} aria-hidden="true" />}
              </button>
            </span>
            {setup && <span className="field-help">At least 8 characters.</span>}
          </label>
          {error && (
            <p id="signin-error" className="form-error" role="alert">
              <CircleAlert size={14} aria-hidden="true" />
              {error}
            </p>
          )}
          <button type="submit" className="primary signin-submit" disabled={busy}>
            {busy ? (setup ? 'Creating account…' : 'Signing in…') : setup ? 'Create admin account' : 'Sign in'}
          </button>
        </div>
        <p className="signin-foot">
          {setup ? 'This account can add connections and people, and change every setting.' : 'No account yet? Ask a Bullship admin to add you.'}
        </p>
      </form>
    </main>
  )
}
