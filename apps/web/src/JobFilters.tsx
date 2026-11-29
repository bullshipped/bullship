// The Jobs tab's Filter popover (a field list, then one editor per field) and the chips that
// show applied filters. See jobFilters.ts for the URL model.
import {
  ArrowUpWideNarrow,
  Braces,
  Calendar,
  ChevronLeft,
  RotateCcw,
  Search,
  Tag,
  Timer,
  TriangleAlert,
  X,
} from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { FilterProgress, JobTab, QueueErrorsResponse } from '@bullship/shared'
import { formatAgo, formatCount, usePolled } from './api.ts'
import {
  FIELDS,
  activeFields,
  chipText,
  clearAll,
  filterParams,
  hhmm,
  isSet,
  validClock,
  type FilterField,
  type JobFilters,
} from './jobFilters.ts'

type Params = Record<string, string | undefined>

const FIELD_INFO: Record<FilterField, { label: string; icon: ReactNode }> = {
  name: { label: 'Name', icon: <Tag size={14} aria-hidden="true" /> },
  time: { label: 'Time added, started or finished', icon: <Calendar size={14} aria-hidden="true" /> },
  priority: { label: 'Priority', icon: <ArrowUpWideNarrow size={14} aria-hidden="true" /> },
  attempts: { label: 'Attempts', icon: <RotateCcw size={14} aria-hidden="true" /> },
  duration: { label: 'Duration', icon: <Timer size={14} aria-hidden="true" /> },
  error: { label: 'Error', icon: <TriangleAlert size={14} aria-hidden="true" /> },
  data: { label: 'Data contains', icon: <Braces size={14} aria-hidden="true" /> },
}
const EDITOR_TITLE: Record<FilterField, string> = {
  ...Object.fromEntries(FIELDS.map((f) => [f, FIELD_INFO[f].label])),
  time: 'Time',
} as Record<FilterField, string>

/**
 * The popover under the Filter button. `field` opens straight into that field's editor (from a
 * chip); otherwise it starts on the field list. Applying calls onApply with URL changes.
 */
export function FilterPopover(props: {
  base: string
  tab: JobTab
  filters: JobFilters
  field: FilterField | null
  onApply: (params: Params) => void
  onClose: () => void
}) {
  const [field, setField] = useState<FilterField | null>(props.field)
  const [query, setQuery] = useState('')
  const [draft, setDraft] = useState<JobFilters>(props.filters)
  const ref = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const t = e.target as Element
      if (!ref.current?.contains(t) && !t.closest('.filter-btn, .chip-main')) props.onClose()
    }
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && props.onClose()
    document.addEventListener('pointerdown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [props.onClose])
  useEffect(() => {
    if (!field) inputRef.current?.focus()
    else ref.current?.querySelector<HTMLElement>('.fp-body input, .fp-body button')?.focus()
  }, [field])

  const open = (f: FilterField) => {
    setDraft(props.filters)
    setField(f)
  }
  const shown = FIELDS.filter((f) => FIELD_INFO[f].label.toLowerCase().includes(query.trim().toLowerCase()))
  const set = (patch: Partial<JobFilters>) => setDraft((d) => ({ ...d, ...patch }))
  const valid = field !== 'time' || (validClock(draft.from) && validClock(draft.to))
  const apply = () => {
    if (!field || !valid) return
    // Picking an error group shows the Failed tab, where those jobs are.
    props.onApply({
      ...filterParams(field, draft),
      ...(field === 'error' && draft.err && props.tab !== 'failed' ? { tab: 'failed' } : {}),
    })
    props.onClose()
  }

  return (
    <div
      ref={ref}
      className={field ? 'popover fp editing' : 'popover fp'}
      role="dialog"
      aria-label={field ? `Filter by ${EDITOR_TITLE[field]}` : 'Filter jobs'}
    >
      {!field ? (
        <>
          <label className="fp-search">
            <Search size={14} aria-hidden="true" />
            <input
              ref={inputRef}
              placeholder="Filter by…"
              aria-label="Filter by field"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && shown[0] && open(shown[0])}
            />
            <kbd aria-hidden="true">F</kbd>
          </label>
          <div className="fp-list" role="menu">
            {shown.map((f) => {
              const c = isSet(f, props.filters) ? chipText(f, props.filters) : null
              return (
                <button key={f} type="button" role="menuitem" onClick={() => open(f)}>
                  {FIELD_INFO[f].icon}
                  <span>{FIELD_INFO[f].label}</span>
                  <span className="fp-value">
                    {c ? (
                      <>
                        {c.op} <span className={c.mono ? 'mono' : undefined}>{c.value}</span>
                      </>
                    ) : f === 'data' ? (
                      'scans payloads'
                    ) : null}
                  </span>
                </button>
              )
            })}
            {shown.length === 0 && <p className="caption fp-empty">No field matches.</p>}
          </div>
        </>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            apply()
          }}
        >
          <header className="fp-head">
            <button type="button" className="icon-btn" aria-label="Back to fields" onClick={() => setField(null)}>
              <ChevronLeft size={14} aria-hidden="true" />
            </button>
            <span>{EDITOR_TITLE[field]}</span>
          </header>
          <div className="fp-body">
            <Editor field={field} draft={draft} set={set} base={props.base} tab={props.tab} />
          </div>
          <footer className="fp-foot">
            <button type="button" onClick={props.onClose}>
              Cancel
            </button>
            <button type="submit" className="primary" disabled={!valid}>
              Apply
            </button>
          </footer>
        </form>
      )}
    </div>
  )
}

