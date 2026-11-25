// Sign-in and roles, with Better Auth on Node's built-in SQLite (node:sqlite), so the server
// stays plain JavaScript with no native modules. Accounts and sessions live in
// <dataDir>/auth.db. The first account made on a new instance is the admin; after that only
// admins add people (Settings › Users), so there is no public sign-up.
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BetterAuthOptions } from 'better-auth'
import type { Context, MiddlewareHandler } from 'hono'
import { atLeast, ROLES, type MeResponse, type Role } from '@bullship/shared'

export type User = NonNullable<MeResponse['user']>
export type AuthEnv = { Variables: { user: User } }

export interface Auth {
  /** False with BULLSHIP_AUTH=false: nobody signs in and everyone is an admin. */
  enabled: boolean
  /** Answers /api/auth/*: sign-in, sign-out, and the admin endpoints for users. */
  handler(request: Request): Promise<Response>
  user(headers: Headers): Promise<User | null>
  /** True until the first account exists. */
  setup(): boolean
  /** When each person was last active (their newest session) and who created this Bullship. */
  activity(): { lastActive: Record<string, number>; firstUser?: string }
  /** When the person last changed their password. */
  passwordChangedAt(userId: string): number | undefined
}

/** Who may call each API route. Reads need a signed-in viewer; writes need an operator, and
 * connections, alert destinations, settings and users need an admin. A write route added later is covered too. */
export function minimumRole(method: string, path: string): Role {
  if (/^\/api\/(connections|destinations|alert-destinations|c\/[^/]+\/settings)(\/|$)/.test(path))
    return method === 'GET' ? 'viewer' : 'admin'
  if (method === 'GET' || method === 'HEAD' || path.endsWith('/queues/refresh')) return 'viewer'
  return 'operator'
}

const NOBODY: User = { id: 'anonymous', name: 'Admin', email: '', role: 'admin' }

