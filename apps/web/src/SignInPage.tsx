// Sign-in, and on a new instance the form that creates the admin account. Geist: the Horn
// stack mark, one column, no card, the page's own background, like Vercel's login.
import { CircleAlert, Eye, EyeOff } from 'lucide-react'
import { useState, type FormEvent, type ReactNode } from 'react'
import type { Provider } from '@bullship/shared'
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

export const PROVIDER_NAMES: Record<Provider, string> = { google: 'Google', github: 'GitHub' }

/**
 * What went wrong, when Google or GitHub sent the person back with ?error=<code>&via=<provider>.
 * The code comes from the address bar, so only known codes are put in words, never the text itself.
 */
export function providerError(search: string): string | undefined {
  const params = new URLSearchParams(search)
  const code = params.get('error')
  if (!code) return undefined
  const via = params.get('via')
  const name = PROVIDER_NAMES[via as Provider] ?? 'that provider'
  const connecting = params.has('connect')
  if (code === 'access_denied') return `${connecting ? 'Connecting' : 'Signing in with'} ${name} was cancelled.`
  if (code === 'no_admin_yet') return 'Create the admin account first. Google and GitHub sign people in after that.'
  if (code === 'signup_disabled')
    return `No Bullship account is connected to that ${name} account. Ask a Bullship admin to add you, or sign in with your password and connect ${name} from the menu under your name.`
  if (code === 'account_not_linked')
    return `A Bullship account already uses that email. Sign in with its password, then connect ${name} from the menu under your name.`
  if (code === 'not_allowed')
    return via === 'github'
      ? 'That GitHub account isn’t an active member of the organization this Bullship lets in.'
      : 'That Google account isn’t in a Google Workspace this Bullship lets in.'
  if (code === 'email_not_verified') return `${name} hasn’t verified that account’s email address.`
  if (code === 'account_already_linked_to_different_user')
    return `That ${name} account is already connected to another Bullship account.`
  if (/^(state_|invalid_code|no_code)/.test(code))
    return `That ${connecting ? 'attempt' : 'sign-in'} expired or was started in another tab or browser. Try again.`
  return `${connecting ? 'Connecting' : 'Signing in with'} ${name} didn’t work. Try again, or ask a Bullship admin.`
}

export function SignInPage({
  setup,
  reset,
  providers = [],
  onSignedIn,
}: {
  setup: boolean
  /** Password reset by email is available. */
  reset?: boolean
  /** Google and GitHub, when this Bullship set them up. */
  providers?: Provider[]
  onSignedIn: () => void
}) {
  // Read once: the address bar is cleaned at once so a reload doesn't show it again.
  const [providerProblem] = useState(() => {
    const message = providerError(location.search)
    if (location.search) history.replaceState(null, '', location.pathname + location.hash)
    return message
  })
  const [redirecting, setRedirecting] = useState<Provider>()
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
  const continueWith = async (provider: Provider) => {
    setRedirecting(provider)
    setError(undefined)
    try {
      // The server picks where the provider sends the person back; the page only names the provider.
      const { url } = await api<{ url: string }>('/auth/sign-in/social', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider }),
      })
      location.assign(url)
    } catch (err) {
      setError((err as Error).message)
      setRedirecting(undefined)
    }
  }
  const alternatives = setup ? [] : providers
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
              : alternatives.length
                ? `Continue with ${alternatives.map((p) => PROVIDER_NAMES[p]).join(' or ')}, or use your email and password.`
                : 'Use the email and password your admin gave you.'}
          </p>
        </div>
        {alternatives.length > 0 && (
          <div className="signin-alt">
            <div className="signin-providers">
              {alternatives.map((p) => (
                <button
                  key={p}
                  type="button"
                  className="signin-provider"
                  disabled={!!redirecting}
                  onClick={() => void continueWith(p)}
                >
                  {p === 'google' ? <GoogleMark /> : <GitHubMark />}
                  {redirecting === p ? `Opening ${PROVIDER_NAMES[p]}…` : `Continue with ${PROVIDER_NAMES[p]}`}
                </button>
              ))}
              {providerProblem && !error && (
                <p className="form-error" role="alert">
                  <CircleAlert size={14} aria-hidden="true" />
                  {providerProblem}
                </p>
              )}
            </div>
            <p className="signin-or" aria-hidden="true">
              <span>or</span>
            </p>
          </div>
        )}
        <div className="signin-fields">
          {providerProblem && !alternatives.length && (
            <p className="form-error" role="alert">
              <CircleAlert size={14} aria-hidden="true" />
              {providerProblem}
            </p>
          )}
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

/** Google's "G", in its own colors, as Google's sign-in branding asks. */
export function GoogleMark() {
  return (
    <svg width="16" height="16" viewBox="0 0 48 48" aria-hidden="true">
      <path
        fill="#EA4335"
        d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
      />
      <path
        fill="#4285F4"
        d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
      />
      <path
        fill="#FBBC05"
        d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
      />
      <path
        fill="#34A853"
        d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
      />
    </svg>
  )
}

/** GitHub's mark, in the text color, so it stays visible in dark mode. */
export function GitHubMark() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" />
    </svg>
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
