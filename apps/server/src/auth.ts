// Sign-in and roles, with Better Auth on Node's built-in SQLite (node:sqlite), so the server
// stays plain JavaScript with no native modules. Accounts and sessions live in
// <dataDir>/auth.db. The first account made on a new instance is the admin; after that only
// admins add people (Settings › Users), so there is no public sign-up.
import { randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { BetterAuthOptions } from 'better-auth'
import type { Context, MiddlewareHandler } from 'hono'
import { atLeast, ROLES, type MeResponse, type Role, type TokenRole } from '@bullship/shared'
import { BoundedCache } from './cache.ts'
import { DatabaseError, dirFiles, sqliteDb, type Db, type Files } from './db.ts'
import type { Mailer } from './mail.ts'
import { TokenStore } from './tokens.ts'

export type User = NonNullable<MeResponse['user']> & {
  /** Set when the request came with an API token instead of a session. */
  token?: { id: string; name: string; canDelete: boolean }
}
export type AuthEnv = { Variables: { user: User } }

export interface Auth {
  /** False with BULLSHIP_AUTH=false or viewer: nobody signs in, and everyone is an admin, or a viewer. */
  enabled: boolean
  /**
   * Answers /api/auth/*: sign-in, sign-out, and the admin endpoints for users. clientIp is the
   * socket's address; the sign-in rate limit counts per address, so give it whenever there is one.
   */
  handler(request: Request, clientIp?: string): Promise<Response>
  user(headers: Headers): Promise<User | null>
  /** True until the first account exists. */
  setup(): Promise<boolean>
  /** True when a forgotten password can be reset by email. */
  reset: boolean
  /** When each person was last active (their newest session) and who created this Bullship. */
  activity(): Promise<{ lastActive: Record<string, number>; firstUser?: string }>
  /** When the person last changed their password. */
  passwordChangedAt(userId: string): Promise<number | undefined>
  /** API tokens; undefined with sign-in off, when the API needs none. */
  tokens?: TokenStore
}

/** Who may call each API route. Reads need a signed-in viewer; writes need an operator, and
 * connections, alert destinations, settings and users need an admin. A write route added later is covered too. */
export function minimumRole(method: string, path: string): Role {
  if (/^\/api\/(connections|destinations|alert-destinations|settings\/redaction|c\/[^/]+\/settings)(\/|$)/.test(path))
    return method === 'GET' ? 'viewer' : 'admin'
  // Everyone manages their own API tokens; the routes check whose a token is. MCP tool calls
  // go through the other routes as the caller, so each is checked there.
  if (
    method === 'GET' ||
    method === 'HEAD' ||
    path.endsWith('/queues/refresh') ||
    /^\/api\/(tokens|mcp)(\/|$)/.test(path)
  )
    return 'viewer'
  return 'operator'
}

/** Routes that delete: any DELETE, and the POST routes that remove jobs or empty or obliterate a queue. */
export function deletes(method: string, path: string): boolean {
  return method === 'DELETE' || (method === 'POST' && /\/(remove|clean|drain|obliterate)$/.test(path))
}

const NOBODY: User = { id: 'anonymous', name: 'Admin', email: '', role: 'admin' }
/** Everyone with BULLSHIP_AUTH=viewer, such as visitors to a public demo: they read and change nothing. */
const VIEWER: User = { id: 'anonymous', name: 'Viewer', email: '', role: 'viewer' }

export async function createAuth(opts: {
  enabled: boolean
  /** With sign-in off, everyone is a viewer instead of an admin (BULLSHIP_AUTH=viewer). */
  viewerOnly?: boolean
  dataDir: string
  /** Postgres (DATABASE_URL): accounts live there instead of <dataDir>/auth.db. */
  db?: Db & { pool: import('pg').Pool }
  /** Where auth-secret is kept when BULLSHIP_AUTH_SECRET is unset; the data dir by default. */
  files?: Files
  secret?: string
  url?: string
  /** Proxies whose X-Forwarded-For is believed (BULLSHIP_TRUSTED_PROXIES); without them it is ignored. */
  trustedProxies?: string[]
  /** Sends password reset links. They point at `url`, so both are needed. */
  mail?: Mailer
  /** BULLSHIP_API_TOKEN: a service token from the environment. Unused with sign-in off. */
  apiToken?: { token: string; role: TokenRole }
  /** BULLSHIP_ADMIN_EMAIL and _PASSWORD: the first admin, made at start, so nobody can claim an empty Bullship. */
  admin?: { email: string; password: string; name: string }
}): Promise<Auth> {
  if (!opts.enabled) {
    return {
      enabled: false,
      handler: async () => Response.json({ error: 'Sign-in is off' }, { status: 404 }),
      user: async () => (opts.viewerOnly ? VIEWER : NOBODY),
      setup: async () => false,
      reset: false,
      activity: async () => ({ lastActive: {} }),
      passwordChangedAt: async () => undefined,
    }
  }
  // Loaded only when sign-in is on, so BULLSHIP_AUTH=false costs no memory.
  const [
    { DatabaseSync },
    { betterAuth },
    { getMigrations },
    { createAccessControl },
    { admin },
    { adminAc, defaultStatements },
  ] = await Promise.all([
    import('node:sqlite'),
    import('better-auth'),
    import('better-auth/db/migration'),
    import('better-auth/plugins/access'),
    import('better-auth/plugins/admin'),
    import('better-auth/plugins/admin/access'),
  ])
  let database: BetterAuthOptions['database']
  let db: Db
  if (opts.db) {
    database = opts.db.pool
    db = opts.db
  } else {
    mkdirSync(opts.dataDir, { recursive: true, mode: 0o700 })
    const file = new DatabaseSync(join(opts.dataDir, 'auth.db'))
    file.exec('PRAGMA journal_mode = WAL')
    database = file
    db = sqliteDb(file)
  }
  const userCount = async () => {
    try {
      return Number((await db.get<{ n: number }>('SELECT count(*) AS n FROM "user"'))!.n)
    } catch {
      return 0
    }
  }

  const trusted = opts.trustedProxies ?? []
  const reset = !!(opts.mail && opts.url)
  const ac = createAccessControl(defaultStatements)
  const roles = {
    viewer: ac.newRole({ user: [], session: [] }),
    operator: ac.newRole({ user: [], session: [] }),
    // Admins can't act as someone else: the activity log would credit that person.
    admin: ac.newRole({ ...adminAc.statements, user: adminAc.statements.user.filter((p) => p !== 'impersonate') }),
  }
  const options = {
    database,
    secret: opts.secret ?? (await fileSecret(opts.files ?? dirFiles(opts.dataDir))),
    // Unset, the URL comes from each request, so Bullship works on any host name without
    // configuration. Set it (BULLSHIP_URL=https://…) to pin the host and get Secure cookies.
    baseURL: opts.url,
    advanced: {
      useSecureCookies: opts.url?.startsWith('https://') ?? false,
      // Behind a TLS-terminating proxy the request arrives as http://, so without this the
      // browser's https:// Origin fails the check. A cross-site page can't set these headers.
      trustedProxyHeaders: !opts.url,
      // The rate limit counts per client address. Without trusted proxies that is the socket's
      // address only (withClientIp puts it in CLIENT_IP), so a made-up X-Forwarded-For can neither
      // dodge the limit nor push someone else's address over it. With trusted proxies, the
      // address the nearest untrusted hop reported counts.
      ipAddress: trusted.length
        ? { ipAddressHeaders: ['x-forwarded-for'], trustedProxies: trusted }
        : { ipAddressHeaders: [CLIENT_IP] },
    },
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 8,
      // A reset link must point at BULLSHIP_URL: one built from the request's Host header would let
      // anyone send a victim a link to their own site, carrying the victim's token.
      ...(reset && {
        resetPasswordTokenExpiresIn: 30 * 60,
        revokeSessionsOnPasswordReset: true,
        sendResetPassword: async ({ user, token }) => {
          const link = `${opts.url!.replace(/\/$/, '')}/#/reset-password?token=${encodeURIComponent(token)}`
          // Not awaited: how long the answer takes must not say whether the address has an account.
          void opts.mail!(
            user.email,
            'Reset your Bullship password',
            `Someone asked to reset the password of ${user.email} on Bullship.\n\nSet a new one within 30 minutes:\n${link}\n\nIf it wasn't you, ignore this email; your password stays as it is.\n`
          ).catch((e: Error) => console.error(`Password reset email to ${user.email} failed: ${e.message}`))
        },
      }),
    },
    // Bullship sends no email, so accounts are never verified and people change their own email directly.
    user: { changeEmail: { enabled: true, updateEmailWithoutVerification: true } },
    // In Postgres the counts are shared, so several instances don't each allow the full limit.
    rateLimit: { enabled: true, ...(opts.db && { storage: 'database' as const }) },
    telemetry: { enabled: false },
    logger: { level: 'error' },
    plugins: [admin({ ac, roles, defaultRole: 'viewer', adminRoles: ['admin'] })],
    databaseHooks: {
      user: {
        create: {
          // The first account is the admin. Sign-up is closed after it (see handler below).
          before: async (user) => ({
            data: { ...user, role: (await userCount()) === 0 ? 'admin' : (user as { role?: string }).role },
          }),
        },
      },
    },
  } satisfies BetterAuthOptions
  await (await getMigrations(options)).runMigrations()
  const auth = betterAuth(options)
  const tokens = await TokenStore.open(db, opts.apiToken)
  // When each person last used Bullship. Better Auth touches a session only when it refreshes it,
  // once a day, so session times say when someone signed in, not when they were last here.
  await db.exec('CREATE TABLE IF NOT EXISTS bullship_seen ("userId" TEXT PRIMARY KEY, at INTEGER NOT NULL)')
  const seenWritten = new Map<string, number>()
  const noteSeen = (userId: string) => {
    const now = Date.now()
    // At most one write a minute per person: the app polls every few seconds.
    if (now - (seenWritten.get(userId) ?? 0) < 60_000) return
    seenWritten.set(userId, now)
    void db
      .run(
        'INSERT INTO bullship_seen ("userId", at) VALUES (?, ?) ON CONFLICT ("userId") DO UPDATE SET at = excluded.at',
        userId,
        now
      )
      .catch((e: Error) => console.error(`Recording when ${userId} was last active failed: ${e.message}`))
  }

  // The first account is claimed with a row, so two people creating it at once, on one instance or
  // on two sharing Postgres, can't both become admin. A claim whose sign-up never finished (the
  // process died) is taken over after a minute.
  await db.exec('CREATE TABLE IF NOT EXISTS bullship_claim (name TEXT PRIMARY KEY, at INTEGER NOT NULL)')
  const claimFirst = async () => {
    const now = Date.now()
    return (
      (await db.run(
        "INSERT INTO bullship_claim (name, at) VALUES ('first-account', ?) ON CONFLICT (name) DO NOTHING",
        now
      )) > 0 ||
      (await db.run("UPDATE bullship_claim SET at = ? WHERE name = 'first-account' AND at < ?", now, now - 60_000)) > 0
    )
  }
  /** Ends a claim whose sign-up didn't make the account, so someone can try again at once. */
  const releaseFirst = async () => {
    if ((await userCount()) === 0) await db.run("DELETE FROM bullship_claim WHERE name = 'first-account'")
  }
  if (opts.admin && (await userCount()) === 0 && (await claimFirst())) {
    try {
      await auth.api.signUpEmail({ body: opts.admin })
    } catch (error) {
      // Another instance starting at the same time may have made it.
      if ((await userCount()) === 0) throw new Error(`BULLSHIP_ADMIN_EMAIL: ${(error as Error).message}`)
    } finally {
      await releaseFirst()
    }
  }
  // A page polls several lists at once, and each request checks its session: a signed cookie and
  // a SQLite read, about 1 ms. A verified session is reused for a few seconds, never past its
  // expiry, and forgotten on every write to /api/auth (see handler).
  const verified = new BoundedCache<string, { user: User; until: number }>({ max: 1_000, ttlMs: SESSION_CACHE_MS })
  let generation = 0
  const changed = () => {
    generation++
    verified.clear()
  }
  // Better Auth's SQLite columns hold dates as ISO text or epoch ms, depending on the column.
  const ms = (v: unknown) =>
    typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : v instanceof Date ? v.getTime() : undefined
  const handle = async (original: Request, clientIp?: string): Promise<Response> => {
    const request = withClientIp(original, clientIp, trusted.length > 0)
    const path = new URL(request.url).pathname
    if (path.startsWith('/api/auth/sign-up/')) {
      // Only the first account signs itself up; one at a time (see claimFirst).
      if ((await userCount()) > 0 || !(await claimFirst()))
        return Response.json({ error: 'Ask an admin to add you.' }, { status: 403 })
      try {
        return await auth.handler(request)
      } finally {
        await releaseFirst()
      }
    }
    // Keep at least one admin: refuse to demote, ban or delete the last one.
    if (/^\/api\/auth\/admin\/(set-role|ban-user|remove-user)$/.test(path) && request.method === 'POST') {
      const body = (await request
        .clone()
        .json()
        .catch(() => ({}))) as { userId?: string; role?: string }
      // banned is an integer in SQLite and a boolean in Postgres; NOT banned reads both.
      const admins = await db.all<{ id: string }>(
        `SELECT id FROM "user" WHERE role = 'admin' AND (banned IS NULL OR NOT banned)`
      )
      const demotes = !path.endsWith('set-role') || body.role !== 'admin'
      if (demotes && admins.length === 1 && admins[0].id === body.userId) {
        return Response.json(
          { error: 'Bullship needs at least one admin. Make someone else admin first.' },
          { status: 400 }
        )
      }
    }
    // A reset password ends that person's sessions, so a session from before the reset
    // (on a lost laptop, say) stops working. Better Auth's endpoint only sets the password.
    if (path === '/api/auth/admin/set-user-password' && request.method === 'POST') {
      const { userId } = (await request
        .clone()
        .json()
        .catch(() => ({}))) as { userId?: string }
      const res = await auth.handler(request)
      if (res.ok && userId) await db.run('DELETE FROM "session" WHERE "userId" = ?', userId)
      return res
    }
    // A removed person's tokens go with them (verify refuses them anyway; this tidies up).
    if (path === '/api/auth/admin/remove-user' && request.method === 'POST') {
      const { userId } = (await request
        .clone()
        .json()
        .catch(() => ({}))) as { userId?: string }
      const res = await auth.handler(request)
      if (res.ok && userId) await tokens.revokeUser(userId)
      return res
    }
    return auth.handler(request)
  }

  return {
    enabled: true,
    tokens,
    setup: async () => (await userCount()) === 0,
    reset,
    async activity() {
      const rows = await db.all<{ userId: string; at: unknown }>(
        'SELECT "userId", max("updatedAt") AS at FROM "session" GROUP BY "userId"'
      )
      const lastActive: Record<string, number> = {}
      for (const r of rows) {
        const at = ms(r.at)
        if (at) lastActive[r.userId] = at
      }
      for (const r of await db.all<{ userId: string; at: number }>('SELECT "userId", at FROM bullship_seen'))
        lastActive[r.userId] = Math.max(lastActive[r.userId] ?? 0, r.at)
      const first = await db.get<{ id: string }>('SELECT id FROM "user" ORDER BY "createdAt" LIMIT 1')
      return { lastActive, ...(first && { firstUser: first.id }) }
    },
    async passwordChangedAt(userId) {
      const row = await db.get<{ updatedAt: unknown }>(
        `SELECT "updatedAt" FROM "account" WHERE "userId" = ? AND "providerId" = 'credential'`,
        userId
      )
      return ms(row?.updatedAt)
    },
    async user(headers) {
      // A token, when one is sent, decides alone: a wrong or expired one is refused, never
      // replaced by a session cookie that happens to come along.
      const bearer = /^Bearer(?:\s+(.*))?$/i.exec(headers.get('authorization')?.trim() ?? '')
      if (bearer) return tokens.verify(bearer[1]?.trim() ?? '')
      const cookie = headers.get('cookie')
      const cached = cookie ? verified.get(cookie) : undefined
      if (cached && Date.now() < cached.until) {
        noteSeen(cached.user.id)
        return { ...cached.user }
      }
      const seen = generation
      let session
      try {
        session = await auth.api.getSession({ headers })
      } catch (error) {
        // Better Auth answers a failed query, such as one on a pooled connection the database
        // ended, with a 500 that wraps it. In Postgres it is the same 503 as every other query.
        const e = error as Error & { statusCode?: number }
        if (opts.db && e.statusCode === 500 && e.cause instanceof Error) throw new DatabaseError(e.cause)
        throw error
      }
      if (!session) return null
      const { id, name, email, role } = session.user as typeof session.user & { role?: string }
      noteSeen(id)
      const user: User = {
        id,
        name,
        email,
        role: (ROLES as readonly string[]).includes(role ?? '') ? (role as Role) : 'viewer',
      }
      // Only when no write happened meanwhile, so a lookup that read the old row can't cache it.
      if (cookie && seen === generation)
        verified.set(cookie, {
          user,
          until: Math.min(Date.now() + SESSION_CACHE_MS, ms(session.session.expiresAt) ?? Infinity),
        })
      return { ...user }
    },
    async handler(original, clientIp) {
      // Any write may sign someone out, ban them or change their role: forget verified sessions
      // before and after it, so a cached one never outlives the change.
      const writes = original.method !== 'GET' && original.method !== 'HEAD'
      if (writes) changed()
      try {
        return await handle(original, clientIp)
      } finally {
        if (writes) changed()
      }
    },
  }
}

