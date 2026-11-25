// Queues pinned to the sidebar, per connection, in the order they were pinned. Kept in this
// browser (localStorage) until Bullship has user accounts.
import { useEffect, useState } from 'react'

const key = (conn: string) => `bullship-pins:${conn}`
const EVENT = 'bullship:pins'

function read(conn: string): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(key(conn)) ?? '[]')
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []
  } catch {
    return []
  }
}

/** The pinned queue names and a toggle; every user of the hook sees changes at once, across tabs too. */
export function usePins(conn: string | undefined): [string[], (queue: string) => void] {
  const [pins, setPins] = useState<string[]>(() => (conn ? read(conn) : []))
  useEffect(() => {
    if (!conn) return
    const sync = () => setPins(read(conn))
    sync()
    window.addEventListener(EVENT, sync)
    window.addEventListener('storage', sync)
    return () => {
      window.removeEventListener(EVENT, sync)
      window.removeEventListener('storage', sync)
    }
  }, [conn])
  const toggle = (queue: string) => {
    if (!conn) return
    const current = read(conn)
    const next = current.includes(queue) ? current.filter((q) => q !== queue) : [...current, queue]
    localStorage.setItem(key(conn), JSON.stringify(next))
    window.dispatchEvent(new Event(EVENT))
  }
  return [pins, toggle]
}
