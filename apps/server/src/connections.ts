import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, scryptSync } from 'node:crypto'
import { dirFiles, type Files } from './db.ts'
import { redisClient } from './net-guard.ts'
import {
  DEFAULT_GROUPING,
  parseGrouping,
  type ConnectionInfo,
  type GroupingSettings,
  type NewConnection,
} from '@bullship/shared'
import type { ConnectionConfig } from './config.ts'
import { errorText, type RedisPool } from './redis-pool.ts'

export class ConnectionInputError extends Error {
  readonly status: 400 | 403 | 404 | 409
  constructor(message: string, status: 400 | 403 | 404 | 409 = 400) {
    super(message)
    this.status = status
  }
}

/** One saved connection in connections.json. The URL is encrypted when a secret key is set. */
interface SavedEntry {
  id: string
  name: string
  prefix: string
  url?: string
  encryptedUrl?: string
  grouping?: GroupingSettings
  addedBy?: string
  addedAt?: number
}

/**
 * Connections from the environment plus connections added in the app, which are saved to
 * <dataDir>/connections.json, or to Postgres with DATABASE_URL. The file is written atomically, readable only by its owner
 * (0600, directory 0700), and its URLs, which can hold passwords, never leave the server: the
 * API reports host:port only. With BULLSHIP_SECRET_KEY set, URLs are encrypted with AES-256-GCM.
 */
export class ConnectionStore {
  private readonly env: ConnectionConfig[]
  private readonly saved: ConnectionConfig[] = []
  private readonly pool: RedisPool
  private readonly files: Files
  private readonly key?: SecretBox
  readonly editable: boolean

  private constructor(env: ConnectionConfig[], pool: RedisPool, files: Files, editable: boolean, key?: SecretBox) {
    this.env = env
    this.pool = pool
    this.files = files
    this.key = key
    this.editable = editable
  }

  /** Reads the saved connections from `files`, or from `dataDir` when no files are given. */
  static async open(
    env: ConnectionConfig[],
    pool: RedisPool,
    opts: { dataDir?: string; files?: Files; secretKey?: string; editable: boolean }
  ): Promise<ConnectionStore> {
    const files = opts.files ?? dirFiles(opts.dataDir!)
    const key = opts.secretKey ? await SecretBox.make(opts.secretKey, files, 'connections') : undefined
    const store = new ConnectionStore(env, pool, files, opts.editable, key)
    await store.load()
    return store
  }

  /** True when saved URLs are encrypted (BULLSHIP_SECRET_KEY is set). */
  get encrypted(): boolean {
    return !!this.key
  }

  list(): ConnectionConfig[] {
    return [...this.env, ...this.saved]
  }

  info(c: ConnectionConfig): ConnectionInfo {
    return {
      id: c.id,
      name: c.name,
      prefix: c.prefix,
      host: hostOf(c.url),
      address: addressOf(c.url),
      masked: maskUrl(c.url),
      source: this.env.includes(c) ? 'env' : 'saved',
      ...(c.envVar && { envVar: c.envVar }),
      ...(c.addedBy && { addedBy: c.addedBy }),
      ...(c.addedAt && { addedAt: c.addedAt }),
      grouping: this.grouping(c.id),
      ...this.pool.status(c.id),
    }
  }

  /** How the Queues page groups a connection's queues; `auto` when nothing is saved, so the separator is detected from the names. */
  grouping(id: string): GroupingSettings {
    const own = this.list().find((c) => c.id === id)?.grouping
    return own ? { ...DEFAULT_GROUPING, ...own } : { ...DEFAULT_GROUPING, auto: true }
  }

  /** Saves a saved connection's grouping; env connections set theirs with environment variables. */
  async setGrouping(id: string, input: unknown): Promise<GroupingSettings> {
    this.assertEditable()
    await this.read(true)
    const config = this.saved.find((c) => c.id === id)
    if (!config) {
      if (this.env.some((c) => c.id === id)) {
        throw new ConnectionInputError(
          'This connection is set by environment variables; set its grouping with BULLSHIP_REDIS_URL_<NAME>_GROUP_SEP and _GROUP_DEPTH'
        )
      }
      throw new ConnectionInputError(`Unknown connection: ${id}`, 404)
    }
    config.grouping = groupingInput(input)
    await this.save()
    return config.grouping
  }

