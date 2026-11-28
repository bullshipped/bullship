// Add destination: pick Slack, PagerDuty or a webhook, fill in its URL or key, and send a test.
// Add stays disabled until a test passes with the settings as they are now, so a typo in a
// webhook URL is caught here rather than when the first alert fires.
import { Check, Eye, EyeOff, Hash, Mail, RefreshCw, Siren, Webhook, type LucideIcon } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import type { Destination, DestinationTest, GeneralSettings, NewDestination, PagerDutySeverity } from '@bullship/shared'
import { api, usePolled } from './api.ts'
import { Dialog, Field, InputBox } from './Dialog.tsx'
import { Logo } from './Logo.tsx'
import { hm } from './AlertChart.tsx'

type Kind = 'slack' | 'pagerduty' | 'webhook' | 'email'

const TILES: Array<{ kind: Kind; label: string; Icon: LucideIcon }> = [
  { kind: 'slack', label: 'Slack', Icon: Hash },
  { kind: 'pagerduty', label: 'PagerDuty', Icon: Siren },
  { kind: 'webhook', label: 'Webhook', Icon: Webhook },
  { kind: 'email', label: 'Email', Icon: Mail },
]
const SERVICE: Record<Kind, string> = {
  slack: 'Slack',
  pagerduty: 'PagerDuty',
  webhook: 'Webhook',
  email: 'The mail server',
}
const SLACK_URL = /^https:\/\/hooks\.slack\.com\/services\/\S+$/
const randomSecret = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => b.toString(16).padStart(2, '0')).join('')

/** The URL with each path segment after the first cut to its first characters, as Bullship shows saved ones. */
function maskUrl(url: string): string {
  try {
    const u = new URL(url)
    const [first, ...rest] = u.pathname.split('/').filter(Boolean)
    const parts = rest.map((p, i) => (i === rest.length - 1 ? '••••••••' : `${p.slice(0, 3)}••••`))
    return `${u.protocol}//${u.host}/${[first, ...parts].filter(Boolean).join('/')}`
  } catch {
    return url
  }
}

