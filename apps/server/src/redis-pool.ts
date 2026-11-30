import type { Redis } from 'ioredis'
import { redisClient } from './net-guard.ts'
import type { ConnectionConfig } from './config.ts'

export class RedisUnavailableError extends Error {
  readonly retryAt: number
  constructor(message: string, retryAt: number) {
    super(message)
    this.name = 'RedisUnavailableError'
    this.retryAt = retryAt
  }
}

/** A connection id that isn't configured; the API answers 404. */
export class UnknownConnectionError extends Error {}

const IDLE_CLOSE_MS = 10 * 60_000
const FAILURE_BACKOFF_BASE_MS = 2_000
const FAILURE_BACKOFF_MAX_MS = 60_000
/** A PING this old with no reply means Redis hangs; at most one goes out per PROBE_MS. */
const HUNG_MS = 5_000
const PROBE_MS = 10_000

interface Slot {
  client?: Redis
  connecting?: Promise<Redis>
  lastUsedAt: number
  failures: number
  retryAt: number
  lastError?: string
  /** When a PING sent while commands were waiting was last answered. */
  answeredAt?: number
  probing?: boolean
  /** When the oldest PING still without a reply went out. */
  unansweredSince?: number
}

/**
 * Exactly one Redis client per configured connection, shared by every queue and request.
 *
 * Durabull opens one BullMQ Queue (and so one ioredis client) per queue and keeps it until the
 * process dies; with hundreds of queues that is hundreds of sockets, each with its own buffers
 * and offline command queue. Here:
 * - the client count is fixed at one per connection;
 * - the offline queue is disabled, so commands sent while Redis is down fail immediately
 *   instead of piling up in memory;
 * - a failed first connect tears the client down and backs off, so a dead host costs one
 *   socket attempt per backoff window;
 * - clients idle for 10 minutes are closed and reopened on demand.
 */
export class RedisPool {
  private readonly slots = new Map<string, Slot>()
  private readonly connections: Map<string, ConnectionConfig>
  private readonly idleTimer: NodeJS.Timeout

  constructor(connections: ConnectionConfig[]) {
    this.connections = new Map(connections.map((c) => [c.id, c]))
    this.idleTimer = setInterval(() => this.closeIdle(), 60_000)
    this.idleTimer.unref()
  }

  add(config: ConnectionConfig) {
    this.connections.set(config.id, config)
  }

  /** Forgets a connection and closes its client. */
  async remove(id: string) {
    this.connections.delete(id)
    const client = this.slots.get(id)?.client
    this.slots.delete(id)
    await client?.quit().catch(() => client.disconnect(false))
  }

  connection(id: string): ConnectionConfig | undefined {
    return this.connections.get(id)
  }

  status(id: string): { state: string; lastError?: string; retryAt?: number } {
    const slot = this.slots.get(id)
    if (!slot) return { state: 'idle' }
    if (slot.client) return { state: slot.client.status, lastError: slot.lastError }
    if (slot.connecting) return { state: 'connecting' }
    return { state: 'down', lastError: slot.lastError, retryAt: slot.retryAt }
  }

  get(id: string): Promise<Redis> {
    const config = this.connections.get(id)
    if (!config) return Promise.reject(new UnknownConnectionError(`Unknown connection: ${id}`))
    let slot = this.slots.get(id)
    if (!slot) {
      slot = { lastUsedAt: Date.now(), failures: 0, retryAt: 0 }
      this.slots.set(id, slot)
    }
    slot.lastUsedAt = Date.now()
    if (slot.client && slot.client.status !== 'end') {
      if (this.answering(slot, slot.client)) return Promise.resolve(slot.client)
      return Promise.reject(
        new RedisUnavailableError(
          `Redis "${config.name}" is not answering: a PING has had no reply for ${Math.round((Date.now() - slot.unansweredSince!) / 1000)} s`,
          Date.now() + HUNG_MS
        )
      )
    }
    if (slot.connecting) return slot.connecting
    if (Date.now() < slot.retryAt) {
      return Promise.reject(
        new RedisUnavailableError(
          `Redis "${config.name}" is unavailable: ${slot.lastError ?? 'connect failed'}`,
          slot.retryAt
        )
      )
    }
    slot.connecting = this.open(config, slot)
    return slot.connecting
  }