  /** Checks that the Redis answers, then saves the connection. */
  async add(input: NewConnection, by?: string): Promise<ConnectionConfig> {
    this.assertEditable()
    await this.read(true)
    const name = connectionName(input.name)
    const id = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
    if (!id) throw new ConnectionInputError('The name needs at least one letter or digit')
    if (this.list().some((c) => c.id === id))
      throw new ConnectionInputError(`A connection named "${name}" already exists`, 409)
    const url = connectionUrl(input.url)
    const prefix = connectionPrefix(input.prefix)
    await ping(url)
    const config: ConnectionConfig = {
      id,
      name,
      url,
      prefix,
      ...(input.grouping !== undefined && { grouping: groupingInput(input.grouping) }),
      ...(by && { addedBy: by }),
      addedAt: Date.now(),
    }
    this.saved.push(config)
    await this.save()
    this.pool.add(config)
    return config
  }

  /**
   * Changes a saved connection's name, URL, prefix or grouping. Its id, and so its links, stay. A
   * missing or unchanged (masked) URL keeps the saved one. A new URL or prefix is checked first.
   */
  async update(id: string, input: Partial<NewConnection>): Promise<ConnectionConfig> {
    this.assertEditable()
    await this.read(true)
    const config = this.saved.find((c) => c.id === id)
    if (!config) {
      if (this.env.some((c) => c.id === id))
        throw new ConnectionInputError('This connection is set by an environment variable; change it there')
      throw new ConnectionInputError(`Unknown connection: ${id}`, 404)
    }
    const name = input.name === undefined ? config.name : connectionName(input.name)
    if (this.list().some((c) => c.id !== id && c.name.toLowerCase() === name.toLowerCase()))
      throw new ConnectionInputError(`A connection named "${name}" already exists`, 409)
    const changedUrl = input.url !== undefined && input.url.trim() !== '' && input.url.trim() !== maskUrl(config.url)
    const url = changedUrl ? connectionUrl(input.url!) : config.url
    const prefix = input.prefix === undefined ? config.prefix : connectionPrefix(input.prefix)
    if (changedUrl) await ping(url)
    const grouping = input.grouping !== undefined ? groupingInput(input.grouping) : config.grouping
    const reconnect = url !== config.url
    Object.assign(config, { name, url, prefix, ...(grouping && { grouping }) })
    await this.save()
    // The pool keeps one client per connection: a new URL needs a new client.
    if (reconnect) await this.pool.remove(id)
    this.pool.add(config)
    return config
  }

  /** Throws the error remove() would, without removing anything. */
  assertRemovable(id: string) {
    this.assertEditable()
    if (this.saved.some((c) => c.id === id)) return
    if (this.env.some((c) => c.id === id))
      throw new ConnectionInputError('This connection is set by an environment variable; remove it there', 400)
    throw new ConnectionInputError(`Unknown connection: ${id}`, 404)
  }

  async remove(id: string) {
    await this.read(true)
    this.assertRemovable(id)
    const index = this.saved.findIndex((c) => c.id === id)
    this.saved.splice(index, 1)
    await this.save()
    await this.pool.remove(id)
  }

  private assertEditable() {
    if (!this.editable)
      throw new ConnectionInputError(
        'Connections are locked to environment variables (BULLSHIP_CONNECTIONS_EDITABLE=false)',
        403
      )
  }

  /** The connections.json text last read or written, so refresh() only acts on a change. */
  private raw?: string

  private async load() {
    const { plain, legacy } = await this.read()
    // Encrypt entries saved before a key was set, and re-encrypt ones sealed with the old key.
    if ((plain || legacy) && this.key) await this.save()
    else if (plain)
      console.warn('connections.json stores Redis URLs unencrypted; set BULLSHIP_SECRET_KEY to encrypt them.')
  }

  /**
   * Reads the saved connections again, for when another instance sharing Postgres changed them.
   * Answers the ids removed since, whose cached queues the caller forgets.
   */
  async refresh(): Promise<string[]> {
    const before = new Set(this.saved.map((c) => c.id))
    await this.read(true)
    return [...before].filter((id) => !this.saved.some((c) => c.id === id))
  }

