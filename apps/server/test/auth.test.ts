// Sign-in and roles through the real API, with accounts in a temporary data dir. Needs no Redis:
// every request here is answered or refused before one is opened.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, test } from 'node:test'
import { Hono } from 'hono'
import { AlertService } from '../src/alerts.ts'
import { allowedHosts, createApi } from '../src/app.ts'
import { ConnectionMonitor } from '../src/connection-health.ts'
import { createAuth } from '../src/auth.ts'
import { loadConfig } from '../src/config.ts'
import { ConnectionStore } from '../src/connections.ts'
import { QueueService } from '../src/queues.ts'
import { RedisPool } from '../src/redis-pool.ts'

const dataDir = mkdtempSync(join(tmpdir(), 'bullship-auth-'))
const pool = new RedisPool([])
const auth = await createAuth({ enabled: true, dataDir })
const service = new QueueService(pool)
const alerts = await AlertService.open(pool, service, { dataDir })
const app = new Hono()
app.route(
  '/api',
  createApi(
    pool,
    service,
    await ConnectionStore.open([], pool, { dataDir, editable: true }),
    auth,
    alerts,
    new ConnectionMonitor(pool, service)
  )
)

after(async () => {
  await pool.close()
  rmSync(dataDir, { recursive: true, force: true })
})

