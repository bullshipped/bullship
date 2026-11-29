// Connection health for the Connections page: a PING and INFO on each connection's one shared
// client, at most every 10 s and only while someone asks, plus what Bullship found under its prefix.
// Also tests a URL before it is saved, on a short-lived client of its own.
import type { Redis } from 'ioredis'
import { connectionProblems, type ConnectionHealth, type ConnectionTest, type RedisFacts } from '@bullship/shared'
import type { QueueService } from './queues.ts'
import { redisClient } from './net-guard.ts'
import { errorText, type RedisPool } from './redis-pool.ts'

export const HEALTH_INTERVAL_MS = 10_000
const INFO_SECTIONS = ['server', 'memory', 'clients', 'stats'] as const
const TEST_SCAN = 10_000

interface Entry {
  rttMs?: number
  lastError?: string
  lastSeen?: number
  checkedAt?: number
  up?: boolean
  facts: RedisFacts
  /** Queues found when it was last reachable. */
  queues?: number
}

/** INFO's \"key:value\" lines as an object. */
function parseInfo(text: string, into: Record<string, string>) {
  for (const line of text.split('\n')) {
    const i = line.indexOf(':')
    if (i > 0 && !line.startsWith('#')) into[line.slice(0, i)] = line.slice(i + 1).trim()
  }
}

/** Each INFO section on its own, so a host that blocks one (some managed Redis do) still answers the rest. */
async function readFacts(redis: Redis): Promise<RedisFacts> {
  const pipeline = redis.pipeline()
  for (const s of INFO_SECTIONS) pipeline.info(s)
  const results = (await pipeline.exec()) ?? []
  const f: Record<string, string> = {}
  for (const [error, text] of results) if (!error && typeof text === 'string') parseInfo(text, f)
  const n = (k: string) =>
    f[k] !== undefined && f[k] !== '' && Number.isFinite(Number(f[k])) ? Number(f[k]) : undefined
  return {
    ...(f.redis_version && { version: f.redis_version }),
    // Valkey 8 reports server_mode instead of redis_mode.
    ...((f.redis_mode || f.server_mode) && { mode: f.redis_mode || f.server_mode }),
    ...(n('uptime_in_seconds') !== undefined && { uptimeSeconds: n('uptime_in_seconds') }),
    ...(n('used_memory') !== undefined && { usedMemory: n('used_memory') }),
    ...(n('maxmemory') !== undefined && { maxMemory: n('maxmemory') }),
    ...(f.maxmemory_policy && { policy: f.maxmemory_policy }),
    ...(n('connected_clients') !== undefined && { clients: n('connected_clients') }),
    ...(n('instantaneous_ops_per_sec') !== undefined && { opsPerSec: n('instantaneous_ops_per_sec') }),
  }
}

export class ConnectionMonitor {
  private readonly pool: RedisPool
  private readonly service: QueueService
  private readonly entries = new Map<string, Entry>()
  private readonly running = new Map<string, Promise<void>>()
  private timer?: ReturnType<typeof setInterval>

  constructor(pool: RedisPool, service: QueueService) {
    this.pool = pool
    this.service = service
  }

  /** Checks every connection once, so the first visit has answers; later checks wait for someone to ask. */
  start(ids: () => string[]) {
    for (const id of ids()) void this.check(id)
    this.timer = setInterval(() => {
      for (const id of this.entries.keys()) if (!this.pool.connection(id)) this.entries.delete(id)
    }, HEALTH_INTERVAL_MS)
    this.timer.unref()
  }

  stop() {
    clearInterval(this.timer)
  }

  forget(id: string) {
    this.entries.delete(id)
  }

  /** PINGs and reads INFO now; a check already running is shared. */
  check(id: string): Promise<void> {
    const running = this.running.get(id)
    if (running) return running
    const run = this.run(id).finally(() => this.running.delete(id))
    this.running.set(id, run)
    return run
  }

