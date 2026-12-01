// Who may call what: every API route and every MCP tool, called as each kind of caller, against a
// table written from the docs (auth-and-roles, api-tokens, mcp). The route list comes from the app
// itself, so a new route fails here until it is given a row. Routes are called on a connection that
// doesn't exist, so nothing allowed reaches Redis; MCP tools run on a real one (REDIS_URL) under a
// prefix of their own, so a tool that calls a route above its role is caught too.
// With BULLSHIP_TEST_STORE=postgres, accounts, tokens and alerts are kept in the PostgreSQL database
// BULLSHIP_TEST_DATABASE_URL (in schemas of this test's own, dropped first) instead of SQLite.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { Hono } from 'hono'
import { Redis } from 'ioredis'
import type { ActivityEntry, NewDestination } from '@bullship/shared'
import { AlertService } from '../src/alerts.ts'
import { createApi } from '../src/app.ts'
import { AuditLog } from '../src/audit.ts'
import { ConnectionMonitor } from '../src/connection-health.ts'
import { createAuth } from '../src/auth.ts'
import { ConnectionStore } from '../src/connections.ts'
import { dbFiles, openPostgres, openSqlite, type Db } from '../src/db.ts'
import { QueueService } from '../src/queues.ts'
import { RedisPool } from '../src/redis-pool.ts'
import { CLIENTS, routeProviders, startStandIn } from './stand-in.ts'

type Need = 'public' | 'viewer' | 'operator' | 'admin'
interface Rule {
  need: Need
  /** Needs Can delete on an API token. */
  deletes?: boolean
  /** Refused to every API token, whatever its role: only someone signed in may. */
  sessionOnly?: boolean
}
const V: Rule = { need: 'viewer' }
const OP: Rule = { need: 'operator' }
const OP_DEL: Rule = { need: 'operator', deletes: true }
const ADMIN: Rule = { need: 'admin' }
const ADMIN_DEL: Rule = { need: 'admin', deletes: true }

