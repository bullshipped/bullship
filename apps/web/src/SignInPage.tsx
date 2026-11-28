// Sign-in, and on a new instance the form that creates the admin account. Geist: the Horn
// stack mark, one column, no card, the page's own background, like Vercel's login.
import { CircleAlert, Eye, EyeOff } from 'lucide-react'
import { useState, type FormEvent, type ReactNode } from 'react'
import { api } from './api.ts'
import { Logo } from './Logo.tsx'

/**
 * The first invalid field's problem in words, with that field focused and marked. The forms set
 * noValidate, so this replaces the browser's own bubble with the red line under the fields.
 */
function invalidField(form: HTMLFormElement): string | undefined {
  const fields = Array.from(form.elements).filter((el): el is HTMLInputElement => el instanceof HTMLInputElement)
  for (const el of fields) el.removeAttribute('aria-invalid')
  const el = fields.find((f) => f.willValidate && !f.validity.valid)
  if (!el) return undefined
  el.setAttribute('aria-invalid', 'true')
  el.focus()
  const label = el.closest('label')?.querySelector('.field-label')?.textContent?.toLowerCase() ?? el.name
  if (el.validity.valueMissing) return `Enter your ${label}.`
  if (el.validity.typeMismatch) return 'Enter an email address, such as you@company.com.'
  if (el.validity.tooShort) return `Use at least ${el.minLength} characters for the password.`
  return el.validationMessage
}

export function SignInPage({
  setup,
  reset,
  onSignedIn,
}: {
  setup: boolean
  /** Password reset by email is available. */
  reset?: boolean
  onSignedIn: () => void
}) {
  const [error, setError] = useState<string>()
  // A field the form itself rejects; it marks only that field, where a server error marks the password.
  const [problem, setProblem] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [forgot, setForgot] = useState(false)
  if (forgot) return <ForgotPassword onBack={() => setForgot(false)} />
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    setError(undefined)
    setProblem(invalidField(e.currentTarget))
    if (!e.currentTarget.checkValidity()) return
    const form = Object.fromEntries(new FormData(e.currentTarget))
    setBusy(true)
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
      <form
        className="signin-form"
        noValidate
        onSubmit={(e) => void submit(e)}
        aria-describedby={error || problem ? 'signin-error' : undefined}
      >
        <div className="signin-head">
          <span className="signin-mark">
            <Logo size={36} boxed />
          </span>
          <h1>{setup ? 'Welcome to Bullship' : 'Sign in to Bullship'}</h1>
          <p className="signin-lede">
            {setup
              ? 'Create the admin account. You add the rest of your team afterwards, in Settings › Members.'
              : 'Use the email and password your admin gave you.'}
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
            <input
              name="email"
              type="email"
              autoComplete={setup ? 'email' : 'username'}
              placeholder="you@company.com"
              required
              autoFocus={!setup}
            />
          </label>
          <label className="field">
            <span className="field-label">Password</span>
            <PasswordInput
              name="password"
              autoComplete={setup ? 'new-password' : 'current-password'}
              minLength={setup ? 8 : undefined}
              invalid={!!error}
            />
            {setup && <span className="field-help">At least 8 characters.</span>}
          </label>
          {(problem ?? error) && (
            <p id="signin-error" className="form-error" role="alert">
              <CircleAlert size={14} aria-hidden="true" />
              {problem ?? error}
            </p>
          )}
          <button type="submit" className="primary signin-submit" disabled={busy}>
            {busy ? (setup ? 'Creating account…' : 'Signing in…') : setup ? 'Create admin account' : 'Sign in'}
          </button>
        </div>
        <p className="signin-foot">
          {setup
            ? 'This account can add connections and people, and change every setting.'
            : 'No account yet? Ask a Bullship admin to add you.'}
          {!setup && reset && (
            <button type="button" className="signin-forgot" onClick={() => setForgot(true)}>
              Forgot your password?
            </button>
          )}
        </p>
      </form>
    </main>
  )
}