const CLIENT_IP = 'x-bullship-client-ip'
/** How long a verified session is reused without asking Better Auth again. */
const SESSION_CACHE_MS = 5_000

/** The request as Better Auth should see it: a client-supplied CLIENT_IP is dropped, and the
 * socket's address is added, as CLIENT_IP or, behind trusted proxies, as the last X-Forwarded-For hop. */
function withClientIp(request: Request, ip: string | undefined, behindProxies: boolean): Request {
  const headers = new Headers(request.headers)
  headers.delete(CLIENT_IP)
  if (!behindProxies) headers.delete('x-forwarded-for')
  if (ip) {
    const forwarded = headers.get('x-forwarded-for')
    if (behindProxies) headers.set('x-forwarded-for', forwarded ? `${forwarded}, ${ip}` : ip)
    else headers.set(CLIENT_IP, ip)
  }
  return new Request(request, { headers })
}

/** Requires a signed-in user with the role the route needs, and puts the user on the context. */
export function requireRole(auth: Auth): MiddlewareHandler<AuthEnv> {
  return async (c, next) => {
    const user = await auth.user(c.req.raw.headers)
    if (!user) {
      // Tells an MCP client or script how to authenticate: with a bearer token, not OAuth.
      c.header('WWW-Authenticate', 'Bearer realm="bullship"')
      return c.req.header('authorization')
        ? c.json({ error: 'This API token is wrong, expired or revoked' }, 401)
        : c.json(
            {
              error:
                'Sign in to use Bullship, or send an API token as Authorization: Bearer bsk_… (make one in Settings › API tokens, or set BULLSHIP_API_TOKEN)',
            },
            401
          )
    }
    const min = minimumRole(c.req.method, c.req.path)
    if (!atLeast(user.role, min))
      return c.json({ error: `This needs the ${min} role; you are ${article(user.role)} ${user.role}.` }, 403)
    if (user.token && !user.token.canDelete && deletes(c.req.method, c.req.path))
      return c.json({ error: 'This token can’t delete. Someone signed in can make a token with Can delete on.' }, 403)
    c.set('user', user)
    await next()
  }
}

export async function me(auth: Auth, c: Context): Promise<MeResponse> {
  return {
    auth: auth.enabled,
    setup: await auth.setup(),
    ...(auth.reset && { reset: true }),
    user: await auth.user(c.req.raw.headers),
  }
}

const article = (role: Role) => (role === 'viewer' ? 'a' : 'an')

/** The signing secret: generated once into the data dir (or Postgres) unless BULLSHIP_AUTH_SECRET is set. */
async function fileSecret(files: Files): Promise<string> {
  const stored = await files.read('auth-secret')
  if (stored) return stored.trim()
  return (await files.create('auth-secret', `${randomBytes(32).toString('base64url')}\n`)).trim()
}
