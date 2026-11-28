// Settings › Redaction: the job fields nobody sees in Bullship. The server hides them wherever it
// reads a job, so this page only edits the list; everyone can read it and admins change it.
import { EyeOff, X } from 'lucide-react'
import { useEffect, useState, type FormEvent } from 'react'
import type { RedactionResponse, RedactionSettings } from '@bullship/shared'
import { api, usePolled } from './api.ts'
import { useMe } from './auth.tsx'
import { useFlash, useHold } from './components.tsx'
import { Row, Saved, SectionHead } from './SettingsPage.tsx'

const PATH = '/settings/redaction'

export function RedactionSection() {
  const { auth, user } = useMe()
  const admin = !auth || user?.role === 'admin'
  const { data: saved, reload } = usePolled<RedactionResponse>(PATH)
  const hold = useHold(!!saved)
  const [draft, setDraft] = useState<RedactionSettings>()
  const [adding, setAdding] = useState('')
  const [note, flash] = useFlash()
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (saved && !draft) setDraft({ defaults: saved.defaults, fields: saved.fields })
  }, [saved])

  const r = draft ?? saved
  const changed = !!r && !!saved && (r.defaults !== saved.defaults || r.fields.join('\n') !== saved.fields.join('\n'))
  const set = (patch: Partial<RedactionSettings>) => setDraft((d) => r && { ...(d ?? r), ...patch })
  const add = (e: FormEvent) => {
    e.preventDefault()
    const more = adding
      .split(/[\s,]+/)
      .map((f) => f.trim())
      .filter((f) => f && !r?.fields.includes(f))
    if (r && more.length) set({ fields: [...r.fields, ...more] })
    setAdding('')
  }
  const save = async () => {
    if (!r) return
    setBusy(true)
    setError(undefined)
    try {
      const next = await api<RedactionResponse>(PATH, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ defaults: r.defaults, fields: r.fields }),
      })
      setDraft({ defaults: next.defaults, fields: next.fields })
      reload()
      flash('Saved')
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="st-section" aria-label="Redaction" hidden={hold}>
      <SectionHead title="Redaction">
        Job fields nobody sees in Bullship, admins included. They show as <span className="redacted">••• hidden</span>{' '}
        on job pages, in logs, return values and errors, and through the API and MCP. Payload search skips them.
      </SectionHead>
      <div className="st-rows">
        <Row
          label={<span id="rd-defaults">Hide common secret names</span>}
          help="Anywhere in a job, ignoring case and punctuation, so api_key counts as apiKey."
        >
          <button
            type="button"
            role="switch"
            className="switch"
            aria-checked={r?.defaults ?? false}
            aria-labelledby="rd-defaults"
            disabled={!r || !admin}
            onClick={() => set({ defaults: !r!.defaults })}
          >
            <span />
          </button>
        </Row>
        {saved && (
          <div className={r?.defaults ? 'st-row full' : 'st-row full off'}>
            <div className="chips">
              {saved.defaultFields.map((f) => (
                <span key={f} className="chip mono">
                  {f}
                </span>
              ))}
            </div>
          </div>
        )}
        <div className="st-row full">
          <div>
            <div className="st-label" id="rd-fields">
              Fields to hide
            </div>
            <div className="st-help">
              A name such as <span className="mono">iban</span> hides that key anywhere. A path such as{' '}
              <span className="mono">data.customer.ssn</span> or <span className="mono">returnvalue.receipt</span> hides
              one place; <span className="mono">*</span> stands for any one key or list item, as in{' '}
              <span className="mono">data.cards.*.number</span>.
            </div>
          </div>
          <div className="chips rd-fields" aria-labelledby="rd-fields">
            {r?.fields.map((f) => (
              <span key={f} className="chip mono">
                {f}
                {admin && (
                  <button
                    type="button"
                    className="chip-x"
                    aria-label={`Stop hiding ${f}`}
                    onClick={() => set({ fields: r.fields.filter((x) => x !== f) })}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                )}
              </span>
            ))}
            {r && !r.fields.length && <span className="caption">None added yet.</span>}
          </div>
          {admin && (
            <form className="rd-add" onSubmit={add}>
              <input
                className="mono"
                value={adding}
                onChange={(e) => setAdding(e.target.value)}
                placeholder="data.customer.ssn"
                aria-label="Field to hide"
                spellCheck={false}
              />
              <button type="submit" disabled={!adding.trim()}>
                Add
              </button>
            </form>
          )}
        </div>
      </div>
      <div className="st-bar">
        <span>
          {error ? (
            <span className="danger-text">{error}</span>
          ) : admin ? (
            <>
              <EyeOff size={14} aria-hidden="true" className="rd-bar-icon" /> For every connection. Jobs with hidden
              data can't be edited or duplicated here, since saving would write the dots into Redis.
            </>
          ) : (
            'Only admins change what is hidden.'
          )}
        </span>
        {admin && (
          <span className="st-ctl">
            <Saved note={note} />
            <button type="button" className="primary" disabled={!changed || busy} onClick={() => void save()}>
              Save
            </button>
          </span>
        )}
      </div>
    </section>
  )
}
