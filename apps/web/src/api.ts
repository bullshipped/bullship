import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { wall } from './prefs.ts'

/**
 * Whether the Bullship server answers, for the one app-wide banner (ServerBanner in App.tsx).
 * 'unreachable': the request failed or a gateway answered for it, such as during a restart.
 * 'signin': a sign-in proxy in front of Bullship, such as an Amp portal, redirected the request
 * because its session expired; a fetch can't follow that, only a reload of the page can.
 * `since` is when the server last answered.
 */
export type Reach = { down?: 'unreachable' | 'signin'; since?: number }
let reach: Reach = {}
let answeredAt: number | undefined
const reachListeners = new Set<() => void>()
function setDown(down: Reach['down']) {
  if (!down) answeredAt = Date.now()
  if (reach.down === down) return
  reach = { down, since: answeredAt }
  for (const l of reachListeners) l()
}
export const useReach = () =>
  useSyncExternalStore(
    (l) => (reachListeners.add(l), () => reachListeners.delete(l)),
    () => reach
  )

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  return answer<T>(path, await send(path, init))
}

/**
 * Like api(), for a ?stream=1 answer: JSON lines of { progress }, each passed to onProgress as it
 * arrives, then the answer (or { error }).
 */
export async function apiStream<T, P>(path: string, onProgress: (p: P) => void, init?: RequestInit): Promise<T> {
  const res = await send(path, init)
  if (!res.ok || !res.body || !res.headers.get('content-type')?.includes('ndjson')) return answer<T>(path, res)
  setDown(undefined)
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffered = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buffered += value
    for (let nl = buffered.indexOf('\n'); nl >= 0; nl = buffered.indexOf('\n')) {
      const line = JSON.parse(buffered.slice(0, nl)) as { progress?: P; error?: string }
      buffered = buffered.slice(nl + 1)
      if (line.progress) onProgress(line.progress)
      else if (line.error !== undefined) throw new ApiError(line.error, 500)
      else return line as T
    }
  }
  // The server stopped mid-answer.
  setDown('unreachable')
  throw new ApiError(UNREACHABLE, 0)
}

async function send(path: string, init?: RequestInit): Promise<Response> {
  let res: Response
  try {
    // Bullship's API never redirects, so a redirect is a sign-in proxy's (see Reach).
    res = await fetch(`/api${path}`, { redirect: 'manual', ...init })
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw e
    setDown('unreachable')
    throw new ApiError(UNREACHABLE, 0)
  }
  if (res.type === 'opaqueredirect') {
    setDown('signin')
    throw new ApiError(UNREACHABLE, 0)
  }
  return res
}

async function answer<T>(path: string, res: Response): Promise<T> {
  const body = await res.json().catch(() => undefined)
  // A gateway's error page in place of Bullship's JSON: the server is restarting or stopped.
  if (body === undefined && [502, 503, 504].includes(res.status)) {
    setDown('unreachable')
    throw new ApiError(UNREACHABLE, 0)
  }
  setDown(undefined)
  // A session that expired or was revoked: the sign-in gate (auth.tsx) asks /me again.
  if (res.status === 401 && path !== '/me' && !path.startsWith('/auth/'))
    window.dispatchEvent(new Event('bullship:signed-out'))
  // Bullship's routes answer { error }, Better Auth's (/api/auth/*) { message }.
  if (!res.ok)
    throw new ApiError(
      (body as { error?: string } | undefined)?.error ??
        (body as { message?: string } | undefined)?.message ??
        `HTTP ${res.status}`,
      res.status
    )
  return (body ?? {}) as T
}

const UNREACHABLE = "Can't reach Bullship"