// One row per route, with `:action{a|b}` routes split per action. Reads need a viewer, changes to a
// queue an operator, and connections, destinations, redaction, grouping and people an admin.
const ROUTES: Record<string, Rule> = {
  'GET /health': { need: 'public' },
  'GET /me': { need: 'public' },
  // Open to anyone signed in or with a token; BULLSHIP_METRICS_TOKEN has its own test.
  'GET /metrics': V,
  'GET /account': V,

  'GET /connections': V,
  'GET /connections/info': V,
  'GET /connections/:id/info': V,
  'POST /connections/test': ADMIN,
  'POST /connections': ADMIN,
  'PUT /connections/:id': ADMIN,
  'DELETE /connections/:id': ADMIN_DEL,

  'GET /c/:conn/history': V,
  'GET /c/:conn/queues': V,
  'POST /c/:conn/queues/refresh': V,
  'GET /c/:conn/queues/:queue': V,
  'GET /c/:conn/queues/:queue/history': V,
  'GET /c/:conn/queues/:queue/jobs': V,
  'GET /c/:conn/queues/:queue/jobs-by-id': V,
  'GET /c/:conn/queues/:queue/job-names': V,
  'GET /c/:conn/queues/:queue/jobs/:id': V,
  'GET /c/:conn/queues/:queue/jobs/:id/trace': V,
  'GET /c/:conn/queues/:queue/jobs/:id/logs': V,
  'GET /c/:conn/queues/:queue/errors': V,
  'GET /c/:conn/queues/:queue/run-times': V,
  'GET /c/:conn/queues/:queue/workers': V,
  'GET /c/:conn/queues/:queue/error-groups': V,
  'GET /c/:conn/queues/:queue/schedulers': V,
  'GET /c/:conn/queues/:queue/settings': V,
  'GET /c/:conn/flows': V,
  'GET /c/:conn/flows/:queue/:id': V,
  'GET /c/:conn/run-times': V,
  'GET /c/:conn/schedulers': V,
  'GET /c/:conn/queue-names': V,
  'GET /c/:conn/settings/grouping': V,

  'POST /c/:conn/queues/:queue/error-groups/state': OP,
  'POST /c/:conn/queues/:queue/attention': OP,
  'POST /c/:conn/queues/:queue/schedulers/:id/run': OP,
  'DELETE /c/:conn/queues/:queue/schedulers/:id': OP_DEL,
  // Concurrency and rate limit, from the queue's Settings tab, which offers them to operators.
  'PUT /c/:conn/queues/:queue/settings/limits': OP,
  'POST /c/:conn/queues/:queue/obliterate': OP_DEL,
  'POST /c/:conn/queues/:queue/pause': OP,
  'POST /c/:conn/queues/:queue/resume': OP,
  'POST /c/:conn/queues/:queue/jobs/:id/retry': OP,
  'POST /c/:conn/queues/:queue/jobs/:id/promote': OP,
  'POST /c/:conn/queues/:queue/jobs/:id/remove': OP_DEL,
  'POST /c/:conn/queues/:queue/jobs/:id/duplicate': OP,
  'POST /c/:conn/queues/:queue/jobs': OP,
  'PATCH /c/:conn/queues/:queue/jobs/:id': OP,
  'PUT /c/:conn/queues/:queue/jobs/:id/data': OP,
  'POST /c/:conn/queues/:queue/jobs-bulk/retry': OP,
  'POST /c/:conn/queues/:queue/jobs-bulk/promote': OP,
  'POST /c/:conn/queues/:queue/jobs-bulk/remove': OP_DEL,
  'POST /c/:conn/queues/:queue/bulk/retry': OP,
  'POST /c/:conn/queues/:queue/bulk/promote': OP,
  'POST /c/:conn/queues/:queue/bulk/clean': OP_DEL,
  'POST /c/:conn/queues/:queue/bulk/drain': OP_DEL,
  'PUT /c/:conn/settings/grouping': ADMIN,

  'GET /c/:conn/alerts': V,
  'GET /c/:conn/alerts/preview': V,
  'GET /c/:conn/alerts/:id': V,
  'POST /c/:conn/alerts': OP,
  'POST /c/:conn/alerts/test': OP,
  'PUT /c/:conn/alerts/:id': OP,
  'DELETE /c/:conn/alerts/:id': OP_DEL,
  'POST /c/:conn/alerts/:id/mute': OP,
  'GET /destinations': V,
  'POST /destinations': ADMIN,
  'PUT /destinations/:id': ADMIN,
  'DELETE /destinations/:id': ADMIN_DEL,
  'POST /destinations/:id/test': ADMIN,
  'POST /alert-destinations/test': ADMIN,

  'GET /settings': V,
  'GET /settings/redaction': V,
  'PUT /settings/redaction': ADMIN,
  'GET /members/activity': ADMIN,
  'GET /activity': ADMIN,

  // Everyone manages their own tokens, signed in: a token can't make or revoke tokens.
  'GET /tokens': V,
  'POST /tokens': { need: 'viewer', sessionOnly: true },
  'DELETE /tokens/:id': { need: 'viewer', deletes: true, sessionOnly: true },
  // Each tool is checked on its own below, and again by the routes it calls.
  'POST /mcp': V,
  'GET /mcp': V,
  'DELETE /mcp': { need: 'viewer', deletes: true },
}

// Better Auth answers /auth/*; its admin endpoints are for admins only.
const AUTH_ADMIN: Array<[string, string, object?]> = [
  ['GET', '/auth/admin/list-users'],
  ['GET', '/auth/admin/get-user?id=x'],
  ['POST', '/auth/admin/create-user', { name: 'z', email: 'z@example.com', password: 'correct horse', role: 'admin' }],
  ['POST', '/auth/admin/set-role', { userId: 'x', role: 'admin' }],
  ['POST', '/auth/admin/update-user', { userId: 'x', data: { role: 'admin' } }],
  ['POST', '/auth/admin/remove-user', { userId: 'x' }],
  ['POST', '/auth/admin/ban-user', { userId: 'x' }],
  ['POST', '/auth/admin/unban-user', { userId: 'x' }],
  ['POST', '/auth/admin/set-user-password', { userId: 'x', newPassword: 'correct horse' }],
  ['POST', '/auth/admin/list-user-sessions', { userId: 'x' }],
  ['POST', '/auth/admin/revoke-user-session', { sessionToken: 'x' }],
  ['POST', '/auth/admin/revoke-user-sessions', { userId: 'x' }],
  ['POST', '/auth/admin/impersonate-user', { userId: 'x' }],
]