  private async read(quiet = false): Promise<{ plain: number; legacy: number }> {
    const raw = await this.files.read('connections.json')
    if (raw === this.raw) return { plain: 0, legacy: 0 }
    const entries = raw === undefined ? [] : ((JSON.parse(raw) as { connections?: SavedEntry[] }).connections ?? [])
    let plain = 0
    let legacy = 0
    const next: ConnectionConfig[] = []
    for (const entry of entries) {
      if (this.env.some((c) => c.id === entry.id)) continue
      let url = entry.url
      if (entry.encryptedUrl) {
        url = this.key?.open(entry.encryptedUrl)
        if (url && SecretBox.legacy(entry.encryptedUrl)) legacy++
        if (!url) {
          if (!quiet)
            console.error(
              `Saved connection "${entry.name}" is encrypted and BULLSHIP_SECRET_KEY is ${this.key ? 'wrong' : 'not set'}; skipping it.`
            )
          continue
        }
      } else plain++
      const grouping = savedGrouping(entry)
      next.push({
        id: entry.id,
        name: entry.name,
        prefix: entry.prefix,
        url: url!,
        ...(grouping && { grouping }),
        ...(entry.addedBy && { addedBy: entry.addedBy }),
        ...(entry.addedAt && { addedAt: entry.addedAt }),
      })
    }
    this.raw = raw
    // A removed connection, or one with a new URL, loses its Redis client.
    for (const old of this.saved) if (next.find((c) => c.id === old.id)?.url !== old.url) await this.pool.remove(old.id)
    this.saved.splice(0, this.saved.length, ...next)
    for (const c of next) this.pool.add(c)
    return { plain, legacy }
  }

  private async save() {
    const entries: SavedEntry[] = this.saved.map(({ id, name, prefix, url, grouping, addedBy, addedAt }) =>
      this.key
        ? { id, name, prefix, encryptedUrl: this.key.seal(url), grouping, addedBy, addedAt }
        : { id, name, prefix, url, grouping, addedBy, addedAt }
    )
    const raw = `${JSON.stringify({ version: 1, connections: entries }, null, 2)}\n`
    await this.files.write('connections.json', raw)
    this.raw = raw
  }
}

function connectionName(input: string | undefined): string {
  const name = String(input ?? '').trim()
  if (!name || name.length > 40) throw new ConnectionInputError('Give the connection a name of up to 40 characters')
  return name
}

export function connectionUrl(input: string | undefined): string {
  const url = String(input ?? '').trim()
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new ConnectionInputError('Enter a URL like redis://:password@host:6379')
  }
  if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:')
    throw new ConnectionInputError('The URL must start with redis:// or rediss://')
  return url
}

export function connectionPrefix(input: string | undefined): string {
  const prefix = String(input ?? '').trim() || 'bull'
  if (/\s/.test(prefix) || prefix.length > 64) throw new ConnectionInputError('The prefix cannot contain spaces')
  return prefix
}

function groupingInput(input: unknown): GroupingSettings {
  try {
    return parseGrouping(input)
  } catch (e) {
    throw new ConnectionInputError((e as Error).message)
  }
}

/** A saved entry's grouping; a hand-edited bad value falls back to the default instead of dropping the connection. */
function savedGrouping(entry: SavedEntry): GroupingSettings | undefined {
  if (entry.grouping === undefined) return undefined
  try {
    return parseGrouping(entry.grouping)
  } catch (e) {
    console.error(`Saved connection "${entry.name}" has invalid grouping (${(e as Error).message}); using the default.`)
    return undefined
  }
}

/** host:port of a Redis URL, never its credentials. */
export function hostOf(url: string) {
  try {
    const u = new URL(url)
    return `${u.hostname}:${u.port || 6379}`
  } catch {
    return ''
  }
}

/** scheme://host:port of a Redis URL, without credentials. */
export function addressOf(url: string) {
  try {
    const u = new URL(url)
    return `${u.protocol}//${u.hostname}:${u.port || 6379}`
  } catch {
    return ''
  }
}

