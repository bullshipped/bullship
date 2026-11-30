// The queue list's per-minute readout. Pointing at a row's sparkline, or pressing ← → on a
// focused row, picks one minute: that bar gets a box, the same minute gets a faint band down
// every row so queues can be compared at that moment, and a tooltip gives its counts.
// It reads the rows already on the page, so it sends no request, and it listens on the table
// once instead of on each row, so hundreds of rows render exactly as they did before.
import { useEffect, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import type { QueueSummary } from '@bullship/shared'
import { formatCount } from './api.ts'
import { visibleName } from './components.tsx'
import { hhmm } from './jobFilters.ts'

const MIN = 60_000

type Pick = {
  queue: string
  i: number
  /** The bar and its row, in px from the table's top left. */
  x: number
  w: number
  y: number
  h: number
  /** The bar's left edge and its row's middle on screen, for the tooltip. */
  left: number
  mid: number
  /** Chosen with the keyboard, so the live region reads it out. */
  key: boolean
}

export function SparkHover({
  table,
  rows,
  generatedAt,
}: {
  table: RefObject<HTMLDivElement | null>
  rows: QueueSummary[]
  generatedAt?: number
}) {
  const [pick, setPick] = useState<Pick | null>(null)
  const pickRef = useRef(pick)
  pickRef.current = pick
  const rowsRef = useRef(rows)
  rowsRef.current = rows

  useEffect(() => {
    const el = table.current
    if (!el) return
    let release: ReturnType<typeof setTimeout> | undefined

    const measure = (row: HTMLElement, i: number, key: boolean): Pick | null => {
      const svg = row.querySelector<SVGSVGElement>('svg.spark')
      const queue = row.dataset.queue
      if (!svg || !queue) return null
      const n = rowsRef.current.find((q) => q.name === queue)?.spark?.completed.length
      if (!n) return null
      const box = el.getBoundingClientRect()
      const r = svg.getBoundingClientRect()
      const rr = row.getBoundingClientRect()
      const slot = r.width / n
      // Sparkline leaves one viewBox unit between bars.
      const w = slot - r.width / (svg.viewBox.baseVal.width || r.width)
      const left = r.left + i * slot
      return {
        queue,
        i,
        x: left - box.left,
        w,
        y: rr.top - box.top,
        h: rr.height,
        left,
        mid: rr.top + rr.height / 2,
        key,
      }
    }
    const set = (next: Pick | null) => {
      const cur = pickRef.current
      if (cur === next || (cur && next && cur.queue === next.queue && cur.i === next.i && cur.y === next.y)) return
      setPick(next)
    }
    // The whole height of the row counts, not only the 22 px the bars take, so it is easy to aim at.
    const fromPointer = (e: PointerEvent) => {
      const row = (e.target as Element).closest<HTMLElement>('a.qrow[data-queue]')
      const svg = row?.querySelector<SVGSVGElement>('svg.spark')
      if (!row || !svg) return set(null)
      const r = svg.getBoundingClientRect()
      const n = rowsRef.current.find((q) => q.name === row.dataset.queue)?.spark?.completed.length ?? 0
      if (e.clientX < r.left || e.clientX >= r.right || !n) return set(null)
      set(measure(row, Math.min(n - 1, Math.floor(((e.clientX - r.left) / r.width) * n)), false))
    }
    const onMove = (e: PointerEvent) => {
      clearTimeout(release)
      fromPointer(e)
    }
    // A finger shows the minute it lands on and can slide along the bars (they pan only
    // vertically); the tooltip stays a moment after lifting. A tap still opens the queue.
    const onUp = (e: PointerEvent) => {
      if (e.pointerType === 'touch') release = setTimeout(() => set(null), 1500)
    }
    const onLeave = (e: PointerEvent) => {
      if (e.pointerType !== 'touch') set(null)
    }
    const onCancel = () => set(null)
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return
      const row = (e.target as Element).closest<HTMLElement>('a.qrow[data-queue]')
      if (!row) return
      if (e.key === 'Escape' && pickRef.current) {
        e.preventDefault()
        return set(null)
      }
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
      const n = rowsRef.current.find((q) => q.name === row.dataset.queue)?.spark?.completed.length
      if (!n) return
      e.preventDefault()
      const cur = pickRef.current
      // The first press starts at the newest minute; later ones step from where the box is.
      const i =
        cur && cur.queue === row.dataset.queue
          ? Math.max(0, Math.min(n - 1, cur.i + (e.key === 'ArrowRight' ? 1 : -1)))
          : n - 1
      set(measure(row, i, true))
    }
    const onBlur = () => set(null)
    // A fixed tooltip would drift off its bar on scroll, so it goes.
    const onScroll = () => pickRef.current && set(null)

    el.addEventListener('pointermove', onMove)
    el.addEventListener('pointerdown', onMove)
    el.addEventListener('pointerup', onUp)
    el.addEventListener('pointerleave', onLeave)
    el.addEventListener('pointercancel', onCancel)
    el.addEventListener('keydown', onKey)
    el.addEventListener('focusout', onBlur)
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      clearTimeout(release)
      el.removeEventListener('pointermove', onMove)
      el.removeEventListener('pointerdown', onMove)
      el.removeEventListener('pointerup', onUp)
      el.removeEventListener('pointerleave', onLeave)
      el.removeEventListener('pointercancel', onCancel)
      el.removeEventListener('keydown', onKey)
      el.removeEventListener('focusout', onBlur)
      window.removeEventListener('scroll', onScroll)
    }
  }, [table])

  const q = pick && rows.find((r) => r.name === pick.queue)
  const s = q?.spark
  // A row that left the page (filtered out, or the queue went away) drops the readout.
  const live = pick && s && generatedAt !== undefined && pick.i < s.completed.length ? pick : null

  let readout = ''
  let tip = null
  if (live && s && generatedAt !== undefined) {
    const n = s.completed.length
    const c = s.completed[live.i]
    const f = s.failed[live.i]
    const ago = n - live.i
    const at = hhmm((Math.floor(generatedAt / MIN) - ago) * MIN)
    const rate = c + f ? Math.round((f / (c + f)) * 1000) / 10 : 0
    readout = `${visibleName(live.queue)}, ${at}: ${formatCount(c)} completed, ${formatCount(f)} failed`
    // Beside the bar, on its left, rather than over it, so the band down the other rows stays in view.
    const transform = `translate(calc(${live.left - 10}px - 100%), calc(${live.mid}px - 50%))`
    tip = createPortal(
      <div
        // A new tooltip for each reading rather than new text in the same one: its width follows
        // the text, and text moving inside a box that stays would count as layout shift.
        key={`${live.queue}:${live.i}:${c}:${f}:${at}`}
        className="spark-tip"
        role="tooltip"
        aria-hidden="true"
        style={{ transform }}
      >
        <span className="spark-tip-head">
          <b>{at}</b>
          <span className="spark-tip-ago">{ago} min ago</span>
        </span>
        {c + f === 0 ? (
          <span className="spark-tip-ago">No jobs finished</span>
        ) : (
          <>
            <span className="spark-tip-row">
              <i className="ok" />
              Completed<span className="num">{formatCount(c)}</span>
            </span>
            <span className="spark-tip-row">
              <i className="bad" />
              Failed
              <span className={f ? 'num spark-tip-bad' : 'num'}>
                {/* The rate goes first, so the count lines up with Completed's on the right. */}
                {f > 0 && <span className="spark-tip-ago">{rate}% · </span>}
                {formatCount(f)}
              </span>
            </span>
          </>
        )}
      </div>,
      document.body
    )
  }

  return (
    <>
      {live && (
        <span
          className="spark-band"
          aria-hidden="true"
          style={{ width: live.w, transform: `translateX(${live.x}px)` }}
        />
      )}
      {live && (
        <span
          className="spark-cursor"
          aria-hidden="true"
          style={{ width: live.w + 4, height: live.h - 8, transform: `translate(${live.x - 2}px, ${live.y + 4}px)` }}
        />
      )}
      {tip}
      <span className="sr-only" aria-live="polite">
        {live?.key ? readout : ''}
      </span>
    </>
  )
}