// Google and GitHub sign-in: anyone may start one or come back from one, signed in or not, since
// that is how people sign in. Connecting and disconnecting one need a session, whatever the role (an
// API token can't); nobody here has one connected, so disconnecting answers 404. Provider tokens
// aren't kept, so their endpoints aren't served at all.
const AUTH_PROVIDER_OPEN: Array<[string, string, object?]> = [
  ['POST', '/auth/sign-in/social', { provider: 'google' }],
  ['POST', '/auth/sign-in/social', { provider: 'github' }],
  ['GET', '/auth/callback/google?state=x&code=y'],
  ['GET', '/auth/callback/github?state=x&code=y'],
]
const AUTH_PROVIDER_SESSION: Array<[string, string, object, number]> = [
  ['POST', '/auth/link-social', { provider: 'google' }, 200],
  ['POST', '/auth/link-social', { provider: 'github' }, 200],
  ['POST', '/auth/unlink-account', { providerId: 'google' }, 404],
]
const AUTH_PROVIDER_CLOSED: Array<[string, string, object?]> = [
  ['POST', '/auth/unlink-account', { providerId: 'credential' }],
  ['POST', '/auth/get-access-token', { providerId: 'google' }],
  ['POST', '/auth/refresh-token', { providerId: 'google' }],
  ['GET', '/auth/account-info'],
]

// The README's MCP table.
const TOOLS: Record<string, Rule> = {
  list_connections: V,
  list_queues: V,
  get_queue: V,
  list_jobs: V,
  get_job: V,
  get_job_logs: V,
  list_errors: V,
  get_run_times: V,
  list_workers: V,
  list_alerts: V,
  retry_job: OP,
  retry_failed_jobs: OP,
  promote_job: OP,
  change_job: OP,
  pause_queue: OP,
  resume_queue: OP,
  remove_jobs: OP_DEL,
}

const url = process.env.REDIS_URL || 'redis://localhost:6379'
const prefix = `bsperm${process.pid}`
const redis = new Redis(url, { maxRetriesPerRequest: null })
const conns = [{ id: 't', name: 'Test', url, prefix }]
const pool = new RedisPool(conns)
const service = new QueueService(pool)
const dirs: string[] = []

const pgUrl = process.env.BULLSHIP_TEST_STORE === 'postgres' ? process.env.BULLSHIP_TEST_DATABASE_URL : undefined
if (process.env.BULLSHIP_TEST_STORE === 'postgres' && !pgUrl)
  throw new Error('BULLSHIP_TEST_STORE=postgres needs BULLSHIP_TEST_DATABASE_URL')
const dbs: Db[] = []

