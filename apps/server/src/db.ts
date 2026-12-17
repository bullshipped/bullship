// Where Bullship keeps its own data: a SQLite file per store in the data directory (node:sqlite),
// or one PostgreSQL database for every store when DATABASE_URL is set, so several instances, or a
// container without a disk, share it. Stores write their SQL once, with ? parameters, in the
// subset both understand; Postgres gets $1, $2… and its own column types when tables are made.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import type { Pool, PoolClient } from 'pg'

export type Value = string | number | null

export interface Db {
  readonly kind: 'sqlite' | 'postgres'
  all<T>(sql: string, ...args: Value[]): Promise<T[]>
  get<T>(sql: string, ...args: Value[]): Promise<T | undefined>
  /** Runs one statement; answers how many rows it changed. */
  run(sql: string, ...args: Value[]): Promise<number>
  /** Rows one at a time where the database can stream them (SQLite); Postgres reads them all. */
  iterate<T>(sql: string, ...args: Value[]): AsyncIterable<T>
  /** Statements without parameters, such as CREATE TABLE. PRAGMAs are skipped on Postgres. */
  exec(sql: string): Promise<void>
  /** Runs fn in one transaction. Don't start another inside it. */
  tx<T>(fn: (db: Db) => Promise<T>): Promise<T>
  /** The table's column names, for adding columns to tables made by older versions. */
  columns(table: string): Promise<string[]>
  close(): Promise<void>
}

/** A SQLite file, with its statements prepared once and its transactions taken one at a time. */
export async function openSqlite(file: string, pragmas = ''): Promise<Db> {
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(file)
  db.exec(`PRAGMA journal_mode = WAL; ${pragmas}`)
  return sqliteDb(db)
}

export function sqliteDb(db: DatabaseSync): Db {
  const prepared = new Map<string, StatementSync>()
  const st = (sql: string) => {
    let s = prepared.get(sql)
    if (!s) prepared.set(sql, (s = db.prepare(sql)))
    return s
  }
  let turn: Promise<unknown> = Promise.resolve()
  const self: Db = {
    kind: 'sqlite',
    all: async <T>(sql: string, ...args: Value[]) => st(sql).all(...args) as T[],
    get: async <T>(sql: string, ...args: Value[]) => st(sql).get(...args) as T | undefined,
    run: async (sql, ...args) => Number(st(sql).run(...args).changes),
    async *iterate<T>(sql: string, ...args: Value[]) {
      // Its own statement: a cached one may be iterated by another reader at the same time.
      yield* db.prepare(sql).iterate(...args) as Iterable<T>
    },
    exec: async (sql) => db.exec(sql),
    tx<T>(fn: (db: Db) => Promise<T>) {
      // One connection holds one transaction, so a second waits for the first to end.
      const run = turn.then(async () => {
        db.exec('BEGIN')
        try {
          const result = await fn(self)
          db.exec('COMMIT')
          return result
        } catch (error) {
          db.exec('ROLLBACK')
          throw error
        }
      })
      turn = run.catch(() => {})
      return run
    },
    columns: async (table) =>
      (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name),
    close: async () => db.close(),
  }
  return self
}

/** Bullship's tables live in their own schema, so DATABASE_URL can point at a database other apps use too. */
export const SCHEMA = 'bullship'