function Editor({
  field,
  draft,
  set,
  base,
  tab,
}: {
  field: FilterField
  draft: JobFilters
  set: (p: Partial<JobFilters>) => void
  base: string
  tab: JobTab
}) {
  switch (field) {
    case 'name':
      return <NameEditor draft={draft} set={set} base={base} tab={tab} />
    case 'time': {
      const preset = (min: number) => set({ from: hhmm(Date.now() - min * 60_000), to: '' })
      return (
        <div className="fp-grid">
          <div className="seg" role="group" aria-label="Which time">
            {(['added', 'started', 'finished'] as const).map((t) => (
              <button key={t} type="button" aria-pressed={draft.tf === t} onClick={() => set({ tf: t })}>
                {t[0].toUpperCase() + t.slice(1)}
              </button>
            ))}
          </div>
          <div className="fp-row">
            <label className="fp-field">
              <span className="caption">From</span>
              <input
                className="mono"
                placeholder="13:00"
                value={draft.from}
                aria-invalid={!validClock(draft.from)}
                onChange={(e) => set({ from: e.target.value })}
              />
            </label>
            <label className="fp-field">
              <span className="caption">To</span>
              <input
                className="mono"
                placeholder="now"
                value={draft.to}
                aria-invalid={!validClock(draft.to)}
                onChange={(e) => set({ to: e.target.value })}
              />
            </label>
          </div>
          <div className="fp-presets">
            <button type="button" className="sm" onClick={() => preset(15)}>
              Last 15 min
            </button>
            <button type="button" className="sm" onClick={() => preset(60)}>
              Last hour
            </button>
            <button type="button" className="sm" onClick={() => preset(360)}>
              Last 6 h
            </button>
          </div>
          <p className="caption">24-hour times today. A time later than now means yesterday.</p>
        </div>
      )
    }
    case 'priority':
      return (
        <div className="fp-grid">
          <div className="fp-row">
            <label className="fp-field">
              <span className="caption">Min</span>
              <input type="number" min={0} value={draft.pmin} onChange={(e) => set({ pmin: e.target.value })} />
            </label>
            <label className="fp-field">
              <span className="caption">Max</span>
              <input type="number" min={0} value={draft.pmax} onChange={(e) => set({ pmax: e.target.value })} />
            </label>
          </div>
          <p className="caption">BullMQ runs lower numbers first. 0 means no priority.</p>
        </div>
      )
    case 'attempts':
      return (
        <div className="fp-radios" role="radiogroup" aria-label="Attempts">
          {(
            [
              ['', 'Any'],
              ['retried', 'Retried at least once'],
              ['exhausted', 'Used every attempt'],
            ] as const
          ).map(([value, label]) => (
            <label key={value}>
              <input type="radio" name="att" checked={draft.att === value} onChange={() => set({ att: value })} />
              {label}
            </label>
          ))}
        </div>
      )
    case 'duration':
      return (
        <div className="fp-grid">
          <label className="fp-field">
            <span className="caption">At least (ms)</span>
            <input type="number" min={0} value={draft.dmin} onChange={(e) => set({ dmin: e.target.value })} />
          </label>
          <div className="fp-presets">
            {[1, 5, 30].map((s) => (
              <button
                key={s}
                type="button"
                className="sm"
                aria-pressed={draft.dmin === String(s * 1000)}
                onClick={() => set({ dmin: String(s * 1000) })}
              >
                ≥ {s} s
              </button>
            ))}
          </div>
        </div>
      )
    case 'error':
      return <ErrorEditor draft={draft} set={set} base={base} />
    case 'data':
      return (
        <div className="fp-grid">
          <input
            className="mono"
            placeholder='"user-42@"'
            aria-label="Text in the job data"
            value={draft.data}
            onChange={(e) => set({ data: e.target.value })}
          />
          <p className="caption">Reads each job's payload, so it is slower than the other filters.</p>
        </div>
      )
  }
}

