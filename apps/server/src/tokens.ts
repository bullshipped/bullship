// API tokens, for scripts, CI and MCP clients: `Authorization: Bearer bsk_…`. Kept in auth.db next
// to the accounts. Only a SHA-256 of each token is stored, so a copy of the data directory holds
// no working token. A personal token acts as its owner, never above the owner's current role, and
// stops working when the owner is removed or banned. A service token belongs to the instance.
// BULLSHIP_API_TOKEN adds one service token from the environment, which lives only there.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { Db } from './db.ts'
import {
  ROLES,
  TOKEN_EXPIRY_DAYS,
  TOKEN_ROLES,
  type ApiTokenInfo,
  type NewApiToken,
  type Role,
  type TokenRole,
} from '@bullship/shared'

/** Tokens per person, and service tokens in all. */
const MAX_TOKENS = 25
/** lastUsedAt is written at most this often per token, not on every request. */
const TOUCH_MS = 60_000
const DAY_MS = 86_400_000

export class TokenInputError extends Error {}

/** Who a valid token acts as. */
export interface TokenCaller {
  id: string
  name: string
  email: string
  role: Role
  token: { id: string; name: string; canDelete: boolean }
}

interface Row {
  id: string
  name: string
  role: TokenRole
  userId: string | null
  createdBy: string
  createdAt: number
  expiresAt: number | null
  lastUsedAt: number | null
  start: string
  canDelete: number
}

/** The id and name BULLSHIP_API_TOKEN acts under, in the activity log among others. */
export const ENV_TOKEN = { id: 'env', name: 'BULLSHIP_API_TOKEN' } as const

export class TokenStore {
  private readonly db: Db
  private readonly envToken?: { hash: Buffer; role: TokenRole }

  /** `envToken` is BULLSHIP_API_TOKEN: a service token that isn't stored, so it can't be listed or revoked here. */
  private constructor(db: Db, envToken?: { token: string; role: TokenRole }) {
    this.db = db
    if (envToken) this.envToken = { hash: digest(envToken.token), role: envToken.role }
  }

  // camelCase names are quoted, so Postgres keeps their case as SQLite does.
  static async open(db: Db, envToken?: { token: string; role: TokenRole }): Promise<TokenStore> {
    await db.exec(`
      CREATE TABLE IF NOT EXISTS bullship_token (
        id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, start TEXT NOT NULL, name TEXT NOT NULL,
        role TEXT NOT NULL, "userId" TEXT, "createdBy" TEXT NOT NULL, "createdAt" INTEGER NOT NULL,
        "expiresAt" INTEGER, "lastUsedAt" INTEGER
      );
      CREATE INDEX IF NOT EXISTS bullship_token_user ON bullship_token ("userId");
    `)
    // Tokens made before tokens could be kept from deleting keep deleting, as they always could.
    if (!(await db.columns('bullship_token')).includes('canDelete'))
      await db.exec('ALTER TABLE bullship_token ADD COLUMN "canDelete" INTEGER NOT NULL DEFAULT 1')
    return new TokenStore(db, envToken)
  }

  /** Makes a token for `owner` (null: a service token). The secret is returned once and never stored. */
  async create(
    input: Partial<NewApiToken>,
    owner: { id: string; name: string; role: Role } | null,
    createdBy: string
  ): Promise<{ token: string; info: ApiTokenInfo }> {
    const name = typeof input.name === 'string' ? input.name.trim() : ''
    if (!name || name.length > 60) throw new TokenInputError('Give the token a name of up to 60 characters')
    if (!(TOKEN_ROLES as readonly string[]).includes(input.role ?? ''))
      throw new TokenInputError('A token is a viewer or an operator')
    const role = input.role as TokenRole
    if (input.canDelete !== undefined && typeof input.canDelete !== 'boolean')
      throw new TokenInputError('canDelete is true or false')
    if (input.canDelete && role !== 'operator') throw new TokenInputError('Only operator tokens can delete')
    const canDelete = input.canDelete ? 1 : 0
    if (owner && ROLES.indexOf(role) > ROLES.indexOf(owner.role))
      throw new TokenInputError(
        `You are ${owner.role === 'viewer' ? 'a' : 'an'} ${owner.role}, so your tokens can't be ${role}s`
      )
    const days = input.days ?? null
    if (!(TOKEN_EXPIRY_DAYS as readonly (number | null)[]).includes(days))
      throw new TokenInputError(`Expiry is one of ${TOKEN_EXPIRY_DAYS.map((d) => d ?? 'never').join(', ')} days`)
    // Expired tokens are cleared out here rather than counted against the limit.
    await this.db.run('DELETE FROM bullship_token WHERE "expiresAt" IS NOT NULL AND "expiresAt" <= ?', Date.now())
    const count = owner
      ? await this.db.get<{ n: number }>('SELECT count(*) AS n FROM bullship_token WHERE "userId" = ?', owner.id)
      : await this.db.get<{ n: number }>('SELECT count(*) AS n FROM bullship_token WHERE "userId" IS NULL')
    if (Number(count!.n) >= MAX_TOKENS)
      throw new TokenInputError(`At most ${MAX_TOKENS} tokens each; revoke one you no longer use`)

    const token = `bsk_${randomBytes(32).toString('base64url')}`
    const now = Date.now()
    const row: Row = {
      id: randomUUID(),
      name,
      role,
      userId: owner?.id ?? null,
      createdBy,
      createdAt: now,
      expiresAt: days === null ? null : now + days * DAY_MS,
      lastUsedAt: null,
      start: token.slice(0, 8),
      canDelete,
    }
    await this.db.run(
      'INSERT INTO bullship_token (id, hash, start, name, role, "userId", "createdBy", "createdAt", "expiresAt", "canDelete") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      row.id,
      hash(token),
      row.start,
      name,
      role,
      row.userId,
      createdBy,
      now,
      row.expiresAt,
      canDelete
    )
    return { token, info: this.info(row, owner?.name) }
  }