async function makeApp(viewerOnly: boolean) {
  const dataDir = mkdtempSync(join(tmpdir(), 'bullship-perm-'))
  dirs.push(dataDir)
  let db: Awaited<ReturnType<typeof openPostgres>> | undefined
  if (pgUrl) {
    const schema = `bullship_perm_${viewerOnly ? 'visitors' : 'signed_in'}`
    const reset = await openPostgres(pgUrl, 'public')
    await reset.exec(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    await reset.close()
    db = await openPostgres(pgUrl, schema)
    dbs.push(db)
  }
  const files = db ? await dbFiles(db) : undefined
  // Encrypted, as most installs keep them; nothing is ever sent (the mailer is a stand-in).
  const opts = { dataDir, db, files, secretKey: 'permissions test key', mail: async () => {} }
  let alerts = await AlertService.open(pool, service, opts)
  const ids: string[] = []
  for (const d of DESTINATIONS) ids.push((await alerts.addDestination(d)).id)
  const rule = await alerts.create(
    't',
    {
      name: 'Backlog',
      metric: 'waiting',
      scope: { kind: 'all' },
      op: 'above',
      threshold: 1,
      windowMs: 0,
      destinations: ids,
      repeatMs: 0,
    },
    'test'
  )
  // As an install upgraded from 0.4.1 left them: unnamed destinations labelled with their whole
  // host or address, and a rule history whose failed sends named both.
  const host = `${SUBDOMAIN}.m.example.io`
  const store = db ?? (await openSqlite(join(dataDir, 'alerts.db')))
  await store.run("UPDATE destinations SET label = ? WHERE kind = 'webhook' AND label = 'example.io'", host)
  await store.run("UPDATE destinations SET label = ? WHERE kind = 'email' AND label <> 'Pager'", SECRETS.email)
  await store.run(
    'INSERT INTO events (conn, rule, at, kind, json) VALUES (?, ?, ?, ?, ?)',
    't',
    rule.id,
    Date.now(),
    'fired',
    JSON.stringify({
      at: Date.now(),
      kind: 'fired',
      target: 'q',
      sent: [SECRETS.email],
      failed: [
        { label: host, error: `getaddrinfo ENOTFOUND ${host}` },
        { label: 'Pager', error: `Can't send mail - all recipients were rejected: 550 <${SECRETS.email}>` },
      ],
    })
  )
  if (!db) await store.close()
  alerts = await AlertService.open(pool, service, opts)
  const api = createApi(
    pool,
    service,
    await ConnectionStore.open(conns, pool, { dataDir, files, editable: !viewerOnly }),
    // With Google and GitHub sign-in set up (against the stand-in), so their endpoints are served.
    await createAuth({ enabled: !viewerOnly, viewerOnly, dataDir, db, files, url: base, providers: CLIENTS }),
    alerts,
    new ConnectionMonitor(pool, service),
    { dataDir, audit: await AuditLog.open(dataDir, db) }
  )
  return { api, app: new Hono().route('/api', api), rule: rule.id, nowhere: ids.at(-1)! }
}

// Secret parts of alert destinations, wherever services put them: a bot token or topic in the
// path, a key in the query, a password in the userinfo, a subdomain, a routing key, a signing key.
// The email address isn't a credential, but only admins see who gets alerts.
// Each starts with letters: leaked() looks for the first 4 characters, which as digits could turn
// up in any timestamp. A bot token is "<bot id>:<secret>"; the id alone is no secret.
const SECRETS = {
  botToken: 'AAH4kX0bsBotTokenPart',
  topic: 'Tq3xTopic-b7f3c19e',
  slack: 'XoXoSlackHookSecret42',
  query: 'Qz8wQueryKey',
  userinfo: 'Uq9zUserinfoPart',
  signing: 'Sk3sSigningKey',
  routingKey: 'Pd7Rk2routingkeysecret0123456789',
  email: 'zq-oncall@corp.example',
}
/** In the host name: admins see the host; nobody else does. */
const SUBDOMAIN = 'eo9hooksubdomain77'
const DESTINATIONS: NewDestination[] = [
  {
    kind: 'webhook',
    label: 'Bot',
    target: `https://chat.example.net/bot7351122409:${SECRETS.botToken}/send?to=1`,
    secret: SECRETS.signing,
  },
  { kind: 'webhook', label: 'Topic', target: `https://push.example.org/${SECRETS.topic}` },
  { kind: 'slack', target: `https://hooks.slack.com/services/T0AAA/B0BBB/${SECRETS.slack}`, channel: '#ops' },
  {
    kind: 'webhook',
    label: 'Basic',
    target: `https://alerts:${SECRETS.userinfo}@hooks.example.com/in?key=${SECRETS.query}`,
  },
  // Unnamed, so its label comes from the URL.
  { kind: 'webhook', target: `https://${SUBDOMAIN}.m.example.io/` },
  { kind: 'pagerduty', label: 'On-call', target: SECRETS.routingKey },
  { kind: 'email', label: 'Pager', target: SECRETS.email },
  // Unnamed, so its label comes from the address.
  { kind: 'email', target: SECRETS.email },
  // A test send here fails with an error that names the host (.invalid never resolves).
  {
    kind: 'webhook',
    label: 'Nowhere',
    target: `https://${SUBDOMAIN}.bullship.invalid/bot7351122409:${SECRETS.botToken}`,
  },
]
/** The secrets in a response, including the first characters of each. */
function leaked(text: string, admin: boolean): string[] {
  const all = Object.values(SECRETS).filter((s) => !admin || s !== SECRETS.email)
  if (!admin) all.push(SUBDOMAIN)
  return all.filter((s) => text.includes(s.slice(0, 4)))
}
const base = 'http://bullship.test'
const standIn = await startStandIn()
const unroute = routeProviders(standIn.origin)
const signedIn = await makeApp(false)
const visitors = await makeApp(true)

after(async () => {
  unroute()
  await standIn.close()
  const keys = await redis.keys(`${prefix}:*`)
  if (keys.length) await redis.del(...keys)
  await pool.close()
  await redis.quit()
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  for (const db of dbs) await db.close()
})

interface Caller {
  name: string
  app: Hono
  role?: 'viewer' | 'operator' | 'admin'
  cookie?: string
  token?: { value: string; canDelete: boolean }
}
/** `from`: the client address, for calls that sign-in's rate limit (3 in 10 s per address) counts. */
async function send(who: Caller, method: string, path: string, body?: unknown, from?: string) {
  const res = await who.app.request(
    `${base}/api${path}`,
    {
      method,
      headers: {
        origin: base,
        'content-type': 'application/json',
        ...(who.cookie && { cookie: who.cookie }),
        ...(who.token && { authorization: `Bearer ${who.token.value}` }),
      },
      body: method === 'GET' || method === 'HEAD' ? undefined : JSON.stringify(body ?? {}),
    },
    from && { incoming: { socket: { remoteAddress: from, remoteFamily: 'IPv4', remotePort: 50000 } } }
  )
  const text = await res.text()
  return {
    status: res.status,
    text,
    cookie: res.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; '),
  }
}

const RANK = { public: 0, viewer: 1, operator: 2, admin: 3 }
/** Whether this caller may, by the table. A visitor (BULLSHIP_AUTH=viewer) is a viewer with no token. */
function allowed(who: Caller, rule: Rule) {
  if (rule.need === 'public') return true
  if (!who.role) return false
  if (RANK[who.role] < RANK[rule.need]) return false
  if (who.token) return !rule.sessionOnly && (!rule.deletes || who.token.canDelete)
  return true
}

const callers: Caller[] = []
before(async () => {
  const app = signedIn.app
  const anyone: Caller = { name: 'signed out', app }
  const admin: Caller = {
    name: 'admin',
    app,
    role: 'admin',
    cookie: (
      await send(anyone, 'POST', '/auth/sign-up/email', {
        name: 'A',
        email: 'a@example.com',
        password: 'correct horse',
      })
    ).cookie,
  }
  const session = async (role: 'viewer' | 'operator'): Promise<Caller> => {
    const email = `${role}@example.com`
    const made = await send(admin, 'POST', '/auth/admin/create-user', {
      name: role,
      email,
      password: 'correct horse',
      role,
    })
    assert.equal(made.status, 200, made.text)
    const cookie = (await send(anyone, 'POST', '/auth/sign-in/email', { email, password: 'correct horse' })).cookie
    return { name: role, app, role, cookie }
  }
  const viewer = await session('viewer')
  const operator = await session('operator')
  const token = async (owner: Caller, role: 'viewer' | 'operator', canDelete: boolean): Promise<Caller> => {
    const made = await send(owner, 'POST', '/tokens', { name: `${role} ${canDelete}`, role, days: 30, canDelete })
    assert.equal(made.status, 201, made.text)
    const value = JSON.parse(made.text).token as string
    return {
      name: `${role} token${canDelete ? ' with Can delete' : ''}`,
      app,
      role,
      token: { value, canDelete },
    }
  }
  callers.push(
    anyone,
    viewer,
    operator,
    admin,
    await token(viewer, 'viewer', false),
    await token(operator, 'operator', false),
    await token(operator, 'operator', true),
    { name: 'visitor (BULLSHIP_AUTH=viewer)', app: visitors.app, role: 'viewer' }
  )
})

/** The app's own routes, each `:action{a|b}` split per action. */
function routes(api: { routes: ReadonlyArray<{ method: string; path: string }> }) {
  const out = new Set<string>()
  for (const r of api.routes) {
    if (r.method === 'ALL') continue
    const choice = /:\w+\{([^}]+)\}/.exec(r.path)
    for (const option of choice ? choice[1]!.split('|') : [undefined])
      out.add(`${r.method} ${option ? r.path.replace(choice![0], option) : r.path}`)
  }
  return [...out].sort()
}
const concrete = (path: string) => path.replace(':conn', 'none').replace(':queue', 'q').replace(':id', '1')