/**
 * A failed request, with its HTTP status: 404 for a job or queue that isn't there, 503 while Redis
 * is down, 0 when the Bullship server didn't answer (see Reach).
 */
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
// When each path's answer arrived, so two views polling one path, such as the home page's list and
// the sidebar's, share one request: a poll takes an answer younger than half its interval.
const fetchedAt = new Map<string, number>()
const LAST_DATA_MAX = 40
/** When the answer to `path` that views share arrived; 0 when none is kept. */
export const answerTime = (path: string) => fetchedAt.get(path) ?? 0
function remember(path: string, value: unknown) {
  lastData.delete(path)
  lastData.set(path, value)
  fetchedAt.set(path, Date.now())
  if (lastData.size > LAST_DATA_MAX) {
    const oldest = lastData.keys().next().value!
    lastData.delete(oldest)
    fetchedAt.delete(oldest)
  }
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
  // The path `data` answers, which lags `path` while a new path loads and the old data stays.
  const [dataPath, setDataPath] = useState(() => (path && lastData.has(path) ? path : null))
  // A new path with a cached answer shows that answer in the same render, not the old path's data.
  const [shownPath, setShownPath] = useState(path)
  if (path !== shownPath) {
    setShownPath(path)
    if (path && lastData.has(path)) {
      setData(lastData.get(path) as T)
      setDataPath(path)
    }
  }
  const [error, setError] = useState<string | undefined>()
  const [status, setStatus] = useState<number | undefined>()
  const [updatedAt, setUpdatedAt] = useState<number | undefined>()
  const [tick, setTick] = useState(0)
  const pathRef = useRef(path)
  pathRef.current = path
  // reload() asks for a fresh answer, even when another view fetched this path a moment ago.
  const forced = useRef(false)

  useEffect(() => {
    if (!path) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let stopped = false
    let inFlight = false
    let unreachable = false

    const load = async () => {
      clearTimeout(timer)
      const at = fetchedAt.get(path)
      const reuse = !forced.current && intervalMs > 0 && at !== undefined && Date.now() - at < intervalMs / 2
      forced.current = false
      if (reuse) {
        setData(lastData.get(path) as T)
        setDataPath(path)
        setError(undefined)
        setStatus(undefined)
        setUpdatedAt(at)
      } else if (document.visibilityState === 'visible') {
        inFlight = true
        try {
          // A request that never settles, such as one cut off by the laptop sleeping, would stop the polling.
          const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)])
          const res = await api<T>(path, { signal })
          unreachable = false
          if (!stopped) {
            remember(path, res)
            setData(res)
            setDataPath(path)
            setError(undefined)
            setStatus(undefined)
            setUpdatedAt(Date.now())
          }
        } catch (e) {
          // The server didn't answer: the app-wide banner says so, and the page keeps what it shows.
          unreachable = e instanceof ApiError && e.status === 0
          if (!stopped && !controller.signal.aborted && !unreachable) {
            setError((e as Error).message)
            setStatus(e instanceof ApiError ? e.status : undefined)
          }
        }
        inFlight = false
      }
      // Until the server answers again, retry even a path that doesn't poll.
      const next = intervalMs || (unreachable ? 5_000 : 0)
      if (!stopped && next > 0) timer = setTimeout(load, next)
    }
    // Coming back to the tab refreshes at once, not at the next poll, which a hidden tab's throttled timers delay.
    const onVisible = () => {
      if (document.visibilityState === 'visible' && !inFlight && (intervalMs > 0 || unreachable)) void load()
    }
    document.addEventListener('visibilitychange', onVisible)
    void load()
    return () => {
      stopped = true
      controller.abort()
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [path, intervalMs, tick])

  return {
    data,
    dataPath,
    error,
    status,
    updatedAt,
    reload: () => {
      forced.current = true
      setTick((t) => t + 1)
    },
  }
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

/** Retry, promote and clean change at most this many jobs a call (LIMITS.maxBulk on the server). */
export const MAX_BULK = 1000
/** How many of n jobs one bulk call changes, and a sentence saying so when that is fewer than n. */
export function bulkOf(n: number): { count: string; note: string } {
  return {
    count: formatCount(Math.min(n, MAX_BULK)),
    note:
      n > MAX_BULK
        ? ` Up to ${formatCount(MAX_BULK)} at a time: the first ${formatCount(MAX_BULK)} of ${formatCount(n)} now; run it again for the rest.`
        : '',
  }
}
