// Adding a job and changing its delay or priority through the real API, against a real Redis
// (REDIS_URL, default redis://localhost:6379), with sign-in off and the activity log on.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { Hono } from 'hono'
import { Redis } from 'ioredis'
import { REDACTED } from '@bullship/shared'
import { AlertService } from '../src/alerts.ts'
import { createApi } from '../src/app.ts'
import { AuditLog } from '../src/audit.ts'
import { createAuth } from '../src/auth.ts'
import { ConnectionMonitor } from '../src/connection-health.ts'
import { ConnectionStore } from '../src/connections.ts'
import { LIMITS, QueueService } from '../src/queues.ts'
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
    await ConnectionStore.open(conns, pool, { dataDir, editable: false }),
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
    (await audit.list()).entries.map((e) => [e.action, e.queue, e.detail]),
    [
      ['change job', 'q', `job ${waiting}, priority 1`],
      ['add job', 'q', 'send, priority 9'],
      ['change job', 'q', `job ${id}, delay 60000 ms, priority 2`],
      ['add job', 'q', 'send, delay 3600000 ms, priority 5'],
    ]
  )
})

test('hidden job fields never leave the server, not through the job, its logs, search or edits', async () => {
  const settings = async (body?: unknown) => {
    const res = await app.request(`${base}/api/settings/redaction`, {
      method: body ? 'PUT' : 'GET',
      headers: { origin: base, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    })
    return { status: res.status, body: (await res.json()) as any }
  }
  assert.deepEqual((await settings()).body.defaults, true, 'common secret names are hidden out of the box')
  const fields = ['data.customer.ssn', 'data.cards.*.number', 'returnvalue.receipt']
  assert.equal((await settings({ defaults: true, fields })).status, 200)
  assert.equal((await settings({ defaults: true, fields: ['two words'] })).status, 400)

  const secret = 'hunter2xyz'
  const data = {
    user: { name: 'ada', password: secret, api_key: `k-${secret}` },
    customer: { ssn: '123-45-6789', city: 'Aarhus' },
    cards: [{ number: '4242424242', brand: 'visa' }],
    plan: 'pro',
  }
  const id = (await call('POST', '/jobs', { name: 'signup', data })).body.id as string
  // Make it a failed job with a return value, an error, a trace and logs that all carry secrets.
  const key = `${prefix}:q:${id}`
  await redis.lrem(`${prefix}:q:wait`, 0, id)
  await redis.zadd(`${prefix}:q:failed`, Date.now(), id)
  await redis.hset(key, {
    atm: '1',
    processedOn: String(Date.now() - 10),
    finishedOn: String(Date.now()),
    returnvalue: JSON.stringify({ receipt: 'rcpt-777', ok: true, Token: secret }),
    failedReason: `Login refused for password=${secret}`,
    stacktrace: JSON.stringify([`Error: refused\n  headers: { authorization: "Bearer ${secret}" }`]),
  })
  await redis.rpush(
    `${key}:logs`,
    `Authorization: Bearer ${secret}`,
    `{"msg":"login","sessionId":"${secret}"}`,
    `connecting to postgres://app:${secret}@db.internal/app`,
    `GET https://api.example.com/v1/charges?token=${secret}&page=2`
  )
  await redis.zadd(`${prefix}:q:repeat`, Date.now() + 60_000, 'nightly')
  await redis.hset(`${prefix}:q:repeat:nightly`, {
    name: 'sync',
    every: '60000',
    data: JSON.stringify({ token: secret }),
  })

  const detail = await call('GET', `/jobs/${id}`)
  const logs = await call('GET', `/jobs/${id}/logs`)
  const list = await call('GET', '/jobs?tab=failed')
  const schedulers = await call('GET', '/schedulers')
  for (const res of [detail, logs, list, schedulers]) {
    const text = JSON.stringify(res.body)
    for (const hidden of [secret, '123-45-6789', '4242424242', 'rcpt-777']) assert.ok(!text.includes(hidden), text)
  }
  const shown = JSON.parse(detail.body.data.value)
  assert.equal(shown.user.password, REDACTED)
  assert.equal(shown.user.api_key, REDACTED, 'names match ignoring case and punctuation')
  assert.equal(shown.customer.ssn, REDACTED)
  assert.equal(shown.cards[0].number, REDACTED)
  assert.deepEqual(
    [shown.user.name, shown.customer.city, shown.cards[0].brand, shown.plan],
    ['ada', 'Aarhus', 'visa', 'pro']
  )
  assert.equal(detail.body.redacted, true)
  assert.deepEqual(JSON.parse(detail.body.returnvalue.value), { receipt: REDACTED, ok: true, Token: REDACTED })
  assert.match(detail.body.attempts[0].reason.value, /password=••• hidden$/)
  assert.deepEqual(logs.body.logs, [
    'Authorization: ••• hidden',
    '{"msg":"login","sessionId":"••• hidden"}',
    'connecting to postgres://app:••• hidden@db.internal/app',
    'GET https://api.example.com/v1/charges?token=••• hidden&page=2',
  ])

  // Errors are grouped by a fingerprint of their first line, which hides the same values; retrying
  // "every job with this error" still finds the job by it.
  const groups = await call('GET', '/error-groups?window=24h')
  const errors = await call('GET', '/errors')
  for (const res of [groups, errors]) assert.ok(!JSON.stringify(res.body).includes(secret), JSON.stringify(res.body))
  const fp = groups.body.groups[0].fp as string
  assert.equal(fp, 'Login refused for password=<hidden>')
  assert.equal(errors.body.groups[0].signature, fp)
  assert.deepEqual(
    (await call('GET', `/jobs?tab=failed&err=${encodeURIComponent(fp)}`)).body.jobs.map((j: any) => j.id),
    [id]
  )

  // The payload search looks only at what a viewer sees: guessing a secret finds nothing.
  const found = async (q: string) =>
    (await call('GET', `/jobs?tab=failed&data=${encodeURIComponent(q)}`)).body.jobs.map((j: any) => j.id)
  assert.deepEqual(await found(secret), [])
  assert.deepEqual(await found('123-45'), [])
  assert.deepEqual(await found('4242'), [])
  assert.deepEqual(await found('Aarhus'), [id])
  assert.deepEqual(await found('"plan":"pro"'), [id])

  // A payload too big to show whole is cut off at its first hidden name, since a hidden list or
  // object there can't be followed to its end; one nested past the walk's depth is hidden too.
  const big = (await call('POST', '/jobs', { name: 'big', data: { apiKey: [secret], pad: 'p'.repeat(300_000) } })).body
    .id as string
  let deep: unknown = { token: secret }
  for (let i = 0; i < 70; i++) deep = { n: deep }
  const nested = (await call('POST', '/jobs', { name: 'deep', data: deep })).body.id as string
  for (const job of [big, nested]) {
    const text = JSON.stringify((await call('GET', `/jobs/${job}`)).body)
    assert.ok(!text.includes(secret), text.slice(0, 300))
  }
  assert.deepEqual(
    (await call('GET', `/jobs?tab=waiting&data=${secret}`)).body.jobs.map((j: any) => j.id),
    []
  )

  // Saving the shown copy would write the dots into Redis, so edit and duplicate are refused.
  for (const res of [
    await call('PUT', `/jobs/${id}/data`, { data: shown }),
    await call('POST', `/jobs/${id}/duplicate`),
  ]) {
    assert.equal(res.status, 400)
    assert.match(res.body.error, /hidden by Settings › Redaction/)
  }
  assert.deepEqual(JSON.parse((await redis.hget(key, 'data'))!), data)

  // With nothing listed, the job reads and searches as stored.
  assert.equal((await settings({ defaults: false, fields: [] })).status, 200)
  assert.deepEqual(await found(secret), [id])
  assert.equal(JSON.parse((await call('GET', `/jobs/${id}`)).body.data.value).user.password, secret)
  await settings({ defaults: true, fields: [] })
})

test('job writes act only on jobs, never on the queue keys next to them', async () => {
  // The app's own settings: BullMQ's Queue would write its defaults (10,000 events, its version) over them.
  await redis.hset(`${prefix}:w:meta`, { 'opts.maxLenEvents': '50000', version: 'bullmq:5.1.0', paused: '1' })
  await redis.xadd(`${prefix}:w:events`, '*', 'event', 'added')
  for (const [method, path, body] of [
    ['POST', '/jobs/meta/remove', {}],
    ['POST', '/jobs/meta/retry', {}],
    ['PUT', '/jobs/meta/data', { data: { x: 1 } }],
    ['PATCH', '/jobs/meta', { priority: 1 }],
    ['POST', '/jobs/meta/duplicate', {}],
    ['POST', '/jobs/events/remove', {}],
  ] as const) {
    const res = await app.request(`${base}/api/c/t/queues/w${path}`, {
      method,
      headers: { origin: base, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    assert.equal(res.status, 404, `${method} ${path}`)
  }
  const bulk = await app.request(`${base}/api/c/t/queues/w/jobs-bulk/remove`, {
    method: 'POST',
    headers: { origin: base, 'content-type': 'application/json' },
    body: JSON.stringify({ ids: ['meta', 'events'] }),
  })
  const result = (await bulk.json()) as { done: number; skipped: string[] }
  assert.deepEqual([result.done, result.skipped.sort()], [0, ['events', 'meta']])
  // Still paused, the app's settings kept, and no job data written into it.
  const meta = await redis.hgetall(`${prefix}:w:meta`)
  assert.deepEqual(
    [meta.paused, meta['opts.maxLenEvents'], meta.version, meta.data],
    ['1', '50000', 'bullmq:5.1.0', undefined]
  )
  assert.equal(await redis.xlen(`${prefix}:w:events`), 1)

  // A queue that doesn't exist is not created by a write to it.
  for (const [method, path, body] of [
    ['POST', '/jobs/1/retry', {}],
    ['POST', '/pause', {}],
    ['POST', '/jobs', { name: 'x' }],
    ['PUT', '/settings/limits', { kind: 'concurrency', value: 3 }],
  ] as const) {
    const res = await app.request(`${base}/api/c/t/queues/nope${path}`, {
      method,
      headers: { origin: base, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    assert.equal(res.status, 404, `${method} ${path}`)
  }
  assert.deepEqual(await redis.keys(`${prefix}:nope:*`), [])

  // A job hash another tool wrote, which BullMQ can't parse, is refused with why, not a 500.
  await redis.hset(`${prefix}:w:raw`, { name: 'r', data: '{}', opts: 'not json', timestamp: '1' })
  await redis.rpush(`${prefix}:w:wait`, 'raw')
  const raw = await app.request(`${base}/api/c/t/queues/w/jobs/raw/duplicate`, {
    method: 'POST',
    headers: { origin: base, 'content-type': 'application/json' },
  })
  assert.equal(raw.status, 422)
})

test('jobs-by-id says where each job is now, and leaves out jobs that are gone', async () => {
  const q = `${prefix}:moves:`
  for (const id of ['moved-w', 'moved-a', 'moved-c', 'moved-d', 'orphan'])
    await redis.hset(q + id, { name: id, timestamp: '1', data: '{}', opts: '{}' })
  await redis.lpush(`${q}wait`, 'moved-w')
  await redis.lpush(`${q}active`, 'moved-a')
  await redis.zadd(`${q}completed`, 5, 'moved-c')
  await redis.zadd(`${q}delayed`, 5, 'moved-d')
  const res = await app.request(
    `${base}/api/c/t/queues/moves/jobs-by-id?id=moved-w&id=moved-a&id=moved-c&id=moved-d&id=orphan&id=gone&id=meta`
  )
  assert.equal(res.status, 200)
  assert.deepEqual(
    ((await res.json()) as any).jobs.map((j: any) => [j.id, j.state]),
    [
      ['moved-w', 'waiting'],
      ['moved-a', 'active'],
      ['moved-c', 'completed'],
      ['moved-d', 'delayed'],
    ]
  )
})

test('job filters run only on tabs, where they are bounded', async () => {
  const res = await call('GET', '/jobs?state=failed&data=x')
  assert.equal(res.status, 400)
  assert.match(res.body.error, /tab=/)
})

test('drain deletes waiting jobs only when the request names the queue', async () => {
  const drain = (confirm?: string) =>
    app.request(`${base}/api/c/t/queues/d/bulk/drain?state=waiting`, {
      method: 'POST',
      headers: { origin: base, 'content-type': 'application/json' },
      body: JSON.stringify(confirm === undefined ? {} : { confirm }),
    })
  await redis.hset(`${prefix}:d:meta`, 'opts.maxLenEvents', '10000')
  await app.request(`${base}/api/c/t/queues/d/jobs`, {
    method: 'POST',
    headers: { origin: base, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'keep' }),
  })
  assert.equal((await drain()).status, 400)
  assert.equal((await drain('q')).status, 400, 'another queue’s name does not count')
  assert.equal(await redis.llen(`${prefix}:d:wait`), 1)
  assert.equal((await drain('d')).status, 200)
  assert.equal(await redis.llen(`${prefix}:d:wait`), 0)
})

test('an error’s state records who changed it on the server, whatever the request says', async () => {
  const set = await call('POST', '/error-groups/state', {
    fp: 'boom',
    action: 'restore',
    restore: { state: 'resolved', at: 1, by: 'Someone Else' },
  })
  assert.equal(set.status, 200)
  assert.equal(set.body.entry.by, 'Admin')
})

test('one caller’s flood of different filters is refused past a few, instead of queueing for everyone', async () => {
  const res = await Promise.all(Array.from({ length: 20 }, (_, i) => call('GET', `/jobs?tab=waiting&data=flood-${i}`)))
  const statuses = res.map((r) => r.status)
  assert.deepEqual(
    [statuses.filter((s) => s === 200).length, statuses.filter((s) => s === 429).length],
    [8, 12],
    statuses.join(' ')
  )
  // Identical reads share a run, so they don't count; and once the flood is over, reads pass again.
  assert.equal((await call('GET', '/jobs?tab=waiting&data=flood-again')).status, 200)
})

test('MCP finds a job by text in its data, but never by a hidden field', async () => {
  const add = (data: object) => call('POST', '/jobs', { name: 'send-digest', data }).then((r) => r.body.id as string)
  await add({ email: 'ann@example.com', token: 'rst_secret123' })
  const carol = await add({ email: 'carol@example.com' })
  await add({ email: 'Carol.B@example.com' })
  const list = async (data: string) => {
    const res = await app.request(`${base}/api/mcp`, {
      method: 'POST',
      headers: { origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'list_jobs', arguments: { connection: 't', queue: 'q', state: 'waiting', data } },
      }),
    })
    return JSON.parse(((await res.json()) as any).result.content[0].text)
  }
  const found = await list('carol@example.com')
  assert.deepEqual(
    found.jobs.map((j: any) => j.id),
    [carol]
  )
  assert.ok(found.scanned >= 3, 'says how many jobs it read')
  assert.equal((await list('rst_secret123')).total, 0, 'a hidden value is not searchable')
})

test('?stream=1 sends a line per batch a filter reads, then the page', async () => {
  const cap = LIMITS.filterScan
  LIMITS.filterScan = 2
  try {
    for (let i = 0; i < 5; i++)
      await call('POST', '/jobs', { name: i === 0 ? 'stream-oldest' : 'stream-other', data: {} })
    const res = await app.request(`${base}/api/c/t/queues/q/jobs?tab=waiting&name=stream-oldest&stream=1`, {
      headers: { origin: base },
    })
    assert.equal(res.headers.get('content-type'), 'application/x-ndjson')
    const lines = (await res.text())
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
    const last = lines.pop()
    assert.ok(lines.length >= 3 && lines.every((l) => l.progress), 'progress first, one line per batch of 2')
    assert.deepEqual(lines.at(-1).progress.scanned, lines.at(-1).progress.total)
    assert.deepEqual(
      [last.jobs.map((j: any) => j.name), last.total, last.scanned],
      [['stream-oldest'], 1, lines.at(-1).progress.total]
    )
  } finally {
    LIMITS.filterScan = cap
  }
})

test('MCP removes failed jobs only by an exact name, and only once the count is confirmed', async () => {
  const fail = async (name: string) => {
    const id = (await call('POST', '/jobs', { name })).body.id as string
    await redis.lrem(`${prefix}:q:wait`, 0, id)
    await redis.zadd(`${prefix}:q:failed`, Date.now(), id)
    await redis.hset(`${prefix}:q:${id}`, 'failedReason', 'declined', 'finishedOn', Date.now())
    return id
  }
  const failed = async () => (await redis.zrange(`${prefix}:q:failed`, 0, -1)).sort()
  const keep = [...(await failed()), await fail('charge-card'), await fail('charge-card')]
  const junk = [await fail('test-charge'), await fail('test-charge'), await fail('test-charge')]
  const remove = async (args: object) => {
    const res = await app.request(`${base}/api/mcp`, {
      method: 'POST',
      headers: { origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'remove_jobs', arguments: { connection: 't', queue: 'q', ...args } },
      }),
    })
    const { result } = (await res.json()) as any
    return {
      error: !!result.isError,
      out: result.isError ? result.content[0].text : JSON.parse(result.content[0].text),
    }
  }
  assert.equal((await remove({ name: 'charge' })).out.matching, 0, 'part of a name matches nothing')
  assert.equal((await remove({ name: 'test-charge' })).out.matching, 3)
  assert.equal((await remove({ name: 'test-charge', confirm: 2 })).error, true, 'a wrong count removes nothing')
  assert.equal((await failed()).length, keep.length + junk.length)
  assert.equal((await remove({ name: 'test-charge', confirm: 3 })).out.removed, 3)
  assert.deepEqual(await failed(), keep.sort())
  for (const id of junk) assert.equal(await redis.exists(`${prefix}:q:${id}`), 0)
})

test('editing and duplicating a job keep numbers JavaScript would round exactly as stored', async () => {
  const id = (await call('POST', '/jobs', { name: 'snowflake' })).body.id as string
  const key = `${prefix}:q:${id}`
  // As a producer in another language writes it: a 64-bit id, a number past 2^53, a trailing zero.
  await redis.hset(key, 'data', '{"userId":1234567890123456789,"cents":9007199254740993,"price":1.10}')

  const copy = (await call('POST', `/jobs/${id}/duplicate`)).body.id as string
  assert.equal(
    await redis.hget(`${prefix}:q:${copy}`, 'data'),
    '{"userId":1234567890123456789,"cents":9007199254740993,"price":1.10}'
  )

  // The page sends the edited text as it was typed; only price changes.
  const res = await app.request(`${base}/api/c/t/queues/q/jobs/${id}/data`, {
    method: 'PUT',
    headers: { origin: base, 'content-type': 'application/json' },
    body: '{"data":{"userId":1234567890123456789,"cents":9007199254740993,"price":1.15}}',
  })
  assert.equal(res.status, 200)
  assert.equal(await redis.hget(key, 'data'), '{"userId":1234567890123456789,"cents":9007199254740993,"price":1.15}')
})

test('duplicating a job with a deduplication id adds a copy and leaves the original alone', async () => {
  const { Queue } = await import('bullmq')
  const queue = new Queue('dd', { connection: redis, prefix })
  try {
    const simple = await queue.add('sync', { n: 1 }, { deduplication: { id: 'customer-9' } })
    // Replace mode: BullMQ deletes a delayed job holding the id when another job with it is added.
    const debounced = await queue.add(
      'sync',
      { n: 2 },
      { delay: 60_000, deduplication: { id: 'order-1', ttl: 60_000, replace: true, extend: true } }
    )
    for (const job of [simple, debounced]) {
      const res = await app.request(`${base}/api/c/t/queues/dd/jobs/${job.id}/duplicate`, {
        method: 'POST',
        headers: { origin: base },
      })
      const copy = ((await res.json()) as { id: string }).id
      assert.notEqual(copy, job.id)
      assert.ok(await redis.exists(`${prefix}:dd:${copy}`))
      assert.ok(await redis.exists(`${prefix}:dd:${job.id}`), `job ${job.id} is still there`)
    }
    assert.notEqual(
      await redis.zscore(`${prefix}:dd:delayed`, debounced.id!),
      null,
      'the debounced job still waits its delay'
    )
  } finally {
    await queue.close()
  }
})

test('deleting a parent job, alone or in bulk, keeps its children in their queues', async () => {
  const { FlowProducer } = await import('bullmq')
  const flows = new FlowProducer({ connection: redis, prefix })
  try {
    const add = (name: string) =>
      flows.add({ name, queueName: 'parents', children: [{ name: 'kid', queueName: 'kids', data: {} }] })
    const one = await add('one')
    const two = await add('two')
    const detail = await app.request(`${base}/api/c/t/queues/parents/jobs/${one.job.id}`)
    assert.equal(((await detail.json()) as { children: number }).children, 1)

    const remove = (path: string, body?: unknown) =>
      app.request(`${base}/api/c/t/queues/parents${path}`, {
        method: 'POST',
        headers: { origin: base, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    assert.equal((await remove(`/jobs/${one.job.id}/remove`)).status, 200)
    assert.equal((await remove('/jobs-bulk/remove', { ids: [two.job.id] })).status, 200)
    assert.equal(await redis.exists(`${prefix}:parents:${one.job.id}`, `${prefix}:parents:${two.job.id}`), 0)
    for (const kid of [one.children![0].job, two.children![0].job])
      assert.notEqual(await redis.lpos(`${prefix}:kids:wait`, kid.id!), null, `child ${kid.id} still waits`)
  } finally {
    await flows.close()
  }
})

test('adding a job keeps numbers in its data exactly as sent', async () => {
  const res = await app.request(`${base}/api/c/t/queues/q/jobs`, {
    method: 'POST',
    headers: { origin: base, 'content-type': 'application/json' },
    body: '{"name":"snowflake","data":{"userId":1234567890123456789,"price":1.10},"delay":1000.0,"attempts":2}',
  })
  assert.equal(res.status, 200)
  const key = `${prefix}:q:${((await res.json()) as { id: string }).id}`
  assert.equal(await redis.hget(key, 'data'), '{"userId":1234567890123456789,"price":1.10}')
  assert.equal(JSON.parse((await redis.hget(key, 'opts'))!).attempts, 2)
  assert.equal(await redis.hget(key, 'delay'), '1000')
})