export async function createAuth(opts: {
  enabled: boolean
  dataDir: string
  secret?: string
  url?: string
}): Promise<Auth> {
  if (!opts.enabled) {
    return {
      enabled: false,
      handler: async () => Response.json({ error: 'Sign-in is off (BULLSHIP_AUTH=false)' }, { status: 404 }),
      user: async () => NOBODY,
      setup: () => false,
      activity: () => ({ lastActive: {} }),
      passwordChangedAt: () => undefined,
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
  mkdirSync(opts.dataDir, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(join(opts.dataDir, 'auth.db'))
  db.exec('PRAGMA journal_mode = WAL')
  const userCount = () => {
    try {
      return Number((db.prepare('SELECT count(*) AS n FROM user').get() as { n: number }).n)
    } catch {
      return 0
    }
  }

  const ac = createAccessControl(defaultStatements)
  const roles = {
    viewer: ac.newRole({ user: [], session: [] }),
    operator: ac.newRole({ user: [], session: [] }),
    admin: ac.newRole(adminAc.statements),
  }
  const options = {
    database: db,
    secret: opts.secret ?? fileSecret(opts.dataDir),
    // Unset, the URL comes from each request, so Bullship works on any host name without
    // configuration. Set it (BULLSHIP_URL=https://…) to pin the host and get Secure cookies.
    baseURL: opts.url,
    advanced: {
      useSecureCookies: opts.url?.startsWith('https://') ?? false,
      // Behind a TLS-terminating proxy the request arrives as http://, so without this the
      // browser's https:// Origin fails the check. A cross-site page can't set these headers.
      trustedProxyHeaders: !opts.url,
    },
    emailAndPassword: { enabled: true, minPasswordLength: 8 },
    // Bullship sends no email, so accounts are never verified and people change their own email directly.
    user: { changeEmail: { enabled: true, updateEmailWithoutVerification: true } },
    rateLimit: { enabled: true },
    telemetry: { enabled: false },
    logger: { level: 'error' },
    plugins: [admin({ ac, roles, defaultRole: 'viewer', adminRoles: ['admin'] })],
    databaseHooks: {
      user: {
        create: {
          // The first account is the admin. Sign-up is closed after it (see handler below).
          before: async (user) => ({
            data: { ...user, role: userCount() === 0 ? 'admin' : (user as { role?: string }).role },
          }),
        },
      },
    },
  } satisfies BetterAuthOptions
  await (await getMigrations(options)).runMigrations()
  const auth = betterAuth(options)

  let signingUp = false
  // Better Auth's SQLite columns hold dates as ISO text or epoch ms, depending on the column.
  const ms = (v: unknown) =>
    typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : v instanceof Date ? v.getTime() : undefined
  return {
    enabled: true,
    setup: () => userCount() === 0,
    activity() {
      const rows = db.prepare('SELECT userId, max(updatedAt) AS at FROM session GROUP BY userId').all() as Array<{
        userId: string
        at: unknown
      }>
      const lastActive: Record<string, number> = {}
      for (const r of rows) {
        const at = ms(r.at)
        if (at) lastActive[r.userId] = at
      }
      const first = db.prepare('SELECT id FROM user ORDER BY createdAt LIMIT 1').get() as { id: string } | undefined
      return { lastActive, ...(first && { firstUser: first.id }) }
    },
    passwordChangedAt(userId) {
      const row = db
        .prepare("SELECT updatedAt FROM account WHERE userId = ? AND providerId = 'credential'")
        .get(userId) as { updatedAt: unknown } | undefined
      return ms(row?.updatedAt)
    },
    async user(headers) {
      const session = await auth.api.getSession({ headers })
      if (!session) return null
      const { id, name, email, role } = session.user as typeof session.user & { role?: string }
      return { id, name, email, role: (ROLES as readonly string[]).includes(role ?? '') ? (role as Role) : 'viewer' }
    },
    async handler(request) {
      const path = new URL(request.url).pathname
      if (path.startsWith('/api/auth/sign-up/')) {
        // Only the first account signs itself up; one at a time, so two people opening a new
        // instance at once cannot both become admin.
        if (userCount() > 0 || signingUp) return Response.json({ error: 'Ask an admin to add you.' }, { status: 403 })
        signingUp = true
        try {
          return await auth.handler(request)
        } finally {
          signingUp = false
        }
      }
      // Keep at least one admin: refuse to demote, ban or delete the last one.
      if (/^\/api\/auth\/admin\/(set-role|ban-user|remove-user)$/.test(path) && request.method === 'POST') {
        const body = (await request
          .clone()
          .json()
          .catch(() => ({}))) as { userId?: string; role?: string }
        const admins = db
          .prepare("SELECT id FROM user WHERE role = 'admin' AND (banned IS NULL OR banned = 0)")
          .all() as { id: string }[]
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
        if (res.ok && userId) db.prepare('DELETE FROM session WHERE userId = ?').run(userId)
        return res
      }
      return auth.handler(request)
    },
  }
}

/** Requires a signed-in user with the role the route needs, and puts the user on the context. */
export function requireRole(auth: Auth): MiddlewareHandler<AuthEnv> {
  return async (c, next) => {
    const user = await auth.user(c.req.raw.headers)
    if (!user) return c.json({ error: 'Sign in to use Bullship' }, 401)
    const min = minimumRole(c.req.method, c.req.path)
    if (!atLeast(user.role, min))
      return c.json({ error: `This needs the ${min} role; you are ${article(user.role)} ${user.role}.` }, 403)
    c.set('user', user)
    await next()
  }
}

export async function me(auth: Auth, c: Context): Promise<MeResponse> {
  return { auth: auth.enabled, setup: auth.setup(), user: await auth.user(c.req.raw.headers) }
}

const article = (role: Role) => (role === 'viewer' ? 'a' : 'an')

/** The signing secret: generated once into the data dir unless BULLSHIP_AUTH_SECRET is set. */
function fileSecret(dataDir: string): string {
  const file = join(dataDir, 'auth-secret')
  try {
    return readFileSync(file, 'utf8').trim()
  } catch {
    const secret = randomBytes(32).toString('base64url')
    writeFileSync(file, `${secret}\n`, { mode: 0o600, flag: 'wx' })
    return secret
  }
}
