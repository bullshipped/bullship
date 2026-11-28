// Adding a job and changing its delay or priority through the real API, against a real Redis
// (REDIS_URL, default redis://localhost:6379), with sign-in off and the activity log on.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { Hono } from 'hono'
import { Redis } from 'ioredis'
import { AlertService } from '../src/alerts.ts'
import { createApi } from '../src/app.ts'
import { AuditLog } from '../src/audit.ts'
import { createAuth } from '../src/auth.ts'
import { ConnectionMonitor } from '../src/connection-health.ts'
import { ConnectionStore } from '../src/connections.ts'
import { QueueService } from '../src/queues.ts'
import { RedisPool } from '../src/redis-pool.ts'

const url = process.env.REDIS_URL || 'redis://localhost:6379'
const prefix = `bsjobs${process.pid}`
const redis = new Redis(url, { maxRetriesPerRequest: null })
const dataDir = mkdtempSync(join(tmpdir(), 'bullship-jobs-'))
const conns = [{ id: 't', name: 'Test', url, prefix }]
const pool = new RedisPool(conns)
const service = new QueueService(pool)
const audit = await AuditLog.open(dataDir)
const app = new Hono()
app.route(
  '/api',
  createApi(
    pool,
    service,
    new ConnectionStore(conns, pool, { dataDir, editable: false }),
    await createAuth({ enabled: false, dataDir }),
    await AlertService.open(pool, service, { dataDir }),
    new ConnectionMonitor(pool, service),
    { dataDir, audit }
  )
)

after(async () => {
  const keys = await redis.keys(`${prefix}:*`)
  if (keys.length) await redis.del(...keys)
  await pool.close()
  await redis.quit()
  rmSync(dataDir, { recursive: true, force: true })
})

const base = 'http://bullship.test'
async function call(method: string, path: string, body?: unknown) {
  const res = await app.request(`${base}/api/c/t/queues/q${path}`, {
    method,
    headers: { origin: base, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: res.status, body: (await res.json()) as any }
}

test('adds a delayed job, then moves its run time from now and changes its priority', async () => {
  await redis.hset(`${prefix}:q:meta`, 'opts.maxLenEvents', '10000')
  const added = await call('POST', '/jobs', { name: 'send', data: { to: 'a' }, delay: 3_600_000, priority: 5 })
  assert.equal(added.status, 200)
  const id = added.body.id as string
  const score = Number(await redis.zscore(`${prefix}:q:delayed`, id))
  assert.ok(Math.abs(score / 0x1000 - (Date.now() + 3_600_000)) < 5_000, 'runs in an hour')
  assert.equal(await redis.hget(`${prefix}:q:${id}`, 'priority'), '5')

  const before = Date.now()
  assert.equal((await call('PATCH', `/jobs/${id}`, { delay: 60_000, priority: 2 })).status, 200)
  const detail = (await call('GET', `/jobs/${id}`)).body
  // The run time counts from the change, not from when the job was added.
  assert.ok(detail.runsAt >= before + 60_000 && detail.runsAt < Date.now() + 60_000 + 5)
  assert.equal(detail.priority, 2)
  assert.equal(detail.state, 'delayed')

  // A waiting prioritized job moves in the prioritized set; a delay applies only to delayed jobs.
  const waiting = (await call('POST', '/jobs', { name: 'send', priority: 9 })).body.id as string
  assert.equal((await call('PATCH', `/jobs/${waiting}`, { priority: 1 })).status, 200)
  assert.notEqual(await redis.zscore(`${prefix}:q:prioritized`, waiting), null)
  assert.equal(await redis.hget(`${prefix}:q:${waiting}`, 'priority'), '1')
  const refused = await call('PATCH', `/jobs/${waiting}`, { delay: 1_000 })
  assert.equal(refused.status, 400)
  assert.match(refused.body.error, /Only a delayed job/)

  assert.equal((await call('POST', '/jobs', { name: ' ' })).status, 400)
  assert.equal((await call('POST', '/jobs', { name: 'x', priority: 2 ** 21 })).status, 400)

  // Newest first; refused requests are not logged.
  assert.deepEqual(
    audit.list().entries.map((e) => [e.action, e.queue, e.detail]),
    [
      ['change job', 'q', `job ${waiting}, priority 1`],
      ['add job', 'q', 'send, priority 9'],
      ['change job', 'q', `job ${id}, delay 60000 ms, priority 2`],
      ['add job', 'q', 'send, delay 3600000 ms, priority 5'],
    ]
  )
})
