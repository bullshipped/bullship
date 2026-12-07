import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { ArrowUp, ChevronRight, Ellipsis, PanelLeftClose, PanelLeftOpen, Search, SearchX } from 'lucide-react'
import { createPortal } from 'react-dom'
import { isRawNumber, REDACTED, type HealthTone } from '@bullship/shared'
import { useReach } from './api.ts'
import { setRail, usePrefs, wall } from './prefs.ts'
import { isTyping, useRoute } from './router.ts'

export function Dot({ tone }: { tone?: HealthTone | 'info' | 'idle' }) {
  return <span className="dot" data-tone={tone ?? 'idle'} aria-hidden="true" />
}

/**
 * A queue name as it should be read: control and format characters (bidi overrides, zero-width
 * characters), which draw nothing or reorder the text after them, become escapes such as \u202E,
 * and so do spaces other than U+0020. Spaces at either end or in a run become ␣, since HTML
 * collapses them. So two different names never look alike and no name reads as another. A
 * zero-width joiner inside an emoji stays.
 */
export function visibleName(name: string) {
  return name
    .replace(
      /(?!\u200D\p{Extended_Pictographic})[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/gu,
      (c) => {
        const hex = c.codePointAt(0)!.toString(16).toUpperCase()
        return hex.length > 4 ? `\\u{${hex}}` : `\\u${hex.padStart(4, '0')}`
      }
    )
    .replace(/^ +| +$| {2,}/g, (s) => '␣'.repeat(s.length))
}

/**
 * A queue name on one line that, short of room, cuts its middle rather than its end, since queue
 * names often share a long prefix and differ at the end. The end it keeps starts after a `.`, `-`,
 * `_` or `/` when one leaves at most 20 characters, else it is the last 12; with `match`, it starts
 * at the match instead, which is highlighted. It draws the name as visibleName does; its accessible
 * name is the whole name as it is.
 */
export function QueueName({ name: raw, match, title }: { name: string; match?: string; title?: string }) {
  const name = visibleName(raw)
  const at = match ? name.toLowerCase().indexOf(match.toLowerCase()) : -1
  let cut = at
  if (cut < 0) {
    const from = Math.max(0, name.length - 21)
    const sep = name.slice(from).search(/[.\-_/]/)
    const keep = sep < 0 ? 0 : name.length - from - sep - 1
    cut = name.length <= 20 ? name.length : name.length - (keep >= 6 ? keep : 12)
  }
  const tail = name.slice(cut)
  return (
    <span className="qn" title={title && visibleName(title)}>
      {/* Browsers name the two parts with a space between them, so screen readers get the name whole. */}
      <span className="sr-only">{raw}</span>
      {/* The head keeps a few characters before its ellipsis, so a cut always shows. */}
      {cut > 0 && (
        <span className="qn-head" aria-hidden="true" style={{ minWidth: `${Math.min(cut, 3)}ch` }}>
          {name.slice(0, cut)}
        </span>
      )}
      {tail && (
        <span className="qn-tail" aria-hidden="true">
          {at < 0 ? (
            tail
          ) : (
            <>
              <mark>{tail.slice(0, match!.length)}</mark>
              {tail.slice(match!.length)}
            </>
          )}
        </span>
      )}
    </span>
  )
}

/** A stopwatch in whole seconds: 0:07, 4:09, 1:02:09. Tabular digits keep its width between rollovers. */
export function formatElapsed(ms: number) {
  const s = Math.floor(Math.max(0, ms) / 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  const h = Math.floor(s / 3600)
  return h ? `${h}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}` : `${Math.floor(s / 60)}:${pad(s % 60)}`
}

/**
 * Time since `since` (a job's start), counting up once a second. It re-renders itself at each
 * whole second since `since`, so polls that re-render the page in between change nothing.
 */
export function Elapsed({ since }: { since: number }) {
  const [, tick] = useState(0)
  const ms = Math.max(0, Date.now() - since)
  useEffect(() => {
    const t = setTimeout(() => tick((n) => n + 1), 1000 - (ms % 1000))
    return () => clearTimeout(t)
  })
  return <span className="elapsed">{formatElapsed(ms)}</span>
}

type Series = { completed: number[]; failed: number[] }

/**
 * Per-minute bars for 30 minutes: completed bars with failures stacked on top in red.
 * `fill` stretches it to its container's width. Says so when worker metrics are off.
 */
export function Sparkline({
  spark,
  width = 120,
  height = 22,
  fill = false,
}: {
  spark?: Series
  width?: number
  height?: number
  fill?: boolean
}) {
  // No BullMQ worker metrics: the cell stays blank.
  if (!spark) return null
  const n = spark.completed.length
  const max = Math.max(1, ...spark.completed.map((c, i) => c + spark.failed[i]))
  const w = width / n
  return (
    <svg
      className="spark"
      width={fill ? '100%' : width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      role="img"
      aria-label={`Last 30 min: ${sum(spark.completed)} completed, ${sum(spark.failed)} failed`}
    >
      {/* The whole 30 minutes, so a queue that only just started still reads as a timeline. */}
      <rect className="base" x={0} y={height - 1} width={width - 1} height={1} />
      {spark.completed.map((c, i) => {
        const hc = (c / max) * height
        const hf = (spark.failed[i] / max) * height
        return (
          <g key={i}>
            {c > 0 && <rect className="ok" x={i * w} y={height - hc} width={w - 1} height={Math.max(1, hc)} />}
            {spark.failed[i] > 0 && (
              <rect className="bad" x={i * w} y={height - hc - hf} width={w - 1} height={Math.max(1, hf)} />
            )}
          </g>
        )
      })}
    </svg>
  )
}

/**
 * Stepped area chart of jobs per minute, one point per minute, oldest first. The blue series is
 * every finished job (completed plus failed); the red series is failed, drawn on top.
 */
export function StepChart({ series, height = 120 }: { series: Series; height?: number }) {
  const W = 1000
  const total = series.completed.map((c, i) => c + series.failed[i])
  const n = total.length
  const max = Math.max(1, ...total) * 1.1
  const x = (i: number) => (i * W) / n
  const y = (v: number) => height - (v / max) * height
  const step = (vs: number[]) =>
    `M0 ${y(vs[0])}` +
    vs
      .slice(1)
      .map((v, i) => ` H${x(i + 1)} V${y(v)}`)
      .join('') +
    ` H${W}`
  const area = (vs: number[]) => `${step(vs)} V${height} H0 Z`
  const [hover, setHover] = useState<number | null>(null)
  return (
    <div
      className="step-chart"
      onMouseLeave={() => setHover(null)}
      onMouseMove={(e) => {
        const r = e.currentTarget.getBoundingClientRect()
        setHover(Math.min(n - 1, Math.max(0, Math.floor(((e.clientX - r.left) / r.width) * n))))
      }}
    >
      <svg
        width="100%"
        height={height}
        viewBox={`0 0 ${W} ${height}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={`Jobs per minute, last ${n} min: ${sum(series.completed)} completed, ${sum(series.failed)} failed`}
      >
        {[0.25, 0.5, 0.75].map((f) => (
          <line
            key={f}
            className="grid"
            x1={0}
            x2={W}
            y1={height * f}
            y2={height * f}
            vectorEffect="non-scaling-stroke"
          />
        ))}
        <path className="completed-area" d={area(total)} />
        <path className="completed-line" d={step(total)} vectorEffect="non-scaling-stroke" />
        {/* No failures in the window: no red path, so no red line runs along the baseline. */}
        {series.failed.some((f) => f > 0) && (
          <>
            <path className="failed-area" d={area(series.failed)} />
            <path className="failed-line" d={step(series.failed)} vectorEffect="non-scaling-stroke" />
          </>
        )}
        {hover !== null && (
          <line
            className="cursor"
            x1={x(hover + 0.5)}
            x2={x(hover + 0.5)}
            y1={0}
            y2={height}
            vectorEffect="non-scaling-stroke"
          />
        )}
      </svg>
      {hover !== null && (
        <span className="readout" style={{ left: `${((hover + 0.5) / n) * 100}%` }}>
          {n - hover - 1 === 0 ? 'This minute' : `${n - hover - 1} min ago`}: {series.completed[hover]} completed,{' '}
          {series.failed[hover]} failed
        </span>
      )}
    </div>
  )
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0)

/** A grey bar where a value will land. It stays invisible for the first 300 ms, so a fast answer never flashes it. */
export function Skeleton({ width = '100%', height }: { width?: string | number; height?: number }) {
  return <span className="skeleton" style={{ width, height }} />
}

/**
 * True while content should wait for its data: until `ready`, for at most the 300 ms a Skeleton
 * stays invisible anyway. A page whose data answers in time then draws once, complete, instead of
 * drawing its frame and moving as each answer lands; a slower one draws its skeletons after that.
 */
export function useHold(ready: boolean): boolean {
  const [late, setLate] = useState(false)
  useEffect(() => {
    if (ready || late) return
    const t = setTimeout(() => setLate(true), 300)
    return () => clearTimeout(t)
  }, [ready, late])
  return !ready && !late
}

/**
 * A page before its first answer, laid out like the loaded page: the stat labels and column
 * headers show at once, values and rows are skeletons, so nothing below the title moves when
 * the data lands.
 */
export function PageSkeleton({
  stats,
  bar,
  columns,
  rows = 6,
}: {
  stats?: string[]
  bar?: boolean
  columns?: string[]
  rows?: number
}) {
  return (
    <div className="schedulers" aria-busy="true" aria-label="Loading">
      {stats && (
        <div className="card stats wk-stats">
          {stats.map((label, i) => (
            <div key={label} className="stat">
              <span className="stat-label">{label}</span>
              <span className="stat-value">
                <Skeleton width={[36, 64, 88, 28][i % 4]} height={22} />
              </span>
              <span className="stat-sub">
                <Skeleton width={`${[70, 60, 75, 55][i % 4]}%`} />
              </span>
            </div>
          ))}
        </div>
      )}
      {bar && (
        <div className="gs-bar">
          <div className="gs-chips">
            <Skeleton width={96} height={28} />
            <Skeleton width={120} height={28} />
          </div>
        </div>
      )}
      {columns && (
        <table className="table sched-table">
          <thead>
            <tr>
              {columns.map((c, i) => (
                <th key={i}>{c}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {Array.from({ length: rows }, (_, r) => (
              <tr key={r} className="skel-row">
                {columns.map((c, i) => (
                  <td key={i}>
                    {c && (
                      <>
                        <Skeleton width={`${70 - ((r * 7 + i * 11) % 30)}%`} />
                        <Skeleton width={`${45 - ((r * 5 + i * 7) % 20)}%`} height={8} />
                      </>
                    )}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}

/**
 * A button that stays visible when it cannot be used and says why, instead of disappearing.
 */
export function Action(props: {
  children: ReactNode
  onClick: () => void
  disabledReason?: string | false | null
  variant?: 'primary' | 'danger'
  busy?: boolean
  /** Show the reason only as a tooltip, when the surrounding UI already explains it once. */
  quiet?: boolean
}) {
  const reason = props.disabledReason || undefined
  return (
    <span className="action">
      <button className={props.variant} disabled={!!reason || props.busy} onClick={props.onClick} title={reason}>
        {props.children}
      </button>
      {reason && !props.quiet && <span className="caption">{reason}</span>}
    </span>
  )
}

export function Pager({ page, pages, setPage }: { page: number; pages: number; setPage: (n: number) => void }) {
  return (
    <div className="pager">
      <button disabled={page <= 1} onClick={() => setPage(page - 1)}>
        Previous
      </button>
      <span className="caption">
        Page {page} of {pages}
      </span>
      <button disabled={page >= pages} onClick={() => setPage(page + 1)}>
        Next
      </button>
    </div>
  )
}

interface ConfirmOptions {
  title: string
  body: ReactNode
  confirmLabel: string
  /** When set, the user must type this exact text (the queue name) to confirm. */
  typeToConfirm?: string
  danger?: boolean
}

/**
 * Returns a dialog element to render and an `ask` function that resolves true when confirmed.
 * Destructive actions pass typeToConfirm so they need the queue name typed out.
 */
export function useConfirm(): [ReactNode, (opts: ConfirmOptions) => Promise<boolean>] {
  const [opts, setOpts] = useState<ConfirmOptions | null>(null)
  const [typed, setTyped] = useState('')
  const resolver = useRef<((ok: boolean) => void) | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const confirmRef = useRef<HTMLButtonElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)

  const ask = useCallback((o: ConfirmOptions) => {
    setTyped('')
    setOpts(o)
    return new Promise<boolean>((resolve) => {
      resolver.current = resolve
    })
  }, [])
  const close = (ok: boolean) => {
    resolver.current?.(ok)
    resolver.current = null
    setOpts(null)
  }
  useEffect(() => {
    // Enter must never delete by itself: a destructive dialog starts on the typed name, on its own
    // fields (such as Clean's pickers), or on Cancel.
    if (!opts) return
    if (opts.typeToConfirm) inputRef.current?.focus()
    else if (opts.danger)
      (bodyRef.current?.querySelector<HTMLElement>('input, select, textarea') ?? cancelRef.current)?.focus()
    else confirmRef.current?.focus()
  }, [opts])

  // A name with invisible characters can't be typed, so what the dialog shows of it counts too.
  const ready = !opts?.typeToConfirm || typed === opts.typeToConfirm || typed === visibleName(opts.typeToConfirm)
  // Portaled to <body> so the dim overlay covers the sticky top bar and inspector too.
  const element =
    opts &&
    createPortal(
      <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && close(false)}>
        <form
          className="dialog"
          role="dialog"
          aria-modal="true"
          aria-label={opts.title}
          onKeyDown={(e) => e.key === 'Escape' && close(false)}
          onSubmit={(e) => {
            e.preventDefault()
            if (ready) close(true)
          }}
        >
          <h2>{opts.title}</h2>
          <div className="dialog-body" ref={bodyRef}>
            {opts.body}
          </div>
          {opts.typeToConfirm && (
            <label className="field">
              <span className="caption">
                Type <code>{visibleName(opts.typeToConfirm)}</code> to confirm
              </span>
              <input
                ref={inputRef}
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                autoComplete="off"
                spellCheck={false}
              />
            </label>
          )}
          <div className="dialog-actions">
            <button ref={cancelRef} type="button" onClick={() => close(false)}>
              Cancel
            </button>
            <button
              ref={confirmRef}
              type="submit"
              className={opts.danger ? 'danger solid' : 'primary'}
              disabled={!ready}
            >
              {opts.confirmLabel}
            </button>
          </div>
        </form>
      </div>,
      document.body
    )
  return [element, ask]
}

/**
 * A column header that sorts. Clicking the active column flips the direction; clicking
 * another column starts in that column's natural direction (`firstDir`).
 */
export function SortHeader<K extends string>(props: {
  label: ReactNode
  column: K
  sort: K | null
  dir: 'asc' | 'desc'
  firstDir?: 'asc' | 'desc'
  onSort: (column: K, dir: 'asc' | 'desc') => void
  numeric?: boolean
  title?: string
}) {
  const active = props.sort === props.column
  const next = active ? (props.dir === 'asc' ? 'desc' : 'asc') : (props.firstDir ?? 'desc')
  return (
    <span
      className={`sorth${props.numeric ? ' num' : ''}`}
      data-col={props.column}
      aria-sort={active ? (props.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
    >
      <button type="button" title={props.title} onClick={() => props.onSort(props.column, next)}>
        {props.label}
        <span className="arrow" aria-hidden="true">
          {active ? (props.dir === 'asc' ? '↑' : '↓') : ''}
        </span>
      </button>
    </span>
  )
}

/** Opens the ⌘K palette from a button; CommandPalette listens for this event. */
export const openPalette = () => window.dispatchEvent(new Event('bullship:palette'))

/**
 * A page beside the sidebar: the top bar (sidebar toggle, breadcrumb and search) over the content.
 */
export function Frame({ crumbs, after, children }: { crumbs: ReactNode[]; after?: ReactNode; children: ReactNode }) {
  const route = useRoute()
  return (
    <div className="layout">
      <div className="layout-main">
        <header className="topbar">
          <RailToggle />
          <nav className="crumbs" aria-label="Breadcrumb">
            {crumbs.map((c, i) => (
              <span key={i} className="crumb">
                {i > 0 && <ChevronRight size={14} aria-hidden="true" className="sep" />}
                {c}
              </span>
            ))}
            {after}
          </nav>
          <button type="button" className="search" onClick={openPalette}>
            <Search size={14} aria-hidden="true" />
            {/* Outside a queue the palette finds queues only; a job id needs its queue. */}
            <span>{route.view === 'queue' || route.view === 'job' ? 'Search queues and jobs' : 'Search queues'}</span>
            <kbd>⌘K</kbd>
          </button>
        </header>
        {children}
      </div>
    </div>
  )
}

/** Collapses the sidebar to an icon rail and back, from its button or the [ key. Remembered in this browser. */
function RailToggle() {
  const { rail } = usePrefs()
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '[' || isTyping(e) || e.metaKey || e.ctrlKey || e.altKey || document.querySelector('.overlay'))
        return
      e.preventDefault()
      setRail(!rail)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [rail])
  const label = rail ? 'Expand sidebar' : 'Collapse sidebar'
  return (
    <button
      type="button"
      className="icon-btn tip rail-toggle"
      aria-label={label}
      aria-keyshortcuts="["
      data-tip={`${label} [`}
      onClick={() => setRail(!rail)}
    >
      {rail ? <PanelLeftOpen size={14} aria-hidden="true" /> : <PanelLeftClose size={14} aria-hidden="true" />}
    </button>
  )
}

/**
 * A failed poll. While Redis is unreachable (503) the page keeps its last numbers, dimmed by the
 * caller, and says when they're from, so nothing on screen reads as zero.
 */
export function LoadError({ error, status, since }: { error?: string; status?: number; since?: number }) {
  if (!error) return null
  if (status !== 503) return <div className="error">{error}</div>
  return (
    <div className="error outage" role="status">
      {since
        ? `Can't reach Redis. Showing what it reported at ${hhmm(since)}; retrying in the background.`
        : "Can't reach Redis. Retrying in the background."}
    </div>
  )
}

function hhmm(ms: number) {
  const at = wall(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(at.getHours())}:${pad(at.getMinutes())}`
}

/** The one banner for a Bullship server that doesn't answer, over every page (see Reach in api.ts). */
export function ServerBanner() {
  const { down, since } = useReach()
  // A sign-in proxy's session expired: only a page load signs in again, so do it once, then offer it.
  const reload = down === 'signin' && Date.now() - Number(sessionStorage.getItem(RELOADED_AT) ?? 0) > 60_000
  useEffect(() => {
    if (!reload) return
    sessionStorage.setItem(RELOADED_AT, String(Date.now()))
    location.reload()
  }, [reload])
  if (!down || reload) return null
  if (down === 'signin')
    return (
      <div className="error outage" role="status">
        Your sign-in to this page expired.
        <button type="button" onClick={() => location.reload()}>
          Sign in again
        </button>
      </div>
    )
  return (
    <div className="error outage" role="status">
      {since
        ? `Can't reach Bullship. Showing what it reported at ${hhmm(since)}; retrying in the background.`
        : "Can't reach Bullship. Retrying in the background."}
    </div>
  )
}
const RELOADED_AT = 'bullship:signin-reload'

/** A job or queue that isn't in Redis: what happened, and the way back. */
export function NotFound({ title, children, back }: { title: ReactNode; children: ReactNode; back: ReactNode }) {
  return (
    <div className="not-found" role="status">
      <SearchX size={20} aria-hidden="true" />
      <h1>{title}</h1>
      <p className="muted">{children}</p>
      {back}
    </div>
  )
}

/** An object flattened to dotted keys, one row each. */
export function KV({ value, empty }: { value: unknown; empty: string }) {
  const rows: Array<[string, unknown]> = []
  const walk = (v: unknown, key: string) => {
    if (v && typeof v === 'object' && !Array.isArray(v) && !isRawNumber(v) && Object.keys(v).length) {
      for (const [k, x] of Object.entries(v)) walk(x, key ? `${key}.${k}` : k)
    } else rows.push([key || 'value', v])
  }
  // A list at the top (a worker returning ids, say) is a row per item; nested lists stay one row.
  if (Array.isArray(value)) value.forEach((x, i) => walk(x, `[${i}]`))
  else walk(value, '')
  if (!rows.length || (rows.length === 1 && rows[0][0] === 'value' && typeof rows[0][1] === 'object'))
    return <p className="faint kv-none">{empty}</p>
  return (
    <div className="kv">
      {rows.map(([k, v]) => (
        <div key={k}>
          <span className="k">{k}</span>
          {v === REDACTED ? (
            <span className="v">
              <span className="redacted" title="Hidden by Settings › Redaction">
                {REDACTED}
              </span>
            </span>
          ) : (
            <span className={typeof v === 'number' || typeof v === 'boolean' || isRawNumber(v) ? 'v jn' : 'v js'}>
              {JSON.stringify(v)}
            </span>
          )}
        </div>
      ))}
    </div>
  )
}

export interface MenuItem {
  label: string
  icon?: ReactNode
  danger?: boolean
  disabled?: string | false
  onClick: () => void
}

/**
 * Opens and closes a ⋯ menu: put the returned ref on its .emenu-wrap, holding a .row-more button
 * and, while open, a .menu.emenu. Rows sit in tables and cards that clip what overflows them, so
 * the menu is fixed to the viewport under its button, or above it when it doesn't fit below.
 * It's placed before the first paint, so it never jumps, and follows its button as the window
 * resizes or the page scrolls, closing once scrolling takes the button under the top bar or out
 * of the window.
 * Opening it focuses its first item; a click outside or Escape closes it, and Escape goes no
 * further (the job page goes back on Escape).
 */
export function useMenu(): [boolean, (open: boolean) => void, RefObject<HTMLDivElement | null>] {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (!open) return
    const button = () => ref.current?.querySelector('.row-more')?.getBoundingClientRect()
    const place = () => {
      const menu = ref.current?.querySelector<HTMLElement>('.emenu')
      const r = button()
      if (!menu || !r) return
      const h = menu.offsetHeight
      const below = r.bottom + 4 + h <= innerHeight - 8
      const above = !below && r.top - 4 - h >= 8
      const top = below ? r.bottom + 4 : above ? r.top - 4 - h : Math.max(8, innerHeight - 8 - h)
      menu.style.top = `${top}px`
      menu.style.right = `${document.documentElement.clientWidth - r.right}px`
      menu.style.transformOrigin = above ? 'bottom right' : 'top right'
    }
    place()
    const follow = () => {
      const r = button()
      const topbar = document.querySelector('.topbar')?.getBoundingClientRect().bottom ?? 0
      if (!r || r.bottom < topbar || r.top > innerHeight || r.right < 0 || r.left > innerWidth) setOpen(false)
      else place()
    }
    ref.current?.querySelector<HTMLElement>('.emenu button:not(:disabled)')?.focus({ preventScroll: true })
    const onDown = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && setOpen(false)
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      setOpen(false)
    }
    document.addEventListener('pointerdown', onDown)
    document.addEventListener('keydown', onKey)
    window.addEventListener('scroll', follow, true)
    window.addEventListener('resize', place)
    return () => {
      document.removeEventListener('pointerdown', onDown)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('scroll', follow, true)
      window.removeEventListener('resize', place)
    }
  }, [open])
  return [open, setOpen, ref]
}

