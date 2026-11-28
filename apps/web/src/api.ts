import { useEffect, useRef, useState } from 'react'
import { wall } from './prefs.ts'

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api${path}`, init)
  const body = await res.json().catch(() => ({}))
  // A session that expired or was revoked: the sign-in gate (auth.tsx) asks /me again.
  if (res.status === 401 && path !== '/me' && !path.startsWith('/auth/'))
    window.dispatchEvent(new Event('bullship:signed-out'))
  // Bullship's routes answer { error }, Better Auth's (/api/auth/*) { message }.
  if (!res.ok)
    throw new ApiError(
      (body as { error?: string; message?: string }).error ??
        (body as { message?: string }).message ??
        `HTTP ${res.status}`,
      res.status
    )
  return body as T
}

/** A failed request, with its HTTP status: 404 for a job or queue that isn't there, 503 while Redis is down. */
export class ApiError extends Error {
  readonly status: number
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

export const post = <T = unknown>(path: string) => api<T>(path, { method: 'POST' })

/**
 * Fetches `path` and refetches every `intervalMs` while the tab is visible. Requests are
 * aborted on unmount or when `path` changes, and a poll never starts while one is in flight,
 * so a slow Redis cannot stack up requests in the browser or the server.
 */
// The last answer for each recently used path, so a tab or page opened again shows its data at
// once instead of a skeleton while it refetches. Small and bounded: oldest paths drop first.
const lastData = new Map<string, unknown>()
const LAST_DATA_MAX = 40
function remember(path: string, value: unknown) {
  lastData.delete(path)
  lastData.set(path, value)
  if (lastData.size > LAST_DATA_MAX) lastData.delete(lastData.keys().next().value!)
}

/** Fetches `path` into the cache above, so a page opened later starts with data; a failure is left for the page to show. */
const prefetching = new Set<string>()
export function prefetch(path: string) {
  if (lastData.has(path) || prefetching.has(path)) return
  prefetching.add(path)
  api(path)
    .then((res) => remember(path, res))
    .catch(() => {})
    .finally(() => prefetching.delete(path))
}

export function usePolled<T>(path: string | null, intervalMs = 0) {
  const [data, setData] = useState<T | undefined>(() => (path ? (lastData.get(path) as T | undefined) : undefined))
  // A new path with a cached answer shows that answer in the same render, not the old path's data.
  const [shownPath, setShownPath] = useState(path)
  if (path !== shownPath) {
    setShownPath(path)
    if (path && lastData.has(path)) setData(lastData.get(path) as T)
  }
  const [error, setError] = useState<string | undefined>()
  const [status, setStatus] = useState<number | undefined>()
  const [updatedAt, setUpdatedAt] = useState<number | undefined>()
  const [tick, setTick] = useState(0)
  const pathRef = useRef(path)
  pathRef.current = path

  useEffect(() => {
    if (!path) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let stopped = false

    const load = async () => {
      if (document.visibilityState === 'visible') {
        try {
          const res = await api<T>(path, { signal: controller.signal })
          if (!stopped) {
            remember(path, res)
            setData(res)
            setError(undefined)
            setStatus(undefined)
            setUpdatedAt(Date.now())
          }
        } catch (e) {
          if (!stopped && !controller.signal.aborted) {
            setError((e as Error).message)
            setStatus(e instanceof ApiError ? e.status : undefined)
          }
        }
      }
      if (!stopped && intervalMs > 0) timer = setTimeout(load, intervalMs)
    }
    void load()
    return () => {
      stopped = true
      controller.abort()
      clearTimeout(timer)
    }
  }, [path, intervalMs, tick])

  return { data, error, status, updatedAt, reload: () => setTick((t) => t + 1) }
}

/**
 * A job ID short enough for a table cell; show the full ID in a tooltip. A job scheduler's run
 * (repeat:<scheduler>:<ms>) reads as its scheduler and the run's HH:MM, a UUID as its first 8
 * characters.
 */
export function idParts(id: string): { name: string; at?: string } {
  const run = /^repeat:(.+):(\d{10,})$/.exec(id)
  if (run) {
    const at = wall(Number(run[2]))
    const pad = (n: number) => String(n).padStart(2, '0')
    return { name: run[1]!, at: `${pad(at.getHours())}:${pad(at.getMinutes())}` }
  }
  return { name: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/i.test(id) ? id.slice(0, 8) : id }
}

export function shortId(id: string): string {
  const { name, at } = idParts(id)
  return at ? `${name} · ${at}` : name
}

export function formatTime(ms?: number): string {
  if (!ms) return '—'
  return wall(ms).toLocaleString()
}

/** "just now", "45 s ago", "21 min ago", "3 h ago", "2 d ago"; "in 5 min" ahead. Every relative time uses it. */
export function formatAgo(ms?: number): string {
  if (!ms) return '—'
  const s = Math.round((Date.now() - ms) / 1000)
  if (s < 0) return `in ${formatSpan(-s)}`
  if (s < 10) return 'just now'
  return `${formatSpan(s)} ago`
}

/** A rough span in one unit, spaced like the rest of the app: "45 s", "21 min", "3 h", "2 d". */
export function formatSpan(s: number): string {
  if (s < 60) return `${s} s`
  if (s < 3600) return `${Math.floor(s / 60)} min`
  if (s < 86400) return `${Math.floor(s / 3600)} h`
  return `${Math.floor(s / 86400)} d`
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

export function formatCount(n: number): string {
  return n.toLocaleString()
}