test('the table names every route the app serves, and no route it doesn’t', () => {
  const served = routes(signedIn.api).filter((r) => !r.endsWith(' /auth/*'))
  assert.deepEqual(served, Object.keys(ROUTES).sort())
  assert.deepEqual(routes(visitors.api), routes(signedIn.api), 'visitor mode serves the same routes')
})

test('every route answers each caller as the table says: 401 signed out, 403 above their role', async () => {
  const wrong: string[] = []
  for (const [route, rule] of Object.entries(ROUTES)) {
    const [method, path] = route.split(' ') as [string, string]
    for (const who of callers) {
      const { status, text } = await send(who, method, concrete(path))
      const ok = allowed(who, rule)
      const expected = ok ? 'allowed' : who.role ? '403' : '401'
      const got = status === 401 ? '401' : status === 403 ? '403' : 'allowed'
      if (got !== expected) wrong.push(`${who.name}: ${route} expected ${expected}, got ${status} ${text.slice(0, 80)}`)
    }
  }
  assert.deepEqual(wrong, [])
})

test('Better Auth’s admin endpoints refuse everyone but an admin', async () => {
  const wrong: string[] = []
  for (const who of callers.filter((c) => c.role !== 'admin' && c.app === signedIn.app))
    for (const [method, path, body] of AUTH_ADMIN) {
      const { status } = await send(who, method, path, body)
      if (status !== 401 && status !== 403) wrong.push(`${who.name}: ${method} ${path} got ${status}`)
    }
  assert.deepEqual(wrong, [])
})

