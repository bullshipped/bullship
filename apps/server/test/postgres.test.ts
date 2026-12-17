// Bullship's own data in PostgreSQL (DATABASE_URL), with two instances sharing one database, as on a
// serverless platform. Runs only with BULLSHIP_TEST_DATABASE_URL, a throwaway database: the test
// drops its `bullship` schema first. History also needs Redis (REDIS_URL).
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { Hono } from 'hono'
import { Redis } from 'ioredis'
import pg from 'pg'
import { AlertService } from '../src/alerts.ts'
import { createApi } from '../src/app.ts'
import { AuditLog } from '../src/audit.ts'
import { createAuth } from '../src/auth.ts'
import { ConnectionMonitor } from '../src/connection-health.ts'
import { ConnectionStore } from '../src/connections.ts'
import { DatabaseError, dbFiles, Lease, openPostgres } from '../src/db.ts'
import { HistoryService } from '../src/history.ts'
import { QueueService } from '../src/queues.ts'
import { RedactionStore } from '../src/redaction.ts'
import { RedisPool } from '../src/redis-pool.ts'

const url = process.env.BULLSHIP_TEST_DATABASE_URL
const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379'
const prefix = `bspg${process.pid}`
const skip = !url && 'set BULLSHIP_TEST_DATABASE_URL to a throwaway PostgreSQL database'

// Every test's instances share a schema of their own, dropped before the first instance opens it.
const fresh = new Set<string>()
async function schemaFor(name: string) {
  const schema = `bullship_test_${name}`
  if (!fresh.has(schema)) {
    const admin = new pg.Client({ connectionString: url })
    await admin.connect()
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    await admin.end()
    fresh.add(schema)
  }
  return schema
}

