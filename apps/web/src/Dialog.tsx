// The dialog shell every form dialog uses: a scrim, a box with a header, a scrolling body and a
// footer of 28px buttons. Esc and the scrim close it, and Tab stays inside while it is open.
import { CircleAlert, X } from 'lucide-react'
import { useEffect, useRef, type FormEvent, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'

const FOCUSABLE =
  'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea, a[href], [tabindex="0"]'

export function Dialog({
  title,
  sub,
  icon,
  wide,
  onClose,
  onSubmit,
  foot,
  children,
}: {
  title: ReactNode
  sub?: ReactNode
  /** Shown before the title, such as the red circle on a destructive dialog. */
  icon?: ReactNode
  /** 580px instead of 480px. */
  wide?: boolean
  onClose: () => void
  onSubmit?: () => void
  /** The footer: status text first, then the buttons. */
  foot: ReactNode
  children: ReactNode
}) {
  const box = useRef<HTMLFormElement>(null)
  const close = useRef(onClose)
  close.current = onClose
  useTabTrap(box)
  useEffect(() => {
    const el = box.current!
    const first = el.querySelector<HTMLElement>('[autofocus]') ?? el.querySelector<HTMLElement>('.dl-body ' + FOCUSABLE)
    first?.focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        close.current()
      }
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [])
  const submit = (e: FormEvent) => {
    e.preventDefault()
    onSubmit?.()
  }
  return createPortal(
    <div className="dl-scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <form
        ref={box}
        className={wide ? 'dl wide' : 'dl'}
        role="dialog"
        aria-modal="true"
        aria-labelledby="dl-title"
        onSubmit={submit}
        noValidate
      >
        <header className={icon ? 'dl-head has-icon' : 'dl-head'}>
          {icon}
          <div className="dl-titles">
            <h2 id="dl-title">{title}</h2>
            {sub && <p className="dl-sub">{sub}</p>}
          </div>
          <button type="button" className="icon-btn dl-x" aria-label="Close" onClick={onClose}>
            <X size={14} aria-hidden="true" />
          </button>
        </header>
        <div className="dl-body">{children}</div>
        <footer className="dl-foot">{foot}</footer>
      </form>
    </div>,
    document.body
  )
}

/**
 * Keeps Tab inside a modal (this dialog, or a drawer) while it is open, and gives focus back to
 * what had it when the modal closes. A modal opened on top of this one handles its own Tab.
 */
export function useTabTrap(ref: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null
    const onKey = (e: KeyboardEvent) => {
      const el = ref.current
      const at = document.activeElement
      if (e.key !== 'Tab' || !el || (at && !el.contains(at) && at.closest('[aria-modal="true"]'))) return
      const all = [...el.querySelectorAll<HTMLElement>(FOCUSABLE)]
      if (!all.length) return
      const [a, z] = [all[0]!, all[all.length - 1]!]
      const wrapTo =
        !at || !el.contains(at) ? (e.shiftKey ? z : a) : e.shiftKey ? (at === a ? z : null) : at === z ? a : null
      if (wrapTo) {
        e.preventDefault()
        wrapTo.focus()
      }
    }
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('keydown', onKey, true)
      before?.focus?.()
    }
  }, [ref])
}

/** A labelled field: label (with an optional note on the right), the control, then a hint or an error. */
export function Field({
  label,
  note,
  hint,
  error,
  children,
}: {
  label: ReactNode
  note?: ReactNode
  hint?: ReactNode
  error?: ReactNode
  children: ReactNode
}) {
  return (
    <label className="dl-field">
      <span className="dl-label">
        {label}
        {note && <span className="dl-note">{note}</span>}
      </span>
      {children}
      {error ? (
        <span className="dl-error" role="alert">
          <CircleAlert size={12} aria-hidden="true" />
          {error}
        </span>
      ) : (
        hint && <span className="dl-hint">{hint}</span>
      )}
    </label>
  )
}

/** The 34px input wrapper; trailing children are icon buttons or a tick. */
export function InputBox({ bad, mono, children }: { bad?: boolean; mono?: boolean; children: ReactNode }) {
  return <span className={`dl-input${bad ? ' bad' : ''}${mono ? ' mono' : ''}`}>{children}</span>
}