  private async open(config: ConnectionConfig, slot: Slot): Promise<Redis> {
    let client: Redis | undefined
    try {
      // Connections added in the app are checked against BULLSHIP_BLOCK_PRIVATE_ADDRESSES.
      const opened = await redisClient(
        config.url,
        {
          lazyConnect: true,
          connectionName: 'bullship',
          enableOfflineQueue: false,
          // The ready check needs INFO, which ACL-limited users may lack; ioredis then logs on every connect.
          enableReadyCheck: false,
          maxRetriesPerRequest: 1,
          connectTimeout: 5_000,
          commandTimeout: 30_000,
          // After a successful connect, reconnect on a single socket with capped backoff.
          retryStrategy: (times) => Math.min(500 * 2 ** times, 30_000),
        },
        !config.envVar
      )
      client = opened
      opened.on('error', (error) => {
        slot.lastError = errorText(error)
      })
      // Also after a reconnect, so the app stops calling the connection down once Redis is back.
      opened.on('ready', () => {
        slot.lastError = undefined
        slot.unansweredSince = undefined
      })
      await opened.connect()
      slot.client = opened
      slot.failures = 0
      slot.retryAt = 0
      slot.lastError = undefined
      opened.once('end', () => {
        if (slot.client === opened) slot.client = undefined
      })
      return opened
    } catch (error) {
      client?.disconnect(false)
      slot.failures += 1
      slot.lastError = slot.lastError ?? errorText(error)
      slot.retryAt = Date.now() + Math.min(FAILURE_BACKOFF_BASE_MS * 2 ** (slot.failures - 1), FAILURE_BACKOFF_MAX_MS)
      throw new RedisUnavailableError(`Redis "${config.name}" is unavailable: ${slot.lastError}`, slot.retryAt)
    } finally {
      slot.connecting = undefined
    }
  }

  /**
   * Whether Redis answers. One that hangs (blocked by a long script or a fork, or behind a network
   * that drops packets) takes commands and answers none until the 30 s command timeout. So when a
   * request comes while earlier commands still wait for replies, a PING goes after them (at most
   * one per PROBE_MS); once one has waited HUNG_MS, requests fail at once, and PINGs keep going out
   * until one is answered.
   * Commands sent one after another, as Bullship's background reads are, never send a PING.
   */
  private answering(slot: Slot, client: Redis): boolean {
    const now = Date.now()
    if (
      client.status === 'ready' &&
      (client.commandQueue.length > 0 || slot.unansweredSince !== undefined) &&
      !slot.probing &&
      now - (slot.answeredAt ?? 0) >= PROBE_MS
    ) {
      slot.probing = true
      slot.unansweredSince ??= now
      client
        .ping()
        .then(
          () => {
            slot.answeredAt = Date.now()
            slot.unansweredSince = undefined
          },
          () => {}
        )
        .finally(() => (slot.probing = false))
    }
    return slot.unansweredSince === undefined || now - slot.unansweredSince < HUNG_MS
  }

  private closeIdle() {
    const now = Date.now()
    for (const slot of this.slots.values()) {
      if (slot.client && now - slot.lastUsedAt > IDLE_CLOSE_MS) {
        const client = slot.client
        slot.client = undefined
        client.quit().catch(() => client.disconnect(false))
      }
    }
  }

  /** Number of open Redis clients; exposed on /api/health for the memory proof. */
  openClients(): number {
    let n = 0
    for (const slot of this.slots.values()) if (slot.client) n++
    return n
  }

  async close(): Promise<void> {
    clearInterval(this.idleTimer)
    await Promise.all(
      [...this.slots.values()].flatMap(({ client }) =>
        client ? [client.quit().catch(() => client.disconnect(false))] : []
      )
    )
    this.slots.clear()
  }
}

/** An error's text. A refused connection to a name with several addresses is an AggregateError with
 * no message of its own, so the last attempt's message (or the code) stands in. */
export function errorText(error: unknown): string {
  const e = error as { message?: string; code?: string; errors?: Array<{ message?: string }> }
  return redact(e?.message || e?.errors?.at(-1)?.message || e?.code || String(error))
}

export function redact(message: string): string {
  return message.replace(/(rediss?:\/\/)[^@/\s]+@/gi, '$1[redacted]@')
}