/** One Bullship instance on the shared database, wired as index.ts wires it. */
async function instance(name = 'shared', opts: { admin?: { email: string; password: string; name: string } } = {}) {
  const db = await openPostgres(url!, await schemaFor(name))
  const files = await dbFiles(db)
  const lease = await Lease.open(db)
  const pool = new RedisPool([{ id: 't', name: 'Test', url: redisUrl, prefix }])
  const redaction = await RedactionStore.open(files)
  const service = new QueueService(pool, redaction)
  const secretKey = 'correct horse battery staple'
  const store = await ConnectionStore.open([], pool, { files, secretKey, editable: true })
  const auth = await createAuth({ enabled: true, dataDir: '/nonexistent', db, files, admin: opts.admin })
  const alerts = await AlertService.open(pool, service, { dataDir: '/nonexistent', db, files, lease, secretKey })
  const audit = await AuditLog.open('/nonexistent', db)
  const history = await HistoryService.open(service, { dataDir: '/nonexistent', db, lease })
  const app = new Hono().route(
    '/api',
    createApi(pool, service, store, auth, alerts, new ConnectionMonitor(pool, service), {
      dataDir: '',
      audit,
      history,
    })
  )
  const call = async (
    path: string,
    opts: { cookie?: string; token?: string; body?: unknown; method?: string } = {}
  ) => {
    const res = await app.request(`http://bullship.test/api${path}`, {
      method: opts.method ?? (opts.body ? 'POST' : 'GET'),
      headers: {
        origin: 'http://bullship.test',
        'content-type': 'application/json',
        ...(opts.cookie && { cookie: opts.cookie }),
        ...(opts.token && { authorization: `Bearer ${opts.token}` }),
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    })
    const cookie = res.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ')
    return { status: res.status, body: (await res.json()) as any, cookie }
  }
  const close = async () => {
    await pool.close()
    await db.close()
  }
  return { db, lease, pool, alerts, history, store, redaction, call, close }
}

const a = url ? await instance() : undefined
const b = url ? await instance() : undefined

after(async () => {
  if (!a || !b) return
  const redis = new Redis(redisUrl)
  const keys = await redis.keys(`${prefix}:*`)
  if (keys.length) await redis.del(...keys)
  await redis.quit()
  for (const i of [a, b]) await i.close()
})

test('accounts, tokens, alerts and the activity log are shared by every instance', { skip }, async () => {
  const signup = { name: 'Ada', email: 'ada@example.com', password: 'correct horse battery' }
  const first = await a!.call('/auth/sign-up/email', { body: signup })
  assert.equal(first.body.user.role, 'admin')
  // The other instance sees the account, so nobody can make a second admin there.
  assert.equal((await b!.call('/me')).body.setup, false)
  const second = await b!.call('/auth/sign-up/email', { body: { ...signup, email: 'eve@example.com' } })
  assert.equal(second.status, 403)
  // A session made on one instance works on the other.
  assert.equal((await b!.call('/me', { cookie: first.cookie })).body.user.email, 'ada@example.com')

  const made = await a!.call('/tokens', { cookie: first.cookie, body: { name: 'ci', role: 'viewer' } })
  assert.equal(made.status, 201)
  assert.equal((await b!.call('/connections', { token: made.body.token })).status, 200)

  // A destination sealed with the secret key on one instance is read on the other: secret-salt is shared.
  const dest = await a!.call('/destinations', {
    cookie: first.cookie,
    body: { kind: 'webhook', target: 'https://hooks.example.com/secret-path', label: 'Hook' },
  })
  assert.equal(dest.status, 201)
  const seen = await b!.call('/destinations', { cookie: first.cookie })
  assert.deepEqual(
    seen.body.map((d: any) => [d.label, d.masked]),
    [['Hook', 'hooks.example.com/••••']]
  )
  const rule = await a!.call('/c/t/alerts', {
    cookie: first.cookie,
    body: {
      name: 'Backlog',
      metric: 'waiting',
      scope: { kind: 'all' },
      op: 'above',
      threshold: 100,
      windowMs: 0,
      destinations: [dest.body.id],
      repeatMs: 0,
    },
  })
  assert.equal(rule.status, 201)
  const rules = await b!.call('/c/t/alerts', { cookie: first.cookie })
  assert.deepEqual(
    rules.body.rules.map((r: any) => r.name),
    ['Backlog']
  )

  const activity = await b!.call('/activity', { cookie: first.cookie })
  assert.deepEqual(
    activity.body.entries.map((e: any) => e.action),
    ['add alert rule', 'add alert destination', 'add API token']
  )
})

test('only the instance holding the lease reads Redis for history and alerts', { skip }, async () => {
  const now = Date.now()
  assert.equal(await a!.lease.held('history', now), true)
  assert.equal(await b!.lease.held('history', now), false, 'held by the other instance')
  assert.equal(await a!.lease.held('history', now + 30_000), true, 'renewed by its holder')
  // An instance that stops renewing loses it once it runs out.
  assert.equal(await b!.lease.held('history', now + 30_000 + 66_000), true)
  assert.equal(await a!.lease.held('history', now + 30_000 + 66_000), false)
  // Released at shutdown, it goes to the next instance at once.
  await b!.lease.release()
  assert.equal(await a!.lease.held('history', now + 100_000), true)
  await a!.lease.release()
})

test('history readings are written to Postgres and read back by either instance', { skip }, async () => {
  const redis = new Redis(redisUrl)
  const minute = 60_000
  const m0 = Math.floor(Date.now() / minute) * minute - 5 * minute
  const base = `${prefix}:h:`
  await redis.hset(`${base}meta`, 'opts.maxLenEvents', '10000')
  for (let i = 1; i <= 3; i++) {
    const finishedOn = m0 + 20_000 + i * 1_000
    await redis.hset(`${base}${i}`, {
      name: 'job',
      data: '{}',
      timestamp: String(finishedOn - 600),
      processedOn: String(finishedOn - 500),
      finishedOn: String(finishedOn),
      delay: '0',
      opts: '{"attempts":1}',
      atm: '1',
    })
    await redis.zadd(`${base}completed`, finishedOn, String(i))
  }
  await redis.quit()
  for (let t = m0 + 15_000; t <= m0 + 2 * minute + 15_000; t += 15_000) await a!.history.tick(t, ['t'])
  // The other instance doesn't hold the lease, so it reads nothing and writes nothing.
  await b!.history.tick(m0 + 2 * minute + 15_000, ['t'])
  const h = await b!.history.queue('t', 'h', '1h', m0 + 3 * minute)
  assert.equal(h.summary.completed, 3)
  assert.equal(h.completedPerMin[Math.round((m0 - h.start) / h.stepMs)], 3)
  const size = await b!.history.size()
  assert.ok(size.rows >= 1 && size.bytes > 0, JSON.stringify(size))
  await a!.lease.release()
})

test('when one instance shuts down and the other takes over history, no job is counted twice', { skip }, async () => {
  const redis = new Redis(redisUrl)
  const minute = 60_000
  // After the test above's readings, since the instances read on from where they left off.
  const m0 = Math.floor(Date.now() / minute) * minute - 2 * minute
  // The queue of the test above, which the instances have found already (queue names are kept a minute).
  const base = `${prefix}:h:`
  // A job finishing every second for two minutes.
  for (let i = 0; i < 120; i++) {
    const finishedOn = m0 + i * 1_000 + 500
    await redis.hset(`${base}x${i}`, {
      name: 'job',
      timestamp: String(finishedOn - 200),
      processedOn: String(finishedOn - 100),
      finishedOn: String(finishedOn),
      atm: '1',
    })
    await redis.zadd(`${base}completed`, finishedOn, `x${i}`)
  }
  await redis.quit()
  for (let t = m0 + 15_000; t <= m0 + 75_000; t += 15_000) await a!.history.tick(t, ['t'])
  await b!.history.tick(m0 + 75_000, ['t'])
  // Shut down as index.ts does; the other instance takes over at its next tick, 2 s later.
  await a!.history.stop()
  await a!.lease.release()
  for (let t = m0 + 77_000; t <= m0 + 2 * minute + 15_000; t += 15_000) await b!.history.tick(t, ['t'])
  const h = await b!.history.queue('t', 'h', '1h', m0 + 3 * minute)
  const at = (t: number) => Math.floor((t - h.start) / h.stepMs)
  assert.deepEqual(
    [0, 1].map((m) => h.completedPerMin[at(m0 + m * minute)]),
    [60, 60]
  )
  await b!.lease.release()
})

test('two people creating the first account on two instances at once make one admin', { skip }, async () => {
  const c = await instance('race')
  const d = await instance('race')
  try {
    const body = (email: string) => ({ body: { name: email, email, password: 'correct horse battery' } })
    const results = await Promise.all([
      ...['p1', 'p2', 'p3'].map((n) => c.call('/auth/sign-up/email', body(`${n}@example.com`))),
      ...['p4', 'p5', 'p6'].map((n) => d.call('/auth/sign-up/email', body(`${n}@example.com`))),
    ])
    assert.equal(results.filter((r) => r.status === 200).length, 1, JSON.stringify(results.map((r) => r.status)))
    const n = await c.db.get<{ n: number }>('SELECT count(*) AS n FROM "user"')
    assert.equal(n!.n, 1)
  } finally {
    await c.close()
    await d.close()
  }
})

test(
  'BULLSHIP_ADMIN_EMAIL makes the first admin at start, so the empty database cannot be claimed',
  { skip },
  async () => {
    const admin = { email: 'ops@example.com', password: 'a long admin password', name: 'Ops' }
    const c = await instance('admin', { admin })
    // A second instance starting with the same settings makes no second account.
    const d = await instance('admin', { admin })
    try {
      assert.equal((await c.call('/me')).body.setup, false)
      const claim = await d.call('/auth/sign-up/email', {
        body: { name: 'Mallory', email: 'm@example.com', password: 'correct horse battery' },
      })
      assert.equal(claim.status, 403)
      const signedIn = await d.call('/auth/sign-in/email', { body: { email: admin.email, password: admin.password } })
      assert.equal((await d.call('/me', { cookie: signedIn.cookie })).body.user.role, 'admin')
      const n = await c.db.get<{ n: number }>('SELECT count(*) AS n FROM "user"')
      assert.equal(n!.n, 1)
    } finally {
      await c.close()
      await d.close()
    }
  }
)

test('redaction and connections changed on one instance reach the other', { skip }, async () => {
  const c = await instance('sync')
  const d = await instance('sync')
  try {
    await c.redaction.set({ defaults: true, fields: ['data.card'] })
    assert.deepEqual(d.redaction.get().fields, [])
    assert.equal(await d.redaction.refresh(), true)
    assert.deepEqual(d.redaction.get().fields, ['data.card'])
    assert.equal(await d.redaction.refresh(), false, 'nothing new the second time')

    await c.store.add({ name: 'Other', url: redisUrl, prefix: 'x' })
    assert.equal(
      d.store.list().some((x) => x.id === 'other'),
      false
    )
    await d.store.refresh()
    assert.equal(d.pool.connection('other')?.url, redisUrl, 'the other instance can reach it')
    // A change made on the instance that hasn't refreshed yet keeps the other's connection.
    await c.store.remove('other')
    assert.deepEqual(await d.store.refresh(), ['other'])
    assert.equal(d.pool.connection('other'), undefined)
  } finally {
    await c.close()
    await d.close()
  }
})

test('a database that goes away answers 503 without its details, and works again after', { skip }, async () => {
  const c = await instance('down')
  const admin = new pg.Client({ connectionString: url })
  await admin.connect()
  try {
    const first = await c.call('/auth/sign-up/email', {
      body: { name: 'Ada', email: 'ada@example.com', password: 'correct horse battery' },
    })
    // The session lookup's query fails, as on a pooled connection the database already ended:
    // Better Auth's 500 becomes the 503 every other query gives.
    await admin.query('ALTER TABLE bullship_test_down.session RENAME TO session_gone')
    const failed = await c.call('/c/t/alerts', { cookie: first.cookie })
    await admin.query('ALTER TABLE bullship_test_down.session_gone RENAME TO session')
    assert.equal(failed.status, 503)
    assert.doesNotMatch(JSON.stringify(failed.body), /session_gone|postgres|password/i)
    // A session a request verified keeps working while the lookup fails, past the 5 s it is reused
    // for without asking: a busy server or a database briefly away doesn't sign everyone out.
    assert.equal((await c.call('/me', { cookie: first.cookie })).status, 200)
    await new Promise((r) => setTimeout(r, 5_100))
    await admin.query('ALTER TABLE bullship_test_down.session RENAME TO session_gone')
    const graced = await c.call('/c/t/alerts', { cookie: first.cookie })
    await admin.query('ALTER TABLE bullship_test_down.session_gone RENAME TO session')
    assert.equal(graced.status, 200)
    // Every pooled connection is ended from the server side, as when the database restarts. Each
    // one the pool hasn't heard end yet fails one request (503), so this waits until the backends
    // have gone; the pool drops their connections as it reads that they ended.
    await admin.query(
      "SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND datname = current_database() AND query NOT ILIKE '%pg_stat_activity%'"
    )
    // A request may still meet one of them; the next has new connections.
    const after = await c.call('/c/t/alerts', { cookie: first.cookie })
    assert.ok([200, 503].includes(after.status), String(after.status))
    if (after.status === 503) assert.doesNotMatch(JSON.stringify(after.body), /terminat|postgres|password/i)
    const again = await c.call('/c/t/alerts', { cookie: first.cookie })
    assert.equal(again.status, 200)
    // Signing out ends it at once, database or not.
    await c.call('/auth/sign-out', { cookie: first.cookie, body: {} })
    await admin.query('ALTER TABLE bullship_test_down.session RENAME TO session_gone')
    const signedOut = await c.call('/c/t/alerts', { cookie: first.cookie })
    await admin.query('ALTER TABLE bullship_test_down.session_gone RENAME TO session')
    assert.equal(signedOut.status, 503)
  } finally {
    await admin.end()
    await c.close()
  }
})

test('a connection the database ends while a transaction holds it fails that transaction only', { skip }, async () => {
  const db = await openPostgres(url!, await schemaFor('held'))
  const admin = new pg.Client({ connectionString: url })
  await admin.connect()
  try {
    await assert.rejects(
      db.tx(async (tx) => {
        const { pid } = (await tx.get<{ pid: number }>('SELECT pg_backend_pid() AS pid'))!
        // Waits until the backend has gone, so the held connection hears it between queries.
        await admin.query('SELECT pg_terminate_backend($1, 5000)', [pid])
        await new Promise((resolve) => setTimeout(resolve, 50))
        await tx.get('SELECT 1')
      }),
      DatabaseError
    )
    assert.deepEqual(await db.get('SELECT 1 AS one'), { one: 1 })
  } finally {
    await admin.end()
    await db.close()
  }
})
