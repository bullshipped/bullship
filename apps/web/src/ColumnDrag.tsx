// Moving the queue table's columns. Dragging a column's header shows a floating copy of it and a
// line where it will land; nothing in the table moves until the drop, and then every cell of the
// columns that moved glides to its new place. Alt+Shift+← → on a focused header does the same.
// The order is kept in this browser. Like SparkHover, it listens on the table once and draws over
// it, so the rows render exactly as they did before.
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'

/** Pointer travel before a press on a header becomes a drag instead of a click that sorts. */
const SLOP = 4

/**
 * The column order kept under `key`: the stored order of the columns that still exist, with any
 * column the stored order lacks (one added in a later version) after the column it follows in
 * `defaults`. Returns the order, a setter that stores it, and whether it differs from `defaults`.
 */
export function useColumnOrder<K extends string>(
  key: string,
  defaults: readonly K[]
): [K[], (next: K[] | null) => void, boolean] {
  const read = (): K[] => {
    let stored: unknown
    try {
      stored = JSON.parse(localStorage.getItem(key) ?? 'null')
    } catch {}
    if (!Array.isArray(stored)) return [...defaults]
    const order = stored.filter((c, i): c is K => defaults.includes(c) && stored.indexOf(c) === i)
    defaults.forEach((c, i) => {
      if (!order.includes(c)) order.splice(i === 0 ? 0 : order.indexOf(defaults[i - 1]) + 1, 0, c)
    })
    return order
  }
  const [order, setOrder] = useState(read)
  const set = (next: K[] | null) => {
    if (next) localStorage.setItem(key, JSON.stringify(next))
    else localStorage.removeItem(key)
    setOrder(next ?? [...defaults])
  }
  return [order, set, order.some((c, i) => c !== defaults[i])]
}

type Drag = {
  col: string
  label: string
  /** Where the floating header sits on screen: its left edge follows the pointer. */
  left: number
  top: number
  width: number
  height: number
  numeric: boolean
  /** The order a drop here would make, and the line showing where, in px from the table's left. */
  next: string[] | null
  line: number
}

/**
 * Drag and keyboard moves for the header cells of `table`'s `.qrow.head`. Each header and body
 * cell carries data-col; the columns in `fixed` stay where they are and nothing lands before them.
 */