function NameEditor({
  draft,
  set,
  base,
  tab,
}: {
  draft: JobFilters
  set: (p: Partial<JobFilters>) => void
  base: string
  tab: JobTab
}) {
  const { data, error } = usePolled<Array<{ name: string; count: number }>>(`${base}/job-names?tab=${tab}`)
  const names = [...(data ?? []).map((n) => n.name), ...draft.names.filter((n) => !data?.some((d) => d.name === n))]
  const toggle = (n: string) =>
    set({ names: draft.names.includes(n) ? draft.names.filter((x) => x !== n) : [...draft.names, n] })
  if (error) return <p className="caption danger-text">{error}</p>
  if (!data) return <p className="caption">Reading job names…</p>
  return (
    <div className="fp-checks">
      {names.map((n) => (
        <label key={n}>
          <input type="checkbox" checked={draft.names.includes(n)} onChange={() => toggle(n)} />
          <span className="mono truncate">{n}</span>
          <span className="fp-count">{formatCount(data.find((d) => d.name === n)?.count ?? 0)}</span>
        </label>
      ))}
      {names.length === 0 && <p className="caption">No jobs in this tab.</p>}
    </div>
  )
}

function ErrorEditor({ draft, set, base }: { draft: JobFilters; set: (p: Partial<JobFilters>) => void; base: string }) {
  const { data, error } = usePolled<QueueErrorsResponse>(`${base}/errors`)
  if (error) return <p className="caption danger-text">{error}</p>
  if (!data) return <p className="caption">Grouping errors…</p>
  if (!data.groups.length) return <p className="caption">No failed jobs.</p>
  return (
    <div className="fp-radios" role="radiogroup" aria-label="Error">
      {data.groups.map((g) => (
        <label key={g.signature}>
          <input
            type="radio"
            name="err"
            checked={draft.err === g.signature}
            onChange={() => set({ err: g.signature })}
          />
          <span className="mono fp-err">{g.signature}</span>
          <span className="fp-count">{formatCount(g.count)}</span>
        </label>
      ))}
      <p className="caption">
        Groups the newest {formatCount(data.sampled)} failed jobs by message. Shows the Failed tab.
      </p>
    </div>
  )
}

/** Applied filters as chips, with Clear all and how many jobs matched. */
export function FilterChips(props: {
  base: string
  filters: JobFilters
  failed: number
  matched?: number
  scanned?: number
  /** While a filter reads the tab: shown in place of the count, so the row keeps its place. */
  progress?: FilterProgress
  onEdit: (field: FilterField) => void
  onApply: (params: Params) => void
}) {
  const fields = activeFields(props.filters)
  const { data: errors } = usePolled<QueueErrorsResponse>(props.filters.err ? `${props.base}/errors` : null)
  if (!fields.length) return null
  const group = errors?.groups.find((g) => g.signature === props.filters.err)
  return (
    <div className="chips-row">
      {fields.map((f) => {
        const c = chipText(f, props.filters)
        return (
          <span key={f} className="fchip">
            <button
              type="button"
              className="chip-main"
              onClick={() => props.onEdit(f)}
              title={`Edit the ${c.field.toLowerCase()} filter`}
            >
              <span className="fchip-field">{c.field}</span> <span className="fchip-op">{c.op}</span>{' '}
              <span className={c.mono ? 'fchip-value mono' : 'fchip-value'}>{c.value}</span>
            </button>
            <button
              type="button"
              className="chip-x"
              aria-label={`Remove the ${c.field.toLowerCase()} filter`}
              onClick={() => props.onApply(filterParams(f, { ...props.filters, ...EMPTY[f] }))}
            >
              <X size={14} aria-hidden="true" />
            </button>
            {f === 'error' && group && fields.length === 1 && props.matched !== undefined && (
              <span className="caption fchip-note">
                {formatCount(props.matched)} of {formatCount(props.failed)} failed jobs
                {/* The groups read only the newest failed jobs; "first" is only known when they read them all. */}
                {errors && errors.sampled >= props.failed && group.firstAt ? ` · first ${hhmm(group.firstAt)}` : ''}
                {group.lastAt
                  ? `${errors && errors.sampled >= props.failed && group.firstAt ? ',' : ' ·'} last ${formatAgo(group.lastAt)}`
                  : ''}
              </span>
            )}
          </span>
        )
      })}
      {fields.length >= 2 && (
        <button type="button" className="ghost sm clear-all" onClick={() => props.onApply(clearAll())}>
          Clear all
        </button>
      )}
      {props.progress ? (
        <span className="caption" role="status">
          Searching… read {formatCount(props.progress.scanned)} of {formatCount(props.progress.total)} jobs ·{' '}
          {formatCount(props.progress.matched)} matching so far
        </span>
      ) : (
        props.matched !== undefined &&
        !(fields.length === 1 && fields[0] === 'error' && group) && (
          <span className="caption">
            {formatCount(props.matched)} matching
            {props.scanned !== undefined ? ` · searched ${formatCount(props.scanned)} jobs` : ''}
          </span>
        )
      )}
    </div>
  )
}

const EMPTY: Record<FilterField, Partial<JobFilters>> = {
  name: { names: [] },
  time: { from: '', to: '' },
  priority: { pmin: '', pmax: '' },
  attempts: { att: '' },
  duration: { dmin: '' },
  error: { err: '' },
  data: { data: '' },
}