/** A password field with a show/hide button. */
export function PasswordInput(props: {
  name: string
  autoComplete: string
  minLength?: number
  invalid?: boolean
  autoFocus?: boolean
}) {
  const [show, setShow] = useState(false)
  return (
    <span className="pw">
      <input
        name={props.name}
        type={show ? 'text' : 'password'}
        autoComplete={props.autoComplete}
        minLength={props.minLength}
        aria-invalid={props.invalid || undefined}
        autoFocus={props.autoFocus}
        required
      />
      <button
        type="button"
        className="icon-btn"
        aria-label={show ? 'Hide password' : 'Show password'}
        aria-pressed={show}
        onClick={() => setShow((s) => !s)}
      >
        {show ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
      </button>
    </span>
  )
}

/** The shared frame of the sign-in screens: the mark, a title, a line under it, and the form. */
function Screen({
  title,
  lede,
  onSubmit,
  children,
}: {
  title: string
  lede: string
  onSubmit?: (e: FormEvent<HTMLFormElement>) => void
  children: ReactNode
}) {
  return (
    <main className="signin">
      <form className="signin-form" noValidate onSubmit={(e) => (e.preventDefault(), onSubmit?.(e))}>
        <div className="signin-head">
          <span className="signin-mark">
            <Logo size={36} boxed />
          </span>
          <h1>{title}</h1>
          <p className="signin-lede">{lede}</p>
        </div>
        <div className="signin-fields">{children}</div>
      </form>
    </main>
  )
}

const json = (body: unknown) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

/** Asks for a reset link. The answer is the same whether or not the address has an account. */
function ForgotPassword({ onBack }: { onBack: () => void }) {
  const [sent, setSent] = useState(false)
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    const problem = invalidField(e.currentTarget)
    if (problem) return setError(problem)
    const email = (e.currentTarget.elements.namedItem('email') as HTMLInputElement).value
    setBusy(true)
    setError(undefined)
    try {
      await api('/auth/request-password-reset', json({ email }))
      setSent(true)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }
  if (sent)
    return (
      <Screen
        title="Check your email"
        lede="If an account uses that address, a link to set a new password is on its way. It works for 30 minutes."
      >
        <button type="button" className="signin-submit" onClick={onBack}>
          Back to sign in
        </button>
      </Screen>
    )
  return (
    <Screen
      title="Reset your password"
      lede="Enter the email you sign in with, and Bullship emails you a link to set a new password."
      onSubmit={(e) => void submit(e)}
    >
      <label className="field">
        <span className="field-label">Email</span>
        <input name="email" type="email" autoComplete="username" placeholder="you@company.com" required autoFocus />
      </label>
      {error && (
        <p className="form-error" role="alert">
          <CircleAlert size={14} aria-hidden="true" />
          {error}
        </p>
      )}
      <button type="submit" className="primary signin-submit" disabled={busy}>
        {busy ? 'Sending…' : 'Email me a link'}
      </button>
      <button type="button" className="signin-submit" onClick={onBack}>
        Back to sign in
      </button>
    </Screen>
  )
}

/** The page a reset link opens (#/reset-password?token=…): set a new password, then sign in with it. */
export function ResetPasswordPage({ token, onDone }: { token: string; onDone: () => void }) {
  const [done, setDone] = useState(false)
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    const problem = invalidField(e.currentTarget)
    if (problem) return setError(problem)
    const newPassword = (e.currentTarget.elements.namedItem('password') as HTMLInputElement).value
    setBusy(true)
    setError(undefined)
    try {
      await api('/auth/reset-password', json({ newPassword, token }))
      setDone(true)
    } catch (err) {
      const message = (err as Error).message
      setError(/token/i.test(message) ? 'This link has expired or was used already. Ask for a new one.' : message)
    } finally {
      setBusy(false)
    }
  }
  if (done)
    return (
      <Screen title="Password changed" lede="You were signed out everywhere. Sign in with your new password.">
        <button type="button" className="primary signin-submit" onClick={onDone}>
          Sign in
        </button>
      </Screen>
    )
  return (
    <Screen title="Set a new password" lede="At least 8 characters." onSubmit={(e) => void submit(e)}>
      <label className="field">
        <span className="field-label">New password</span>
        <PasswordInput name="password" autoComplete="new-password" minLength={8} invalid={!!error} autoFocus />
      </label>
      {error && (
        <p className="form-error" role="alert">
          <CircleAlert size={14} aria-hidden="true" />
          {error}
        </p>
      )}
      <button type="submit" className="primary signin-submit" disabled={busy}>
        {busy ? 'Saving…' : 'Set password'}
      </button>
      <button type="button" className="signin-submit" onClick={onDone}>
        Back to sign in
      </button>
    </Screen>
  )
}