test('anyone may start a Google or GitHub sign-in and come back from one; only someone signed in connects one; provider tokens are served to nobody', async () => {
  const wrong: string[] = []
  let address = 0
  for (const who of callers) {
    for (const [method, path, body] of AUTH_PROVIDER_OPEN) {
      const { status, text } = await send(who, method, path, body, `10.9.0.${++address}`)
      // With sign-in off (a visitor) there is nothing to sign in to: Better Auth isn't served.
      const expected = who.app === visitors.app ? [404] : path.includes('/callback/') ? [302] : [200]
      if (!expected.includes(status)) wrong.push(`${who.name}: ${method} ${path} got ${status} ${text.slice(0, 80)}`)
    }
    for (const [method, path, body, signedInStatus] of AUTH_PROVIDER_SESSION) {
      const { status, text } = await send(who, method, path, body)
      const expected = who.app === visitors.app ? 404 : who.cookie ? signedInStatus : 401
      if (status !== expected)
        wrong.push(`${who.name}: ${method} ${path} got ${status}, expected ${expected} ${text.slice(0, 80)}`)
    }
    for (const [method, path, body] of AUTH_PROVIDER_CLOSED) {
      const { status } = await send(who, method, path, body)
      if (status !== 404) wrong.push(`${who.name}: ${method} ${path} got ${status}, expected 404`)
    }
  }
  assert.deepEqual(wrong, [])
})