/** The ⋯ button at the end of a row, with a small menu of less common actions. */
export function RowMenu({ label = 'More actions', items }: { label?: string; items: MenuItem[] }) {
  const [open, setOpen, ref] = useMenu()
  return (
    <div className="emenu-wrap" ref={ref}>
      <button
        type="button"
        className="row-more"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <Ellipsis size={16} aria-hidden="true" />
      </button>
      {open && (
        <div className="menu emenu ji-menu" role="menu">
          {items.map((it) => (
            <button
              key={it.label}
              type="button"
              role="menuitem"
              className={it.danger ? 'danger-text' : undefined}
              disabled={!!it.disabled}
              title={it.disabled || undefined}
              onClick={() => {
                setOpen(false)
                it.onClick()
              }}
            >
              {it.icon}
              {it.label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

/** An inline "Saved" (or other short note) after a button, gone after a few seconds. No toasts. */
export function useFlash(ms = 3000): [string | undefined, (note: string) => void] {
  const [note, setNote] = useState<string>()
  useEffect(() => {
    if (!note) return
    const t = setTimeout(() => setNote(undefined), ms)
    return () => clearTimeout(t)
  }, [note, ms])
  return [note, setNote]
}

/** "● Live" after the breadcrumb while a page polls; amber "Paused" when the tab is hidden or a request fails. */
export function LiveDot({ failed }: { failed?: boolean }) {
  const [hidden, setHidden] = useState(document.visibilityState !== 'visible')
  useEffect(() => {
    const sync = () => setHidden(document.visibilityState !== 'visible')
    document.addEventListener('visibilitychange', sync)
    return () => document.removeEventListener('visibilitychange', sync)
  }, [])
  const unreachable = !!useReach().down
  const paused = hidden || failed || unreachable
  return (
    <span
      className="live"
      data-paused={paused || undefined}
      title={
        paused
          ? failed || unreachable
            ? 'The last refresh failed; retrying'
            : 'Updates pause while this tab is hidden'
          : 'Updates every 3 s'
      }
    >
      <i aria-hidden="true" />
      {paused ? 'Paused' : 'Live'}
    </span>
  )
}

const AUTO_KEY = 'bullship-auto-update'

/** Whether new rows come in on their own (Auto-update), shared by the Jobs tab and Flows. */
export function useAutoUpdate(): [boolean, (on: boolean) => void] {
  const [on, setOn] = useState(() => localStorage.getItem(AUTO_KEY) === '1')
  return [
    on,
    (v) => {
      localStorage.setItem(AUTO_KEY, v ? '1' : '0')
      setOn(v)
    },
  ]
}

/**
 * The pill over a live list that keeps its rows still: "N new jobs" brings in what arrived, and
 * Auto-update does it on its own except while `held` (why, such as "your pointer is on the list").
 * It sits in a zero-height slot that stays when the pill goes, so showing or hiding it moves nothing.
 */
export function NewRowsPill({
  fresh,
  label,
  noun,
  auto,
  setAuto,
  held,
  onInsert,
}: {
  fresh: number
  /** The button's text, such as "3 new jobs since you opened this". */
  label: string
  noun: string
  auto: boolean
  setAuto: (on: boolean) => void
  held: string | false
  onInsert: () => void
}) {
  return (
    <div className="nj-slot">
      {!auto && fresh === 0 ? null : auto ? (
        <div className="nj-pill live" role="status">
          <span className={held && fresh > 0 ? 'nj-dot held' : 'nj-dot'} aria-hidden="true" />
          {held && fresh > 0 ? (
            <span>
              <b>{fresh.toLocaleString()}</b> new {noun}
              {fresh === 1 ? '' : 's'} held while {held}
            </span>
          ) : (
            <span>Live. New {noun}s appear at the top as they arrive.</span>
          )}
          <button type="button" className="link" onClick={() => setAuto(false)}>
            Turn off
          </button>
        </div>
      ) : (
        <div
          className="nj-pill"
          // Centred on its main button, so Auto-update slides out to the right and the text under the pointer stays put.
          ref={(el) => {
            const main = el?.querySelector('.nj-main')
            if (el && main) el.style.transform = `translateX(-${main.getBoundingClientRect().width / 2}px)`
          }}
        >
          <button type="button" className="nj-main" onClick={onInsert}>
            <ArrowUp size={14} aria-hidden="true" />
            {label}
          </button>
          <span className="nj-auto">
            <button
              type="button"
              role="switch"
              aria-checked={false}
              aria-label="Auto-update"
              className="mini-switch"
              onClick={() => setAuto(true)}
            >
              <span />
            </button>
            Auto-update
          </span>
        </div>
      )}
    </div>
  )
}