const base = 'http://bullship.test'
async function call(path: string, opts: { cookie?: string; body?: unknown; method?: string } = {}) {
  const res = await app.request(`${base}/api${path}`, {
    method: opts.method ?? (opts.body ? 'POST' : 'GET'),
    headers: { origin: base, 'content-type': 'application/json', ...(opts.cookie ? { cookie: opts.cookie } : {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  })
  return {
    status: res.status,
    body: (await res.json()) as any,
    cookie: res.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; '),
  }
}
// Sign-in is rate limited (3 per 10 s), so each account signs in once.
const sessions = new Map<string, string>()
const signIn = async (email: string) =>
  sessions.get(email) ??
  sessions
    .set(email, (await call('/auth/sign-in/email', { body: { email, password: 'correct horse' } })).cookie)
    .get(email)!

test('the first account is the admin, and nobody else can sign themselves up', async () => {
  assert.equal((await call('/me')).body.setup, true)
  assert.equal((await call('/connections')).status, 401)
  const first = await call('/auth/sign-up/email', {
    body: { name: 'Ada', email: 'ada@example.com', password: 'correct horse' },
  })
  assert.equal(first.body.user.role, 'admin')
  const second = await call('/auth/sign-up/email', {
    body: { name: 'Eve', email: 'eve@example.com', password: 'correct horse' },
  })
  assert.equal(second.status, 403)
  sessions.set('ada@example.com', first.cookie)
  const me = await call('/me', { cookie: first.cookie })
  assert.deepEqual([me.body.setup, me.body.user.role], [false, 'admin'])
})

test('Members shows when someone last used Bullship, not when their session was last refreshed', async () => {
  const cookie = await signIn('ada@example.com')
  const { id } = (await call('/me', { cookie })).body.user
  // Better Auth refreshes a session's updatedAt about once a day; make it look a day old.
  const db = new DatabaseSync(join(dataDir, 'auth.db'))
  db.prepare('UPDATE session SET updatedAt = ? WHERE userId = ?').run(Date.now() - 86_400_000, id)
  db.close()
  await call('/connections', { cookie })
  const { lastActive } = (await call('/members/activity', { cookie })).body
  assert.ok(
    Date.now() - lastActive[id] < 60_000,
    `last active ${Math.round((Date.now() - lastActive[id]) / 1000)} s ago`
  )
})

test('viewers read, operators also act on queues, only admins change connections', async () => {
  const admin = await signIn('ada@example.com')
  for (const role of ['viewer', 'operator']) {
    const made = await call('/auth/admin/create-user', {
      cookie: admin,
      body: { name: role, email: `${role}@example.com`, password: 'correct horse', role },
    })
    assert.equal(made.status, 200, JSON.stringify(made.body))
  }
  const viewer = await signIn('viewer@example.com')
  const operator = await signIn('operator@example.com')

  // Only an admin is told connections are editable, so only an admin sees the dialogs' controls.
  assert.equal((await call('/connections', { cookie: viewer })).body.editable, false)
  assert.equal((await call('/connections', { cookie: operator })).body.editable, false)
  assert.equal((await call('/connections', { cookie: admin })).body.editable, true)

  const pause = '/c/none/queues/q/pause'
  assert.equal((await call(pause, { cookie: viewer, method: 'POST' })).status, 403)
  assert.notEqual((await call(pause, { cookie: operator, method: 'POST' })).status, 403)
  assert.equal((await call('/c/none/queues/refresh', { cookie: viewer, method: 'POST' })).status, 200)

  const add = { name: 'Other', url: 'redis://127.0.0.1:1' }
  assert.equal((await call('/connections', { cookie: operator, body: add })).status, 403)
  assert.equal(
    (await call('/connections', { cookie: admin, body: add })).status,
    400,
    'admin passes the role check; the Redis does not answer'
  )
  assert.equal((await call('/c/none/settings/grouping', { cookie: operator, method: 'PUT', body: {} })).status, 403)
  assert.equal((await call('/auth/admin/list-users', { cookie: operator })).status, 403)

  // A role change counts from the very next request, though the session was just checked.
  const { id } = (await call('/me', { cookie: viewer })).body.user
  await call('/auth/admin/set-role', { cookie: admin, body: { userId: id, role: 'operator' } })
  assert.notEqual((await call(pause, { cookie: viewer, method: 'POST' })).status, 403)
  await call('/auth/admin/set-role', { cookie: admin, body: { userId: id, role: 'viewer' } })
  assert.equal((await call(pause, { cookie: viewer, method: 'POST' })).status, 403)
})

test('the health check tells anyone it is up, and only someone signed in how it is doing', async () => {
  assert.deepEqual((await call('/health')).body, { ok: true })
  const details = (await call('/health', { cookie: await signIn('viewer@example.com') })).body
  assert.equal(typeof details.process.rssBytes, 'number')
})

test('an admin cannot act as someone else', async () => {
  const admin = await signIn('ada@example.com')
  const users = (await call('/auth/admin/list-users', { cookie: admin })).body.users as Array<{
    id: string
    email: string
  }>
  const viewer = users.find((u) => u.email === 'viewer@example.com')!
  const res = await call('/auth/admin/impersonate-user', { cookie: admin, body: { userId: viewer.id } })
  assert.equal(res.status, 403)
  assert.equal(res.cookie, '')
})

test('the last admin cannot be demoted or deleted', async () => {
  const admin = await signIn('ada@example.com')
  const { id } = (await call('/me', { cookie: admin })).body.user
  assert.equal(
    (await call('/auth/admin/set-role', { cookie: admin, body: { userId: id, role: 'viewer' } })).status,
    400
  )
  assert.equal((await call('/auth/admin/remove-user', { cookie: admin, body: { userId: id } })).status, 400)
  assert.equal((await call('/me', { cookie: admin })).body.user.role, 'admin')
})

test('people change their own password; an admin reset signs the person out everywhere', async () => {
  const admin = await signIn('ada@example.com')
  const viewer = await signIn('viewer@example.com')
  const wrong = await call('/auth/change-password', {
    cookie: viewer,
    body: { currentPassword: 'not it at all', newPassword: 'battery staple' },
  })
  assert.equal(wrong.status, 400)
  const changed = await call('/auth/change-password', {
    cookie: viewer,
    body: { currentPassword: 'correct horse', newPassword: 'battery staple', revokeOtherSessions: true },
  })
  assert.equal(changed.status, 200, JSON.stringify(changed.body))
  const fresh = changed.cookie || viewer
  assert.equal((await call('/me', { cookie: fresh })).body.user.role, 'viewer', 'the changing session stays signed in')

  const { id } = (await call('/me', { cookie: fresh })).body.user
  assert.equal(
    (await call('/auth/admin/set-user-password', { cookie: fresh, body: { userId: id, newPassword: 'x'.repeat(10) } }))
      .status,
    403,
    'only admins reset'
  )
  const reset = await call('/auth/admin/set-user-password', {
    cookie: admin,
    body: { userId: id, newPassword: 'reset by admin' },
  })
  assert.equal(reset.status, 200, JSON.stringify(reset.body))
  assert.equal((await call('/me', { cookie: fresh })).body.user, null, 'old sessions end')
  const back = await call('/auth/sign-in/email', { body: { email: 'viewer@example.com', password: 'reset by admin' } })
  assert.equal(back.status, 200)
})

test('a huge body is refused unread, and another site cannot make the browser write', async () => {
  const big = await app.request(`${base}/api/auth/sign-in/email`, {
    method: 'POST',
    headers: { origin: base, 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'x'.repeat(2 * 1024 * 1024), password: 'x' }),
  })
  assert.equal(big.status, 413)
  const cookie = await signIn('ada@example.com')
  // What a hidden form on another site sends: a text body, the other site's Origin.
  const form = await app.request(`${base}/api/c/x/queues/q/obliterate`, {
    method: 'POST',
    headers: { origin: 'https://evil.example', 'content-type': 'text/plain', cookie },
    body: '{"confirm":"q"}',
  })
  assert.equal(form.status, 415)
  const bodiless = await app.request(`${base}/api/c/x/queues/q/pause`, {
    method: 'POST',
    headers: { origin: 'https://evil.example', cookie },
  })
  assert.equal(bodiless.status, 403)
  // From Bullship's own page the same write gets through to the route (an unknown connection here).
  const own = await call('/c/x/queues/q/pause', { cookie, body: {} })
  assert.equal(own.status, 404)
})

test('behind a proxy, writes from its public address pass however it writes X-Forwarded-Host', async () => {
  const cookie = await signIn('ada@example.com')
  for (const forwarded of ['bullship.example.com', 'Bullship.Example.com:443', 'bullship.example.com, 10.0.0.5:3200']) {
    const res = await app.request('http://127.0.0.1:3200/api/c/x/queues/q/pause', {
      method: 'POST',
      headers: { origin: 'https://bullship.example.com', 'x-forwarded-host': forwarded, cookie },
    })
    assert.equal(res.status, 404, forwarded)
  }
  const foreign = await app.request('http://127.0.0.1:3200/api/c/x/queues/q/pause', {
    method: 'POST',
    headers: { origin: 'https://evil.example', 'x-forwarded-host': 'bullship.example.com', cookie },
  })
  assert.equal(foreign.status, 403)
})

test('without BULLSHIP_URL, alerts link to where an admin last opened Bullship, across restarts', async () => {
  const fresh = await AlertService.open(pool, new QueueService(pool), {
    dataDir: mkdtempSync(join(tmpdir(), 'bullship-url-')),
  })
  assert.equal(fresh.url, undefined, 'no visit yet, so no link')
  // Not from a trusted proxy, so a made-up X-Forwarded-Host is ignored and the request's own host counts.
  const admin = await signIn('ada@example.com')
  const forged = await app.request(`${base}/api/settings`, {
    headers: { cookie: admin, 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'https' },
  })
  assert.deepEqual(
    await forged.json().then((b) => {
      const { url, source } = b as { url?: string; source?: string }
      return { url, source }
    }),
    { url: base, source: 'visit' }
  )
  // Nor does anyone else's visit: an operator's here.
  const other = await app.request('http://elsewhere.test/api/settings', {
    headers: { cookie: await signIn('operator@example.com') },
  })
  assert.equal(other.status, 200)
  assert.equal(((await other.json()) as { url?: string }).url, base)
  const restarted = await AlertService.open(pool, new QueueService(pool), { dataDir })
  assert.equal(restarted.url, base)
  const pinned = await AlertService.open(pool, new QueueService(pool), { dataDir, url: 'https://pinned.example' })
  assert.equal(pinned.url, 'https://pinned.example', 'BULLSHIP_URL wins')
})

test('API tokens act as their owner, never above the owner’s role, and stop when revoked', async () => {
  const admin = await signIn('ada@example.com')
  const operator = await signIn('operator@example.com')
  const make = (cookie: string, body: object) => call('/tokens', { cookie, body })
  const bearer = async (token: string, path: string, init: { method?: string; body?: unknown } = {}) => {
    const r = await app.request(`${base}/api${path}`, {
      method: init.method ?? (init.body ? 'POST' : 'GET'),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: init.body ? JSON.stringify(init.body) : undefined,
    })
    return { status: r.status, body: (await r.json()) as any }
  }

  assert.equal((await make(operator, { name: 'admin?', role: 'admin', days: 30 })).status, 400, 'no admin tokens')
  assert.equal((await make(operator, { name: 'svc', role: 'viewer', days: 30, service: true })).status, 403)
  const op = (await make(operator, { name: 'ci', role: 'operator', days: 30 })).body.token as string
  assert.match(op, /^bsk_/)
  assert.equal((await bearer(op, '/c/none/queues/q/pause', { method: 'POST' })).status, 404, 'passes the role check')
  assert.equal((await bearer(op, '/connections', { body: { name: 'x', url: 'redis://127.0.0.1:1' } })).status, 403)
  assert.equal((await bearer(op, '/tokens', { body: { name: 'more', role: 'viewer', days: 30 } })).status, 403)
  assert.equal((await bearer(`${op}x`, '/connections')).status, 401)
  // A wrong token is refused even with a valid session alongside it.
  const mixed = await app.request(`${base}/api/connections`, {
    headers: { authorization: 'Bearer bsk_x', cookie: admin },
  })
  assert.equal(mixed.status, 401)
  const garbled = await app.request(`${base}/api/connections`, {
    headers: { authorization: 'Bearer a b', cookie: admin },
  })
  assert.equal(garbled.status, 401, 'a malformed token is refused, not swapped for the session')

  // Demoting the owner demotes the token; making them operator again restores it.
  const { id } = (await call('/me', { cookie: operator })).body.user
  await call('/auth/admin/set-role', { cookie: admin, body: { userId: id, role: 'viewer' } })
  assert.equal((await bearer(op, '/c/none/queues/q/pause', { method: 'POST' })).status, 403)
  const mcp = (token: string, method: string, params?: object) =>
    bearer(token, '/mcp', { body: { jsonrpc: '2.0', id: 1, method, params } })
  const names = async (token: string) =>
    ((await mcp(token, 'tools/list')).body.result.tools as any[]).map((t) => t.name)
  for (const write of ['pause_queue', 'change_job', 'remove_jobs'])
    assert.ok(!(await names(op)).includes(write), `a viewer is not offered ${write}`)
  const refused = await mcp(op, 'tools/call', { name: 'pause_queue', arguments: { connection: 'none', queue: 'q' } })
  assert.equal(refused.body.result.isError, true)
  const removal = await mcp(op, 'tools/call', {
    name: 'remove_jobs',
    arguments: { connection: 'none', queue: 'q', name: 'x', confirm: 1 },
  })
  assert.match(removal.body.result.content[0].text, /needs the operator role/)
  await call('/auth/admin/set-role', { cookie: admin, body: { userId: id, role: 'operator' } })
  assert.ok((await names(op)).includes('pause_queue'))
  // A tool reaches the route as the caller, and its error comes back as a tool error.
  const unknown = await mcp(op, 'tools/call', { name: 'pause_queue', arguments: { connection: 'none', queue: 'q' } })
  assert.match(unknown.body.result.content[0].text, /Unknown connection/)

  // An operator token deletes only with Can delete on, over the API and MCP alike; other writes pass.
  assert.equal((await make(operator, { name: 'v', role: 'viewer', days: 30, canDelete: true })).status, 400)
  const keeper = (await make(operator, { name: 'no deletes', role: 'operator', days: 30 })).body
  const deleter = (await make(operator, { name: 'deletes', role: 'operator', days: 30, canDelete: true })).body
  assert.deepEqual([keeper.info.canDelete, deleter.info.canDelete], [false, true])
  const removeJobs = { method: 'POST', body: { ids: ['1'] } }
  for (const [method, path] of [
    ['POST', '/c/none/queues/q/jobs-bulk/remove'],
    ['POST', '/c/none/queues/q/jobs/1/remove'],
    ['POST', '/c/none/queues/q/bulk/drain'],
    ['POST', '/c/none/queues/q/obliterate'],
    ['DELETE', '/c/none/alerts/a'],
  ])
    assert.equal((await bearer(keeper.token, path, { ...removeJobs, method })).status, 403, `${method} ${path}`)
  assert.equal((await bearer(keeper.token, '/c/none/queues/q/pause', { method: 'POST' })).status, 404)
  assert.equal((await bearer(deleter.token, '/c/none/queues/q/jobs-bulk/remove', removeJobs)).status, 404)
  assert.ok(!(await names(keeper.token)).includes('remove_jobs'))
  assert.ok((await names(keeper.token)).includes('change_job'))
  assert.ok((await names(deleter.token)).includes('remove_jobs'))
  const kept = await mcp(keeper.token, 'tools/call', {
    name: 'remove_jobs',
    arguments: { connection: 'none', queue: 'q', name: 'x', confirm: 1 },
  })
  assert.match(kept.body.result.content[0].text, /needs a token with Can delete on/)
  for (const t of [keeper, deleter]) await call(`/tokens/${t.info.id}`, { cookie: operator, method: 'DELETE' })

  const { tokens } = (await call('/tokens', { cookie: operator })).body
  assert.deepEqual(
    tokens.map((t: any) => [t.name, t.role, t.owner.id]),
    [['ci', 'operator', id]]
  )
  assert.equal(JSON.stringify(tokens).includes(op), false, 'the secret is never listed')
  // A service token belongs to the instance and is limited to its own role. Only an admin or a
  // token's owner revokes it; to anyone else it doesn't exist.
  const svc = (await make(admin, { name: 'grafana', role: 'viewer', days: 90, service: true })).body
  assert.equal(svc.info.owner, null)
  assert.equal((await bearer(svc.token, '/c/none/queues/q/pause', { method: 'POST' })).status, 403)
  assert.equal((await call(`/tokens/${svc.info.id}`, { cookie: operator, method: 'DELETE' })).status, 404)
  assert.equal((await call(`/tokens/${svc.info.id}`, { cookie: admin, method: 'DELETE' })).status, 200)
  assert.equal((await call(`/tokens/${tokens[0].id}`, { cookie: operator, method: 'DELETE' })).status, 200)
  assert.equal((await bearer(op, '/connections')).status, 401)

  // A removed person's tokens stop working.
  const again = (await make(operator, { name: 'ci2', role: 'viewer', days: null })).body.token as string
  assert.equal((await bearer(again, '/connections')).status, 200)
  await call('/auth/admin/remove-user', { cookie: admin, body: { userId: id } })
  assert.equal((await bearer(again, '/connections')).status, 401)
})

test('BULLSHIP_API_TOKEN works from the first start, before any account, and only as its own role', async () => {
  assert.throws(() => loadConfig({ BULLSHIP_API_TOKEN: ['bsk', 'short'].join('_') }), /BULLSHIP_API_TOKEN must be/)
  assert.throws(() => loadConfig({ BULLSHIP_API_TOKEN: 'a'.repeat(48) }), /BULLSHIP_API_TOKEN must be/)
  const role = { BULLSHIP_API_TOKEN_ROLE: ['oper', 'ator'].join('') }
  assert.throws(() => loadConfig(role), /without BULLSHIP_API_TOKEN/)
  const token = `bsk_${'0123456789abcdef'.repeat(3)}`
  assert.throws(() => loadConfig({ BULLSHIP_API_TOKEN: token, BULLSHIP_API_TOKEN_ROLE: 'admin' }), /viewer or operator/)
  assert.deepEqual(loadConfig({ BULLSHIP_API_TOKEN: token }).apiToken, { token, role: 'viewer' })

  const freshDir = mkdtempSync(join(tmpdir(), 'bullship-envtoken-'))
  after(() => rmSync(freshDir, { recursive: true, force: true }))
  const fresh = await createAuth({ enabled: true, dataDir: freshDir, apiToken: { token, role: 'operator' } })
  assert.equal(await fresh.setup(), true, 'nobody has signed up yet')
  const api = new Hono()
  api.route(
    '/api',
    createApi(
      pool,
      service,
      await ConnectionStore.open([], pool, { dataDir: freshDir, editable: true }),
      fresh,
      alerts,
      new ConnectionMonitor(pool, service)
    )
  )
  const send = (path: string, auth: string | undefined, body?: unknown) =>
    api.request(`${base}/api${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { ...(auth && { authorization: auth }), 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    })

  // An operator: past the role check for queue writes, but not admin routes or making tokens.
  assert.equal((await send('/c/none/queues/q/pause', `Bearer ${token}`, {})).status, 404)
  assert.equal((await send('/connections', `Bearer ${token}`, { name: 'x', url: 'redis://127.0.0.1:1' })).status, 403)
  assert.equal((await send('/tokens', `Bearer ${token}`, { name: 'more', role: 'viewer', days: 30 })).status, 403)
  const tools = (await (
    await send('/mcp', `Bearer ${token}`, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
  ).json()) as any
  assert.ok(tools.result.tools.some((t: any) => t.name === 'pause_queue'))
  // It can't delete, like a new token without Can delete.
  assert.ok(!tools.result.tools.some((t: any) => t.name === 'remove_jobs'))
  assert.equal((await send('/c/none/queues/q/bulk/drain', `Bearer ${token}`, { confirm: 'q' })).status, 403)
  // One character off is refused, and no token tells the client to send one.
  assert.equal((await send('/connections', `Bearer ${token.slice(0, -1)}x`)).status, 401)
  const none = await send('/mcp', undefined, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
  assert.equal(none.status, 401)
  assert.equal(none.headers.get('www-authenticate'), 'Bearer realm="bullship"')
  assert.match(((await none.json()) as any).error, /Authorization: Bearer bsk_/)
  // The auth with no BULLSHIP_API_TOKEN doesn't know it.
  assert.equal(
    (await app.request(`${base}/api/connections`, { headers: { authorization: `Bearer ${token}` } })).status,
    401
  )
})

test('a scraper reads /metrics with BULLSHIP_METRICS_TOKEN; without it or a session it gets 401', async () => {
  const scraped = new Hono()
  scraped.route(
    '/api',
    createApi(
      pool,
      service,
      await ConnectionStore.open([], pool, { dataDir, editable: true }),
      auth,
      alerts,
      new ConnectionMonitor(pool, service),
      { dataDir, metricsToken: 's3cret-token' }
    )
  )
  const get = (headers: Record<string, string>) => scraped.request(`${base}/api/metrics`, { headers })
  assert.equal((await get({})).status, 401)
  assert.equal((await get({})).headers.get('www-authenticate'), 'Bearer realm="bullship"')
  assert.equal((await get({ authorization: 'Bearer wrong' })).status, 401)
  assert.equal((await get({ authorization: 'Bearer s3cret-token-and-more' })).status, 401)
  const ok = await get({ authorization: 'Bearer s3cret-token' })
  assert.equal(ok.status, 200)
  assert.match(ok.headers.get('content-type') ?? '', /^text\/plain; version=0\.0\.4/)
  // A signed-in person can open it in the browser too, without the token.
  assert.equal((await get({ cookie: await signIn('ada@example.com') })).status, 200)
  // An API token works as well; it can already read the same counts from the queue list.
  const viewerToken = (
    await call('/tokens', { cookie: await signIn('ada@example.com'), body: { name: 'prom', role: 'viewer', days: 30 } })
  ).body.token as string
  assert.equal((await get({ authorization: `Bearer ${viewerToken}` })).status, 200)
  // Without a token configured, only sessions and API tokens work.
  assert.equal((await app.request(`${base}/api/metrics`, { headers: { authorization: 'Bearer ' } })).status, 401)
})

test('with BULLSHIP_AUTH=viewer nobody signs in, everyone reads, and every write is refused', async () => {
  const config = loadConfig({ BULLSHIP_AUTH: 'viewer' })
  assert.deepEqual([config.auth, config.viewerOnly, config.connectionsEditable], [false, true, false])
  const demoDir = mkdtempSync(join(tmpdir(), 'bullship-viewer-'))
  after(() => rmSync(demoDir, { recursive: true, force: true }))
  const demo = new Hono()
  demo.route(
    '/api',
    createApi(
      pool,
      service,
      await ConnectionStore.open([], pool, { dataDir: demoDir, editable: config.connectionsEditable }),
      await createAuth({ enabled: config.auth, viewerOnly: config.viewerOnly, dataDir: demoDir }),
      alerts,
      new ConnectionMonitor(pool, service)
    )
  )
  const visit = async (method: string, path: string, body?: unknown) => {
    const res = await demo.request(`${base}/api${path}`, {
      method,
      headers: { origin: base, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: res.status, body: (await res.json()) as any }
  }

  const me = await visit('GET', '/me')
  assert.deepEqual([me.body.auth, me.body.user.role], [false, 'viewer'])
  const list = await visit('GET', '/connections')
  assert.deepEqual([list.status, list.body.editable], [200, false])
  assert.deepEqual((await visit('GET', '/health')).body, { ok: true }, 'no process details for visitors')
  assert.equal((await visit('GET', '/destinations')).status, 200)

  const writes: Array<[string, string, unknown?]> = [
    ['POST', '/c/default/queues/q/obliterate', { confirm: 'q' }],
    ['POST', '/c/default/queues/q/pause', {}],
    ['POST', '/c/default/queues/q/jobs', { name: 'x', data: {} }],
    ['PATCH', '/c/default/queues/q/jobs/1', { priority: 1 }],
    ['PUT', '/c/default/queues/q/jobs/1/data', { data: {} }],
    ['POST', '/c/default/queues/q/jobs/1/remove', {}],
    ['POST', '/c/default/queues/q/jobs-bulk/remove', { ids: ['1'] }],
    ['POST', '/c/default/queues/q/bulk/drain', { confirm: 'q' }],
    ['PUT', '/c/default/queues/q/settings/limits', { kind: 'concurrency', value: 1 }],
    ['POST', '/c/default/queues/q/error-groups/state', { fp: 'f', action: 'mute' }],
    ['POST', '/c/default/alerts', {}],
    ['PUT', '/c/default/settings/grouping', { on: false }],
    ['PUT', '/settings/redaction', { fields: [] }],
    ['POST', '/connections', { name: 'x', url: 'redis://10.0.0.1:6379' }],
    ['POST', '/connections/test', { url: 'redis://10.0.0.1:6379' }],
    ['DELETE', '/connections/default'],
    ['POST', '/destinations', { kind: 'webhook', target: 'https://example.com' }],
    ['POST', '/alert-destinations/test', { kind: 'webhook', target: 'https://example.com' }],
  ]
  for (const [method, path, body] of writes)
    assert.equal((await visit(method, path, body)).status, 403, `${method} ${path}`)
  assert.equal((await visit('GET', '/activity')).status, 403)
  assert.equal((await visit('GET', '/members/activity')).status, 403)

  // No accounts to make, and no tokens to mint.
  assert.equal(
    (await visit('POST', '/auth/sign-up/email', { name: 'E', email: 'e@example.com', password: 'x'.repeat(12) }))
      .status,
    404
  )
  assert.equal((await visit('POST', '/tokens', { name: 't', role: 'viewer', days: 30 })).status, 400)
  // MCP offers only read tools, and a write tool called anyway is refused by the route.
  const mcp = (method: string, params?: object) => visit('POST', '/mcp', { jsonrpc: '2.0', id: 1, method, params })
  const tools = ((await mcp('tools/list')).body.result.tools as any[]).map((t) => t.name)
  assert.ok(tools.includes('list_queues') && !tools.includes('pause_queue'))
  const paused = await mcp('tools/call', { name: 'pause_queue', arguments: { connection: 'default', queue: 'q' } })
  assert.equal(paused.body.result.isError, true)
})

test('answers only at its own host names, so a page whose DNS name points at Bullship gets nothing', async () => {
  const site = new Hono()
  site.use('*', allowedHosts({ url: 'https://bullship.example.com', hosts: ['ops.corp.example'], trustedProxies: [] }))
  site.all('*', (c) => c.text('ok'))
  const status = async (host: string) => (await site.request('http://x/api/me', { headers: { host } })).status
  for (const host of [
    'bullship.example.com',
    'Bullship.Example.com:443',
    'ops.corp.example',
    'localhost:3200',
    '127.0.0.1:3200',
    '192.168.1.20',
    '[::1]:3200',
    'bullship:3200',
    'nas.local',
  ])
    assert.equal(await status(host), 200, host)
  for (const host of ['rebind.attacker.example:3200', 'evil.example.', 'bullship.example.com.evil.example'])
    assert.equal(await status(host), 421, host)

  const open = new Hono()
  open.use('*', allowedHosts({ hosts: ['*'], trustedProxies: [] }))
  open.all('*', (c) => c.text('ok'))
  assert.equal((await open.request('http://x/', { headers: { host: 'anything.example' } })).status, 200)
})
