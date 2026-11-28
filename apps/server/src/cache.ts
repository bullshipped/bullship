/**
 * A Map with a hard size cap and an idle TTL. Every long-lived cache in Bullship goes through
 * this class so no per-queue or per-connection state can grow without bound.
 */
export class BoundedCache<K, V> {
  private readonly entries = new Map<K, { value: V; touchedAt: number }>()
  private readonly max: number
  private readonly ttlMs: number
  private readonly onEvict?: (key: K, value: V) => void

  constructor(options: { max: number; ttlMs: number; onEvict?: (key: K, value: V) => void }) {
    this.max = options.max
    this.ttlMs = options.ttlMs
    this.onEvict = options.onEvict
  }

  get size(): number {
    return this.entries.size
  }

  get(key: K): V | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    const now = Date.now()
    if (now - entry.touchedAt > this.ttlMs) {
      this.evict(key, entry.value)
      return undefined
    }
    // Re-insert so Map order stays least-recently-used first.
    this.entries.delete(key)
    entry.touchedAt = now
    this.entries.set(key, entry)
    return entry.value
  }

  set(key: K, value: V): void {
    const existing = this.entries.get(key)
    if (existing) {
      this.entries.delete(key)
      if (existing.value !== value) this.onEvict?.(key, existing.value)
    }
    this.entries.set(key, { value, touchedAt: Date.now() })
    this.prune()
  }

  delete(key: K): void {
    const entry = this.entries.get(key)
    if (entry) this.evict(key, entry.value)
  }

  /** Drops expired entries and anything over the size cap, oldest first. */
  prune(): void {
    const now = Date.now()
    for (const [key, entry] of this.entries) {
      if (this.entries.size <= this.max && now - entry.touchedAt <= this.ttlMs) break
      this.evict(key, entry.value)
    }
  }

  /** A snapshot of the keys, safe to delete from while iterating. */
  keys(): K[] {
    return [...this.entries.keys()]
  }

  clear(): void {
    for (const [key, entry] of this.entries) this.evict(key, entry.value)
  }

  private evict(key: K, value: V) {
    this.entries.delete(key)
    this.onEvict?.(key, value)
  }
}

/**
 * Caches the promise of an async computation for ttlMs, so concurrent and repeated callers
 * share one Redis round trip instead of each starting their own.
 *
 * With refreshAhead, a key polled at least every refreshAhead ms (reads under a second apart
 * count as one poll) is recomputed in the background just before its next poll is due, so the
 * poll finds a fresh value instead of waiting for the computation. That is at most one
 * computation per poll, as without it, and none when the cached value will still be fresh then;
 * a value is never served more than ttlMs after it settled.
 *
 * With staleMs, a value past ttlMs but younger than staleMs is served at once while one
 * computation replaces it, so the caller doesn't wait for it; older values are computed on demand.
 */
export class SharedResults<V> {
  private readonly cache: BoundedCache<string, Entry<V>>
  private readonly polls?: BoundedCache<string, Poll<V>>
  private readonly ttlMs: number
  private readonly refreshAhead?: number
  private readonly staleMs: number

  constructor(options: { max: number; ttlMs: number; refreshAhead?: number; staleMs?: number }) {
    this.ttlMs = options.ttlMs
    this.refreshAhead = options.refreshAhead
    this.staleMs = options.staleMs ?? 0
    // Idle TTL is generous; freshness is enforced by settledAt below.
    this.cache = new BoundedCache({ max: options.max, ttlMs: Math.max(options.ttlMs * 4, 60_000, this.staleMs) })
    if (options.refreshAhead !== undefined)
      this.polls = new BoundedCache({
        max: options.max,
        ttlMs: 60_000,
        onEvict: (_, poll) => clearTimeout(poll.timer),
      })
  }

  get size(): number {
    return this.cache.size
  }