/** The URL with its username and password replaced by dots, and nothing after the port but the db. */
export function maskUrl(url: string) {
  try {
    const u = new URL(url)
    const auth = u.username || u.password ? '••••••••@' : ''
    return `${u.protocol}//${auth}${u.hostname}:${u.port || 6379}${u.pathname.length > 1 ? u.pathname : ''}`
  } catch {
    return ''
  }
}

async function ping(url: string) {
  const client = await redisClient(url, {
    lazyConnect: true,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
    connectTimeout: 5_000,
    retryStrategy: () => null,
  }).catch((error: Error) => {
    throw new ConnectionInputError(`Could not reach Redis: ${errorText(error)}`)
  })
  // The error event carries the cause (wrong password, refused, DNS); the rejection often
  // only says the connection closed.
  let cause: string | undefined
  client.on('error', (error) => (cause ??= errorText(error)))
  try {
    await client.connect()
    await client.ping()
  } catch (error) {
    throw new ConnectionInputError(`Could not reach Redis: ${cause ?? errorText(error)}`)
  } finally {
    client.disconnect(false)
  }
}

/**
 * Encrypts saved secrets (connection URLs, alert destinations) with AES-256-GCM under a key derived
 * from BULLSHIP_SECRET_KEY. The derivation is scrypt with a raised cost and a random salt kept in
 * secret-salt (in the data directory, or Postgres), so a weak passphrase has to be guessed again for every install's stolen
 * files. Values sealed by older versions (`v1.`, a fixed salt and the default cost) still open, and
 * their owners re-seal them on start.
 */
export class SecretBox {
  private readonly secret: string
  private readonly purpose: string
  private readonly key: Buffer
  private oldKey?: Buffer

  private constructor(secret: string, salt: string, purpose: 'connections' | 'destinations') {
    this.secret = secret
    this.purpose = purpose
    this.key = Buffer.from(hkdfSync('sha256', masterKey(secret, salt), Buffer.alloc(0), `bullship-${purpose}`, 32))
  }

  /** A box keyed by the secret and this install's salt, which is made on first use. */
  static async make(secret: string, files: Files, purpose: 'connections' | 'destinations'): Promise<SecretBox> {
    const salt = (
      (await files.read('secret-salt')) ?? (await files.create('secret-salt', `${randomBytes(16).toString('hex')}\n`))
    ).trim()
    if (!/^[0-9a-f]{32}$/.test(salt)) throw new Error('secret-salt is damaged; restore it from a backup')
    return new SecretBox(secret, salt, purpose)
  }

  /** True for a value sealed by an older version, which its owner should seal again. */
  static legacy(value: string): boolean {
    return value.startsWith('v1.')
  }

  seal(text: string): string {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.key, iv)
    const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
    return ['v2', iv.toString('base64'), cipher.getAuthTag().toString('base64'), body.toString('base64')].join('.')
  }

  /** The plain text, or undefined when the key is wrong or the value is damaged. */
  open(value: string): string | undefined {
    if (SecretBox.legacy(value)) {
      this.oldKey ??= scryptSync(this.secret, `bullship-${this.purpose}-v1`, 32)
      return decrypt(value, this.oldKey)
    }
    return value.startsWith('v2.') ? decrypt(value, this.key) : undefined
  }
}

const SCRYPT = { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 * 1024 }
const masterKeys = new Map<string, Buffer>()

/** scrypt of the secret key with this install's salt. Derived once per process. */
function masterKey(secret: string, salt: string): Buffer {
  const id = `${salt}\0${secret}`
  let key = masterKeys.get(id)
  if (!key) masterKeys.set(id, (key = scryptSync(secret, Buffer.from(salt, 'hex'), 32, SCRYPT)))
  return key
}

function decrypt(value: string, key: Buffer): string | undefined {
  try {
    const [, iv, tag, body] = value.split('.')
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'))
    decipher.setAuthTag(Buffer.from(tag, 'base64'))
    return Buffer.concat([decipher.update(Buffer.from(body, 'base64')), decipher.final()]).toString('utf8')
  } catch {
    return undefined
  }
}