test('no part of a destination’s secret reaches anyone but an admin, through any route or MCP tool', async () => {
  const wrong: string[] = []
  for (const who of callers.filter((c) => c.role)) {
    const { rule, nowhere } = who.app === visitors.app ? visitors : signedIn
    const admin = who.role === 'admin'
    // Operators send test alerts; a failed send's error is kept in a rule's history, which viewers read.
    if (who.role !== 'viewer') {
      const { text } = await send(who, 'POST', '/c/t/alerts/test', { name: 'x', destinations: [nowhere] })
      const found = leaked(text, false)
      if (!text.includes('bullship.invalid') || found.length)
        wrong.push(`${who.name}: a failed test send says ${text.slice(0, 160)}`)
    }
    // Every read, on the connection the alert rule is on.
    for (const route of Object.keys(ROUTES).filter((r) => r.startsWith('GET '))) {
      const path = route.slice(4).replace(':conn', 't').replace(':queue', 'q').replace('alerts/:id', `alerts/${rule}`)
      const { text } = await send(who, 'GET', path.replace(':id', '1'))
      const found = leaked(text, admin)
      if (found.length) wrong.push(`${who.name}: ${route} shows ${found.join(', ')}`)
    }
    for (const name of Object.keys(TOOLS).filter((t) => TOOLS[t]!.need === 'viewer')) {
      const { text } = await send(who, 'POST', '/mcp', {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: { ...ARGS, connection: 't' } },
      })
      const found = leaked(text, admin)
      if (found.length) wrong.push(`${who.name}: MCP ${name} shows ${found.join(', ')}`)
    }
  }
  assert.deepEqual(wrong, [])
})

const REFUSED = /needs the \w+ role|can’t delete|needs a token with Can delete/
const ARGS = { connection: 't', queue: 'q', id: '1', name: 'nothing', error: 'nothing', confirm: 1, priority: 1 }

test('MCP offers each caller only the tools the table allows, and refuses the others when called', async () => {
  const rpc = async (who: Caller, method: string, params?: object) =>
    JSON.parse((await send(who, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method, params })).text)
  const admin = callers.find((c) => c.name === 'admin')!
  const all = ((await rpc(admin, 'tools/list')).result.tools as Array<{ name: string }>).map((t) => t.name)
  assert.deepEqual(all.sort(), Object.keys(TOOLS).sort(), 'the table names every tool')

  const wrong: string[] = []
  for (const who of callers.filter((c) => c.role)) {
    const offered = ((await rpc(who, 'tools/list')).result.tools as Array<{ name: string }>).map((t) => t.name)
    const expected = Object.keys(TOOLS).filter((name) => allowed(who, TOOLS[name]!))
    if (offered.sort().join() !== expected.sort().join())
      wrong.push(`${who.name}: offered ${offered.join(', ')}, expected ${expected.join(', ')}`)
    for (const [name, rule] of Object.entries(TOOLS)) {
      const { result, error } = await rpc(who, 'tools/call', { name, arguments: ARGS })
      const text = result?.content?.[0]?.text ?? JSON.stringify(error)
      const refused = !!result?.isError && REFUSED.test(text)
      if (refused === allowed(who, rule))
        wrong.push(`${who.name}: ${name} ${refused ? 'refused' : 'ran'}: ${text.slice(0, 80)}`)
    }
  }
  assert.deepEqual(wrong, [])
})