  /** One person's tokens, or every token (for admins), newest first. */
  async list(userId?: string): Promise<ApiTokenInfo[]> {
    const rows = userId
      ? await this.db.all<Row & { ownerName: string | null }>(
          `${SELECT} WHERE t."userId" = ? ORDER BY t."createdAt" DESC`,
          userId
        )
      : await this.db.all<Row & { ownerName: string | null }>(`${SELECT} ORDER BY t."createdAt" DESC`)
    return rows.map((r) => this.info(r, r.ownerName))
  }

  async get(id: string): Promise<ApiTokenInfo | undefined> {
    const r = await this.db.get<Row & { ownerName: string | null }>(`${SELECT} WHERE t.id = ?`, id)
    return r && this.info(r, r.ownerName)
  }

  async revoke(id: string): Promise<boolean> {
    return (await this.db.run('DELETE FROM bullship_token WHERE id = ?', id)) > 0
  }

  /** A removed person's tokens go with them. */
  async revokeUser(userId: string) {
    await this.db.run('DELETE FROM bullship_token WHERE "userId" = ?', userId)
  }

  /** Who the token acts as, or null when it is unknown, expired, or its owner is gone or banned. */
  async verify(token: string): Promise<TokenCaller | null> {
    if (!token.startsWith('bsk_') || token.length > 100) return null
    if (this.envToken && timingSafeEqual(digest(token), this.envToken.hash))
      return {
        id: `token:${ENV_TOKEN.id}`,
        name: `Token “${ENV_TOKEN.name}”`,
        email: '',
        role: this.envToken.role,
        // Like a new token, it can't delete: deleting needs a token made in the app with Can delete.
        token: { ...ENV_TOKEN, canDelete: false },
      }
    const r = await this.db.get<
      Pick<Row, 'id' | 'name' | 'role' | 'userId' | 'expiresAt' | 'lastUsedAt' | 'canDelete'>
    >(
      'SELECT id, name, role, "userId", "expiresAt", "lastUsedAt", "canDelete" FROM bullship_token WHERE hash = ?',
      hash(token)
    )
    const now = Date.now()
    if (!r || (r.expiresAt !== null && r.expiresAt <= now)) return null
    let caller: TokenCaller
    if (r.userId) {
      const u = await this.db.get<{
        id: string
        name: string
        email: string
        role: string | null
        banned: unknown
        banExpires: unknown
      }>('SELECT id, name, email, role, banned, "banExpires" FROM "user" WHERE id = ?', r.userId)
      if (!u) return null
      const until = u.banExpires == null ? undefined : new Date(u.banExpires as string | number | Date).getTime()
      if (u.banned && (until === undefined || until > now)) return null
      const own = (ROLES as readonly string[]).includes(u.role ?? '') ? (u.role as Role) : 'viewer'
      caller = {
        id: u.id,
        name: `${u.name || u.email} via token “${r.name}”`,
        email: u.email,
        // Never more than the owner has now: a demoted person's tokens are demoted too.
        role: ROLES.indexOf(own) < ROLES.indexOf(r.role) ? own : r.role,
        token: { id: r.id, name: r.name, canDelete: r.canDelete === 1 },
      }
    } else {
      caller = {
        id: `token:${r.id}`,
        name: `Token “${r.name}”`,
        email: '',
        role: r.role,
        token: { id: r.id, name: r.name, canDelete: r.canDelete === 1 },
      }
    }
    if (!r.lastUsedAt || now - r.lastUsedAt > TOUCH_MS)
      await this.db.run('UPDATE bullship_token SET "lastUsedAt" = ? WHERE id = ?', now, r.id)
    return caller
  }

  private info(r: Row, ownerName?: string | null): ApiTokenInfo {
    return {
      id: r.id,
      name: r.name,
      role: r.role,
      owner: r.userId ? { id: r.userId, name: ownerName ?? 'Removed person' } : null,
      createdBy: r.createdBy,
      createdAt: r.createdAt,
      expiresAt: r.expiresAt ?? null,
      lastUsedAt: r.lastUsedAt ?? null,
      start: r.start,
      canDelete: r.canDelete === 1,
    }
  }
}

const SELECT = `SELECT t.id, t.name, t.role, t."userId", t."createdBy", t."createdAt", t."expiresAt", t."lastUsedAt", t.start, t."canDelete",
  coalesce(nullif(u.name, ''), u.email) AS "ownerName" FROM bullship_token t LEFT JOIN "user" u ON u.id = t."userId"`

const digest = (token: string) => createHash('sha256').update(token).digest()
const hash = (token: string) => digest(token).toString('hex')