  private async run(id: string) {
    const entry = this.entries.get(id) ?? { facts: {} }
    this.entries.set(id, entry)
    entry.checkedAt = Date.now()
    try {
      const redis = await this.pool.get(id)
      const t0 = performance.now()
      await redis.ping()
      entry.rttMs = Math.round((performance.now() - t0) * 10) / 10
      entry.up = true
      entry.lastSeen = Date.now()
      entry.lastError = undefined
      entry.facts = await readFacts(redis).catch(() => entry.facts)
    } catch (error) {
      entry.up = false
      entry.lastError = this.pool.status(id).lastError ?? errorText(error)
    }
  }

  /** INFO facts no older than `maxAgeMs`, checked now when older; undefined while Redis is unreachable. */
  async facts(id: string, maxAgeMs: number): Promise<RedisFacts | undefined> {
    const checkedAt = this.entries.get(id)?.checkedAt
    if (!checkedAt || Date.now() - checkedAt >= maxAgeMs) await this.check(id)
    const e = this.entries.get(id)
    return e?.up ? e.facts : undefined
  }

  /** The connection's health, with its queues found, those needing attention, and workers. Checked again when 10 s old. */
  async health(id: string, fresh = false): Promise<ConnectionHealth> {
    const checkedAt = this.entries.get(id)?.checkedAt
    if (fresh || !checkedAt || Date.now() - checkedAt >= HEALTH_INTERVAL_MS) await this.check(id)
    const e = this.entries.get(id) ?? { facts: {} }
    const base = {
      id,
      ...(e.rttMs !== undefined && { rttMs: e.rttMs }),
      ...(e.lastError && { lastError: e.lastError }),
      ...(e.lastSeen && { lastSeen: e.lastSeen }),
      ...(e.checkedAt && { checkedAt: e.checkedAt }),
      facts: e.facts,
    }
    if (!e.up)
      return { ...base, status: 'unreachable', problems: [], ...(e.queues !== undefined && { queues: e.queues }) }
    const problems = connectionProblems(e.facts)
    const stats = await this.service.connectionStats(id).catch(() => undefined)
    if (stats) e.queues = stats.queues
    return {
      ...base,
      status: problems.length ? 'attention' : 'connected',
      problems,
      ...(stats ?? (e.queues !== undefined && { queues: e.queues })),
    }
  }
}

/**
 * Tests a URL before it is saved: connects on a client of its own, PINGs, reads INFO and scans for
 * BullMQ queues under the prefix (up to TEST_SCAN keys looked at per SCAN call, stopping at 1,000
 * queues), then disconnects. Nothing stays open.
 */
export async function testConnection(url: string, prefix: string, guard = true): Promise<ConnectionTest> {
  const result: ConnectionTest = {
    ok: false,
    facts: {},
    problems: [],
    queues: 0,
    names: [],
    truncated: false,
    prefix,
    testedAt: Date.now(),
  }
  let client: Redis
  try {
    client = await redisClient(
      url,
      {
        lazyConnect: true,
        enableOfflineQueue: false,
        maxRetriesPerRequest: 0,
        connectTimeout: 5_000,
        commandTimeout: 10_000,
        retryStrategy: () => null,
      },
      guard
    )
  } catch (error) {
    result.error = errorText(error)
    return result
  }
  let cause: string | undefined
  client.on('error', (error) => (cause ??= errorText(error)))
  try {
    await client.connect()
    const t0 = performance.now()
    await client.ping()
    result.rttMs = Math.round((performance.now() - t0) * 10) / 10
    result.ok = true
    result.facts = await readFacts(client).catch(() => ({}))
    result.problems = connectionProblems(result.facts)
    const names = new Set<string>()
    const match = `${prefix.replace(/[\\*?[\]]/g, '\\$&')}:*:meta`
    let cursor = '0'
    do {
      const [next, keys] = await client.scan(cursor, 'MATCH', match, 'COUNT', TEST_SCAN)
      cursor = next
      for (const key of keys) {
        const name = key.slice(prefix.length + 1, -':meta'.length)
        if (name && !name.includes(':')) names.add(name)
      }
      if (names.size >= 1_000) {
        result.truncated = cursor !== '0'
        break
      }
    } while (cursor !== '0')
    const sorted = [...names].sort()
    result.queues = sorted.length
    result.names = sorted.slice(0, 7)
  } catch (error) {
    result.error = cause ?? errorText(error)
  } finally {
    client.disconnect(false)
  }
  return result
}