export function ColumnDrag<K extends string>({
  table,
  order,
  fixed,
  labels,
  onReorder,
}: {
  table: RefObject<HTMLDivElement | null>
  order: K[]
  fixed: readonly K[]
  labels: Record<K, string>
  onReorder: (next: K[]) => void
}) {
  const [drag, setDrag] = useState<Drag | null>(null)
  const [said, say] = useState('')
  // The listeners are added once; they read the latest props from here. Plain strings, as data-col reads.
  const props = { order, fixed, labels, onReorder } as unknown as {
    order: string[]
    fixed: readonly string[]
    labels: Record<string, string>
    onReorder: (next: string[]) => void
  }
  const latest = useRef(props)
  latest.current = props
  // Each column's header left edge before a move, so the move can glide from there (FLIP).
  const before = useRef<Map<string, number> | null>(null)
  const refocus = useRef<string | null>(null)

  useEffect(() => {
    const el = table.current
    if (!el) return
    const head = () => el.querySelector<HTMLElement>('.qrow.head')
    const cellOf = (col: string) => head()?.querySelector<HTMLElement>(`[data-col="${CSS.escape(col)}"]`) ?? null
    const commit = (next: string[], col: string, keyboard: boolean) => {
      const { order, labels, onReorder } = latest.current
      if (next.join() === order.join()) return
      before.current = new Map(order.map((c) => [c, cellOf(c)?.getBoundingClientRect().left ?? 0]))
      if (keyboard) refocus.current = col
      onReorder(next)
      say(`${labels[col]} moved to column ${next.indexOf(col) + 1} of ${next.length}.`)
    }

    /** Where `col` lands with the pointer at `x`, and the line between the columns it lands between. */
    const target = (col: string, x: number): { next: string[] | null; line: number } => {
      const { order, fixed } = latest.current
      const rest = order.filter((c) => c !== col)
      const rects = rest.map((c) => cellOf(c)!.getBoundingClientRect())
      let at = rects.filter((r) => r.left + r.width / 2 < x).length
      at = Math.max(at, ...rest.map((c, i) => (fixed.includes(c) ? i + 1 : 0)))
      const next = [...rest.slice(0, at), col, ...rest.slice(at)]
      const box = el.getBoundingClientRect()
      const prev = rects[at - 1]
      const following = rects[at]
      const line =
        prev && following
          ? (prev.right + following.left) / 2
          : prev
            ? Math.min(prev.right + 8, box.right - 2)
            : following.left - 8
      return { next: next.join() === order.join() ? null : next, line: line - box.left }
    }

    let press: { col: string; id: number; x: number; dx: number; cell: HTMLElement } | null = null
    let dragging = false
    let swallowClick = false
    const end = () => {
      press = null
      dragging = false
      delete el.dataset.dragging
      setDrag(null)
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', cancel)
      window.removeEventListener('keydown', onEscape, true)
    }
    const cancel = () => {
      if (dragging) swallowClick = true
      end()
      setTimeout(() => (swallowClick = false))
    }
    const onEscape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !dragging) return
      e.preventDefault()
      e.stopPropagation()
      cancel()
    }
    const onMove = (e: PointerEvent) => {
      if (!press || e.pointerId !== press.id) return
      if (!dragging) {
        if (Math.abs(e.clientX - press.x) < SLOP) return
        dragging = true
        el.dataset.dragging = press.col
        // Anything selected while pressing would be dragged along as text instead.
        getSelection()?.removeAllRanges()
      }
      const r = press.cell.getBoundingClientRect()
      const box = el.getBoundingClientRect()
      const left = Math.max(box.left, Math.min(box.right - r.width, e.clientX - press.dx))
      setDrag({
        col: press.col,
        label: latest.current.labels[press.col],
        left,
        top: r.top,
        width: r.width,
        height: r.height,
        numeric: press.cell.classList.contains('num'),
        ...target(press.col, e.clientX),
      })
    }
    const onUp = (e: PointerEvent) => {
      if (!press || e.pointerId !== press.id) return
      if (dragging) {
        const { next } = target(press.col, e.clientX)
        if (next) commit(next, press.col, false)
      }
      cancel()
    }
    const onDown = (e: PointerEvent) => {
      if (e.button !== 0 || press) return
      const cell = (e.target as Element).closest<HTMLElement>('.qrow.head [data-col]')
      const col = cell?.dataset.col
      if (!cell || !col || latest.current.fixed.includes(col)) return
      press = { col, id: e.pointerId, x: e.clientX, dx: e.clientX - cell.getBoundingClientRect().left, cell }
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', cancel)
      window.addEventListener('keydown', onEscape, true)
    }
    // A drag that ends over a header would otherwise also sort by it.
    const onClick = (e: MouseEvent) => {
      if (!swallowClick) return
      swallowClick = false
      e.preventDefault()
      e.stopPropagation()
    }
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || !e.shiftKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return
      const col = (e.target as Element).closest<HTMLElement>('.qrow.head [data-col]')?.dataset.col
      const { order, fixed } = latest.current
      if (!col || fixed.includes(col)) return
      e.preventDefault()
      const i = order.indexOf(col)
      const j = i + (e.key === 'ArrowLeft' ? -1 : 1)
      if (j < 0 || j >= order.length || fixed.includes(order[j])) return
      const next = [...order]
      ;[next[i], next[j]] = [next[j], next[i]]
      commit(next, col, true)
    }
    el.addEventListener('pointerdown', onDown)
    el.addEventListener('click', onClick, true)
    el.addEventListener('keydown', onKey)
    return () => {
      end()
      el.removeEventListener('pointerdown', onDown)
      el.removeEventListener('click', onClick, true)
      el.removeEventListener('keydown', onKey)
    }
  }, [table])

  // After a move: every cell of a column that moved starts where that column was and glides over.
  useLayoutEffect(() => {
    const el = table.current
    const was = before.current
    before.current = null
    if (refocus.current) {
      el?.querySelector<HTMLElement>(`.qrow.head [data-col="${CSS.escape(refocus.current)}"] button`)?.focus()
      refocus.current = null
    }
    if (!el || !was || matchMedia('(prefers-reduced-motion: reduce)').matches) return
    for (const col of order) {
      const cell = el.querySelector<HTMLElement>(`.qrow.head [data-col="${CSS.escape(col)}"]`)
      const dx = (was.get(col) ?? 0) - (cell?.getBoundingClientRect().left ?? 0)
      if (!cell || Math.abs(dx) < 1) continue
      for (const c of el.querySelectorAll<HTMLElement>(`[data-col="${CSS.escape(col)}"]`))
        c.animate([{ transform: `translateX(${dx}px)` }, { transform: 'none' }], {
          duration: 180,
          easing: 'cubic-bezier(0.23, 1, 0.32, 1)',
        })
    }
  }, [order, table])

  return (
    <>
      <span className="sr-only" role="status">
        {said}
      </span>
      {/* The column being moved fades where it is, so the floating header reads as lifted out of it. */}
      {drag && <style>{`.qtable[data-dragging] [data-col="${CSS.escape(drag.col)}"] { opacity: 0.35; }`}</style>}
      {drag?.next && <div className="col-drop" style={{ left: drag.line }} aria-hidden="true" />}
      {drag &&
        createPortal(
          <div
            className={`col-ghost${drag.numeric ? ' num' : ''}`}
            style={{ left: drag.left, top: drag.top, width: drag.width, height: drag.height }}
            aria-hidden="true"
          >
            {drag.label}
          </div>,
          document.body
        )}
    </>
  )
}