test('change-password and set-password only ever change the caller’s own password', async () => {
  const PASSWORD = 'correct horse'
  const admin = callers.find((c) => c.name === 'admin')!
  const adminId = (JSON.parse((await send(admin, 'GET', '/me')).text) as { user: { id: string } }).user.id
  const wrong: string[] = []
  let address = 0
  for (const who of callers.filter((c) => c !== admin)) {
    // Each names the admin, by id and as the account whose password is known.
    const change = await send(
      who,
      'POST',
      '/auth/change-password',
      {
        userId: adminId,
        currentPassword: PASSWORD,
        newPassword: `taken over by ${who.name}`,
      },
      `10.8.0.${++address}`
    )
    const set = await send(
      who,
      'POST',
      '/auth/set-password',
      { userId: adminId, newPassword: 'taken over' },
      `10.8.0.${++address}`
    )
    // Someone signed in changes their own (they share the admin's password here); everyone has
    // one already, so set-password refuses. No session, no change; sign-in off, no route.
    const expected = who.app === visitors.app ? [404, 404] : who.cookie ? [200, 400] : [401, 401]
    if (change.status !== expected[0] || set.status !== expected[1])
      wrong.push(`${who.name}: change ${change.status}, set ${set.status}, expected ${expected.join(', ')}`)
  }
  const signIn = async (password: string) =>
    (
      await send(
        { name: 'anyone', app: signedIn.app },
        'POST',
        '/auth/sign-in/email',
        { email: 'a@example.com', password },
        `10.8.1.${++address}`
      )
    ).status
  if ((await signIn(PASSWORD)) !== 200) wrong.push('the admin’s password changed')
  for (const p of ['taken over', 'taken over by viewer', 'taken over by operator'])
    if ((await signIn(p)) === 200) wrong.push(`the admin signs in with "${p}"`)
  assert.deepEqual(wrong, [])
})

test('Activity names the person an admin change is about by email, and an email change only when it happened', async () => {
  const admin = callers.find((c) => c.name === 'admin')!
  const activity = async () =>
    (JSON.parse((await send(admin, 'GET', '/activity')).text) as { entries: ActivityEntry[] }).entries
  const since = (await activity())[0]?.id ?? 0
  const password = 'long enough words'

  const made = await send(admin, 'POST', '/auth/admin/create-user', {
    name: 'Gone',
    email: 'gone@example.com',
    password,
    role: 'operator',
  })
  const userId = JSON.parse(made.text).user.id as string
  for (const [path, body] of [
    ['set-role', { role: 'viewer' }],
    ['ban-user', {}],
    ['unban-user', {}],
    ['set-user-password', { newPassword: 'other long words' }],
    ['remove-user', {}],
  ] as const)
    assert.equal((await send(admin, 'POST', `/auth/admin/${path}`, { userId, ...body })).status, 200, path)

  // Asking for an email someone has is answered like a change, so it doesn't tell which emails
  // exist, but nothing changes and Activity records nothing.
  await send(admin, 'POST', '/auth/admin/create-user', { name: 'Mover', email: 'mover@example.com', password })
  const mover: Caller = {
    name: 'mover',
    app: signedIn.app,
    role: 'viewer',
    cookie: (await send(admin, 'POST', '/auth/sign-in/email', { email: 'mover@example.com', password }, '10.7.0.1'))
      .cookie,
  }
  const taken = await send(mover, 'POST', '/auth/change-email', { newEmail: 'a@example.com' })
  assert.deepEqual([taken.status, JSON.parse(taken.text)], [200, { status: true }])
  assert.equal(JSON.parse((await send(mover, 'GET', '/me')).text).user.email, 'mover@example.com')
  assert.equal((await send(mover, 'POST', '/auth/change-email', { newEmail: 'moved@example.com' })).status, 200)

  assert.deepEqual(
    (await activity())
      .filter((e) => e.id > since)
      .reverse()
      .map((e) => [e.email, e.action, e.detail]),
    [
      ['a@example.com', 'add person', 'gone@example.com'],
      ['a@example.com', 'set role to viewer', 'gone@example.com'],
      ['a@example.com', 'ban person', 'gone@example.com'],
      ['a@example.com', 'unban person', 'gone@example.com'],
      ['a@example.com', 'reset password', 'gone@example.com'],
      ['a@example.com', 'remove person', 'gone@example.com'],
      ['a@example.com', 'add person', 'mover@example.com'],
      ['mover@example.com', 'change own email', 'moved@example.com'],
    ]
  )
})