export function DestinationDialog({ onClose, onAdded }: { onClose: () => void; onAdded: (d: Destination) => void }) {
  const { data: general } = usePolled<GeneralSettings>('/settings')
  const [kind, setKind] = useState<Kind>('slack')
  const [name, setName] = useState('')
  const [channel, setChannel] = useState('')
  const [target, setTarget] = useState('')
  const [severity, setSeverity] = useState<PagerDutySeverity>('error')
  const [secret, setSecret] = useState('')
  const [editing, setEditing] = useState(false)
  const [showKey, setShowKey] = useState(false)
  const [test, setTest] = useState<DestinationTest & { kind: Kind }>()
  const [testing, setTesting] = useState(false)
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)

  // A new type, URL or key needs a new test.
  const reset = () => (setTest(undefined), setError(undefined))
  const input = (): NewDestination => ({
    kind,
    label: name.trim(),
    target: target.trim(),
    ...(kind === 'slack' && { channel: channel.trim() }),
    ...(kind === 'pagerduty' && { severity }),
    ...(kind === 'webhook' && secret.trim() && { secret: secret.trim() }),
  })
  const ready =
    kind === 'slack'
      ? SLACK_URL.test(target.trim())
      : kind === 'pagerduty'
        ? /^[\w-]{20,64}$/.test(target.trim())
        : kind === 'email'
          ? /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(target.trim())
          : /^https?:\/\/\S+$/.test(target.trim())
  const named = kind !== 'slack' || !!(name.trim() || channel.trim())

  const sendTest = async () => {
    setTesting(true)
    setError(undefined)
    try {
      setTest({ ...(await api<DestinationTest>('/alert-destinations/test', post(input()))), kind })
    } catch (e) {
      setTest({ ok: false, ms: 0, error: (e as Error).message, kind })
    } finally {
      setTesting(false)
    }
  }
  const add = async () => {
    if (!test?.ok) return
    setBusy(true)
    try {
      onAdded(await api<Destination>('/destinations', post(input())))
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
    }
  }

  return (
    <Dialog
      wide
      title="Add destination"
      sub="Somewhere alert rules can send. Every connection can use it."
      onClose={onClose}
      onSubmit={() => void (test?.ok ? add() : sendTest())}
      foot={
        <>
          <span className="dl-status" role="status">
            {error ? (
              <span className="danger-text">{error}</span>
            ) : test?.ok ? (
              <span
                className="dl-ok"
                title={`Test sent · ${SERVICE[test.kind]} answered ${test.status} in ${test.ms} ms`}
              >
                <Check size={14} aria-label="Test sent:" />
                {test.status} in {test.ms} ms
              </span>
            ) : test ? (
              <span className="danger-text" title={test.error}>
                Test failed · {test.error}
                {test.status && !test.error?.startsWith(String(test.status)) ? ` (${test.status})` : ''}
              </span>
            ) : testing ? (
              <span className="muted">Sending…</span>
            ) : null}
          </span>
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="button" disabled={!ready || !named || testing} onClick={() => void sendTest()}>
            Send test
          </button>
          <button type="submit" className="primary" disabled={!test?.ok || busy}>
            Add destination
          </button>
        </>
      }
    >
      <div className="dl-tiles" role="radiogroup" aria-label="Type">
        {TILES.map(({ kind: k, label, Icon }) =>
          k === 'email' && !general?.email ? (
            <span
              key={k}
              className="dl-tile"
              role="radio"
              aria-checked="false"
              aria-disabled="true"
              title="Bullship can't send email yet: it needs an SMTP server"
            >
              <Icon size={18} aria-hidden="true" />
              {label}
              <small>Needs SMTP</small>
            </span>
          ) : (
            <button
              key={k}
              type="button"
              className="dl-tile"
              role="radio"
              aria-checked={kind === k}
              onClick={() => {
                if (k === kind) return
                setKind(k)
                setTarget('')
                reset()
              }}
            >
              <Icon size={18} aria-hidden="true" />
              {label}
            </button>
          )
        )}
      </div>

      {kind === 'slack' ? (
        <div className="dl-two">
          <Field label="Name" hint="How it shows in the rule editor.">
            <InputBox>
              <input value={name} placeholder="Payments on-call" onChange={(e) => setName(e.target.value)} />
            </InputBox>
          </Field>
          <Field label="Channel" hint="Slack doesn't say which; type it so the alert shows where it goes.">
            <InputBox>
              <input value={channel} placeholder="#payments-oncall" onChange={(e) => setChannel(e.target.value)} />
            </InputBox>
          </Field>
        </div>
      ) : (
        <Field label="Name" note="optional" hint="How it shows in the rule editor.">
          <InputBox>
            <input
              value={name}
              placeholder={kind === 'pagerduty' ? 'Payments escalation' : kind === 'email' ? 'On-call' : 'Ops webhook'}
              onChange={(e) => setName(e.target.value)}
            />
          </InputBox>
        </Field>
      )}

      {kind === 'slack' && (
        <Field
          label="Incoming webhook URL"
          hint="In Slack: Apps › Incoming Webhooks › Add to a channel, then paste the URL. It stays encrypted on Bullship's server."
        >
          <InputBox mono>
            <input
              value={editing || !target ? target : maskUrl(target)}
              placeholder="https://hooks.slack.com/services/…"
              spellCheck={false}
              autoComplete="off"
              onFocus={() => setEditing(true)}
              onBlur={() => setEditing(false)}
              onChange={(e) => (setTarget(e.target.value), reset())}
            />
            {SLACK_URL.test(target.trim()) && (
              <Check size={14} className="dl-tick" aria-label="Looks like a Slack webhook" />
            )}
          </InputBox>
        </Field>
      )}

      {kind === 'pagerduty' && (
        <>
          <Field
            label="Integration key"
            hint="In PagerDuty: Service › Integrations › Events API v2. Copy the integration (routing) key."
          >
            <InputBox mono>
              <input
                type={showKey ? 'text' : 'password'}
                value={target}
                spellCheck={false}
                autoComplete="off"
                placeholder="R0123456789ABCDEFGHIJKLMNOPQRSTU"
                onChange={(e) => (setTarget(e.target.value), reset())}
              />
              <button
                type="button"
                className="dl-icon"
                aria-label={showKey ? 'Hide key' : 'Show key'}
                onClick={() => setShowKey(!showKey)}
              >
                {showKey ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
              </button>
            </InputBox>
          </Field>
          <div className="dl-two">
            <Field label="Severity">
              <InputBox>
                <select value={severity} onChange={(e) => setSeverity(e.target.value as PagerDutySeverity)}>
                  {(['critical', 'error', 'warning', 'info'] as const).map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </select>
              </InputBox>
            </Field>
            <Field label="When it resolves">
              <InputBox>
                <span className="dl-static">Resolve the incident</span>
              </InputBox>
            </Field>
          </div>
        </>
      )}

      {kind === 'email' && (
        <Field
          label="Address"
          hint="Bullship emails it when an alert fires and when it resolves, through BULLSHIP_SMTP_URL."
        >
          <InputBox mono>
            <input
              type="email"
              value={target}
              spellCheck={false}
              autoComplete="off"
              placeholder="oncall@example.com"
              onChange={(e) => (setTarget(e.target.value), reset())}
            />
          </InputBox>
        </Field>
      )}

      {kind === 'webhook' && (
        <>
          <Field label="URL" hint="Bullship POSTs JSON when an alert fires and when it resolves.">
            <InputBox mono>
              <input
                value={target}
                spellCheck={false}
                autoComplete="off"
                placeholder="https://ops.example.com/hooks/bullship"
                onChange={(e) => (setTarget(e.target.value), reset())}
              />
            </InputBox>
          </Field>
          <Field
            label="Signing secret"
            note="optional"
            hint={
              <>
                Sent as an <code>X-Bullship-Signature</code> header: <code>sha256=</code> and the HMAC-SHA256 of the
                body with this secret.
              </>
            }
          >
            <InputBox mono>
              <input
                value={secret}
                spellCheck={false}
                autoComplete="off"
                placeholder="None"
                onChange={(e) => (setSecret(e.target.value), reset())}
              />
              <button
                type="button"
                className="dl-icon"
                aria-label="Generate a secret"
                title="Generate a secret"
                onClick={() => (setSecret(randomSecret()), reset())}
              >
                <RefreshCw size={14} aria-hidden="true" />
              </button>
            </InputBox>
          </Field>
        </>
      )}

      <Preview kind={kind} channel={channel} />
    </Dialog>
  )
}

const post = (body: unknown) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

/** What an alert looks like at the destination, with a sample alert. */
function Preview({ kind, channel }: { kind: Kind; channel: string }) {
  const sample = { rule: 'Failure spike', queue: 'email.send', connection: 'production' }
  if (kind === 'slack')
    return (
      <PreviewCard head={`How alerts look in ${channel.trim() || 'Slack'}`} aside="fired · resolved">
        <div className="dl-slack">
          <span className="dl-slack-av">
            <Logo size={18} boxed />
          </span>
          <div>
            <div className="dl-slack-who">
              <b>Bullship</b> <span>APP {hm(Date.now())}</span>
            </div>
            <div className="dl-slack-att">
              <b>
                {sample.rule} fired on {sample.queue}
              </b>
              <span>343 failed in 5 min, threshold 50 · top error SMTPConnectError</span>
              <span className="dl-link">Open in Bullship →</span>
            </div>
          </div>
        </div>
      </PreviewCard>
    )
  if (kind === 'pagerduty')
    return (
      <PreviewCard head="Each fired alert opens one incident, keyed by rule and queue" aside="Events API v2">
        <Json
          value={{
            routing_key: '••••',
            event_action: 'trigger',
            dedup_key: `bullship:<rule>:${sample.queue}`,
            payload: { summary: `${sample.rule} fired on ${sample.queue}`, source: 'bullship', severity: 'error' },
          }}
        />
        <p className="dl-json-note">Resolving sends event_action resolve with the same dedup_key.</p>
      </PreviewCard>
    )
  return (
    <PreviewCard head="Body" aside="POST · application/json">
      <Json
        value={{
          event: 'alert.fired',
          rule: sample.rule,
          connection: sample.connection,
          queue: sample.queue,
          value: 343,
          threshold: 50,
          window: '5 min',
          url: 'https://bullship.example.com/#/c/production/alerts',
        }}
      />
    </PreviewCard>
  )
}

function PreviewCard({ head, aside, children }: { head: string; aside: string; children: ReactNode }) {
  return (
    <div className="dl-preview">
      <div className="dl-preview-head">
        <span>{head}</span>
        <span>{aside}</span>
      </div>
      <div className="dl-preview-body">{children}</div>
    </div>
  )
}

/** JSON with keys muted and values in the text colour. */
function Json({ value }: { value: unknown }) {
  const lines: ReactNode[] = []
  const walk = (v: unknown, indent: string, key: string | null, last: boolean) => {
    const k = key === null ? null : <span>"{key}": </span>
    const comma = last ? '' : ','
    if (v && typeof v === 'object') {
      const entries = Object.entries(v)
      lines.push(
        <div key={lines.length}>
          {indent}
          {k}
          {'{'}
        </div>
      )
      entries.forEach(([ck, cv], i) => walk(cv, indent + '  ', ck, i === entries.length - 1))
      lines.push(
        <div key={lines.length}>
          {indent}
          {'}'}
          {comma}
        </div>
      )
    } else
      lines.push(
        <div key={lines.length}>
          {indent}
          {k}
          <b>{JSON.stringify(v)}</b>
          {comma}
        </div>
      )
  }
  walk(value, '', null, true)
  return <pre className="dl-json">{lines}</pre>
}
