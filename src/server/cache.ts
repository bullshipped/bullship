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
 */
export class SharedResults<V> {
  private readonly cache: BoundedCache<string, { promise: Promise<V>; settledAt?: number }>
  private readonly ttlMs: number

  constructor(options: { max: number; ttlMs: number }) {
    this.ttlMs = options.ttlMs
    // Idle TTL is generous; freshness is enforced by settledAt below.
    this.cache = new BoundedCache({ max: options.max, ttlMs: Math.max(options.ttlMs * 4, 60_000) })
  }

  get size(): number {
    return this.cache.size
  }

  run(key: string, compute: () => Promise<V>): Promise<V> {
    const existing = this.cache.get(key)
    if (existing && (existing.settledAt === undefined || Date.now() - existing.settledAt < this.ttlMs)) {
      return existing.promise
    }
    const entry: { promise: Promise<V>; settledAt?: number } = { promise: compute() }
    entry.promise.then(
      () => {
        entry.settledAt = Date.now()
      },
      () => {
        if (this.cache.get(key) === entry) this.cache.delete(key)
      }
    )
    this.cache.set(key, entry)
    return entry.promise
  }

  invalidate(prefix: string): void {
    for (const key of this.cache.keys()) if (key.startsWith(prefix)) this.cache.delete(key)
  }
}