/** A PostgreSQL database for every store. The pool is exposed for Better Auth. */
export async function openPostgres(url: string, schema = SCHEMA): Promise<Db & { pool: Pool }> {
  // Tests use schemas of their own; the name goes into SQL as it is.
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error(`Not a schema name: ${schema}`)
  const { default: pg } = await import('pg')
  const pool = new pg.Pool({
    connectionString: url,
    // Set as each connection opens, so no query can run before it.
    options: `-c search_path=${schema}`,
    // A database that is down answers in seconds instead of holding every request.
    connectionTimeoutMillis: 5_000,
    // Connections stay open between requests: opening one takes several round trips (more with
    // TLS), and on a busy event loop they can outlast connectionTimeoutMillis while the database is
    // idle. Four cover a page's polls and the background readers without a new connection.
    min: 4,
    idleTimeoutMillis: 10 * 60_000,
    // Counts and millisecond times come back as numbers, as they do from SQLite.
    types: {
      getTypeParser: ((oid: number, format?: 'text' | 'binary') =>
        oid === 20 || oid === 1700 ? Number : pg.types.getTypeParser(oid, format)) as typeof pg.types.getTypeParser,
    },
  })
  // A database that drops idle connections must not stop Bullship; the pool opens new ones.
  pool.on('error', (error) => console.error(`PostgreSQL: ${error.message}`))
  // The pool listens only to idle connections. One held by a transaction or Better Auth's Kysely
  // that the database ends emits 'error' too, and without a listener that would end the process;
  // its query fails with the error and answers 503.
  pool.on('connect', (client) => client.on('error', () => {}))
  try {
    await pool.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`)
  } catch (error) {
    await pool.end().catch(() => {})
    // A refused connection is an AggregateError of one per address; say what the first was. The
    // messages name the host and user, never the password.
    const e = error as Error & { errors?: Error[] }
    throw new Error(e.errors?.[0]?.message ?? e.message, { cause: error })
  }
  const on = (q: Pool | PoolClient, inTx: boolean): Db & { pool: Pool } => {
    const query = async <T>(sql: string, args: Value[]) => {
      try {
        return (await q.query(numbered(sql), args)) as unknown as { rows: T[]; rowCount: number | null }
      } catch (error) {
        throw new DatabaseError(error as Error)
      }
    }
    const self: Db & { pool: Pool } = {
      kind: 'postgres',
      pool,
      all: async <T>(sql: string, ...args: Value[]) => (await query<T>(sql, args)).rows,
      get: async <T>(sql: string, ...args: Value[]) => (await query<T>(sql, args)).rows[0],
      run: async (sql, ...args) => (await query(sql, args)).rowCount ?? 0,
      async *iterate<T>(sql: string, ...args: Value[]) {
        yield* (await query<T>(sql, args)).rows
      },
      exec: async (sql) => {
        await q.query(postgresDdl(sql))
      },
      async tx<T>(fn: (db: Db) => Promise<T>) {
        if (inTx) throw new Error('Nested transaction')
        const client = await pool.connect()
        try {
          await client.query('BEGIN')
          const result = await fn(on(client, true))
          await client.query('COMMIT')
          return result
        } catch (error) {
          await client.query('ROLLBACK').catch(() => {})
          throw error
        } finally {
          client.release()
        }
      },
      columns: async (table) =>
        (
          await query<{ name: string }>(
            'SELECT column_name AS name FROM information_schema.columns WHERE table_schema = ? AND table_name = ?',
            [schema, table]
          )
        ).rows.map((c) => c.name),
      close: () => pool.end(),
    }
    return self
  }
  return on(pool, false)
}

/**
 * A query that failed in Postgres. The API answers 503 with a plain message; the details, which can
 * hold stored values, go to the log only.
 */
export class DatabaseError extends Error {
  constructor(cause: Error) {
    super('Bullship’s database (DATABASE_URL) did not answer; try again shortly', { cause })
    console.error(`PostgreSQL: ${cause.message}`)
  }
}

/** ? parameters as $1, $2…; no statement here has a ? inside a string. */
const numbered = (sql: string) => {
  let i = 0
  return sql.replace(/\?/g, () => `$${++i}`)
}

/** SQLite's CREATE TABLE in Postgres terms: 64-bit integers (times are in ms), doubles, serial ids. */
export const postgresDdl = (sql: string) =>
  sql
    .replace(/PRAGMA[^;]*;/gi, '')
    .replace(/INTEGER PRIMARY KEY AUTOINCREMENT/g, 'BIGSERIAL PRIMARY KEY')
    .replace(/\bINTEGER\b/g, 'BIGINT')
    .replace(/\bREAL\b/g, 'DOUBLE PRECISION')
    .replace(/\)\s*WITHOUT ROWID/g, ')')

/**
 * Bullship's small files (connections.json, redaction.json, auth-secret, secret-salt): in the data
 * directory, or in a table when the stores are in Postgres.
 */
export interface Files {
  read(name: string): Promise<string | undefined>
  /** Replaces the file atomically. */
  write(name: string, text: string): Promise<void>
  /** Writes text unless the file exists, and answers what is stored: two instances get the same value. */
  create(name: string, text: string): Promise<string>
}

export function dirFiles(dir: string): Files {
  const path = (name: string) => join(dir, name)
  return {
    async read(name) {
      try {
        return readFileSync(path(name), 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        throw error
      }
    },
    async write(name, text) {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const tmp = `${path(name)}.${process.pid}.tmp`
      writeFileSync(tmp, text, { mode: 0o600 })
      renameSync(tmp, path(name))
    },
    async create(name, text) {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      try {
        writeFileSync(path(name), text, { mode: 0o600, flag: 'wx' })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
      return readFileSync(path(name), 'utf8')
    },
  }
}

export async function dbFiles(db: Db): Promise<Files> {
  await db.exec('CREATE TABLE IF NOT EXISTS files (name TEXT PRIMARY KEY, body TEXT NOT NULL)')
  const read = async (name: string) =>
    (await db.get<{ body: string }>('SELECT body FROM files WHERE name = ?', name))?.body
  return {
    read,
    async write(name, text) {
      await db.run(
        'INSERT INTO files (name, body) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET body = excluded.body',
        name,
        text
      )
    },
    async create(name, text) {
      await db.run('INSERT INTO files (name, body) VALUES (?, ?) ON CONFLICT (name) DO NOTHING', name, text)
      return (await read(name))!
    },
  }
}

/**
 * Who runs the background work (metrics history readings and alert checks) when several instances
 * share Postgres: the holder of a lease row, renewed on every check. An instance that stops renewing
 * loses it after LEASE_MS, and the next one to check takes it. With SQLite there is one instance.
 */
export class Lease {
  private readonly db?: Db
  private readonly id = `${process.pid}-${Math.random().toString(36).slice(2, 10)}`

  constructor(db?: Db) {
    this.db = db?.kind === 'postgres' ? db : undefined
  }

  static async open(db?: Db): Promise<Lease> {
    if (db?.kind === 'postgres')
      await db.exec(
        'CREATE TABLE IF NOT EXISTS lease (name TEXT PRIMARY KEY, holder TEXT NOT NULL, until INTEGER NOT NULL)'
      )
    return new Lease(db)
  }

  /** True when this instance holds the named lease, which it takes or renews now. */
  async held(name: string, now = Date.now()): Promise<boolean> {
    if (!this.db) return true
    const changed = await this.db.run(
      `INSERT INTO lease (name, holder, until) VALUES (?, ?, ?)
       ON CONFLICT (name) DO UPDATE SET holder = excluded.holder, until = excluded.until
       WHERE lease.holder = excluded.holder OR lease.until < ?`,
      name,
      this.id,
      now + LEASE_MS,
      now
    )
    return changed > 0
  }

  /** Lets another instance take over at once, at shutdown. */
  async release() {
    await this.db?.run('DELETE FROM lease WHERE holder = ?', this.id)
  }
}

/** How long a lease lasts without being renewed: two missed alert checks. */
export const LEASE_MS = 65_000
