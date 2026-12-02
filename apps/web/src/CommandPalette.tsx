import { useEffect, useRef, useState } from 'react'
import { verdictOf, type QueueListResponse } from '@bullship/shared'
import { api } from './api.ts'
import { Dot, QueueName } from './components.tsx'
import { go, homeHref, jobHref, queueHref } from './router.ts'

interface Item {
  label: string
  detail?: string
  target: string
  tone?: 'danger' | 'warning' | 'paused' | 'success' | 'idle'
}

/**
 * ⌘K / Ctrl+K: jump to a queue by name, or to a job by id in the current queue.
 * Queue matches come from the server's paged list, so the palette never loads every queue.
 */
export function CommandPalette({ conn, currentQueue }: { conn?: string; currentQueue?: string }) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [items, setItems] = useState<Item[]>([])
  const [active, setActive] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setOpen((o) => !o)
      }
    }
    const onOpen = () => setOpen(true)
    window.addEventListener('keydown', onKey)
    window.addEventListener('bullship:palette', onOpen)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('bullship:palette', onOpen)
    }
  }, [])

  useEffect(() => {
    if (open) {
      setQuery('')
      setActive(0)
      setTimeout(() => inputRef.current?.focus())
    }
  }, [open])

  useEffect(() => {
    if (!open || !conn) return
    const controller = new AbortController()
    const t = setTimeout(async () => {
      const next: Item[] = []
      const q = query.trim()
      try {
        const res = await api<QueueListResponse>(
          `/c/${encodeURIComponent(conn)}/queues?pageSize=8&search=${encodeURIComponent(q)}`,
          { signal: controller.signal }
        )
        for (const queue of res.queues) {
          next.push({
            label: queue.name,
            detail: queue.health.label,
            target: queueHref(conn, queue.name),
            tone: verdictOf(queue).tone ?? 'idle',
          })
        }
      } catch {
        if (controller.signal.aborted) return // a newer query replaced this one
      }
      // Job ids can be any string, so the job jump goes last, below queue-name matches.
      if (q && currentQueue) {
        next.push({ label: `Open job #${q}`, detail: `in ${currentQueue}`, target: jobHref(conn, currentQueue, q) })
      }
      if (!q) next.unshift({ label: 'All queues', target: homeHref(conn) })
      setItems(next)
      setActive(0)
    }, 120)
    return () => {
      clearTimeout(t)
      controller.abort()
    }
  }, [query, open, conn, currentQueue])

  if (!open) return null
  const choose = (item?: Item) => {
    if (!item) return
    setOpen(false)
    go(item.target)
  }
  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && setOpen(false)}>
      <div className="dialog palette" role="dialog" aria-label="Search">
        <input
          ref={inputRef}
          placeholder={currentQueue ? 'Queue name, or a job id in this queue' : 'Search queues'}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setOpen(false)
            else if (e.key === 'ArrowDown') setActive((a) => Math.min(items.length - 1, a + 1))
            else if (e.key === 'ArrowUp') setActive((a) => Math.max(0, a - 1))
            else if (e.key === 'Enter') choose(items[active])
            else return
            e.preventDefault()
          }}
        />
        <div role="listbox">
          {items.map((item, i) => (
            <button
              key={item.target}
              role="option"
              aria-selected={i === active}
              className="palette-item"
              onMouseEnter={() => setActive(i)}
              onClick={() => choose(item)}
            >
              {item.tone && <Dot tone={item.tone} />}
              {item.tone ? (
                <span className="qname">
                  <QueueName name={item.label} match={query.trim()} title={item.label} />
                </span>
              ) : (
                <span>{item.label}</span>
              )}
              <span className="caption">{item.detail}</span>
            </button>
          ))}
          {items.length === 0 && <p className="caption empty">No matches.</p>}
        </div>
      </div>
    </div>
  )
}