  run(key: string, compute: () => Promise<V>): Promise<V> {
    const now = Date.now()
    const existing = this.cache.get(key)
    const age = existing?.settledAt === undefined ? 0 : now - existing.settledAt
    let result: Promise<V>
    if (existing && age < this.ttlMs) result = existing.promise
    else if (existing && age < this.staleMs) {
      if (!existing.next) this.renew(key, existing, compute)
      result = existing.promise
    }
    // A background refresh is already reading: wait for it instead of starting a second read.
    else if (existing?.next) result = existing.next
    else result = this.start(key, compute)
    this.polled(key, compute, now)
    return result
  }

  private start(key: string, compute: () => Promise<V>): Promise<V> {
    const startedAt = Date.now()
    const entry: Entry<V> = { promise: compute() }
    entry.promise.then(
      () => {
        entry.settledAt = Date.now()
        const poll = this.polls?.get(key)
        if (poll) poll.durationMs = entry.settledAt - startedAt
      },
      () => {
        if (this.cache.get(key) === entry) this.cache.delete(key)
      }
    )
    this.cache.set(key, entry)
    return entry.promise
  }

  /** Counts a poll of `key` and, while it is polled often enough, plans a refresh just before the next one. */
  private polled(key: string, compute: () => Promise<V>, now: number) {
    if (!this.polls) return
    const poll = this.polls.get(key)
    if (!poll) {
      this.polls.set(key, { at: now, gap: Infinity, durationMs: 0, compute })
      return
    }
    poll.compute = compute
    if (now - poll.at < 1_000) return
    poll.gap = now - poll.at
    poll.at = now
    clearTimeout(poll.timer)
    poll.timer = undefined
    if (poll.gap >= this.refreshAhead!) return
    // Early enough for the new value to land before the poll, late enough to be as fresh as it can.
    const lead = Math.max(250, 1.5 * poll.durationMs)
    poll.timer = setTimeout(() => this.refresh(key, poll), Math.max(0, poll.gap - lead))
    poll.timer.unref()
  }

  private refresh(key: string, poll: Poll<V>) {
    poll.timer = undefined
    if (this.polls!.get(key) !== poll) return
    const entry = this.cache.get(key)
    if (!entry) {
      void this.start(key, poll.compute).catch(() => {})
      return
    }
    // Still reading, or still fresh when the next poll is due: nothing to do.
    if (entry.next || entry.settledAt === undefined || poll.at + poll.gap - entry.settledAt < this.ttlMs) return
    this.renew(key, entry, poll.compute, poll)
  }

  /** Computes a value to replace `entry` with, which callers keep getting until it lands. */
  private renew(key: string, entry: Entry<V>, compute: () => Promise<V>, poll?: Poll<V>) {
    const startedAt = Date.now()
    const next = compute()
    entry.next = next
    next.then(
      () => {
        // Replaced or invalidated meanwhile (a write, say): that newer state wins.
        if (this.cache.get(key) !== entry) return
        const settledAt = Date.now()
        if (poll) poll.durationMs = settledAt - startedAt
        this.cache.set(key, { promise: next, settledAt })
      },
      () => {
        // The next poll computes again and sees the error itself.
        if (this.cache.get(key) === entry) this.cache.delete(key)
      }
    )
  }

  invalidate(prefix: string): void {
    for (const key of this.cache.keys()) if (key.startsWith(prefix)) this.cache.delete(key)
  }
}

interface Entry<V> {
  promise: Promise<V>
  settledAt?: number
  /** A background refresh in flight. */
  next?: Promise<V>
}

/** How a key is polled, kept across invalidations so a write doesn't reset it. */
interface Poll<V> {
  /** When the key was last polled, and the time between its last two polls. */
  at: number
  gap: number
  /** How long its last computation took. */
  durationMs: number
  /** The latest caller's computation, which a refresh repeats. */
  compute: () => Promise<V>
  timer?: ReturnType<typeof setTimeout>
}
