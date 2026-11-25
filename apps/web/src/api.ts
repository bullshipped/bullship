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
    throw new Error(
      (body as { error?: string; message?: string }).error ??
        (body as { message?: string }).message ??
        `HTTP ${res.status}`
    )
  return body as T
}

export const post = <T = unknown>(path: string) => api<T>(path, { method: 'POST' })

/**
 * Fetches `path` and refetches every `intervalMs` while the tab is visible. Requests are
 * aborted on unmount or when `path` changes, and a poll never starts while one is in flight,
 * so a slow Redis cannot stack up requests in the browser or the server.
 */
// The last answer for each recently used path, so a tab or page opened again shows its data at
// once instead of "Loading…" while it refetches. Small and bounded: oldest paths drop first.
const lastData = new Map<string, unknown>()
const LAST_DATA_MAX = 40
function remember(path: string, value: unknown) {
  lastData.delete(path)
  lastData.set(path, value)
  if (lastData.size > LAST_DATA_MAX) lastData.delete(lastData.keys().next().value!)
}

export function usePolled<T>(path: string | null, intervalMs = 0) {
  const [data, setData] = useState<T | undefined>(() => (path ? (lastData.get(path) as T | undefined) : undefined))
  const [error, setError] = useState<string | undefined>()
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
          }
        } catch (e) {
          if (!stopped && !controller.signal.aborted) setError((e as Error).message)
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

  return { data, error, reload: () => setTick((t) => t + 1) }
}

export function formatTime(ms?: number): string {
  if (!ms) return '—'
  return wall(ms).toLocaleString()
}

export function formatAgo(ms?: number): string {
  if (!ms) return '—'
  const s = Math.round((Date.now() - ms) / 1000)
  if (s < 0) return `in ${formatDuration(-s)}`
  return `${formatDuration(s)} ago`
}

function formatDuration(s: number): string {
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86400) return `${Math.floor(s / 3600)}h`
  return `${Math.floor(s / 86400)}d`
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

export function formatCount(n: number): string {
  return n.toLocaleString()
}
